import { isDeepStrictEqual } from "node:util";
import { HostError } from "../lib/host.js";
import { BUDGET, toolResult } from "../lib/budget.js";
import {
  parseScope,
  requireConfirm,
  assertRevision,
  stateRevision,
  redactSecrets,
  isSecretKey,
} from "../lib/guards.js";

const RESP_BUDGET = BUDGET - 2048; // 30720 bytes, shared response contract
const READ_ACTIONS = ["get"];
const WRITE_ACTIONS = ["set-preference", "record-experience"];
const PREF_OPERATIONS = ["add", "replace", "remove"];
const EXP_OPERATIONS = ["save", "archive"];
const EXP_STATUSES = ["unverified", "static-validated", "runtime-verified", "user-confirmed"];
const EXP_SCOPES = ["card", "shared"];
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_PREF_TEXT = 1000;
const MAX_TITLE = 160;
const MAX_EXP_TEXT = 2000;
const MAX_ID = 500;
const BUDGET_PAGE_WARNING = "为满足 32KB 响应预算，已缩短当前页；可用 offset=nextOffset 继续读取";
const BUDGET_PREF_WARNING = "为满足 32KB 响应预算，已截断 preferences；如仍不够可调小 limit 分页读取经验";
const FINAL_TRUNCATE_WARNING = "为满足 32KB 响应预算，已截断响应内容";

const methodNotAllowed = (message) => new HostError(message, { errorCode: "METHOD_NOT_ALLOWED" });
const invalidArgument = (message) => new HostError(message, { errorCode: "INVALID_ARGUMENT" });
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const byteLen = (value) => Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
const asArgs = (args) => (isObject(args) ? args : {});

function uniqueWarnings(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== "string" || item.length === 0 || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function isUnsupportedHostError(error) {
  if (!error) return false;
  const errorCode = String(error.errorCode || error.code || "").toUpperCase();
  if (
    [
      "METHOD_NOT_ALLOWED",
      "UNKNOWN_METHOD",
      "UNSUPPORTED_METHOD",
      "NOT_IMPLEMENTED",
      "UNKNOWN_RPC",
      "RPC_NOT_FOUND",
      "NO_SUCH_METHOD",
      "FEATURE_DISABLED",
    ].includes(errorCode)
  ) {
    return true;
  }
  const status = Number(error.httpStatus || error.status);
  if (status === 404 || status === 405) return true;
  const message = typeof error.message === "string" ? error.message : String(error);
  return /(unknown method|unsupported method|unknown rpc|rpc method not found|method not found|not implemented|feature disabled|no such method|未知方法|未实现|不支持|不可用)/i.test(
    message,
  );
}

function wrapHostError(error, fallbackCode = "HOST_ERROR") {
  const rawMessage = String(error?.message ?? error ?? "");
  const message = String(redactSecrets(rawMessage)) || "memory host RPC failed";
  if (isUnsupportedHostError(error)) {
    return new HostError(message, {
      errorCode: "METHOD_NOT_ALLOWED",
      httpStatus: error?.httpStatus ?? error?.statusCode,
    });
  }
  if (error instanceof HostError && error.errorCode) {
    return message === error.message
      ? error
      : new HostError(message, { errorCode: error.errorCode, httpStatus: error.httpStatus });
  }
  const explicitCode = typeof error?.errorCode === "string" && error.errorCode
    ? error.errorCode
    : null;
  return new HostError(message, {
    errorCode: explicitCode ?? fallbackCode,
    httpStatus: error?.httpStatus ?? error?.statusCode,
  });
}

function assertNoSecretKeys(value, seen = new Set()) {
  if (!value || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertNoSecretKeys(item, seen);
    return;
  }
  for (const key of Object.keys(value)) {
    if (isSecretKey(key)) {
      throw methodNotAllowed("secret/credential fields are not readable or writable through memory tools: " + key);
    }
    assertNoSecretKeys(value[key], seen);
  }
}

function readSessionId(args) {
  if (!Object.hasOwn(args, "sessionId") || args.sessionId === undefined || args.sessionId === null) {
    throw methodNotAllowed("card memory requires an explicit sessionId bound to the requested card");
  }
  if (typeof args.sessionId !== "string" || args.sessionId.trim().length === 0) {
    throw methodNotAllowed("sessionId must be a non-empty string");
  }
  return args.sessionId;
}

function parseOffset(value) {
  if (value === undefined || value === null) return 0;
  if (!Number.isInteger(value) || value < 0) throw invalidArgument("offset must be an integer >= 0");
  return value;
}

function parseLimit(value) {
  if (value === undefined || value === null) return DEFAULT_LIMIT;
  if (!Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
    throw invalidArgument("limit must be an integer between 1 and " + MAX_LIMIT);
  }
  return value;
}

function hostRevision(raw) {
  if (!isObject(raw)) return undefined;
  const value = raw.revision;
  if (typeof value === "string" || typeof value === "number") return value;
  return undefined;
}

function revisionOf(raw) {
  const native = hostRevision(raw);
  if (native !== undefined) return { revision: native, tracked: true };
  return { revision: stateRevision(raw), tracked: false };
}

function normalizeMemory(raw) {
  const state = isObject(raw) ? raw : {};
  const preferences = Array.isArray(state.preferences)
    ? state.preferences.filter((item) => typeof item === "string")
    : [];
  const experiences = Array.isArray(state.experiences)
    ? state.experiences.filter((item) => isObject(item))
    : [];
  return { raw: state, enabled: state.enabled !== false, preferences, experiences };
}

function collectHostWarnings(source, prefix, warnings) {
  if (!isObject(source) || !Array.isArray(source.warnings)) return;
  for (const item of source.warnings) {
    if (typeof item === "string" && item.trim().length > 0) {
      warnings.push(prefix + String(redactSecrets(item)));
    }
  }
}

function shrinkExperience(experience) {
  let changed = false;
  for (const key of Object.keys(experience)) {
    const value = experience[key];
    if (typeof value === "string" && value.length > 512) {
      experience[key] = value.slice(0, 512) + "…";
      changed = true;
    }
  }
  return changed;
}

function fitReadResponse(out, total, offset) {
  const ensureWarning = (warning) => {
    if (!out.warnings.includes(warning)) out.warnings.push(warning);
  };
  while (byteLen(out) > RESP_BUDGET) {
    // Unpaged preferences are trimmed first when they are a large part of the payload.
    if (out.preferences.length > 0 && byteLen(out.preferences) > 4096) {
      const drop = Math.max(1, Math.ceil(out.preferences.length / 2));
      out.preferences = out.preferences.slice(0, Math.max(0, out.preferences.length - drop));
      out.preferencesTruncated = true;
      out.truncated = true;
      ensureWarning(BUDGET_PREF_WARNING);
      continue;
    }
    if (out.experiences.length > 1) {
      out.experiences = out.experiences.slice(0, -1);
      out.nextOffset = offset + out.experiences.length < total ? offset + out.experiences.length : null;
      out.hasMore = out.nextOffset !== null;
      out.truncated = true;
      ensureWarning(BUDGET_PAGE_WARNING);
      continue;
    }
    if (out.preferences.length > 0) {
      const drop = Math.max(1, Math.ceil(out.preferences.length / 2));
      out.preferences = out.preferences.slice(0, Math.max(0, out.preferences.length - drop));
      out.preferencesTruncated = true;
      out.truncated = true;
      ensureWarning(BUDGET_PREF_WARNING);
      continue;
    }
    if (out.experiences.length === 1 && shrinkExperience(out.experiences[0])) {
      out.truncated = true;
      ensureWarning(FINAL_TRUNCATE_WARNING);
      continue;
    }
    const next = offset < total ? offset + 1 : offset;
    const nextOffset = next < total ? next : null;
    out = {
      ok: true,
      action: "get",
      scope: out.scope,
      card: out.card,
      sessionId: out.sessionId,
      enabled: out.enabled,
      revision: out.revision,
      revisionTracked: out.revisionTracked,
      preferences: [],
      preferencesTotal: out.preferencesTotal,
      preferencesTruncated: true,
      experiences: [],
      total,
      offset,
      limit: out.limit,
      nextOffset,
      hasMore: nextOffset !== null,
      truncated: true,
      warnings: uniqueWarnings([
        FINAL_TRUNCATE_WARNING,
        "单条体验超过 32KB 响应预算，已跳过该条（oversized experience skipped），可用 offset=nextOffset 继续读取",
      ]),
    };
    break;
  }
  return out;
}

async function readHostMemory(ctx, sessionId, query) {
  const rpcArgs = {};
  if (sessionId !== null && sessionId !== undefined) rpcArgs.sessionId = sessionId;
  if (typeof query === "string") rpcArgs.query = query;
  let raw;
  try {
    raw = await ctx.host.rpc("getCardMemory", rpcArgs);
  } catch (error) {
    throw wrapHostError(error);
  }
  return isObject(raw) ? raw : {};
}

async function requireSessionCard(ctx, card, sessionId) {
  let info;
  try {
    info = await ctx.host.rpc("getScriptCard", { sessionId });
  } catch (error) {
    throw wrapHostError(error);
  }
  if (!isObject(info) || typeof info.path !== "string" || info.path !== card) {
    throw methodNotAllowed(
      "sessionId is not bound to the requested card (getScriptCard identity check failed); card memory requires a session belonging to " + card,
    );
  }
}

async function handleRead(ctx, rawArgs) {
  const args = asArgs(rawArgs);
  assertNoSecretKeys(args);
  if (!READ_ACTIONS.includes(args.action)) {
    throw methodNotAllowed("unsupported tavern_memory_read action; allowed: " + READ_ACTIONS.join(", "));
  }
  const { scope, card } = parseScope(args, { allowed: ["card"] });
  const sessionId = readSessionId(args);
  const offset = parseOffset(args.offset);
  const limit = parseLimit(args.limit);
  if (args.query !== undefined && args.query !== null && typeof args.query !== "string") {
    throw invalidArgument("query must be a string");
  }
  const query = typeof args.query === "string" ? args.query : undefined;
  await requireSessionCard(ctx, card, sessionId);

  const raw = await readHostMemory(ctx, sessionId, query);
  const memory = normalizeMemory(raw);
  const rev = revisionOf(raw);
  const total = memory.experiences.length;
  const page = memory.experiences.slice(offset, offset + limit);
  const nextOffset = offset + page.length < total ? offset + page.length : null;
  const warnings = [];
  if (!memory.enabled) {
    warnings.push("宿主未找到该卡片会话（enabled:false），请确认 sessionId 有效且宿主已启用改卡记忆");
  }
  if (!rev.tracked) {
    warnings.push("宿主未提供 revision，已用 stateRevision 计算（revisionTracked:false）");
  }
  let out = {
    ok: true,
    action: "get",
    scope,
    card,
    sessionId: sessionId ?? null,
    enabled: memory.enabled,
    revision: rev.revision,
    revisionTracked: rev.tracked,
    preferences: memory.preferences.slice(),
    preferencesTotal: memory.preferences.length,
    preferencesTruncated: false,
    experiences: page,
    total,
    offset,
    limit,
    nextOffset,
    hasMore: nextOffset !== null,
    truncated: false,
    warnings,
  };
  out = redactSecrets(out);
  out = fitReadResponse(out, total, offset);
  return toolResult(redactSecrets(out));
}

function firstDefined(...values) {
  for (const value of values) if (value !== undefined) return value;
  return undefined;
}

function resolveOperation(args, aliases) {
  const change = isObject(args.change) ? args.change : {};
  const nested = typeof args.change === "string" ? args.change : change.action;
  return {
    change,
    raw: firstDefined(args.operation, ...aliases.map((name) => args[name]), nested),
  };
}

function requiredText(value, name, maxLength) {
  if (typeof value !== "string") throw invalidArgument(name + " must be a string");
  const trimmed = value.trim();
  if (trimmed.length === 0) throw invalidArgument(name + " must not be empty");
  if (trimmed.length > maxLength) throw invalidArgument(name + " exceeds " + maxLength + " characters");
  return trimmed;
}

function optionalText(value, name, maxLength) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw invalidArgument(name + " must be a string");
  const trimmed = value.trim();
  if (trimmed.length > maxLength) throw invalidArgument(name + " exceeds " + maxLength + " characters");
  return trimmed;
}

function validatePreferenceChange(args) {
  const { change, raw } = resolveOperation(args, [
    "preferenceAction",
    "subAction",
    "hostAction",
    "changeAction",
    "mode",
    "op",
    "kind",
  ]);
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw methodNotAllowed("set-preference requires an explicit operation: " + PREF_OPERATIONS.join(", "));
  }
  const operation = raw.trim();
  if (!PREF_OPERATIONS.includes(operation)) {
    throw methodNotAllowed("unsupported preference operation; allowed: " + PREF_OPERATIONS.join(", "));
  }
  const pick = (name) => (args[name] !== undefined ? args[name] : change[name]);
  const payload = { action: operation };
  if (operation === "add") {
    payload.content = requiredText(pick("content"), "content", MAX_PREF_TEXT);
  } else if (operation === "replace") {
    payload.content = requiredText(pick("content"), "content", MAX_PREF_TEXT);
    payload.oldText = requiredText(pick("oldText"), "oldText", MAX_PREF_TEXT);
  } else {
    payload.oldText = requiredText(pick("oldText"), "oldText", MAX_PREF_TEXT);
  }
  return payload;
}

function validateExperienceChange(args) {
  const { change, raw } = resolveOperation(args, [
    "experienceAction",
    "subAction",
    "hostAction",
    "changeAction",
    "mode",
    "op",
    "kind",
  ]);
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw methodNotAllowed("record-experience requires an explicit operation: " + EXP_OPERATIONS.join(", "));
  }
  const operation = raw.trim();
  if (!EXP_OPERATIONS.includes(operation)) {
    throw methodNotAllowed("unsupported experience operation; allowed: " + EXP_OPERATIONS.join(", "));
  }
  const pick = (name) => (args[name] !== undefined ? args[name] : change[name]);
  const payload = { action: operation };
  const scopeRaw = firstDefined(args.experienceScope, args.memoryScope, change.experienceScope);
  if (scopeRaw !== undefined && scopeRaw !== null) {
    if (typeof scopeRaw !== "string" || !EXP_SCOPES.includes(scopeRaw)) {
      throw invalidArgument("experienceScope must be one of: " + EXP_SCOPES.join(", "));
    }
    payload.scope = scopeRaw;
  }
  if (operation === "archive") {
    payload.id = requiredText(pick("id"), "id", MAX_ID);
    return payload;
  }
  payload.title = requiredText(pick("title"), "title", MAX_TITLE);
  const idRaw = pick("id");
  if (idRaw !== undefined && idRaw !== null) payload.id = requiredText(idRaw, "id", MAX_ID);
  let status;
  const statusRaw = pick("status");
  if (statusRaw !== undefined && statusRaw !== null) {
    if (typeof statusRaw !== "string" || !EXP_STATUSES.includes(statusRaw.trim())) {
      throw invalidArgument("status must be one of: " + EXP_STATUSES.join(", "));
    }
    status = statusRaw.trim();
  }
  const evidence = optionalText(pick("evidence"), "evidence", MAX_EXP_TEXT);
  if (status !== undefined && status !== "unverified" && !evidence) {
    throw invalidArgument("evidence is required when status is " + status);
  }
  for (const field of ["problem", "attempts", "solution"]) {
    const value = optionalText(pick(field), field, MAX_EXP_TEXT);
    if (value !== undefined) payload[field] = value;
  }
  if (status !== undefined) payload.status = status;
  if (evidence !== undefined) payload.evidence = evidence;
  return payload;
}

function verifyPreference(operation, change, postMemory, problems) {
  const prefs = postMemory.preferences;
  if (operation === "add") {
    if (!prefs.includes(change.content)) problems.push("写后偏好中未找到新增内容");
    return;
  }
  if (operation === "replace") {
    if (!prefs.includes(change.content)) problems.push("写后偏好中未找到替换后的新内容");
    if (change.oldText !== change.content && prefs.includes(change.oldText)) {
      problems.push("写后偏好中仍存在被替换的旧内容");
    }
    return;
  }
  if (prefs.includes(change.oldText)) problems.push("写后偏好中仍存在被移除的内容");
}

function verifyExperience(operation, change, beforeMemory, postMemory, result, problems) {
  if (operation === "save") {
    if (result.saved === false) {
      problems.push("宿主返回 saved:false，保存未成功");
      return;
    }
    const expectedId = typeof change.id === "string" && change.id
      ? change.id
      : (typeof result.document?.id === "string" && result.document.id
        ? result.document.id
        : (typeof result.id === "string" && result.id ? result.id : null));
    const experiences = postMemory.experiences;
    const byId = expectedId ? experiences.find((item) => item.id === expectedId) : null;
    const byTitle = experiences.find((item) => item.title === change.title);
    if (!byId && !byTitle) {
      problems.push("写后重读未找到新保存的体验记录（宿主仅返回前 5 条搜索结果）");
    }
    return;
  }
  const stillPresent = postMemory.experiences.some((item) => item.id === change.id);
  if (stillPresent) {
    problems.push("写后重读仍包含被归档的体验 id");
  }
}

function summarizeMemory(raw) {
  const memory = normalizeMemory(raw);
  return {
    enabled: memory.enabled,
    preferencesCount: memory.preferences.length,
    experiencesCount: memory.experiences.length,
  };
}

function fitWriteReceipt(out) {
  if (byteLen(out) <= RESP_BUDGET) return out;
  out.warnings = out.warnings.map((item) => String(item).slice(0, 256)).slice(0, 20);
  if (byteLen(out) > RESP_BUDGET) out.warnings = out.warnings.slice(0, 5);
  if (byteLen(out) > RESP_BUDGET) {
    out.validation = { operation: out.validation?.operation ?? out.operation, verified: out.verified, truncated: true };
    out.warnings = out.warnings.slice(0, 2);
  }
  return out;
}

async function handleWrite(ctx, rawArgs) {
  const args = asArgs(rawArgs);
  assertNoSecretKeys(args);
  const action = args.action;
  if (!WRITE_ACTIONS.includes(action)) {
    throw methodNotAllowed("unsupported tavern_memory_write action; allowed: " + WRITE_ACTIONS.join(", "));
  }
  const { scope, card } = parseScope(args, { allowed: ["card"] });
  const sessionId = readSessionId(args);
  const change = action === "set-preference"
    ? validatePreferenceChange(args)
    : validateExperienceChange(args);
  const operation = change.action;
  const rpcMethod = action === "set-preference"
    ? "changeCardMemoryPreference"
    : "changeCardMemoryExperience";
  const expectedRevision = args.expectedRevision;
  if (expectedRevision === undefined) {
    throw methodNotAllowed("card memory: expectedRevision is required; pass the revision shown by reads");
  }
  if (operation === "remove" || (action === "record-experience" && operation === "archive")) {
    requireConfirm(
      args,
      "card memory operation=\"" + operation + "\" is destructive/removal and requires explicit confirmation",
    );
  }
  await requireSessionCard(ctx, card, sessionId);

  // Read current state before any snapshot or write.
  const beforeRaw = await readHostMemory(ctx, sessionId, undefined);
  const beforeMemory = normalizeMemory(beforeRaw);
  const beforeRev = revisionOf(beforeRaw);
  assertRevision(beforeRev.revision, expectedRevision, { label: "card memory" });

  const selector = { domain: "memory", target: card, scope: "card" };
  const stamp = ctx.resourceSnapshots.save({
    ...selector,
    revisionBefore: beforeRev.revision,
    payload: beforeRaw,
  });

  const rpcPayload = { sessionId };
  Object.assign(rpcPayload, change);

  let writeResult;
  try {
    writeResult = await ctx.host.rpc(rpcMethod, rpcPayload);
  } catch (error) {
    ctx.resourceSnapshots.remove(selector, stamp);
    throw wrapHostError(error);
  }

  const warnings = [];
  const problems = [];
  if (!beforeRev.tracked) {
    warnings.push("宿主未提供 revision，使用 stateRevision 本地计算（revisionTracked:false），并发修改可能无法检测");
  }
  collectHostWarnings(beforeRaw, "写前宿主警告: ", warnings);
  const result = isObject(writeResult) ? writeResult : {};
  collectHostWarnings(result, "宿主写入警告: ", warnings);
  if (result.duplicate === true) warnings.push("宿主提示偏好已存在，未重复添加（duplicate:true）");

  let postRaw = null;
  let postError = null;
  try {
    postRaw = await readHostMemory(ctx, sessionId, undefined);
  } catch (error) {
    postError = error;
  }
  collectHostWarnings(postRaw, "写后宿主警告: ", warnings);

  const postMemory = postRaw !== null ? normalizeMemory(postRaw) : null;
  const afterRev = postRaw !== null ? revisionOf(postRaw) : null;
  let changed = null;
  let rawEqual = false;
  let verified = false;
  let unverifiable = false;

  if (!postRaw) {
    const message = postError instanceof HostError
      ? postError.message
      : String(postError?.message ?? postError ?? "");
    warnings.push("写后重读失败：" + String(redactSecrets(message)));
  } else {
    rawEqual = isDeepStrictEqual(beforeRaw, postRaw);
    changed = !rawEqual;
    if (action === "set-preference") {
      verifyPreference(operation, change, postMemory, problems);
    } else {
      verifyExperience(operation, change, beforeMemory, postMemory, result, problems);
      if (operation === "archive") {
        if (!beforeMemory.experiences.some((item) => item.id === change.id)) {
          unverifiable = true;
          warnings.push("写前搜索结果中未包含该体验 id（宿主仅返回前 5 条），无法确认归档结果（unverifiable）");
        }
        if (problems.length === 0 && rawEqual) {
          unverifiable = true;
          warnings.push("写后重读状态与写前一致，宿主搜索可能未覆盖被归档记录（unverifiable）");
        }
      }
    }
    verified = problems.length === 0 && !unverifiable;
  }
  for (const problem of problems) warnings.push("写后验证失败：" + problem);

  const revisionTracked = Boolean(beforeRev.tracked && afterRev && afterRev.tracked);
  const revisionAfter = afterRev ? afterRev.revision : null;
  const receipt = {
    ok: true,
    action,
    operation,
    scope,
    card,
    sessionId: sessionId ?? null,
    snapshot: stamp,
    revisionBefore: beforeRev.revision,
    revisionAfter,
    revisionTracked,
    changed,
    verified,
    undoSupported: false,
    summaryBefore: summarizeMemory(beforeRaw),
    summaryAfter: postRaw !== null ? summarizeMemory(postRaw) : null,
    bytesBefore: byteLen(beforeRaw),
    bytesAfter: postRaw !== null ? byteLen(postRaw) : null,
    rawEqual,
    validation: { operation, verified, problems },
    warnings: uniqueWarnings(warnings),
  };
  return toolResult(fitWriteReceipt(redactSecrets(receipt)));
}

export const domain = "memory";

export function tools(ctx) {
  return [
    {
      name: "tavern_memory_read",
      description:
        "读取改卡记忆（宿主只读 RPC getCardMemory）：返回当前卡片会话的偏好列表与经验分页，并附带 revision/revisionTracked。必须显式传 scope=card、合法卡片路径 cards/<name>.json 与必填 sessionId；调用前先用 getScriptCard 校验该 sessionId 确实绑定到所请求的卡片，不匹配返回 METHOD_NOT_ALLOWED。经验按 offset/limit 分页，整体响应受 32KB 预算约束，截断会标记 truncated/warnings；敏感字段名和凭据型文本会脱敏，不写入、不建快照。",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: READ_ACTIONS, description: "get：读取卡片会话的改卡记忆。" },
          scope: { type: "string", enum: ["card"], description: "必填，仅支持 card。" },
          card: { type: "string", description: "必填：合法卡片路径，格式 cards/<name>.json（由宿主资源目录约束）。" },
          sessionId: { type: "string", description: "必填：卡片会话 id；宿主 getCardMemory 按 sessionId 查找会话，并通过 getScriptCard 校验其绑定到 card。" },
          query: { type: "string", description: "可选：经验搜索关键词（宿主限制最多返回 5 条；preferences 不受影响）。" },
          offset: { type: "integer", minimum: 0, description: "经验分页起始偏移，默认 0。" },
          limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT, description: "每页经验条数，默认 20，最大 100。" },
        },
        required: ["action", "scope", "card", "sessionId"],
      },
      async handler(rawArgs) {
        return await handleRead(ctx, rawArgs);
      },
    },
    {
      name: "tavern_memory_write",
      description:
        "写入改卡记忆（宿主 RPC changeCardMemoryPreference / changeCardMemoryExperience）。动作：set-preference 需显式 operation=add/replace/remove 及 content/oldText；record-experience 需显式 operation=save/archive 及 title 等值（archive 需 id）。破坏性操作 set-preference(remove) 与 record-experience(archive) 必须显式传 confirm:true，否则在所有宿主调用前返回 METHOD_NOT_ALLOWED。必须显式传 scope=card、合法 card、绑定该卡片的 sessionId（getScriptCard 校验）与 expectedRevision；写前保存资源快照，写后重读校验并如实返回 verified/warnings；undoSupported 为 false（快照不是自动撤销）。拒绝写入密钥类字段，错误与回执会脱敏。",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: WRITE_ACTIONS,
            description: "set-preference：写入/替换/移除偏好；record-experience：保存或归档经验。",
          },
          scope: { type: "string", enum: ["card"], description: "必填，仅支持 card。" },
          card: { type: "string", description: "必填：合法卡片路径，格式 cards/<name>.json。" },
          sessionId: { type: "string", description: "必填：卡片会话 id；宿主 RPC 按 sessionId 定位会话，并通过 getScriptCard 校验其绑定到 card。" },
          confirm: { type: "boolean", description: "破坏性操作 set-preference(operation=remove) 与 record-experience(operation=archive) 必填且必须为 true；其他操作不需要。" },
          expectedRevision: {
            type: ["string", "number"],
            description: "必填：来自 tavern_memory_read 的 revision（宿主字段或 stateRevision）；缺失或过期在写入前拒绝，冲突返回 REVISION_CONFLICT。",
          },
          operation: {
            type: "string",
            enum: ["add", "replace", "remove", "save", "archive"],
            description: "必填：set-preference 用 add/replace/remove；record-experience 用 save/archive。也兼容 preferenceAction/experienceAction 等同义字段。",
          },
          content: { type: "string", description: "add/replace 必需：偏好内容（1..1000 字符）。" },
          oldText: { type: "string", description: "replace/remove 必需：要替换或移除的旧偏好原文（1..1000 字符）。" },
          id: { type: "string", description: "archive 必需：要归档的经验 id；save 可选：指定/更新经验 id。" },
          title: { type: "string", description: "save 必需：经验标题（1..160 字符）。" },
          problem: { type: "string", description: "save 可选：问题描述（最多 2000 字符）。" },
          attempts: { type: "string", description: "save 可选：尝试记录（最多 2000 字符）。" },
          solution: { type: "string", description: "save 可选：解决方案（最多 2000 字符）。" },
          status: {
            type: "string",
            enum: EXP_STATUSES,
            description: "save 可选：验证状态，默认 unverified；非 unverified 必须提供 evidence。",
          },
          evidence: { type: "string", description: "save 可选：验证依据（最多 2000 字符），非 unverified 状态必填。" },
          experienceScope: {
            type: "string",
            enum: EXP_SCOPES,
            description: "record-experience 可选：经验存储范围 card（默认）或 shared，原样作为宿主 scope 参数。",
          },
        },
        required: ["action", "scope", "card", "sessionId", "expectedRevision", "operation"],
      },
      async handler(rawArgs) {
        return await handleWrite(ctx, rawArgs);
      },
    },
  ];
}
