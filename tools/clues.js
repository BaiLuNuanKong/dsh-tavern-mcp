// Task 15: clue collection (线索收集) read/write tools.
// Scoped to session or card, backed only by host persistent-state RPCs.
// Never triggers a gameplay turn and never writes Tavern files directly.
import { HostError } from "../lib/host.js";
import { toolResult } from "../lib/budget.js";
import {
  assertRevision,
  invalidArgument,
  isSecretKey,
  parseScope,
  redactSecrets,
  requireConfirm,
} from "../lib/guards.js";

export const domain = "clues";

const RESP_BUDGET = 30720;
const READ_ACTIONS = ["list", "get"];
const WRITE_ACTIONS = ["add", "update", "delete"];
const READ_METHODS = ["listClues", "getClue"];
const WRITE_METHODS = ["addClue", "updateClue", "deleteClue"];
const CAP_READ = "clue.read";
const CAP_WRITE = "clue.write";
const MAX_LIMIT = 100;

const methodNotAllowed = (message) => new HostError(message, { errorCode: "METHOD_NOT_ALLOWED" });
const byteLength = (value) => Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");

function asArgs(raw) {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

function hostSupports(ctx, token, methods) {
  const host = ctx?.host;
  if (!host) return false;
  try {
    if (typeof host.supports === "function" && host.supports(token)) return true;
  } catch {
    // ignore probe errors
  }
  const sources = [host.capabilities, host.rpcCapabilities, ctx?.capabilities, host.methods, host.rpcMethods, host.rpc];
  for (const src of sources) {
    if (!src || typeof src === "function") continue;
    if (src instanceof Set) {
      if (src.has(token) || methods.some((m) => src.has(m))) return true;
    } else if (Array.isArray(src)) {
      if (src.includes(token) || methods.some((m) => src.includes(m))) return true;
    } else if (typeof src === "string") {
      if (src === token || methods.some((m) => src.includes(m))) return true;
    } else if (typeof src === "object") {
      if (src[token] === true || methods.some((m) => src[m] === true)) return true;
    }
  }
  return false;
}

function assertNoSecretKeys(value, path = "") {
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoSecretKeys(v, path + "[" + i + "]"));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, v] of Object.entries(value)) {
    if (isSecretKey(key)) throw methodNotAllowed("secret-like field rejected: " + (path ? path + "." : "") + key);
    assertNoSecretKeys(v, (path ? path + "." : "") + key);
  }
}

function safeMessage(error) {
  return redactSecrets(String(error?.message ?? error));
}

function mapHostError(error, prefix) {
  const message = safeMessage(error);
  const code = error instanceof HostError && error.errorCode
    ? error.errorCode
    : /revision|stale|conflict|冲突|版本/i.test(message)
      ? "REVISION_CONFLICT"
      : "HOST_ERROR";
  return new HostError(prefix + ": " + message, { errorCode: code });
}

function scopeFields(scopeInfo) {
  if (scopeInfo.scope === "session") return { scope: "session", sessionId: scopeInfo.sessionId };
  const card = scopeInfo.card ?? scopeInfo.path;
  return { scope: "card", path: card, card };
}

function scopeLabel(scopeInfo) {
  return scopeInfo.scope === "session" ? "session:" + scopeInfo.sessionId : "card:" + (scopeInfo.card ?? scopeInfo.path);
}

async function rpc(ctx, method, args, allowed) {
  if (!allowed.includes(method)) throw methodNotAllowed("RPC not whitelisted for clues: " + method);
  try {
    const res = await ctx.host.rpc(method, args);
    return res && typeof res === "object" && !Array.isArray(res) ? res : {};
  } catch (e) {
    throw mapHostError(e, "clues host RPC " + method + " failed");
  }
}

function redactDeep(value) {
  try {
    return redactSecrets(value);
  } catch {
    return "[redacted]";
  }
}

function parsePaging(args) {
  const offset = args.offset === undefined ? 0 : args.offset;
  const limit = args.limit === undefined ? 20 : args.limit;
  if (!Number.isInteger(offset) || offset < 0) throw invalidArgument("offset must be a non-negative integer");
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw invalidArgument("limit must be an integer between 1 and " + MAX_LIMIT);
  return { offset, limit };
}

async function handleRead(ctx, rawArgs) {
  const args = asArgs(rawArgs);
  if (!READ_ACTIONS.includes(args.action)) {
    throw methodNotAllowed("unsupported tavern_clue_read action; allowed: " + READ_ACTIONS.join(", "));
  }
  const scopeInfo = parseScope(args, { allowed: ["session", "card"] });
  if (args.action === "get") {
    if (typeof args.clueId !== "string" || args.clueId.trim().length === 0) {
      throw methodNotAllowed("clueId is required for get");
    }
  }
  if (!hostSupports(ctx, CAP_READ, READ_METHODS)) {
    throw methodNotAllowed("宿主未提供线索收集只读 RPC（需要 clue.read）；当前宿主不支持该功能");
  }
  const selector = scopeFields(scopeInfo);
  const target = scopeLabel(scopeInfo);

  if (args.action === "list") {
    const { offset, limit } = parsePaging(args);
    const raw = await rpc(ctx, "listClues", selector, READ_METHODS);
    const all = Array.isArray(raw.clues) ? raw.clues : Array.isArray(raw.items) ? raw.items : [];
    const revision = raw.revision ?? null;
    const total = Number.isInteger(raw.total) ? raw.total : all.length;
    let page = all.slice(offset, offset + limit).map((c) => redactDeep(c));
    let nextOffset = offset + page.length < total ? offset + page.length : null;
    const make = () => ({
      ok: true,
      scope: scopeInfo.scope,
      ...(scopeInfo.scope === "session" ? { sessionId: scopeInfo.sessionId } : { card: scopeInfo.card ?? scopeInfo.path }),
      target,
      revision,
      revisionTracked: revision !== null,
      total,
      offset,
      limit,
      clues: page,
      nextOffset,
      truncated: nextOffset !== null,
      warnings: revision === null ? ["宿主未返回 revision，revisionTracked=false"] : [],
    });
    let receipt = make();
    while (byteLength(receipt) > RESP_BUDGET && page.length > 1) {
      page = page.slice(0, Math.max(1, Math.floor(page.length / 2)));
      nextOffset = offset + page.length < total ? offset + page.length : null;
      receipt = make();
    }
    if (byteLength(receipt) > RESP_BUDGET) throw invalidArgument("response exceeds budget");
    return toolResult(receipt);
  }

  // get
  const raw = await rpc(ctx, "getClue", { ...selector, clueId: args.clueId }, READ_METHODS);
  if (!raw.clue || typeof raw.clue !== "object") throw new HostError("clue not found: " + args.clueId, { errorCode: "HOST_ERROR" });
  const revision = raw.revision ?? null;
  const clue = redactDeep(raw.clue);
  const receipt = {
    ok: true,
    scope: scopeInfo.scope,
    ...(scopeInfo.scope === "session" ? { sessionId: scopeInfo.sessionId } : { card: scopeInfo.card ?? scopeInfo.path }),
    target,
    clueId: args.clueId,
    clue,
    revision,
    revisionTracked: revision !== null,
    warnings: revision === null ? ["宿主未返回 revision，revisionTracked=false"] : [],
  };
  if (byteLength(receipt) > RESP_BUDGET) throw invalidArgument("clue payload exceeds 30720 byte response budget");
  return toolResult(receipt);
}

function requireExpectedRevision(args) {
  if (!Object.hasOwn(args, "expectedRevision") || args.expectedRevision === undefined || args.expectedRevision === null) {
    throw methodNotAllowed("expectedRevision is required for clue writes");
  }
  const expected = args.expectedRevision;
  if (!(typeof expected === "string" && expected.length > 0) && !(typeof expected === "number" && Number.isFinite(expected))) {
    throw invalidArgument("expectedRevision must be a non-empty string or finite number");
  }
  return expected;
}

const TRIGGER_KEY_RE = /^(triggerTurn|playTurn|advanceTurn|generate|gameplayAction)$/i;

function assertNoTriggerKeys(value, path = "clue", seen = new WeakSet()) {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoTriggerKeys(item, path + "[" + index + "]", seen));
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    const childPath = path + "." + key;
    if (TRIGGER_KEY_RE.test(key)) {
      throw methodNotAllowed("clue write must not trigger gameplay turns: " + childPath);
    }
    assertNoTriggerKeys(child, childPath, seen);
  }
}

function clueRows(res) {
  if (Array.isArray(res?.clues)) return res.clues;
  if (Array.isArray(res?.items)) return res.items;
  return [];
}

function stableSemanticValue(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => stableSemanticValue(item, seen));
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = stableSemanticValue(value[key], seen);
  return out;
}

function semanticEqual(expected, actual) {
  try {
    return JSON.stringify(stableSemanticValue(expected)) === JSON.stringify(stableSemanticValue(actual));
  } catch {
    return false;
  }
}

function matchesExpectedClue(expected, actual, label, warnings) {
  if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
  let ok = true;
  for (const [key, expectedValue] of Object.entries(expected)) {
    if (expectedValue === undefined) continue;
    if (actual[key] === undefined) {
      warnings.push("写后校验缺少字段 " + label + "." + key + "，无法确认写入结果");
      ok = false;
      continue;
    }
    if (!semanticEqual(expectedValue, actual[key])) ok = false;
  }
  return ok;
}

async function readFullClueAfter(ctx, selector, clueId, warnings) {
  try {
    const res = await rpc(ctx, "getClue", { ...selector, clueId }, READ_METHODS);
    const candidate = res.clue && typeof res.clue === "object" && !Array.isArray(res.clue)
      ? res.clue
      : clueRows(res).find((c) => c && typeof c === "object" && !Array.isArray(c) && String(c.id) === clueId) ?? null;
    if (!candidate) {
      warnings.push("写后校验未取回完整线索 " + clueId + "，仅能按列表摘要核对");
      return null;
    }
    if (candidate.id !== undefined && String(candidate.id) !== clueId) {
      warnings.push("写后校验取回的线索 id 不匹配（期望 " + clueId + "，实际 " + String(candidate.id) + "）");
      return null;
    }
    return candidate;
  } catch (e) {
    warnings.push("写后校验读取完整线索失败：" + safeMessage(e) + "；仅能按列表摘要核对");
    return null;
  }
}

function validateCluePayload(clue, { requireId = false } = {}) {
  if (!clue || typeof clue !== "object" || Array.isArray(clue)) throw invalidArgument("clue payload must be an object");
  if (requireId) {
    if (typeof clue.id !== "string" || clue.id.trim().length === 0) throw invalidArgument("clue.id must be a non-empty string for add");
  }
  if (Object.keys(clue).length === 0) throw invalidArgument("clue payload must not be empty");
  if (clue.title !== undefined && (typeof clue.title !== "string" || clue.title.trim().length === 0)) {
    throw invalidArgument("clue.title must be a non-empty string when provided");
  }
  // Lightweight clue state only: reject nested turn/gameplay trigger fields.
  assertNoTriggerKeys(clue);
  return clue;
}

async function handleWrite(ctx, rawArgs) {
  const args = asArgs(rawArgs);
  if (!WRITE_ACTIONS.includes(args.action)) {
    throw methodNotAllowed("unsupported tavern_clue_write action; allowed: " + WRITE_ACTIONS.join(", "));
  }
  assertNoSecretKeys(args);
  const scopeInfo = parseScope(args, { allowed: ["session", "card"] });
  const expected = requireExpectedRevision(args);
  if (args.action === "delete") {
    requireConfirm(args, "delete clue");
    if (typeof args.clueId !== "string" || args.clueId.trim().length === 0) {
      throw invalidArgument("clueId is required for delete");
    }
  } else if (args.action === "update") {
    if (typeof args.clueId !== "string" || args.clueId.trim().length === 0) {
      throw invalidArgument("clueId is required for update");
    }
    validateCluePayload(args.clue, { requireId: false });
  } else {
    validateCluePayload(args.clue, { requireId: true });
  }
  if (!hostSupports(ctx, CAP_WRITE, WRITE_METHODS)) {
    throw methodNotAllowed("宿主未提供线索收集持久化写入 RPC（需要 clue.write）；当前宿主不支持该功能");
  }
  const selector = scopeFields(scopeInfo);
  const target = scopeLabel(scopeInfo);

  // Read-only load for revision check and snapshot.
  const beforeRes = await rpc(ctx, "listClues", selector, READ_METHODS);
  const beforeClues = clueRows(beforeRes);
  const revisionBefore = beforeRes.revision ?? null;
  assertRevision(revisionBefore, expected, { allowCreate: false, label: "clues:" + target });

  const clueId = args.action === "add" ? String(args.clue.id).trim() : String(args.clueId).trim();
  if (args.action === "add" && beforeClues.some((c) => c && String(c.id) === clueId)) {
    throw new HostError(
      "clue already exists: " + clueId + " (expectedRevision=" + String(expected) + ", actualRevision=" + String(revisionBefore) + ")",
      { errorCode: "REVISION_CONFLICT" },
    );
  }
  const snapshotSelector = { domain: "clues", target, scope: target };
  let stamp;
  try {
    stamp = ctx.resourceSnapshots.save({
      ...snapshotSelector,
      payload: {
        target,
        action: args.action,
        clueId,
        clue: args.clue ?? null,
        revisionBefore,
        clues: beforeClues.slice(0, 200),
      },
      revisionBefore,
    });
  } catch (e) {
    if (e instanceof HostError) throw e;
    throw new HostError("failed to save clues snapshot: " + safeMessage(e), { errorCode: "SNAPSHOT_FAILED" });
  }
  const discardSnapshot = () => {
    try {
      ctx.resourceSnapshots.remove(snapshotSelector, stamp);
    } catch {
      // best effort
    }
  };

  let rpcName;
  let rpcArgs;
  if (args.action === "add") {
    rpcName = "addClue";
    rpcArgs = { ...selector, clue: args.clue, expectedRevision: expected };
  } else if (args.action === "update") {
    rpcName = "updateClue";
    rpcArgs = { ...selector, clueId, clue: args.clue, expectedRevision: expected };
  } else {
    rpcName = "deleteClue";
    rpcArgs = { ...selector, clueId, expectedRevision: expected, confirm: true };
  }
  let writeRes;
  try {
    if (!WRITE_METHODS.includes(rpcName)) throw methodNotAllowed("RPC not whitelisted for clue write: " + rpcName);
    writeRes = await ctx.host.rpc(rpcName, rpcArgs);
  } catch (e) {
    discardSnapshot();
    throw mapHostError(e, "clues write RPC " + rpcName + " failed");
  }
  if (!writeRes || typeof writeRes !== "object") writeRes = {};

  const warnings = [];
  if (typeof writeRes.warning === "string" && writeRes.warning) warnings.push("宿主提示：" + safeMessage(writeRes.warning));
  let afterRes = null;
  try {
    afterRes = await rpc(ctx, "listClues", selector, READ_METHODS);
  } catch (e) {
    warnings.push("写后重读失败：" + safeMessage(e));
  }
  const afterClues = clueRows(afterRes);
  const revisionAfter = afterRes?.revision ?? writeRes.revision ?? null;
  if (revisionAfter === null) warnings.push("宿主未返回写后 revision，revisionTracked=false");
  const resolvedId = String(args.action === "add" ? writeRes.clueId ?? writeRes.id ?? clueId : clueId);
  const summaryAfterRow = afterClues.find((c) => String(c.id) === resolvedId) ?? null;
  let fullAfter = null;
  let afterClue = null;
  let verified = false;
  let changed = false;
  if (afterRes) {
    if (args.action === "delete") {
      verified = !summaryAfterRow;
    } else {
      fullAfter = await readFullClueAfter(ctx, selector, resolvedId, warnings);
      afterClue = summaryAfterRow || fullAfter ? { ...(summaryAfterRow ?? {}), ...(fullAfter ?? {}) } : null;
      if (afterClue) {
        const expectedFields = args.action === "add" ? { ...args.clue, id: resolvedId } : args.clue;
        verified = matchesExpectedClue(expectedFields, afterClue, "clue", warnings);
      }
    }
    changed = verified;
  }
  if (!verified) {
    warnings.push("写后校验未通过或状态与预期不一致；已保留快照 " + String(stamp ?? "") + " 供人工核查");
  }

  const receipt = {
    ok: true,
    scope: scopeInfo.scope,
    ...(scopeInfo.scope === "session" ? { sessionId: scopeInfo.sessionId } : { card: scopeInfo.card ?? scopeInfo.path }),
    target,
    action: args.action,
    clueId: resolvedId,
    snapshot: stamp,
    revisionBefore,
    revisionAfter,
    revisionTracked: revisionAfter !== null,
    changed,
    verified,
    undoSupported: false,
    summaryBefore: { target, revision: revisionBefore, clueCount: beforeClues.length, clue: beforeClues.find((c) => String(c.id) === clueId) ?? null },
    summaryAfter: { target, revision: revisionAfter, clueCount: afterClues.length, clue: afterClue ?? null },
    warnings,
  };
  if (byteLength(receipt) > RESP_BUDGET) {
    receipt.summaryBefore.clue = null;
    receipt.summaryAfter.clue = null;
  }
  if (byteLength(receipt) > RESP_BUDGET) throw invalidArgument("response exceeds budget");
  return toolResult(receipt);
}

export function tools(ctx) {
  const list = [];
  if (hostSupports(ctx, CAP_READ, READ_METHODS)) {
    list.push({
      name: "tavern_clue_read",
      description:
        "只读查看线索收集（宿主 RPC，仅在宿主声明 clue.read 能力时注册）：list 分页列出指定作用的线索；get 读取单条线索详情。必须显式传 scope（session 或 card；session 需 sessionId，card 需 cards/<name>.json 路径）。响应受 30720 字节预算约束并自动脱敏；不触发剧情回合。",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: READ_ACTIONS, description: "list/get。" },
          scope: { type: "string", enum: ["session", "card"], description: "必填，session 或 card。" },
          sessionId: { type: "string", description: "scope=session 时必填的会话 id。" },
          card: { type: "string", description: "scope=card 时必填，格式 cards/<name>.json。" },
          clueId: { type: "string", description: "get 必填的线索 id。" },
          offset: { type: "integer", minimum: 0, description: "list 分页偏移，默认 0。" },
          limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT, description: "list 每页条数，默认 20，最多 100。" },
        },
        required: ["action", "scope"],
      },
      async handler(rawArgs) {
        return handleRead(ctx, rawArgs);
      },
    });
  }
  if (hostSupports(ctx, CAP_WRITE, WRITE_METHODS)) {
    list.push({
      name: "tavern_clue_write",
      description:
        "管理线索收集（宿主 RPC，仅在宿主声明 clue.write 持久化能力时注册）：add 新增线索、update 更新线索、delete 删除线索（必须 confirm:true）。必须显式传 scope（session/card）与 expectedRevision；写前保存快照，写后重读校验，失败保留快照并告警；不触发剧情回合或模型生成。",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: WRITE_ACTIONS, description: "add/update/delete。" },
          scope: { type: "string", enum: ["session", "card"], description: "必填，session 或 card。" },
          sessionId: { type: "string", description: "scope=session 时必填的会话 id。" },
          card: { type: "string", description: "scope=card 时必填，格式 cards/<name>.json。" },
          clueId: { type: "string", description: "update/delete 必填的线索 id。" },
          clue: { type: "object", description: "add/update 必填的线索字段对象（如 id/title/content/type）。" },
          expectedRevision: { type: ["string", "number"], description: "必填的当前 revision。" },
          confirm: { type: "boolean", description: "delete 必须传 true。" },
        },
        required: ["action", "scope", "expectedRevision"],
      },
      async handler(rawArgs) {
        return handleWrite(ctx, rawArgs);
      },
    });
  }
  return list;
}
