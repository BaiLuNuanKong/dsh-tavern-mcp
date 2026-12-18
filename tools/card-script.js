import { isDeepStrictEqual } from "node:util";
import { HostError } from "../lib/host.js";
import { BUDGET, toolResult } from "../lib/budget.js";
import { parseScope, requireConfirm, assertRevision, redactSecrets } from "../lib/guards.js";
import { summarizeShell } from "../lib/cardops.js";

// Domain group name consumed by tools/registry.js auto-discovery.
export const domain = "card-script";

const RESP_BUDGET = BUDGET - 2048; // 30720 UTF-8 bytes, shared response contract
const READ_ACTIONS = ["list", "source"];
const WRITE_ACTIONS = ["replace", "set-muted"];
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;
const DEFAULT_SOURCE_LIMIT = 8000;
const MAX_SOURCE_LIMIT = 1000000;

const methodNotAllowed = (message) => new HostError(message, { errorCode: "METHOD_NOT_ALLOWED" });
const invalidArgument = (message) => new HostError(message, { errorCode: "INVALID_ARGUMENT" });
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const asArgs = (args) => (isObject(args) ? args : {});
const byteLen = (value) => Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
const redactedText = (value) => String(redactSecrets(String(value ?? "")));

function wrapHostError(error, fallbackCode = "HOST_ERROR") {
  const rawMessage = String(error?.message ?? error ?? "");
  const message = redactedText(rawMessage);
  if (!message) return new HostError("宿主 RPC 调用失败", { errorCode: fallbackCode, httpStatus: error?.httpStatus });
  if (error instanceof HostError && error.errorCode) {
    return message === error.message
      ? error
      : new HostError(message, { errorCode: error.errorCode, httpStatus: error.httpStatus });
  }
  return new HostError(message, { errorCode: fallbackCode, httpStatus: error?.httpStatus });
}

async function hostRpc(ctx, method, args) {
  try {
    return await ctx.host.rpc(method, args);
  } catch (error) {
    throw wrapHostError(error);
  }
}

function requireSessionId(args) {
  if (typeof args.sessionId !== "string" || args.sessionId.trim().length === 0) {
    throw methodNotAllowed("sessionId is required and must be a non-empty string for card script tools (the host resolves a session's active card)");
  }
  return args.sessionId.trim();
}

function rejectRawBypass(args) {
  if (Object.hasOwn(args, "rawOperations") || Object.hasOwn(args, "patch")) {
    throw methodNotAllowed("rawOperations/patch bypass is not supported; use payload with the host replaceScriptCard contract");
  }
}

function requireExpectedRevision(args) {
  if (!Object.hasOwn(args, "expectedRevision") || args.expectedRevision === undefined) {
    throw methodNotAllowed("expectedRevision is required for card script writes; read the card revision first (use null only for an untracked card)");
  }
  const value = args.expectedRevision;
  if (value === null) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) return value;
  throw invalidArgument("expectedRevision must be the card revision (string or number) or null for an untracked card");
}

function readInt(value, fallback, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null) return fallback;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw invalidArgument(name + " must be an integer between " + min + " and " + max);
  }
  return n;
}

function capString(value, cap) {
  if (typeof value !== "string") return "";
  return value.length > cap ? value.slice(0, cap) : value;
}

function safeRevision(ctx, card) {
  try {
    const value = ctx.cardFile.revision(card);
    return value === undefined ? null : value;
  } catch {
    return null;
  }
}

function readLocalCard(ctx, card) {
  let text;
  try {
    text = ctx.cardFile.readText(card);
  } catch {
    throw invalidArgument("无法读取卡片 " + card + "；请确认卡片存在且为可读文件");
  }
  if (typeof text !== "string") text = String(text ?? "");
  let shell = null;
  let summary = null;
  try {
    shell = ctx.cardFile.readShell(card);
    summary = summarizeShell(shell);
  } catch {
    shell = null;
    summary = null;
  }
  return { text, shell, summary };
}

async function requireSessionCard(ctx, card, sessionId) {
  const info = await hostRpc(ctx, "getScriptCard", { sessionId });
  if (!isObject(info) || typeof info.path !== "string" || info.path !== card) {
    throw methodNotAllowed("sessionId 解析到的活动卡片与请求的 card 不匹配 (getScriptCard.path identity check failed)");
  }
  return info;
}

function normalizeScript(raw) {
  const src = isObject(raw) ? raw : {};
  return {
    id: capString(src.id, 128),
    ref: capString(src.ref, 256),
    name: capString(src.name, 512),
    type: capString(src.type, 64),
    enabled: src.enabled === true,
    muted: src.muted === true,
    audio: src.audio === true,
    buttonCount: Number.isFinite(src.buttonCount) ? src.buttonCount : 0,
  };
}

function rawScriptArray(result) {
  return isObject(result) && Array.isArray(result.scripts) ? result.scripts : [];
}

function findRawScript(scripts, id) {
  for (const raw of scripts) {
    if (isObject(raw) && typeof raw.id === "string" && raw.id === id) return raw;
  }
  return null;
}

function normalizeRefId(args) {
  if (typeof args.ref !== "string" || args.ref.trim().length === 0) {
    throw invalidArgument("source requires a non-empty string ref");
  }
  if (typeof args.id !== "string" || args.id.trim().length === 0) {
    throw invalidArgument("source requires a non-empty string id");
  }
  const ref = args.ref.trim();
  const id = args.id.trim();
  if (ref.length > 512) throw invalidArgument("ref is too long (max 512 characters)");
  if (id.length > 128) throw invalidArgument("id is too long (max 128 characters)");
  return { ref, id };
}

function handleListPagination(args) {
  return {
    offset: readInt(args.offset, 0, "offset", { min: 0 }),
    limit: readInt(args.limit, DEFAULT_LIST_LIMIT, "limit", { min: 1, max: MAX_LIST_LIMIT }),
  };
}

function shrinkScriptStrings(item) {
  return {
    ...item,
    id: capString(item.id, 64),
    ref: capString(item.ref, 128),
    name: capString(item.name, 256),
    type: capString(item.type, 32),
  };
}

function buildScriptsPage(scripts, offset, limit, base, warnings) {
  const total = scripts.length;
  let page = scripts.slice(offset, offset + limit);
  const build = (items) => {
    const truncated = offset + items.length < total;
    const out = { ...base, scripts: items, total, offset, limit, truncated };
    if (truncated) out.nextOffset = offset + items.length;
    return out;
  };
  let out = build(page);
  let shrunk = false;
  if (byteLen(out) > RESP_BUDGET) {
    warnings.push("脚本列表响应超出字节预算，已缩小分页条数；请使用 nextOffset 继续读取");
    page = page.slice();
    while (page.length > 1 && byteLen(build(page)) > RESP_BUDGET) {
      page.pop();
      shrunk = true;
    }
    if (byteLen(build(page)) > RESP_BUDGET && page.length === 1) {
      page = [shrinkScriptStrings(page[0])];
      shrunk = true;
      const minimal = capString(page[0].id, 16);
      while (byteLen(build(page)) > RESP_BUDGET && page[0].name.length > 0) {
        page = [{ ...page[0], name: page[0].name.slice(0, Math.floor(page[0].name.length / 2)), ref: capString(page[0].ref, 32) }];
      }
      if (byteLen(build(page)) > RESP_BUDGET) {
        page = [{ id: minimal, ref: "", name: "", type: "", enabled: false, muted: false, audio: false, buttonCount: 0 }];
      }
    }
    out = build(page);
  }
  if (shrunk && !warnings.some((w) => w.includes("字节预算"))) {
    warnings.push("脚本列表响应超出字节预算，已缩小分页条数；请使用 nextOffset 继续读取");
  }
  return out;
}

async function handleList(ctx, args, card, sessionId) {
  const { offset, limit } = handleListPagination(args);
  const revision = safeRevision(ctx, card);
  await requireSessionCard(ctx, card, sessionId);
  const result = await hostRpc(ctx, "getCardScripts", { sessionId });
  const scripts = rawScriptArray(result).map(normalizeScript);
  const cardName = isObject(result) && typeof result.cardName === "string" ? capString(result.cardName, 256) : null;
  const cardId = isObject(result) && typeof result.cardId === "string" ? capString(result.cardId, 128) : null;
  const warnings = [];
  const base = {
    ok: true,
    action: "list",
    scope: "card",
    card,
    cardName,
    cardId,
    revision,
    revisionTracked: revision !== null,
    warnings,
  };
  return buildScriptsPage(scripts, offset, limit, base, warnings);
}

const isHighSurrogate = (code) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code) => code >= 0xdc00 && code <= 0xdfff;

function clampSourceStart(text, offset) {
  if (offset > text.length) return offset;
  if (offset > 0 && offset < text.length && isLowSurrogate(text.charCodeAt(offset)) && isHighSurrogate(text.charCodeAt(offset - 1))) {
    return offset + 1;
  }
  return offset;
}

function computeSourceEnd(text, start, limit) {
  if (start >= text.length) return start;
  let end = Math.min(text.length, start + limit);
  if (end < text.length && end > start && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end--;
  }
  if (end === start && start < text.length) {
    // A single-character limit landed inside a surrogate pair; include the whole pair to make progress.
    const cp = text.codePointAt(start);
    end = Math.min(text.length, start + (cp > 0xffff ? 2 : 1));
  }
  return end;
}

function codePointByteLen(cp) {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

function prevCodePointEnd(text, end, floor) {
  let e = end - 1;
  if (e > floor && isLowSurrogate(text.charCodeAt(e)) && isHighSurrogate(text.charCodeAt(e - 1))) e--;
  return Math.max(floor, e);
}

function buildSourcePayload(args, content, revision, start, end, limit, totalBytes, warnings) {
  const out = {
    ok: true,
    action: "source",
    scope: "card",
    card: args.card,
    ref: args.ref,
    id: args.id,
    content: content.slice(start, end),
    offset: start,
    limit,
    totalChars: content.length,
    totalBytes,
    truncated: end < content.length,
    revision,
    revisionTracked: revision !== null,
    warnings,
  };
  if (out.truncated) out.nextOffset = end;
  return out;
}

function fitSourcePage(args, content, revision, requestedOffset, limit, totalBytes, warnings) {
  const start = clampSourceStart(content, requestedOffset);
  const maxEnd = computeSourceEnd(content, start, limit);
  let end = maxEnd;
  let out = buildSourcePayload(args, content, revision, start, end, limit, totalBytes, warnings);
  if (byteLen(out) <= RESP_BUDGET) return out;

  warnings.push("脚本源文本超出字节预算，已截断本页内容；请使用 nextOffset 继续读取");
  out = buildSourcePayload(args, content, revision, start, end, limit, totalBytes, warnings);
  const emptyProbe = buildSourcePayload(args, content, revision, start, start, limit, totalBytes, warnings);
  let available = RESP_BUDGET - byteLen(emptyProbe) - 64;
  if (available < 64) available = 64;
  let used = 0;
  end = start;
  while (end < maxEnd) {
    const cp = content.codePointAt(end);
    const units = cp > 0xffff ? 2 : 1;
    const bytes = codePointByteLen(cp);
    if (used + bytes > available && end > start) break;
    used += bytes;
    end = Math.min(maxEnd, end + units);
  }
  out = buildSourcePayload(args, content, revision, start, end, limit, totalBytes, warnings);
  while (byteLen(out) > RESP_BUDGET && end > start) {
    end = prevCodePointEnd(content, end, start);
    out = buildSourcePayload(args, content, revision, start, end, limit, totalBytes, warnings);
  }
  return out;
}

async function handleSource(ctx, args, card, sessionId) {
  const { ref, id } = normalizeRefId(args);
  const offset = readInt(args.offset, 0, "offset", { min: 0 });
  const limit = readInt(args.limit, DEFAULT_SOURCE_LIMIT, "limit", { min: 1, max: MAX_SOURCE_LIMIT });
  const revision = safeRevision(ctx, card);
  await requireSessionCard(ctx, card, sessionId);
  const result = await hostRpc(ctx, "getCardScriptSource", { sessionId, ref, id });
  if (!isObject(result) || typeof result.content !== "string") {
    throw new HostError("宿主 getCardScriptSource 未返回字符串 content", { errorCode: "HOST_ERROR" });
  }
  const content = result.content;
  const warnings = [];
  const out = fitSourcePage({ ...args, card, ref, id }, content, revision, offset, limit, Buffer.byteLength(content, "utf8"), warnings);
  return out;
}

function validateReplaceArgs(args) {
  if (!isObject(args.payload)) {
    throw invalidArgument("replace requires payload to be a full SillyTavern card object (chara_card_v2/v3 document)");
  }
  if (args.world !== undefined && args.world !== null && !isObject(args.world)) {
    throw invalidArgument("world must be a world-book object or null when provided");
  }
  if (args.cover !== undefined && (typeof args.cover !== "string" || args.cover.length === 0)) {
    throw invalidArgument("cover must be a non-empty base64 PNG string when provided");
  }
  return {
    payload: args.payload,
    world: isObject(args.world) ? args.world : null,
    cover: typeof args.cover === "string" ? args.cover : undefined,
  };
}

function validateMuteArgs(args) {
  if (typeof args.muted !== "boolean") {
    throw invalidArgument("set-muted requires muted to be a boolean");
  }
  if (typeof args.id !== "string" || args.id.trim().length === 0) {
    throw invalidArgument("set-muted requires a non-empty string script id");
  }
  const id = args.id.trim();
  if (id.length > 64) throw invalidArgument("script id must be at most 64 characters");
  return { id, muted: args.muted };
}

function removeSnapshotQuietly(ctx, card, stamp) {
  try {
    ctx.snapshots.remove(card, stamp);
  } catch {
    // best effort: the original host error is more useful than a cleanup failure
  }
}

function saveCardSnapshot(ctx, card, text) {
  let stamp;
  try {
    stamp = ctx.snapshots.save(card, text);
  } catch (error) {
    throw wrapHostError(error, "SNAPSHOT_FAILED");
  }
  if (typeof stamp !== "string" || stamp.length === 0) {
    throw new HostError("创建写前卡片快照失败", { errorCode: "SNAPSHOT_FAILED" });
  }
  return stamp;
}

function semanticReplaceEqual(expected, actual) {
  const normalize = (value) => {
    const copy = JSON.parse(JSON.stringify(value));
    if (!copy || typeof copy !== "object" || Array.isArray(copy)) return copy;
    delete copy.character_book;
    if (copy.data && typeof copy.data === "object" && !Array.isArray(copy.data)) {
      delete copy.data.character_book;
      if (copy.data.extensions && typeof copy.data.extensions === "object" && !Array.isArray(copy.data.extensions)) {
        delete copy.data.extensions.dsh_tavern;
        if (Object.keys(copy.data.extensions).length === 0) delete copy.data.extensions;
      }
    }
    if (copy.extensions && typeof copy.extensions === "object" && !Array.isArray(copy.extensions)) {
      delete copy.extensions.dsh_tavern;
      if (Object.keys(copy.extensions).length === 0) delete copy.extensions;
    }
    return copy;
  };
  try { return isDeepStrictEqual(normalize(expected), normalize(actual)); } catch { return false; }
}

async function handleReplace(ctx, args, card, sessionId, expectedRevision) {
  const { payload, world, cover } = validateReplaceArgs(args);
  const revisionBefore = safeRevision(ctx, card);
  assertRevision(revisionBefore, expectedRevision, { label: "card " + card });
  const before = readLocalCard(ctx, card);
  const bytesBefore = Buffer.byteLength(before.text, "utf8");

  await requireSessionCard(ctx, card, sessionId);
  const stamp = saveCardSnapshot(ctx, card, before.text);
  const hostExpectedRevision = revisionBefore === null && expectedRevision === null ? 0 : expectedRevision;
  const rpcArgs = { sessionId, card: payload, world, expectedRevision: hostExpectedRevision };
  if (cover !== undefined) rpcArgs.cover = cover;
  try {
    await ctx.host.rpc("replaceScriptCard", rpcArgs);
  } catch (error) {
    removeSnapshotQuietly(ctx, card, stamp);
    throw wrapHostError(error);
  }

  const warnings = [];
  const revisionAfter = safeRevision(ctx, card);
  const revisionTracked = revisionAfter !== null;
  if (!revisionTracked) warnings.push("写后宿主未提供卡片 revision；revisionTracked:false");

  let afterText = null;
  let bytesAfter = null;
  let changed = null;
  let summaryAfter = null;
  try {
    afterText = ctx.cardFile.readText(card);
    if (typeof afterText !== "string") afterText = String(afterText ?? "");
    bytesAfter = Buffer.byteLength(afterText, "utf8");
    changed = afterText !== before.text;
  } catch {
    warnings.push("写后无法读取本地卡片文本；bytesAfter/changed 不可用");
  }
  try {
    const shell = ctx.cardFile.readShell(card);
    summaryAfter = summarizeShell(shell);
  } catch {
    warnings.push("写后无法解析本地卡片 shell；summaryAfter 为 null");
  }

  let rawEqual = null;
  let semanticEqual = null;
  let readbackOk = false;
  try {
    const readback = await hostRpc(ctx, "getScriptCard", { sessionId });
    if (!isObject(readback) || typeof readback.path !== "string" || readback.path !== card) {
      warnings.push("写后重读验证失败：getScriptCard 返回的卡片路径与请求不一致");
    } else if (!Object.hasOwn(readback, "card")) {
      warnings.push("写后重读验证失败：getScriptCard 未返回 card 文档");
    } else {
      rawEqual = isDeepStrictEqual(readback.card, payload);
      semanticEqual = semanticReplaceEqual(payload, readback.card);
      readbackOk = true;
      if (!rawEqual) {
        if (semanticEqual === true) warnings.push("写后重读：宿主规范化了托管字段（character_book/dsh_tavern），核心字段与提交的 payload 一致 (rawEqual:false)");
        else warnings.push("写后重读验证失败：宿主读回的卡片文档与提交的 payload 不一致 (rawEqual:false)");
      }
    }
  } catch (error) {
    const wrapped = wrapHostError(error);
    warnings.push("写后重读验证失败：" + wrapped.message);
  }
  if (readbackOk && rawEqual === false && semanticEqual !== true && afterText !== null && afterText === before.text) {
    warnings.push("本地卡片文本未变化且宿主读回不一致；请检查宿主写入是否生效");
  }
  if (revisionTracked && revisionBefore !== null && revisionAfter === revisionBefore) {
    warnings.push("写后卡片 revision 未变化，宿主投影可能尚未刷新");
  }
  const verified = readbackOk && (rawEqual === true || semanticEqual === true);

  return {
    ok: true,
    action: "replace",
    scope: "card",
    card,
    snapshot: stamp,
    revisionBefore,
    revisionAfter,
    revisionTracked,
    changed,
    verified,
    undoSupported: false,
    summaryBefore: before.summary,
    summaryAfter,
    bytesBefore,
    bytesAfter,
    rawEqual,
    semanticEqual,
    warnings,
  };
}

async function handleSetMuted(ctx, args, card, sessionId, expectedRevision) {
  const { id, muted } = validateMuteArgs(args);
  const revisionBefore = safeRevision(ctx, card);
  assertRevision(revisionBefore, expectedRevision, { label: "card " + card });
  const before = readLocalCard(ctx, card);
  const bytesBefore = Buffer.byteLength(before.text, "utf8");

  await requireSessionCard(ctx, card, sessionId);
  const preList = await hostRpc(ctx, "getCardScripts", { sessionId });
  const preScripts = rawScriptArray(preList);
  const target = findRawScript(preScripts, id);
  if (!target) {
    throw invalidArgument("找不到卡片脚本 id: " + id);
  }
  const mutedBefore = target.muted === true;
  const stamp = saveCardSnapshot(ctx, card, before.text);
  const hostExpectedRevision = revisionBefore === null && expectedRevision === null ? 0 : expectedRevision;
  let writeResult;
  try {
    writeResult = await ctx.host.rpc("setCardScriptMuted", {
      sessionId,
      id,
      muted,
      expectedRevision: hostExpectedRevision,
    });
  } catch (error) {
    removeSnapshotQuietly(ctx, card, stamp);
    throw wrapHostError(error);
  }

  const warnings = [];
  const revisionAfter = safeRevision(ctx, card);
  const revisionTracked = revisionAfter !== null;
  if (!revisionTracked) warnings.push("写后宿主未提供卡片 revision；revisionTracked:false");

  let postEntry = null;
  let postOk = false;
  try {
    const postList = await hostRpc(ctx, "getCardScripts", { sessionId });
    postEntry = findRawScript(rawScriptArray(postList), id);
    postOk = true;
    if (!postEntry) warnings.push("写后重读验证失败：脚本列表中找不到 id " + id);
  } catch (error) {
    const wrapped = wrapHostError(error);
    warnings.push("写后重读脚本列表失败：" + wrapped.message);
  }
  let mutedAfter = null;
  if (postEntry) {
    mutedAfter = postEntry.muted === true;
  } else if (!postOk) {
    const fallback = findRawScript(rawScriptArray(writeResult), id);
    if (fallback) {
      mutedAfter = fallback.muted === true;
      warnings.push("写后验证使用 setCardScriptMuted 返回值中的 muted 状态，尚未通过独立重读确认");
    } else {
      warnings.push("写后无法确认脚本 muted 状态；mutedAfter 为 null");
    }
  }
  const verified = postOk && Boolean(postEntry) && mutedAfter === muted;
  if (postOk && postEntry && !verified) {
    warnings.push("写后验证失败：脚本 muted 状态为 " + String(mutedAfter) + "，期望 " + String(muted));
  }
  const changed = mutedAfter === null ? null : mutedBefore !== mutedAfter;

  let afterText = null;
  let bytesAfter = null;
  let rawEqual = null;
  try {
    afterText = ctx.cardFile.readText(card);
    if (typeof afterText !== "string") afterText = String(afterText ?? "");
    bytesAfter = Buffer.byteLength(afterText, "utf8");
    rawEqual = afterText === before.text;
  } catch {
    warnings.push("写后无法读取本地卡片文本；bytesAfter/rawEqual 不可用");
  }
  let summaryAfter = null;
  try {
    const shell = ctx.cardFile.readShell(card);
    summaryAfter = summarizeShell(shell);
  } catch {
    warnings.push("写后无法解析本地卡片 shell；summaryAfter 为 null");
  }

  return {
    ok: true,
    action: "set-muted",
    scope: "card",
    card,
    id,
    muted,
    mutedBefore,
    mutedAfter,
    changed,
    snapshot: stamp,
    revisionBefore,
    revisionAfter,
    revisionTracked,
    verified,
    undoSupported: false,
    summaryBefore: before.summary,
    summaryAfter,
    bytesBefore,
    bytesAfter,
    rawEqual,
    warnings,
  };
}

const cardPathProperty = {
  type: "string",
  description: "人物卡相对路径，形如 cards/<name>.json（单段文件名，不能包含目录穿越）",
};
const scopeProperty = {
  type: "string",
  enum: ["card"],
  description: "作用域固定为 card；本工具不接受 global/session",
};
const sessionIdProperty = {
  type: "string",
  description: "宿主会话 ID，必须解析到与 card 相同的活动人物卡（用于宿主脚本 RPC 定位）",
};

export const tools = (ctx) => [
  {
    name: "tavern_card_script_read",
    description:
      "只读查看人物卡的 Tavern 卡片脚本（helper scripts）。action=list 分页列出脚本元数据（不返回源码，包含 muted 等状态）；action=source 按 ref+id 分页读取脚本源文本。仅支持 scope=card，且 sessionId 解析到的人物卡必须与 card 一致；列表与源文均按 30720 字节响应预算分页/截断（nextOffset/truncated）。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "source"], description: "list=列出脚本元数据；source=读取指定脚本源文" },
        scope: scopeProperty,
        card: cardPathProperty,
        path: { type: "string", description: "card 的兼容别名" },
        sessionId: sessionIdProperty,
        ref: { type: "string", description: "source 必填：脚本 ref（去除首尾空白后非空）" },
        id: { type: "string", description: "source 必填：脚本 ID（去除首尾空白后非空）" },
        offset: { type: "integer", minimum: 0, description: "分页偏移：list 为条目偏移，source 为字符偏移（默认 0）" },
        limit: { type: "integer", minimum: 1, description: "分页大小：list 默认 20、最大 100；source 默认 8000 字符，响应超出字节预算时自动截断" },
      },
      required: ["action", "scope", "card", "sessionId"],
    },
    async handler(rawArgs) {
      const args = asArgs(rawArgs);
      if (!READ_ACTIONS.includes(args.action)) {
        throw methodNotAllowed("unsupported tavern_card_script_read action; allowed: " + READ_ACTIONS.join(", "));
      }
      const { card } = parseScope(args, { allowed: ["card"] });
      const sessionId = requireSessionId(args);
      if (args.action === "list") {
        return toolResult(await handleList(ctx, args, card, sessionId));
      }
      return toolResult(await handleSource(ctx, args, card, sessionId));
    },
  },
  {
    name: "tavern_card_script_write",
    description:
      "写入人物卡脚本相关状态。action=replace 用完整 SillyTavern 人物卡对象 payload 整体替换宿主卡片（对应宿主 replaceScriptCard；必须 confirm:true、expectedRevision 与写前卡片快照，写后重读校验并报告 rawEqual/verified/warnings）；action=set-muted 开关某脚本在宿主本机的 muted 偏好（不修改卡片文本；同样需要 expectedRevision 与写前快照并写后重读验证）。仅支持 scope=card，sessionId 必须解析到同一 card；不支持 rawOperations/patch 旁路，宿主写入失败会删除本次快照。readback 校验按语义比较核心字段（宿主托管的 character_book/dsh_tavern 规范化会以 warning 说明并保持 verified:true，rawEqual 仍报告严格相等）；注意宿主 replaceScriptCard/setCardScriptMuted 当前忽略 expectedRevision，因此 expectedRevision 仅为本地准入检查，不能防止写前检查和宿主写入之间的并发修改。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["replace", "set-muted"], description: "replace=整体替换卡片；set-muted=设置脚本静音偏好" },
        scope: scopeProperty,
        card: cardPathProperty,
        path: { type: "string", description: "card 的兼容别名" },
        sessionId: sessionIdProperty,
        expectedRevision: {
          type: ["string", "integer", "null"],
          description: "必填：从当前卡片读取的 revision；与本地 revision 不匹配返回 REVISION_CONFLICT。无跟踪卡（revision:null）传 null，宿主基线发送 0。注意：宿主 replaceScriptCard/setCardScriptMuted 当前不校验 expectedRevision，MCP 仅做写前本地 best-effort 比对，存在检查到写入之间的竞态",
        },
        confirm: { type: "boolean", description: "replace 必填且必须为 true；缺少时在调用宿主前返回 METHOD_NOT_ALLOWED" },
        payload: { type: "object", description: "replace 必填：完整 SillyTavern 人物卡对象（chara_card_v2/v3 文档），作为宿主 replaceScriptCard 的 card" },
        world: { type: ["object", "null"], description: "replace 可选：要替换的 character_book 世界书对象；省略或 null 表示不保留世界书（宿主语义）" },
        cover: { type: "string", description: "replace 可选：PNG 封面 base64 字符串；省略时宿主保留现有封面" },
        id: { type: "string", description: "set-muted 必填：脚本 ID（去除首尾空白后 1-64 字符）" },
        muted: { type: "boolean", description: "set-muted 必填：目标静音状态" },
      },
      required: ["action", "scope", "card", "sessionId", "expectedRevision"],
    },
    async handler(rawArgs) {
      const args = asArgs(rawArgs);
      if (!WRITE_ACTIONS.includes(args.action)) {
        throw methodNotAllowed("unsupported tavern_card_script_write action; allowed: " + WRITE_ACTIONS.join(", "));
      }
      const { card } = parseScope(args, { allowed: ["card"] });
      const sessionId = requireSessionId(args);
      rejectRawBypass(args);
      if (args.action === "replace") {
        requireConfirm(args, "replacing a card via tavern_card_script_write replace");
        const expectedRevision = requireExpectedRevision(args);
        validateReplaceArgs(args);
        return toolResult(await handleReplace(ctx, args, card, sessionId, expectedRevision));
      }
      const expectedRevision = requireExpectedRevision(args);
      validateMuteArgs(args);
      return toolResult(await handleSetMuted(ctx, args, card, sessionId, expectedRevision));
    },
  },
];
