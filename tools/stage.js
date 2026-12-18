import { isDeepStrictEqual } from "node:util";
import { HostError } from "../lib/host.js";
import { toolResult } from "../lib/budget.js";
import { parseScope, requireConfirm, assertRevision, stateRevision } from "../lib/guards.js";
import {
  STAGE_SCOPES,
  STAGE_READ_ACTIONS,
  STAGE_WRITE_ACTIONS,
  STAGE_READ_SPECS,
  STAGE_WRITE_SPECS,
  redactAdapter,
  assertNoSecretFields,
  fitResponse,
  byteLength,
  isPlainObject,
  invalidArgument,
  validateStagePatch,
  snapshotScopeKey,
} from "../lib/plugin-adapters.js";

export const domain = "stage";

const UNDO_WARNING = "写前快照仅用于审计与人工恢复参考，不会自动撤销本次修改；宿主舞台设置没有自动撤销接口（undoSupported:false）。";
const REVISION_BEST_EFFORT_WARNING = "当前舞台状态没有宿主原生 revision，本次使用 MCP 基于稳定 JSON 计算的 best-effort 乐观锁。";
const methodNotAllowed = (message) => new HostError(message, { errorCode: "METHOD_NOT_ALLOWED" });

const READ_COMMON_KEYS = ["action", "scope", "sessionId"];
const READ_ACTION_KEYS = {
  state: new Set(READ_COMMON_KEYS),
  settings: new Set(READ_COMMON_KEYS),
  engine: new Set(READ_COMMON_KEYS),
  history: new Set(READ_COMMON_KEYS),
  assets: new Set([...READ_COMMON_KEYS, "cursor", "limit", "source", "order"]),
};
const WRITE_KEYS = new Set([...READ_COMMON_KEYS, "confirm", "expectedRevision", "patch"]);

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
    throw methodNotAllowed("expectedRevision is required; read the current stage state first and pass its revision");
  }
  if (typeof args.expectedRevision !== "string" || args.expectedRevision.trim().length === 0) {
    throw invalidArgument("expectedRevision must be a non-empty revision string returned by read");
  }
  return args.expectedRevision;
}

function payloadOf(raw) {
  if (raw && typeof raw === "object" && Object.prototype.hasOwnProperty.call(raw, "values")) return raw.values;
  return raw ?? null;
}

function revisionOf(raw, redactedPayload) {
  if (raw && typeof raw === "object" && typeof raw.revision === "string" && raw.revision.length > 0) {
    return { revision: raw.revision, revisionTracked: true };
  }
  return { revision: stateRevision(redactedPayload), revisionTracked: false };
}

function patchLeaves(patch, prefix = [], out = []) {
  for (const [key, value] of Object.entries(patch)) {
    const next = [...prefix, key];
    if (isPlainObject(value) && Object.keys(value).length > 0) patchLeaves(value, next, out);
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
function verifyPatch(redactedAfter, redactedPatch) {
  for (const [path, expected] of patchLeaves(redactedPatch)) {
    const got = pathValue(redactedAfter, path);
    if (!got.found || !isDeepStrictEqual(got.value, expected)) return false;
  }
  return true;
}

function summarize(data) {
  if (isPlainObject(data)) return { kind: "object", keys: Object.keys(data).sort(), bytes: byteLength(data) };
  if (Array.isArray(data)) return { kind: "array", length: data.length, bytes: byteLength(data) };
  return { kind: data === null ? "null" : typeof data, bytes: byteLength(data) };
}

async function stageRead(args, ctx) {
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const action = requireAction(a.action, STAGE_READ_ACTIONS, "tavern_stage_read");
  const scopeInfo = parseScope(a, { allowed: STAGE_SCOPES });
  const spec = STAGE_READ_SPECS[action];
  if (!spec.scopes.includes(scopeInfo.scope)) {
    throw methodNotAllowed("scope=" + scopeInfo.scope + " is not supported for stage action " + action + " (allowed: " + spec.scopes.join(", ") + ")");
  }
  rejectUnknownKeys(a, READ_ACTION_KEYS[action]);
  const hostArgs = spec.buildArgs(a, scopeInfo);
  const raw = await ctx.host.rpc(spec.rpc, hostArgs);
  const data = redactAdapter(raw);
  let revisionTracked = spec.tracked === true;
  let revision;
  if (revisionTracked && raw && typeof raw === "object" && typeof raw.revision === "string" && raw.revision.length > 0) {
    revision = raw.revision;
  } else {
    revision = stateRevision(data);
    revisionTracked = false;
  }
  const out = {
    ok: true,
    action,
    scope: scopeInfo.scope,
    ...(scopeInfo.sessionId ? { sessionId: scopeInfo.sessionId } : {}),
    revision,
    revisionTracked,
    data,
  };
  return toolResult(fitResponse(out));
}

async function stageWrite(args, ctx) {
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const action = requireAction(a.action, STAGE_WRITE_ACTIONS, "tavern_stage_write");
  const scopeInfo = parseScope(a, { allowed: STAGE_SCOPES });
  const spec = STAGE_WRITE_SPECS[action];
  if (!spec || !spec.scopes.includes(scopeInfo.scope)) {
    throw methodNotAllowed("scope=" + scopeInfo.scope + " is not supported for stage action " + action);
  }
  rejectUnknownKeys(a, WRITE_KEYS);
  // Underlying auto-cast and asset-engine settings are global native settings, so every
  // stage config write requires confirm:true even when scope=session only labels context.
  // scope=session never isolates these settings; snapshot metadata also uses global storage.
  requireConfirm(a, "舞台全局配置写入（update-settings / update-engine-config，底层为全局设置，即使 scope=session 也必须 confirm:true）");
  const expectedRevision = requireExpectedRevision(a);
  const patch = a.patch;
  if (!isPlainObject(patch)) throw invalidArgument("patch must be a non-empty JSON object");
  assertNoSecretFields(patch, "patch");
  validateStagePatch(action, patch);
  const cleanPatch = structuredClone(patch);

  // Read current state first so we can check revision and snapshot the real before-state.
  const rawBefore = await ctx.host.rpc(spec.readRpc, {});
  const beforePayload = redactAdapter(payloadOf(rawBefore));
  const before = revisionOf(rawBefore, beforePayload);
  assertRevision(before.revision, expectedRevision, { label: action });

  const selector = { domain: "stage", target: spec.target, scope: snapshotScopeKey(scopeInfo) };
  const stamp = ctx.resourceSnapshots.save({
    ...selector,
    revisionBefore: before.revision,
    payload: {
      action,
      scope: scopeInfo.scope,
      ...(scopeInfo.sessionId ? { sessionId: scopeInfo.sessionId } : {}),
      data: beforePayload,
      values: beforePayload,
    },
  });

  try {
    await ctx.host.rpc(spec.writeRpc, { patch: cleanPatch, expectedRevision });
  } catch (error) {
    try { ctx.resourceSnapshots.remove(selector, stamp); } catch { /* snapshot removal is best effort */ }
    throw error;
  }

  const warnings = [UNDO_WARNING];
  if (!before.revisionTracked) warnings.push(REVISION_BEST_EFFORT_WARNING);
  let rawAfter = null;
  let readBackError = null;
  try {
    rawAfter = await ctx.host.rpc(spec.readRpc, {});
  } catch (error) {
    readBackError = error;
  }
  if (rawAfter === null) {
    const reason = readBackError && readBackError.message ? String(readBackError.message).slice(0, 160) : "unknown";
    warnings.push("写后重读失败（" + reason + "），无法验证修改是否生效；写前快照已保留，请人工检查宿主状态。");
    return toolResult(fitResponse({
      ok: true,
      action,
      scope: scopeInfo.scope,
      ...(scopeInfo.sessionId ? { sessionId: scopeInfo.sessionId } : {}),
      snapshot: stamp,
      revisionBefore: before.revision,
      revisionAfter: null,
      revisionTracked: before.revisionTracked,
      changed: null,
      verified: false,
      undoSupported: false,
      summaryBefore: summarize(beforePayload),
      summaryAfter: null,
      bytesBefore: byteLength(beforePayload),
      bytesAfter: null,
      rawEqual: null,
      warnings,
    }));
  }

  const afterPayload = redactAdapter(payloadOf(rawAfter));
  const after = revisionOf(rawAfter, afterPayload);
  const redactedPatch = redactAdapter(cleanPatch);
  const verified = verifyPatch(afterPayload, redactedPatch);
  const rawEqual = isDeepStrictEqual(beforePayload, afterPayload);
  const changed = !rawEqual || before.revision !== after.revision;
  if (!verified) warnings.push("写后重读结果与提交的 patch 不一致，宿主可能未应用修改或归一化了字段；写前快照已保留，请人工检查。");
  return toolResult(fitResponse({
    ok: true,
    action,
    scope: scopeInfo.scope,
    ...(scopeInfo.sessionId ? { sessionId: scopeInfo.sessionId } : {}),
    snapshot: stamp,
    revisionBefore: before.revision,
    revisionAfter: after.revision,
    revisionTracked: before.revisionTracked && after.revisionTracked,
    changed,
    verified,
    undoSupported: false,
    summaryBefore: summarize(beforePayload),
    summaryAfter: summarize(afterPayload),
    bytesBefore: byteLength(beforePayload),
    bytesAfter: byteLength(afterPayload),
    rawEqual,
    warnings,
  }));
}

export const tools = (ctx) => [
  {
    name: "tavern_stage_read",
    description: "只读查询舞台状态、自动选角/演出设置、CG 素材列表、舞台引擎配置与历史回合记录。必须显式指定 scope（global 或 session；history 仅支持 session）。密钥类字段（apiKey/token/secret 等）会脱敏为 {set:boolean}，不返回明文；大响应会按 30720 字节预算裁剪并标记 truncated。不生成素材、不触发演出或回合推进。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...STAGE_READ_ACTIONS], description: "state=运行状态；settings=自动选角设置；assets=CG 素材只读列表；engine=引擎配置；history=历史回合（仅 session）" },
        scope: { type: "string", enum: [...STAGE_SCOPES], description: "显式作用域：global 或 session" },
        sessionId: { type: "string", description: "scope=session 时必填" },
        cursor: { type: "string", description: "assets 分页游标（可选）" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "assets 每页数量（可选）" },
        source: { type: "string", description: "assets 来源过滤（可选）" },
        order: { type: "string", description: "assets 排序（可选）" },
      },
      required: ["action", "scope"],
    },
    async handler(args) { return await stageRead(args, ctx); },
  },
  {
    name: "tavern_stage_write",
    description: "修改舞台已有非密钥配置：update-settings 改自动选角全局设置（enabled/level/sprites/voices/music），update-engine-config 改舞台引擎非密钥配置（stageToggles/dialogue/dialogueTheme/dialogueThemes/directorModel/dimensions/actionCaps/judge 等）。底层均为宿主的全局设置，scope=session 只标注会话上下文、不隔离数据，因此必须显式 scope（global 或 session）、expectedRevision 与 confirm:true；只接受 schema 声明的 patch 字段。不写入任何密钥字段，不启停生成、不上传素材、不触发回合。写前保存快照，写后重读校验；快照不会自动撤销（undoSupported:false）。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...STAGE_WRITE_ACTIONS], description: "update-settings 或 update-engine-config" },
        scope: { type: "string", enum: [...STAGE_SCOPES], description: "显式作用域：global 或 session（底层设置均为全局，session 不隔离数据）" },
        sessionId: { type: "string", description: "scope=session 时必填" },
        expectedRevision: { type: "string", description: "必填：读取结果返回的 revision" },
        patch: { type: "object", description: "非密钥配置补丁对象" },
        confirm: { type: "boolean", description: "必须为 true：舞台配置为全局设置，写入前需显式确认" },
      },
      required: ["action", "scope", "expectedRevision", "patch", "confirm"],
    },
    async handler(args) { return await stageWrite(args, ctx); },
  },
];
