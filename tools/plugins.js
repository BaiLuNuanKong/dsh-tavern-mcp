import { isDeepStrictEqual } from "node:util";
import { HostError } from "../lib/host.js";
import { toolResult } from "../lib/budget.js";
import { parseScope, requireConfirm, assertRevision, stateRevision } from "../lib/guards.js";
import {
  PLUGIN_SCOPES,
  PLUGIN_READ_ACTIONS,
  PLUGIN_WRITE_ACTIONS,
  PLUGIN_RESERVED_PATCH_KEYS,
  VARIABLES_PLUGIN,
  isKnownPlugin,
  selectWhitelistedEntry,
  whitelistedHandlersFor,
  listPluginDescriptors,
  redactAdapter,
  assertNoSecretFields,
  fitResponse,
  paginateVariables,
  byteLength,
  isPlainObject,
  invalidArgument,
  snapshotScopeKey,
} from "../lib/plugin-adapters.js";

export const domain = "plugin";

const UNDO_WARNING = "写前快照仅用于审计与人工恢复参考，不会自动撤销本次修改；宿主未提供显式撤销接口（undoSupported:false）。";
const REVISION_BEST_EFFORT_WARNING = "该插件配置没有宿主原生 revision，本次使用 MCP 基于稳定 JSON 计算的 best-effort 乐观锁（revisionTracked:false）。";
const VARIABLES_REVISION_WARNING = "变量经 getSession 尽力读取，宿主未提供原生变量 revision；本次修订校验为 MCP 计算的 best-effort 乐观锁，写后已重读校验。";
const methodNotAllowed = (message) => new HostError(message, { errorCode: "METHOD_NOT_ALLOWED" });

const SCOPE_KEYS = ["scope", "sessionId", "card", "path"];

function requireAction(action, allowed, toolName) {
  if (typeof action !== "string" || !allowed.includes(action)) {
    const shown = typeof action === "string" && action.length > 0 ? action : "(missing)";
    throw methodNotAllowed("action not allowed: " + shown + ". " + toolName + " 仅支持: " + allowed.join(", "));
  }
  return action;
}

function rejectUnknownKeys(args, allowedSet) {
  for (const key of Object.keys(args)) {
    if (!allowedSet.has(key)) throw invalidArgument("unknown parameter: " + key);
  }
}

function requireExpectedRevision(args) {
  if (!Object.prototype.hasOwnProperty.call(args, "expectedRevision") || args.expectedRevision === undefined) {
    throw methodNotAllowed("expectedRevision is required; read the current plugin state first and pass its revision");
  }
  if (typeof args.expectedRevision !== "string" || args.expectedRevision.trim().length === 0) {
    throw invalidArgument("expectedRevision must be a non-empty revision string returned by read");
  }
  return args.expectedRevision;
}

function scopeEcho(scopeInfo) {
  return {
    scope: scopeInfo.scope,
    ...(scopeInfo.sessionId ? { sessionId: scopeInfo.sessionId } : {}),
    ...(scopeInfo.card ? { card: scopeInfo.card } : {}),
  };
}

function summarize(data) {
  if (isPlainObject(data)) return { kind: "object", keys: Object.keys(data).sort(), bytes: byteLength(data) };
  if (Array.isArray(data)) return { kind: "array", length: data.length, bytes: byteLength(data) };
  return { kind: data === null ? "null" : typeof data, bytes: byteLength(data) };
}

async function readNarrativeDamper(ctx) {
  const raw = await ctx.host.rpc("getNarrativeDamperSettings", {});
  const data = redactAdapter(raw);
  return { raw, data, revision: stateRevision(data) };
}

function handlerResult(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw) && Object.prototype.hasOwnProperty.call(raw, "result")) return raw.result;
  return raw;
}

function handlerReadArgs(entry, scopeInfo) {
  return scopeInfo.scope === "session" ? { gameId: scopeInfo.sessionId } : {};
}

async function readHandlerPlugin(ctx, entry, scopeInfo) {
  const raw = await ctx.host.rpc("callPluginHandler", { name: entry.handler, args: handlerReadArgs(entry, scopeInfo) });
  const data = redactAdapter(handlerResult(raw));
  return { raw, data, revision: stateRevision(data) };
}

function validateSwipeId(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 9999) {
    throw invalidArgument("swipeId must be an integer between 0 and 9999");
  }
  return value;
}

// Resolve variables in the real getSession projection:
// view.messages[index].variables[swipeId], with the projection fallback
// view.tavernHelper.messages[index].swipes_data[swipeId].
function resolveSessionVariableTarget(raw, { messageId, swipeId }) {
  if (!isPlainObject(raw) || !isPlainObject(raw.view)) {
    throw new HostError("宿主 getSession 未返回有效 view 投影", { errorCode: "HOST_ERROR" });
  }
  const view = raw.view;
  const messages = Array.isArray(view.messages) ? view.messages : [];
  if (messageId !== undefined && (!Number.isInteger(messageId) || messageId < 0 || messageId >= messages.length)) {
    throw invalidArgument("messageId must be an integer in [0, messages.length) of the getSession projection");
  }
  if (swipeId !== undefined) validateSwipeId(swipeId);
  if (messages.length === 0) return { found: false, variables: null, target: null };
  const index = messageId === undefined ? messages.length - 1 : messageId;
  const message = isPlainObject(messages[index]) ? messages[index] : null;
  const activeSwipe = message && Number.isInteger(message.swipeId) && message.swipeId >= 0 ? message.swipeId : 0;
  const resolvedSwipe = swipeId === undefined ? activeSwipe : swipeId;
  let candidate = message && Array.isArray(message.variables) ? message.variables[resolvedSwipe] : undefined;
  if (!isPlainObject(candidate)) {
    const helperMessages = isPlainObject(view.tavernHelper) && Array.isArray(view.tavernHelper.messages)
      ? view.tavernHelper.messages
      : null;
    const helperMessage = helperMessages && isPlainObject(helperMessages[index]) ? helperMessages[index] : null;
    const swipes = helperMessage && Array.isArray(helperMessage.swipes_data) ? helperMessage.swipes_data : null;
    candidate = swipes ? swipes[resolvedSwipe] : undefined;
  }
  const found = isPlainObject(candidate);
  return {
    found,
    variables: found ? candidate : null,
    target: { messageId: index, swipeId: resolvedSwipe },
  };
}

async function readSessionVariables(ctx, sessionId, selector = {}) {
  const raw = await ctx.host.rpc("getSession", { sessionId });
  const resolved = resolveSessionVariableTarget(raw, selector);
  const variables = resolved.found ? resolved.variables : {};
  const redacted = redactAdapter(variables);
  const revision = stateRevision({ target: resolved.target, variables: redacted });
  return { raw, found: resolved.found, variables, redacted, target: resolved.target, revision };
}

async function pluginRead(args, ctx) {
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const action = requireAction(a.action, PLUGIN_READ_ACTIONS, "tavern_plugin_read");
  const scopeInfo = parseScope(a, { allowed: PLUGIN_SCOPES });
  if (action === "list") {
    rejectUnknownKeys(a, new Set(["action", ...SCOPE_KEYS]));
    const plugins = listPluginDescriptors();
    return toolResult(fitResponse({
      ok: true,
      action: "list",
      ...scopeEcho(scopeInfo),
      plugins,
      revision: stateRevision(plugins),
      revisionTracked: false,
    }));
  }

  const plugin = action === "variables" && a.plugin === undefined ? VARIABLES_PLUGIN : a.plugin;
  if (!isKnownPlugin(plugin)) {
    const shown = typeof plugin === "string" && plugin.length > 0 ? plugin : "(missing)";
    throw methodNotAllowed("plugin not allowed: " + shown + ". 可用插件: narrative-damper, fate-dice, plot-compass, side-director, variables");
  }

  if (action === "variables") {
    rejectUnknownKeys(a, new Set(["action", ...SCOPE_KEYS, "plugin", "offset", "limit", "messageId", "swipeId"]));
    if (plugin !== VARIABLES_PLUGIN) {
      throw methodNotAllowed("plugin " + plugin + " does not expose variables through tavern_plugin_read; use action state/config");
    }
    const offset = a.offset === undefined ? 0 : a.offset;
    const limit = a.limit === undefined ? 50 : a.limit;
    if (!Number.isInteger(offset) || offset < 0) throw invalidArgument("offset must be a non-negative integer");
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw invalidArgument("limit must be an integer between 1 and 200");
    if (scopeInfo.scope !== "session") {
      throw methodNotAllowed("variables read only supports scope=session: 宿主没有经 RPC 暴露 global/card 变量值（getCardVariableBindings 只是卡片资源绑定元数据）");
    }
    if (a.messageId !== undefined && (!Number.isSafeInteger(a.messageId) || a.messageId < 0)) {
      throw invalidArgument("messageId must be a non-negative integer");
    }
    if (a.swipeId !== undefined) validateSwipeId(a.swipeId);
    const source = await readSessionVariables(ctx, scopeInfo.sessionId, { messageId: a.messageId, swipeId: a.swipeId });
    const paged = paginateVariables(source.variables, { offset, limit });
    const warnings = [];
    if (!source.found) warnings.push("getSession 投影中未找到该消息滑条的变量对象，variables 为空对象；该滑条可能尚无变量，或宿主未暴露变量。");
    return toolResult(fitResponse({
      ok: true,
      action: "variables",
      plugin: VARIABLES_PLUGIN,
      ...scopeEcho(scopeInfo),
      ...(source.target ? { target: source.target } : {}),
      found: source.found,
      ...paged,
      revision: source.revision,
      revisionTracked: false,
      ...(warnings.length > 0 ? { warnings } : {}),
    }));
  }

  if (plugin === VARIABLES_PLUGIN) {
    throw methodNotAllowed("plugin variables only supports action variables/set-variables");
  }
  rejectUnknownKeys(a, new Set(["action", ...SCOPE_KEYS, "plugin", "handler"]));
  const handler = a.handler;
  if (handler !== undefined && typeof handler !== "string") throw invalidArgument("handler must be a string");
  const entry = selectWhitelistedEntry({ plugin, mode: "read", action, scope: scopeInfo.scope, handler });
  if (!entry) {
    const allowed = whitelistedHandlersFor({ plugin, mode: "read", action, scope: scopeInfo.scope });
    throw methodNotAllowed(
      "plugin read not whitelisted: plugin=" + plugin + ", action=" + action + ", scope=" + scopeInfo.scope
      + (handler !== undefined ? ", handler=" + handler : "")
      + (allowed.length > 0 ? "; allowed handlers: " + allowed.join(", ") : "; no handler is whitelisted for this plugin/action/scope"),
    );
  }
  const read = entry.kind === "narrative-damper" ? await readNarrativeDamper(ctx) : await readHandlerPlugin(ctx, entry, scopeInfo);
  return toolResult(fitResponse({
    ok: true,
    action,
    plugin,
    handler: entry.handler,
    ...scopeEcho(scopeInfo),
    revision: read.revision,
    revisionTracked: false,
    data: read.data,
  }));
}

function leafEntries(patch, prefix = [], out = []) {
  for (const [key, value] of Object.entries(patch)) {
    const next = [...prefix, key];
    if (isPlainObject(value) && Object.keys(value).length > 0) leafEntries(value, next, out);
    else out.push([next, value]);
  }
  return out;
}

function pathValue(data, path) {
  let cur = data;
  for (const key of path) {
    if (cur === null || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, key)) return { found: false, value: undefined };
    cur = cur[key];
  }
  return { found: true, value: cur };
}

// Read-back verification only checks the declared semantic target paths.
// It deliberately never searches unrelated subtrees for a matching key/value.
function verifyNarrativeDamperPatch(afterData, redactedPatch) {
  for (const [path, expected] of leafEntries(redactedPatch)) {
    const inConfig = pathValue(afterData, ["config", ...path]);
    if (!inConfig.found || !isDeepStrictEqual(inConfig.value, expected)) return false;
  }
  return true;
}

function comparableReadbackValue(actual, expected, comparator) {
  if (isDeepStrictEqual(actual, expected)) return true;
  if (comparator === "trimmed-string") {
    return typeof actual === "string" && typeof expected === "string" && actual === expected.trim();
  }
  if (comparator === "trimmed-string-array") {
    return Array.isArray(actual) && Array.isArray(expected) && actual.length === expected.length
      && actual.every((item, i) => (typeof item === "string" && typeof expected[i] === "string")
        ? item === expected[i].trim()
        : isDeepStrictEqual(item, expected[i]));
  }
  if (comparator === "plot-goal") {
    if (typeof expected === "string") {
      const text = expected.trim();
      return isPlainObject(actual) && actual.text === text && actual.enabled === (text.length > 0);
    }
    if (!isPlainObject(expected) || !isPlainObject(actual)) return false;
    for (const [key, value] of Object.entries(expected)) {
      if (!Object.prototype.hasOwnProperty.call(actual, key)) return false;
      const same = key === "text" && typeof value === "string" && typeof actual[key] === "string"
        ? actual[key] === value.trim()
        : isDeepStrictEqual(actual[key], value);
      if (!same) return false;
    }
    return true;
  }
  return false;
}

function verifyHandlerPatch(afterData, redactedPatch, entry) {
  const prefix = entry && Array.isArray(entry.readbackPath) ? entry.readbackPath : [];
  const comparators = entry && isPlainObject(entry.readbackComparators) ? entry.readbackComparators : {};
  const leaves = leafEntries(redactedPatch);
  if (entry && entry.readbackMode === "archive-entry") {
    const collection = pathValue(afterData, prefix);
    if (!collection.found || !Array.isArray(collection.value)) return false;
    return collection.value.some((item) => {
      if (!isPlainObject(item)) return false;
      return leaves.every(([path, expected]) => {
        const target = pathValue(item, path);
        if (!target.found) return false;
        const comparator = path.length === 1 && Object.prototype.hasOwnProperty.call(comparators, path[0]) ? comparators[path[0]] : null;
        return comparableReadbackValue(target.value, expected, comparator);
      });
    });
  }
  const map = entry && isPlainObject(entry.readbackMap) ? entry.readbackMap : null;
  for (const [path, expected] of leaves) {
    const mapped = map && Object.prototype.hasOwnProperty.call(map, path[0]) ? [...map[path[0]], ...path.slice(1)] : [...prefix, ...path];
    const target = pathValue(afterData, mapped);
    if (!target.found) return false;
    const comparator = Object.prototype.hasOwnProperty.call(comparators, path[0]) ? comparators[path[0]] : null;
    if (!comparableReadbackValue(target.value, expected, comparator)) return false;
  }
  return true;
}

function missingReadBackReceipt(base, warnings, readErr) {
  const reason = readErr && readErr.message ? String(readErr.message).slice(0, 160) : "unknown";
  warnings.push("写后重读失败（" + reason + "），无法验证修改是否生效；写前快照已保留，请人工检查宿主状态。");
  return toolResult(fitResponse({
    ok: true,
    ...base,
    revisionAfter: null,
    revisionTracked: false,
    changed: null,
    verified: false,
    undoSupported: false,
    summaryAfter: null,
    bytesAfter: null,
    rawEqual: null,
    warnings,
  }));
}

async function updatePluginConfig(a, scopeInfo, ctx) {
  const plugin = a.plugin;
  const handler = a.handler;
  if (!isKnownPlugin(plugin) || plugin === VARIABLES_PLUGIN) {
    const shown = typeof plugin === "string" && plugin.length > 0 ? plugin : "(missing)";
    throw methodNotAllowed("plugin not allowed for update-config: " + shown + "（可用: narrative-damper, fate-dice, plot-compass, side-director）；variables 请使用 action=set-variables");
  }
  rejectUnknownKeys(a, new Set(["action", ...SCOPE_KEYS, "plugin", "handler", "confirm", "expectedRevision", "config", "patch"]));
  if (handler !== undefined && typeof handler !== "string") throw invalidArgument("handler must be a string");
  const entry = selectWhitelistedEntry({ plugin, mode: "write", action: "config", scope: scopeInfo.scope, handler });
  if (!entry) {
    const allowed = whitelistedHandlersFor({ plugin, mode: "write", action: "config", scope: scopeInfo.scope });
    throw methodNotAllowed(
      "plugin write not whitelisted: plugin=" + plugin + ", action=update-config, scope=" + scopeInfo.scope
      + (handler !== undefined ? ", handler=" + handler : "")
      + (allowed.length > 0 ? "; allowed handlers: " + allowed.join(", ") : "; no write handler is whitelisted for this plugin/scope"),
    );
  }
  const needsConfirm = scopeInfo.scope === "global" || entry.globalConfig === true;
  if (needsConfirm) {
    requireConfirm(a, entry.globalConfig === true ? "插件全局配置写入（" + plugin + " / " + entry.handler + "）" : "scope=global 写入");
  }
  const expectedRevision = requireExpectedRevision(a);
  const patch = Object.prototype.hasOwnProperty.call(a, "patch") ? a.patch : a.config;
  if (!isPlainObject(patch) || Object.keys(patch).length === 0) throw invalidArgument("config must be a non-empty JSON object");
  assertNoSecretFields(patch, "config");
  for (const key of Object.keys(patch)) {
    if (PLUGIN_RESERVED_PATCH_KEYS.includes(key)) throw invalidArgument("config key is reserved: " + key);
  }
  const cleanPatch = structuredClone(patch);
  const redactedPatch = redactAdapter(cleanPatch);
  const base = { action: "update-config", plugin, handler: entry.handler, ...scopeEcho(scopeInfo) };

  if (entry.kind === "narrative-damper") {
    const before = await readNarrativeDamper(ctx);
    assertRevision(before.revision, expectedRevision, { label: "plugin " + plugin });
    const selector = { domain: "plugin", target: plugin + ":" + entry.handler, scope: snapshotScopeKey(scopeInfo, entry) };
    const stamp = ctx.resourceSnapshots.save({
      ...selector,
      revisionBefore: before.revision,
      payload: { plugin, handler: entry.handler, ...scopeEcho(scopeInfo), ...(entry.storageScope ? { storageScope: entry.storageScope } : {}), action: "update-config", data: before.data },
    });
    try {
      await ctx.host.rpc("updateNarrativeDamperSettings", { patch: cleanPatch });
    } catch (error) {
      try { ctx.resourceSnapshots.remove(selector, stamp); } catch { /* snapshot removal is best effort */ }
      throw error;
    }
    const warnings = [UNDO_WARNING, REVISION_BEST_EFFORT_WARNING];
    let after = null;
    let readErr = null;
    try { after = await readNarrativeDamper(ctx); } catch (error) { readErr = error; }
    if (!after) return missingReadBackReceipt({ ...base, snapshot: stamp, revisionBefore: before.revision, summaryBefore: summarize(before.data), bytesBefore: byteLength(before.data) }, warnings, readErr);
    const verified = verifyNarrativeDamperPatch(after.data, redactedPatch);
    const rawEqual = isDeepStrictEqual(before.data, after.data);
    const changed = !rawEqual || before.revision !== after.revision;
    if (!verified) warnings.push("写后重读结果与提交的配置不一致，宿主可能未应用修改或归一化了字段；写前快照已保留，请人工检查。");
    return toolResult(fitResponse({
      ok: true,
      ...base,
      snapshot: stamp,
      revisionBefore: before.revision,
      revisionAfter: after.revision,
      revisionTracked: false,
      changed,
      verified,
      undoSupported: false,
      summaryBefore: summarize(before.data),
      summaryAfter: summarize(after.data),
      bytesBefore: byteLength(before.data),
      bytesAfter: byteLength(after.data),
      rawEqual,
      warnings,
    }));
  }

  const readEntry = selectWhitelistedEntry({ plugin, mode: "read", action: "config", scope: scopeInfo.scope });
  if (!readEntry) throw methodNotAllowed("no whitelisted read handler for plugin " + plugin + " scope=" + scopeInfo.scope + "; cannot verify write");
  const readbackEntry = entry.readbackHandler
    ? selectWhitelistedEntry({ plugin, mode: "read", action: "config", scope: scopeInfo.scope, handler: entry.readbackHandler })
    : null;
  if (entry.readbackHandler && !readbackEntry) throw methodNotAllowed("no whitelisted readback handler " + entry.readbackHandler + " for plugin " + plugin + "; cannot verify write");
  const warnings = [UNDO_WARNING, REVISION_BEST_EFFORT_WARNING];
  if (entry.storageScope === "global" && scopeInfo.scope !== "global") {
    warnings.push("该 handler 实际读写全局设置；写前快照按全局存储 scope=global 记录，请求 scope=" + scopeInfo.scope + " 不隔离底层全局数据。");
  }
  const before = await readHandlerPlugin(ctx, readEntry, scopeInfo);
  assertRevision(before.revision, expectedRevision, { label: "plugin " + plugin });
  const selector = { domain: "plugin", target: plugin + ":" + entry.handler, scope: snapshotScopeKey(scopeInfo, entry) };
  const stamp = ctx.resourceSnapshots.save({
    ...selector,
    revisionBefore: before.revision,
    payload: { plugin, handler: entry.handler, readHandler: readEntry.handler, ...scopeEcho(scopeInfo), ...(entry.storageScope ? { storageScope: entry.storageScope } : {}), action: "update-config", data: before.data },
  });
  const sessionArgs = scopeInfo.scope === "session" ? { gameId: scopeInfo.sessionId } : {};
  const writeArgs = entry.argsStyle === "settings" ? { settings: cleanPatch, ...sessionArgs } : { ...cleanPatch, ...sessionArgs };
  try {
    await ctx.host.rpc("callPluginHandler", { name: entry.handler, args: writeArgs });
  } catch (error) {
    try { ctx.resourceSnapshots.remove(selector, stamp); } catch { /* snapshot removal is best effort */ }
    throw error;
  }
  let after = null;
  let readback = null;
  let readErr = null;
  try {
    after = await readHandlerPlugin(ctx, readEntry, scopeInfo);
    if (readbackEntry && readbackEntry.handler !== readEntry.handler) {
      readback = await readHandlerPlugin(ctx, readbackEntry, scopeInfo);
    }
  } catch (error) { readErr = error; }
  if (!after || (readbackEntry && readbackEntry.handler !== readEntry.handler && !readback)) {
    return missingReadBackReceipt({ ...base, snapshot: stamp, revisionBefore: before.revision, summaryBefore: summarize(before.data), bytesBefore: byteLength(before.data) }, warnings, readErr);
  }
  const verified = verifyHandlerPatch((readback || after).data, redactedPatch, entry);
  const rawEqual = isDeepStrictEqual(before.data, after.data);
  const changed = !rawEqual || before.revision !== after.revision;
  if (!verified) {
    warnings.push("写后重读（" + (readback ? readbackEntry.handler : readEntry.handler) + "）未在声明的语义目标路径显示提交的配置（宿主可能未应用修改或归一化了字段）；写前快照已保留，请人工检查。");
  }
  return toolResult(fitResponse({
    ok: true,
    ...base,
    snapshot: stamp,
    revisionBefore: before.revision,
    revisionAfter: after.revision,
    revisionTracked: false,
    changed,
    verified,
    undoSupported: false,
    summaryBefore: summarize(before.data),
    summaryAfter: summarize(after.data),
    bytesBefore: byteLength(before.data),
    bytesAfter: byteLength(after.data),
    rawEqual,
    warnings,
  }));
}

async function writeVariables(a, scopeInfo, ctx) {
  rejectUnknownKeys(a, new Set(["action", ...SCOPE_KEYS, "confirm", "expectedRevision", "variables", "plugin", "messageId", "swipeId"]));
  const plugin = a.plugin === undefined ? VARIABLES_PLUGIN : a.plugin;
  if (!isKnownPlugin(plugin) || plugin !== VARIABLES_PLUGIN) {
    throw methodNotAllowed("set-variables only supports plugin=variables; other plugin config uses action=update-config");
  }
  if (scopeInfo.scope !== "session") {
    throw methodNotAllowed("set-variables only supports scope=session: 宿主没有经 RPC 暴露 global/card 变量写入/校验路径");
  }
  requireConfirm(a, "设置会话变量（set-variables）");
  const expectedRevision = requireExpectedRevision(a);
  const variables = a.variables;
  if (!isPlainObject(variables) || Object.keys(variables).length === 0) throw invalidArgument("variables must be a non-empty JSON object");
  assertNoSecretFields(variables, "variables");
  if (a.messageId !== undefined && (!Number.isInteger(a.messageId) || a.messageId < 0)) {
    throw invalidArgument("messageId must be a non-negative integer indexing the getSession projection");
  }
  if (a.swipeId !== undefined) validateSwipeId(a.swipeId);
  const cleanVariables = structuredClone(variables);
  const redactedInput = redactAdapter(cleanVariables);

  const before = await readSessionVariables(ctx, scopeInfo.sessionId, { messageId: a.messageId, swipeId: a.swipeId });
  if (!before.target) throw invalidArgument("目标会话的 getSession 投影没有可写入的消息滑条变量");
  assertRevision(before.revision, expectedRevision, { label: "set-variables" });
  const target = before.target;
  const selector = { domain: "plugin", target: "variables", scope: "session:" + scopeInfo.sessionId };
  const stamp = ctx.resourceSnapshots.save({
    ...selector,
    revisionBefore: before.revision,
    payload: { plugin: VARIABLES_PLUGIN, action: "set-variables", ...scopeEcho(scopeInfo), target, data: before.redacted },
  });
  let writeResult = null;
  try {
    writeResult = await ctx.host.rpc("updateMvuPanelVariables", {
      sessionId: scopeInfo.sessionId,
      variables: cleanVariables,
      option: { type: "message", message_id: target.messageId, swipe_id: target.swipeId },
    });
  } catch (error) {
    try { ctx.resourceSnapshots.remove(selector, stamp); } catch { /* snapshot removal is best effort */ }
    throw error;
  }
  const warnings = [UNDO_WARNING, VARIABLES_REVISION_WARNING, "变量写入为整对象替换（宿主 message/chat/script 语义），未包含的旧键会被移除；如宿主未应用或发生归一化，verified 为 false 且保留写前快照。"];
  if (writeResult && (writeResult.stale === true || writeResult.staleMutation === true)) {
    warnings.push("宿主报告写入因并发修订已失效（stale），未提交修改。");
  }
  let after = null;
  let readErr = null;
  try { after = await readSessionVariables(ctx, scopeInfo.sessionId, { messageId: target.messageId, swipeId: target.swipeId }); } catch (error) { readErr = error; }
  const base = { action: "set-variables", plugin: VARIABLES_PLUGIN, ...scopeEcho(scopeInfo), target };
  if (!after) return missingReadBackReceipt({ ...base, snapshot: stamp, revisionBefore: before.revision, summaryBefore: summarize(before.redacted), bytesBefore: byteLength(before.redacted) }, warnings, readErr);
  const verified = after.found && isDeepStrictEqual(after.redacted, redactedInput)
    && !(writeResult && (writeResult.stale === true || writeResult.staleMutation === true));
  const rawEqual = isDeepStrictEqual(before.redacted, after.redacted);
  const changed = !rawEqual || before.revision !== after.revision;
  if (!after.found) warnings.push("写后重读在目标消息滑条未找到变量对象，宿主可能未应用修改；写前快照已保留，请人工检查。");
  else if (!verified) warnings.push("写后重读的完整变量对象与提交值不一致，宿主可能未应用修改或归一化了字段；写前快照已保留，请人工检查。");
  return toolResult(fitResponse({
    ok: true,
    ...base,
    snapshot: stamp,
    revisionBefore: before.revision,
    revisionAfter: after.revision,
    revisionTracked: false,
    changed,
    verified,
    undoSupported: false,
    summaryBefore: summarize(before.redacted),
    summaryAfter: summarize(after.redacted),
    bytesBefore: byteLength(before.redacted),
    bytesAfter: byteLength(after.redacted),
    rawEqual,
    warnings,
  }));
}

async function pluginWrite(args, ctx) {
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const action = requireAction(a.action, PLUGIN_WRITE_ACTIONS, "tavern_plugin_write");
  const scopeInfo = parseScope(a, { allowed: PLUGIN_SCOPES });
  if (action === "set-variables") return await writeVariables(a, scopeInfo, ctx);
  return await updatePluginConfig(a, scopeInfo, ctx);
}

export const tools = (ctx) => [
  {
    name: "tavern_plugin_read",
    description: "只读查询已白名单化的酒馆插件（narrative-damper、fate-dice、plot-compass、side-director）与会话消息滑条变量（variables）。必须显式指定 scope（global/session/card），card 需合法 cards/<name>.json 路径。动作：list=列出白名单插件（零宿主调用）；state/config=按插件白名单 handler 只读（narrative-damper 走核心设置 RPC）；variables 仅支持 scope=session：经 getSession 投影读取目标消息滑条的 variables 对象并分页（默认最新消息及当前滑条，可用 messageId/swipeId 指定）。宿主未暴露 global/card 变量值，getCardVariableBindings 只是卡片资源绑定元数据，因此 variables 拒绝 global/card。密钥字段一律脱敏为 {set:boolean}；不安装/启用/禁用/移除插件，不掷骰、不推进回合、不触发演出或生成。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...PLUGIN_READ_ACTIONS], description: "list / state / config / variables" },
        scope: { type: "string", enum: [...PLUGIN_SCOPES], description: "显式作用域：global、session 或 card" },
        plugin: { type: "string", description: "插件 id：narrative-damper、fate-dice、plot-compass、side-director、variables（action=variables 时可省略，默认 variables）" },
        handler: { type: "string", description: "可选：显式指定白名单 handler（只允许精确匹配的只读 handler）" },
        sessionId: { type: "string", description: "scope=session 时必填" },
        card: { type: "string", description: "scope=card 时必填：cards/<name>.json" },
        offset: { type: "integer", minimum: 0, description: "variables 分页偏移（默认 0）" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "variables 每页条数（默认 50，最大 200）" },
        messageId: { type: "integer", minimum: 0, description: "variables 可选：getSession 投影中消息下标（从 0 开始；默认最后一条消息）" },
        swipeId: { type: "integer", minimum: 0, maximum: 9999, description: "variables 可选：消息滑条下标（默认该消息的 swipeId，否则 0）" },
      },
      required: ["action", "scope"],
    },
    async handler(args) { return await pluginRead(args, ctx); },
  },
  {
    name: "tavern_plugin_write",
    description: "修改白名单插件已有非密钥配置（update-config）或整对象替换会话消息滑条变量（set-variables）。必须显式 scope（global/session/card）、expectedRevision；scope=global、全局配置类插件写入（narrative-damper、fate-dice 全局设置）以及所有 set-variables 都必须 confirm:true。set-variables 仅支持 scope=session，向 updateMvuPanelVariables 传 option.type=message 及目标 messageId/swipeId，variables 是整对象替换（省略的旧键会删除），宿主未暴露 global/card 变量写入路径。严禁写入任何密钥/令牌字段；不支持安装/启用/禁用/移除插件、发送消息、掷骰或触发回合/生成。写前保存快照，写后只重读声明的目标路径/整个目标对象校验并如实报告 verified/warnings（宿主归一化时报告 false 并保留快照）；快照不会自动撤销（undoSupported:false）。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...PLUGIN_WRITE_ACTIONS], description: "update-config 或 set-variables" },
        scope: { type: "string", enum: [...PLUGIN_SCOPES], description: "显式作用域：global、session 或 card" },
        plugin: { type: "string", description: "插件 id；set-variables 仅支持（或省略为）variables" },
        handler: { type: "string", description: "update-config 可选/部分插件必填：精确白名单写 handler" },
        sessionId: { type: "string", description: "scope=session 时必填" },
        card: { type: "string", description: "scope=card 时必填：cards/<name>.json" },
        expectedRevision: { type: "string", description: "必填：读取结果返回的 revision" },
        config: { type: "object", description: "update-config 的非密钥配置补丁对象" },
        variables: { type: "object", description: "set-variables 的完整变量对象（整对象替换目标消息滑条 variables，仅 scope=session，不可含密钥字段）" },
        messageId: { type: "integer", minimum: 0, description: "set-variables 可选：getSession 投影中目标消息下标（默认最后一条消息）" },
        swipeId: { type: "integer", minimum: 0, maximum: 9999, description: "set-variables 可选：目标消息滑条下标（默认该消息 swipeId，否则 0）" },
        confirm: { type: "boolean", description: "全局写入、全局配置类插件写入以及 set-variables 必须为 true" },
      },
      required: ["action", "scope", "expectedRevision"],
    },
    async handler(args) { return await pluginWrite(args, ctx); },
  },
];
