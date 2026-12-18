// Task 15: side-chat (侧边对话) read/write tools.
// Reads go only through documented host RPCs; writes require the host to
// advertise sidechat.write. Never sends messages or triggers model generation.
// Never writes Tavern files directly.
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

export const domain = "sidechat";

const RESP_BUDGET = 30720;
const READ_ACTIONS = ["list", "get", "search"];
const WRITE_ACTIONS = ["create-thread", "rename-thread", "delete-thread"];
const READ_METHODS = ["listSidechatThreads", "getSidechatThread", "searchSidechat"];
const WRITE_METHODS = ["createSidechatThread", "renameSidechatThread", "deleteSidechatThread"];
const CAP_READ = "sidechat.read";
const CAP_WRITE = "sidechat.write";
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
  const code = error instanceof HostError && error.errorCode ? error.errorCode : /revision|stale|conflict|冲突|版本/i.test(message) ? "REVISION_CONFLICT" : "HOST_ERROR";
  return new HostError(prefix + ": " + message, { errorCode: code });
}

function parsePaging(args, { defaultLimit = 20, maxLimit = MAX_LIMIT } = {}) {
  const offset = args.offset === undefined ? 0 : args.offset;
  const limit = args.limit === undefined ? defaultLimit : args.limit;
  if (!Number.isInteger(offset) || offset < 0) throw invalidArgument("offset must be a non-negative integer");
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) throw invalidArgument("limit must be an integer between 1 and " + maxLimit);
  return { offset, limit };
}

async function rpc(ctx, method, args, allowed) {
  if (!allowed.includes(method)) throw methodNotAllowed("RPC not whitelisted for sidechat: " + method);
  try {
    const res = await ctx.host.rpc(method, args);
    return res && typeof res === "object" && !Array.isArray(res) ? res : {};
  } catch (e) {
    throw mapHostError(e, "sidechat host RPC " + method + " failed");
  }
}

function redactDeep(value) {
  try {
    return redactSecrets(value);
  } catch {
    return "[redacted]";
  }
}

async function handleRead(ctx, rawArgs) {
  const args = asArgs(rawArgs);
  if (!READ_ACTIONS.includes(args.action)) {
    throw methodNotAllowed("unsupported tavern_sidechat_read action; allowed: " + READ_ACTIONS.join(", "));
  }
  const { sessionId } = parseScope(args, { allowed: ["session"] });
  if (args.action === "search") {
    if (typeof args.query !== "string" || args.query.trim().length === 0) {
      throw invalidArgument("query is required and must be a non-empty string for search");
    }
  }
  if (args.action === "get") {
    if (typeof args.threadId !== "string" || args.threadId.trim().length === 0) {
      throw invalidArgument("threadId is required for get");
    }
  }
  if (!hostSupports(ctx, CAP_READ, READ_METHODS)) {
    throw methodNotAllowed("宿主未提供侧边对话只读 RPC（需要 sidechat.read）；当前宿主不支持该功能");
  }

  if (args.action === "list") {
    const { offset, limit } = parsePaging(args);
    const raw = await rpc(ctx, "listSidechatThreads", { sessionId }, READ_METHODS);
    const all = Array.isArray(raw.threads) ? raw.threads : Array.isArray(raw.items) ? raw.items : [];
    const revision = raw.revision ?? null;
    const total = Number.isInteger(raw.total) ? raw.total : all.length;
    let page = all.slice(offset, offset + limit).map((t) => redactDeep(t));
    let nextOffset = offset + page.length < total ? offset + page.length : null;
    const make = () => ({
      ok: true,
      scope: "session",
      sessionId,
      revision,
      revisionTracked: revision !== null,
      total,
      offset,
      limit,
      threads: page,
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

  if (args.action === "get") {
    const { offset, limit } = parsePaging(args, { defaultLimit: 20, maxLimit: 50 });
    const raw = await rpc(ctx, "getSidechatThread", { sessionId, threadId: args.threadId }, READ_METHODS);
    const allRaw = Array.isArray(raw.messages) ? raw.messages : [];
    const revision = raw.revision ?? null;
    const total = Number.isInteger(raw.total) ? raw.total : allRaw.length;
    let page = allRaw.slice(offset, offset + limit).map((m) => redactDeep(m));
    let nextOffset = offset + page.length < total ? offset + page.length : null;
    const thread = redactDeep(raw.thread ?? { id: args.threadId });
    const make = () => ({
      ok: true,
      scope: "session",
      sessionId,
      threadId: args.threadId,
      thread,
      revision,
      revisionTracked: revision !== null,
      total,
      offset,
      limit,
      messages: page,
      nextOffset,
      truncated: nextOffset !== null,
      warnings: revision === null ? ["宿主未返回 revision，revisionTracked=false"] : [],
    });
    let receipt = make();
    while (byteLength(receipt) > RESP_BUDGET && page.length > 1) {
      const nextLen = Math.max(1, Math.floor(page.length / 2));
      page = page.slice(0, nextLen);
      nextOffset = offset + page.length < total ? offset + page.length : null;
      receipt = make();
    }
    if (byteLength(receipt) > RESP_BUDGET) throw invalidArgument("response exceeds budget");
    return toolResult(receipt);
  }

  // search
  const limit = args.limit === undefined ? 50 : args.limit;
  const offset = args.offset === undefined ? 0 : args.offset;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw invalidArgument("limit must be an integer between 1 and " + MAX_LIMIT);
  if (!Number.isInteger(offset) || offset < 0) throw invalidArgument("offset must be a non-negative integer");
  const raw = await rpc(ctx, "searchSidechat", { sessionId, query: args.query.trim() }, READ_METHODS);
  const all = Array.isArray(raw.hits) ? raw.hits : Array.isArray(raw.results) ? raw.results : [];
  const revision = raw.revision ?? null;
  const total = Array.isArray(raw.hits) ? all.length : Number.isInteger(raw.total) ? raw.total : all.length;
  let page = all.slice(offset, offset + limit).map((h) => redactDeep(h));
  let nextOffset = offset + page.length < total ? offset + page.length : null;
  const make = () => ({
    ok: true,
    scope: "session",
    sessionId,
    query: safeMessage(args.query.trim()),
    revision,
    revisionTracked: revision !== null,
    total,
    offset,
    limit,
    hits: page,
    nextOffset,
    truncated: nextOffset !== null,
    warnings: [],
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

function requireExpectedRevision(args) {
  if (!Object.hasOwn(args, "expectedRevision") || args.expectedRevision === undefined || args.expectedRevision === null) {
    throw methodNotAllowed("expectedRevision is required for sidechat writes");
  }
  const expected = args.expectedRevision;
  if (!(typeof expected === "string" && expected.length > 0) && !(typeof expected === "number" && Number.isFinite(expected))) {
    throw invalidArgument("expectedRevision must be a non-empty string or finite number");
  }
  return expected;
}

async function handleWrite(ctx, rawArgs) {
  const args = asArgs(rawArgs);
  if (!WRITE_ACTIONS.includes(args.action)) {
    throw methodNotAllowed("unsupported tavern_sidechat_write action; allowed: " + WRITE_ACTIONS.join(", "));
  }
  assertNoSecretKeys(args);
  const { sessionId } = parseScope(args, { allowed: ["session"] });
  const expected = requireExpectedRevision(args);
  if (args.action === "delete-thread") requireConfirm(args, "delete sidechat thread");
  if (args.action === "create-thread" || args.action === "rename-thread") {
    if (typeof args.title !== "string" || args.title.trim().length === 0) throw invalidArgument("title is required and must be a non-empty string");
    if (args.title.length > 200) throw invalidArgument("title is too long (max 200)");
  }
  if (args.action === "rename-thread" || args.action === "delete-thread") {
    if (typeof args.threadId !== "string" || args.threadId.trim().length === 0) throw invalidArgument("threadId is required for " + args.action);
  }
  if (!hostSupports(ctx, CAP_WRITE, WRITE_METHODS)) {
    throw methodNotAllowed("宿主未提供侧边对话写入 RPC（需要 sidechat.write）；当前宿主不支持该功能");
  }

  // Load current state for revision check and snapshot (read RPC only).
  const beforeRes = await rpc(ctx, "listSidechatThreads", { sessionId }, READ_METHODS);
  const beforeThreads = Array.isArray(beforeRes.threads) ? beforeRes.threads : [];
  const revisionBefore = beforeRes.revision ?? null;
  assertRevision(revisionBefore, expected, { allowCreate: false, label: "sidechat:" + sessionId });

  const title = typeof args.title === "string" ? args.title.trim() : undefined;
  const targetKey = args.threadId ?? "new-thread";
  const snapshotSelector = { domain: "sidechat", target: targetKey, scope: "session:" + sessionId };
  let stamp;
  try {
    stamp = ctx.resourceSnapshots.save({
      ...snapshotSelector,
      payload: {
        sessionId,
        action: args.action,
        threadId: args.threadId ?? null,
        title: title ?? null,
        revisionBefore,
        threads: beforeThreads.slice(0, 200),
      },
      revisionBefore,
    });
  } catch (e) {
    if (e instanceof HostError) throw e;
    throw new HostError("failed to save sidechat snapshot: " + safeMessage(e), { errorCode: "SNAPSHOT_FAILED" });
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
  if (args.action === "create-thread") {
    rpcName = "createSidechatThread";
    rpcArgs = { sessionId, title, expectedRevision: expected };
  } else if (args.action === "rename-thread") {
    rpcName = "renameSidechatThread";
    rpcArgs = { sessionId, threadId: args.threadId, title, expectedRevision: expected };
  } else {
    rpcName = "deleteSidechatThread";
    rpcArgs = { sessionId, threadId: args.threadId, expectedRevision: expected, confirm: true };
  }
  let writeRes;
  try {
    if (!WRITE_METHODS.includes(rpcName)) throw methodNotAllowed("RPC not whitelisted for sidechat write: " + rpcName);
    writeRes = await ctx.host.rpc(rpcName, rpcArgs);
  } catch (e) {
    discardSnapshot();
    throw mapHostError(e, "sidechat write RPC " + rpcName + " failed");
  }
  if (!writeRes || typeof writeRes !== "object") writeRes = {};

  // Re-read and verify.
  const warnings = [];
  if (typeof writeRes.warning === "string" && writeRes.warning) warnings.push("宿主提示：" + safeMessage(writeRes.warning));
  let afterRes = null;
  try {
    afterRes = await rpc(ctx, "listSidechatThreads", { sessionId }, READ_METHODS);
  } catch (e) {
    warnings.push("写后重读失败：" + safeMessage(e));
  }
  const afterThreads = Array.isArray(afterRes?.threads) ? afterRes.threads : [];
  const revisionAfter = afterRes?.revision ?? writeRes.revision ?? null;
  if (revisionAfter === null) warnings.push("宿主未返回写后 revision，revisionTracked=false");
  let verified = false;
  let targetAfter = null;
  if (afterRes) {
    if (args.action === "create-thread") {
      const createdId = writeRes.threadId ?? writeRes.id;
      targetAfter = createdId !== undefined
        ? afterThreads.find((t) => String(t.id) === String(createdId))
        : afterThreads.find((t) => t.title === title && !beforeThreads.some((b) => b.id === t.id));
      verified = !!targetAfter && (targetAfter.title === undefined || targetAfter.title === title);
    } else if (args.action === "rename-thread") {
      targetAfter = afterThreads.find((t) => String(t.id) === String(args.threadId));
      verified = !!targetAfter && targetAfter.title === title;
    } else {
      targetAfter = afterThreads.find((t) => String(t.id) === String(args.threadId));
      verified = !targetAfter;
    }
  }
  const changed = verified && (args.action === "create-thread" || args.action === "rename-thread" || args.action === "delete-thread");
  if (!verified) {
    warnings.push("写后校验未通过或状态与预期不一致；已保留快照 " + String(stamp ?? "") + " 供人工核查");
  }

  const receipt = {
    ok: true,
    scope: "session",
    sessionId,
    action: args.action,
    threadId: args.action === "create-thread" ? targetAfter?.id ?? writeRes.threadId ?? writeRes.id ?? null : args.threadId,
    snapshot: stamp,
    revisionBefore,
    revisionAfter,
    revisionTracked: revisionAfter !== null,
    changed,
    verified,
    undoSupported: false,
    summaryBefore: { sessionId, revision: revisionBefore, threadCount: beforeThreads.length, thread: beforeThreads.find((t) => String(t.id) === String(args.threadId ?? "")) ?? null },
    summaryAfter: { sessionId, revision: revisionAfter, threadCount: afterThreads.length, thread: targetAfter ?? null },
    warnings,
  };
  if (byteLength(receipt) > RESP_BUDGET) {
    receipt.summaryBefore.thread = null;
    receipt.summaryAfter.thread = null;
  }
  if (byteLength(receipt) > RESP_BUDGET) throw invalidArgument("response exceeds budget");
  return toolResult(receipt);
}

export function tools(ctx) {
  const list = [];
  if (hostSupports(ctx, CAP_READ, READ_METHODS)) {
    list.push({
      name: "tavern_sidechat_read",
      description:
        "只读查看侧边对话（宿主 RPC，仅在宿主声明 sidechat.read 能力时注册）：list 分页列出会话线程；get 按 offset/limit 分页读取线程消息；search 按关键字搜索消息。必须显式传 scope=session 与 sessionId。响应受 30720 字节预算约束并自动脱敏敏感内容；不发送消息、不触发模型生成。",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: READ_ACTIONS, description: "list/get/search。" },
          scope: { type: "string", enum: ["session"], description: "必填，只支持 session。" },
          sessionId: { type: "string", description: "scope=session 时必填的会话 id。" },
          threadId: { type: "string", description: "get 必填的线程 id。" },
          query: { type: "string", description: "search 必填的非空搜索关键字。" },
          offset: { type: "integer", minimum: 0, description: "分页偏移，默认 0。" },
          limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT, description: "每页条数；list 默认 20，get 默认 20 最多 50，search 默认 50。" },
        },
        required: ["action", "scope", "sessionId"],
      },
      async handler(rawArgs) {
        return handleRead(ctx, rawArgs);
      },
    });
  }
  if (hostSupports(ctx, CAP_WRITE, WRITE_METHODS)) {
    list.push({
      name: "tavern_sidechat_write",
      description:
        "管理侧边对话线程（宿主 RPC，仅在宿主声明 sidechat.write 能力时注册）：create-thread 创建空线程、rename-thread 重命名、delete-thread 删除线程（必须 confirm:true）。必须显式传 scope=session 与 sessionId、expectedRevision；写前保存快照，写后重读校验，失败保留快照并告警；不会发送消息或触发生成。",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: WRITE_ACTIONS, description: "create-thread/rename-thread/delete-thread。" },
          scope: { type: "string", enum: ["session"], description: "必填，只支持 session。" },
          sessionId: { type: "string", description: "scope=session 时必填的会话 id。" },
          threadId: { type: "string", description: "rename-thread/delete-thread 必填的线程 id。" },
          title: { type: "string", description: "create-thread/rename-thread 必填的非空标题。" },
          expectedRevision: { type: ["string", "number"], description: "必填的当前 revision（由 list/get 返回）。" },
          confirm: { type: "boolean", description: "delete-thread 必须传 true。" },
        },
        required: ["action", "scope", "sessionId", "expectedRevision"],
      },
      async handler(rawArgs) {
        return handleWrite(ctx, rawArgs);
      },
    });
  }
  return list;
}
