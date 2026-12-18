import path from "node:path";
import fs from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { BUDGET, toolResult } from "../lib/budget.js";
import {
  parseScope,
  requireConfirm,
  assertRevision,
  stateRevision,
  isSecretKey,
  redactSecrets,
} from "../lib/guards.js";
import { HostError } from "../lib/host.js";

export const domain = "script";

const RESP_BUDGET = BUDGET - 2048;
const SCOPES = ["global", "session"];
const READ_ACTIONS = ["list", "info", "source"];
const WRITE_ACTIONS = ["import", "bind", "unbind", "delete"];
const CARD_PATH_RE = /^cards\/[^/\\:]+\.json$/;
const MAX_SOURCE_FILE_BYTES = 32 * 1024 * 1024;
const BINARY_MEDIA_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".tif", ".tiff", ".avif", ".heic",
  ".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac", ".mp4", ".webm", ".mov", ".mkv", ".avi",
  ".pdf", ".zip", ".rar", ".7z", ".gz", ".tar", ".epub",
]);

const UNTRACKED_WARNING =
  "宿主剧本库未提供原生 revision；revisionTracked:false，revision 为本地 stateRevision（best-effort，仅用于写前并发校验）";
const SESSION_WARNING =
  "session 作用域未发现独立会话剧本存储；sessionId 仅随宿主 RPC 透传，读写仍落在全局资源库";
const FALLBACK_WARNING =
  "宿主未提供可用的剧本读取 RPC，已回退为只读资源文件分页（sourceOrigin:resource-file，从不写入磁盘）";

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function byteLen(value) {
  return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
}

function methodNotAllowed(message) {
  return new HostError(message, { errorCode: "METHOD_NOT_ALLOWED" });
}

function invalidArgument(message) {
  return new HostError(message, { errorCode: "INVALID_ARGUMENT" });
}

function revisionConflict(message) {
  return new HostError(message, { errorCode: "REVISION_CONFLICT" });
}

function redactMessage(value, max = 400) {
  const raw = value && typeof value.message === "string" ? value.message : String(value ?? "");
  return redactSecrets(raw).replace(/\s+/g, " ").trim().slice(0, max);
}

function isUnsupportedMethodError(error) {
  if (!error) return false;
  const code = String(error.errorCode ?? "").toUpperCase();
  if (
    code === "METHOD_NOT_ALLOWED" ||
    code === "UNKNOWN_METHOD" ||
    code === "UNSUPPORTED_METHOD" ||
    code === "NOT_IMPLEMENTED" ||
    code === "UNKNOWN_RPC" ||
    code === "RPC_NOT_FOUND" ||
    code === "NO_SUCH_METHOD" ||
    code === "FEATURE_DISABLED"
  ) {
    return true;
  }
  const status = Number(error.httpStatus);
  if (status === 404 || status === 405) return true;
  const message = typeof error.message === "string" ? error.message : "";
  return /(unknown|unsupported|not supported|not available|unavailable|not implemented|no such|unexpected host rpc|未实现|不支持|不可用|未知方法)/i.test(message);
}

function wrapHostError(error) {
  const raw = error && typeof error.message === "string" ? error.message : String(error ?? "");
  const unsupported = isUnsupportedMethodError(error);
  let errorCode =
    error && typeof error.errorCode === "string" && error.errorCode ? error.errorCode : "HOST_ERROR";
  if (unsupported) errorCode = "METHOD_NOT_ALLOWED";
  else if (
    /revision/i.test(raw) &&
    /(conflict|mismatch|stale|changed|过期|冲突|不一致)/i.test(raw)
  ) {
    errorCode = "REVISION_CONFLICT";
  }
  return new HostError(redactMessage(error), { errorCode });
}

function requireRpcHost(ctx) {
  if (!ctx || !ctx.host || typeof ctx.host.rpc !== "function") {
    throw new HostError("宿主 RPC 不可用（ctx.host.rpc 缺失）", { errorCode: "TAVERN_UNREACHABLE" });
  }
  return ctx.host;
}

function resolveScope(args) {
  const scopeInput = { scope: args?.scope };
  if (args?.sessionId !== undefined) scopeInput.sessionId = args.sessionId;
  const parsed = parseScope(scopeInput, { allowed: SCOPES });
  return {
    scope: parsed.scope,
    sessionId: parsed.scope === "session" ? parsed.sessionId : null,
  };
}

function scopeFields(sc) {
  return sc.scope === "session" ? { sessionId: sc.sessionId } : {};
}

function snapshotScope(sc) {
  return sc.scope === "session" ? "session:" + sc.sessionId : "global";
}

function scopeWarnings(sc, extra = []) {
  const warnings = [UNTRACKED_WARNING, ...extra];
  if (sc.scope === "session") warnings.push(SESSION_WARNING);
  return warnings;
}

function uniqueWarnings(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const text = typeof item === "string" ? item : String(item ?? "");
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

function clipField(value, max) {
  if (typeof value !== "string") return "";
  if (value.length <= max) return value;
  return value.slice(0, Math.max(0, max - 1)) + "…";
}

function validateResourcePath(value, kinds, options = {}) {
  const rejectBinary = options.rejectBinary !== false;
  if (typeof value !== "string" || !value || value.length > 512) {
    throw invalidArgument("path 必须是不超过 512 字符的资源路径字符串");
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw invalidArgument("path 含非法控制字符");
  }
  if (value.includes("\\") || value.includes(":")) {
    throw invalidArgument("path 必须使用 / 分隔且不能含盘符或反斜杠");
  }
  if (value.trim() !== value || value.startsWith("/") || value.endsWith("/")) {
    throw invalidArgument("path 必须是不带首尾斜杠的相对资源路径");
  }
  const segments = value.split("/");
  if (segments.length < 2) {
    throw invalidArgument("path 必须包含资源目录前缀（" + kinds.join("/ 或 ") + "/）");
  }
  const kind = segments[0];
  if (!kinds.includes(kind)) {
    throw invalidArgument("path 必须位于 " + kinds.join("/ 或 ") + "/ 下");
  }
  for (const segment of segments.slice(1)) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.startsWith(".") ||
      segment.trim() !== segment ||
      segment.endsWith(".") ||
      /[<>"|?*]/.test(segment)
    ) {
      throw invalidArgument("path 含不合法路径段");
    }
    if (/(?:\.write-lock|\.pending-\d+-[0-9a-f-]+|\.staging-[0-9a-f-]+)$/i.test(segment)) {
      throw invalidArgument("path 指向宿主内部临时文件");
    }
  }
  if (rejectBinary && kind === "materials") {
    const ext = path.posix.extname(value).toLowerCase();
    if (BINARY_MEDIA_EXT.has(ext)) {
      throw invalidArgument("source 不支持读取媒体/二进制文件: " + value);
    }
  }
  return value;
}

function validateCardPath(value) {
  if (typeof value !== "string" || !value || value.length > 300 || value.includes("\\")) {
    throw invalidArgument("cardPath 必须是 cards/<角色名>.json 形式");
  }
  if (/[\u0000-\u001f\u007f]/.test(value) || !CARD_PATH_RE.test(value)) {
    throw invalidArgument("cardPath 必须是 cards/<角色名>.json 形式");
  }
  const name = value.slice("cards/".length, -".json".length);
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.startsWith(".") ||
    name.endsWith(".") ||
    name.trim() !== name ||
    /[<>"|?*]/.test(name)
  ) {
    throw invalidArgument("cardPath 含不合法角色名");
  }
  return value;
}

function readPaging(args, options) {
  const offset = args.offset === undefined ? 0 : args.offset;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw invalidArgument(options.label + " offset 必须是 >= 0 的安全整数");
  }
  const limit = args.limit === undefined ? options.defaultLimit : args.limit;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > options.maxLimit) {
    throw invalidArgument(
      options.label + " limit 必须是 1.." + options.maxLimit + " 的整数",
    );
  }
  return { offset, limit };
}

function expectedRevisionFrom(args) {
  if (!isObject(args) || !Object.prototype.hasOwnProperty.call(args, "expectedRevision") || args.expectedRevision === undefined) {
    throw methodNotAllowed("expectedRevision 必填：写前请先读取当前 revision，新建/不存在时显式传 expectedRevision:null");
  }
  const expected = args.expectedRevision;
  if (expected === null) return null;
  if (typeof expected !== "string" || !/^(?:sha256:)?[0-9a-f]{64}$/.test(expected)) {
    throw invalidArgument("expectedRevision 必须是 null 或 64 位小写十六进制 sha256（可带 sha256: 前缀）");
  }
  return expected;
}

function assertNoSecretFields(value, depth = 0) {
  if (depth > 32) throw invalidArgument("写入参数嵌套过深");
  if (Array.isArray(value)) {
    for (const item of value) assertNoSecretFields(item, depth + 1);
    return;
  }
  if (!isObject(value)) return;
  for (const key of Object.keys(value)) {
    if (isSecretKey(key)) {
      throw methodNotAllowed("剧本库写入参数包含密钥/凭据字段，已拒绝；请移除后再试");
    }
    assertNoSecretFields(value[key], depth + 1);
  }
}

function normalizeImportPayload(args) {
  let payload = args?.payload;
  if (typeof payload === "string") {
    const fallbackName = typeof args?.name === "string" ? args.name : "";
    payload = { name: fallbackName, text: payload };
  }
  if (!isObject(payload)) {
    throw invalidArgument("payload 必须是包含 name/text 的对象（或提供字符串 payload 与 name）");
  }
  const name = typeof payload.name === "string" ? payload.name : "";
  if (
    !name ||
    name.length > 200 ||
    name.trim() !== name ||
    name === "." ||
    name === ".." ||
    name.startsWith(".") ||
    name.endsWith(".") ||
    /[\\/:<>"|?*\u0000-\u001f\u007f]/.test(name) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(name)
  ) {
    throw invalidArgument("payload.name 必须是合法的不含路径分隔符的资源名");
  }
  const text = payload.text;
  if (typeof text !== "string" || text.trim().length === 0) {
    throw invalidArgument("payload.text 必须是非空字符串");
  }
  return Object.assign({}, payload, { name, text });
}

function safeListProjection(value) {
  if (!isObject(value)) return null;
  try {
    validateResourcePath(value.path, ["materials"], { rejectBinary: true });
  } catch {
    return null;
  }
  return {
    path: value.path,
    title: clipField(typeof value.title === "string" ? value.title : "", 300),
    sourceChars: Number.isFinite(value.sourceChars) ? value.sourceChars : 0,
    chunkCount: Number.isFinite(value.chunkCount) ? value.chunkCount : null,
    chapterCount: Number.isFinite(value.chapterCount) ? value.chapterCount : null,
  };
}

function scriptProjection(script, fallbackPath) {
  const s = isObject(script) ? script : {};
  return {
    path: typeof s.path === "string" && s.path ? s.path : fallbackPath,
    title: typeof s.title === "string" ? clipField(s.title, 300) : "",
    sourceChars: Number.isFinite(s.sourceChars) ? s.sourceChars : 0,
    chunkCount: Number.isFinite(s.chunkCount) ? s.chunkCount : null,
    chunkSize: Number.isFinite(s.chunkSize) ? s.chunkSize : null,
    importedAt: typeof s.importedAt === "string" ? clipField(s.importedAt, 80) : null,
  };
}

function recordFromScript(script, fallbackPath) {
  if (!isObject(script)) return null;
  const summary = scriptProjection(script, fallbackPath);
  return {
    summary,
    revision: stateRevision(summary),
    revisionTracked: false,
  };
}

function emptyRecord() {
  return { summary: null, revision: null, revisionTracked: false };
}

function extractScriptFromInfo(raw) {
  if (!isObject(raw)) return null;
  if (raw.script === null || raw.script === undefined) return null;
  if (isObject(raw.script)) return raw.script;
  return null;
}

function extractHostResources(raw) {
  if (Array.isArray(raw)) return raw;
  if (isObject(raw)) {
    if (Array.isArray(raw.resources)) return raw.resources;
    if (Array.isArray(raw.items)) return raw.items;
    if (isObject(raw.scriptLibrary) && Array.isArray(raw.scriptLibrary.resources)) {
      return raw.scriptLibrary.resources;
    }
  }
  throw new HostError("宿主 listResources 返回格式无法识别", { errorCode: "HOST_ERROR" });
}

function extractOutcomeItem(raw) {
  if (!isObject(raw)) return null;
  if (isObject(raw.source)) return raw.source;
  if (isObject(raw.script)) return raw.script;
  if (typeof raw.path === "string" || typeof raw.title === "string" || Number.isFinite(raw.sourceChars)) {
    return raw;
  }
  return null;
}

function extractSourceText(raw) {
  if (typeof raw === "string") return raw;
  if (!isObject(raw)) return null;
  if (typeof raw.text === "string") return raw.text;
  if (typeof raw.content === "string") return raw.content;
  if (typeof raw.source === "string") return raw.source;
  return null;
}

function outcomeProblems(item, postRecord, fallbackPath) {
  const problems = [];
  if (!postRecord) {
    problems.push("写后重读未找到剧本信息（写入可能未生效）");
    return problems;
  }
  const post = postRecord.summary;
  if (!isObject(item)) return problems;
  if (typeof item.path === "string" && item.path && post.path !== item.path) {
    problems.push("写后路径与宿主返回不一致（返回 " + item.path + "，重读 " + post.path + "）");
  }
  if (typeof item.title === "string" && post.title !== clipField(item.title, 300)) {
    problems.push("写后标题与宿主返回不一致");
  }
  if (Number.isFinite(item.sourceChars) && post.sourceChars !== item.sourceChars) {
    problems.push("写后 sourceChars 与宿主返回不一致");
  }
  if (Number.isFinite(item.chunkCount) && post.chunkCount !== item.chunkCount) {
    problems.push("写后 chunkCount 与宿主返回不一致");
  }
  return problems;
}

async function rpcScriptInfo(ctx, ref, sc) {
  const host = requireRpcHost(ctx);
  const callArgs = Object.assign({ path: ref }, scopeFields(sc));
  try {
    const raw = await host.rpc("getScriptInfo", callArgs);
    return extractScriptFromInfo(raw);
  } catch (error) {
    throw wrapHostError(error);
  }
}

async function safeScriptInfo(ctx, ref, sc) {
  try {
    return { ok: true, script: await rpcScriptInfo(ctx, ref, sc) };
  } catch (error) {
    return { ok: false, error: error instanceof HostError ? error : wrapHostError(error) };
  }
}

async function saveSnapshot(ctx, sc, target, revisionBefore, payload) {
  if (!ctx || !ctx.resourceSnapshots || typeof ctx.resourceSnapshots.save !== "function") {
    throw new HostError("资源快照不可用，已中止写入", { errorCode: "SNAPSHOT_FAILED" });
  }
  const selector = { domain, target, scope: snapshotScope(sc) };
  try {
    return await ctx.resourceSnapshots.save(
      Object.assign({}, selector, {
        revisionBefore: revisionBefore ?? null,
        payload: redactSecrets(payload),
      }),
    );
  } catch (error) {
    const code = error && typeof error.errorCode === "string" ? error.errorCode : "SNAPSHOT_FAILED";
    throw new HostError(redactMessage(error), { errorCode: code });
  }
}

async function removeSnapshotQuietly(ctx, sc, target, stamp) {
  if (!ctx || !ctx.resourceSnapshots || typeof ctx.resourceSnapshots.remove !== "function") return;
  try {
    await ctx.resourceSnapshots.remove({ domain, target, scope: snapshotScope(sc) }, stamp);
  } catch {
    // Keep the original write error; snapshot cleanup is best-effort.
  }
}

async function readSourceFile(ctx, relativePath) {
  const base =
    ctx && typeof ctx.resourcesDir === "string"
      ? ctx.resourcesDir
      : ctx && typeof ctx.dataDir === "string"
        ? path.join(ctx.dataDir, "data", "resources")
        : null;
  if (!base) throw new HostError("资源库目录不可用，无法读取剧本源文件", { errorCode: "TAVERN_UNREACHABLE" });
  const root = path.resolve(base);
  let rootReal;
  try {
    rootReal = await fs.realpath(root);
  } catch {
    throw invalidArgument("剧本源文件目录不存在或不可访问");
  }
  const candidate = path.resolve(root, ...relativePath.split("/"));
  const relLexical = path.relative(root, candidate);
  if (!relLexical || relLexical === ".." || relLexical.startsWith(".." + path.sep) || path.isAbsolute(relLexical)) {
    throw invalidArgument("剧本源路径越界: " + relativePath);
  }
  let targetReal;
  try {
    targetReal = await fs.realpath(candidate);
  } catch {
    throw invalidArgument("剧本源文件不存在: " + relativePath);
  }
  const relReal = path.relative(rootReal, targetReal);
  if (!relReal || relReal === ".." || relReal.startsWith(".." + path.sep) || path.isAbsolute(relReal)) {
    throw invalidArgument("剧本源路径越界（符号链接指向资源目录外）: " + relativePath);
  }
  let stat;
  try {
    stat = await fs.stat(targetReal);
  } catch {
    throw invalidArgument("剧本源文件不可访问: " + relativePath);
  }
  if (!stat.isFile()) throw invalidArgument("剧本源不是普通文件: " + relativePath);
  if (stat.size > MAX_SOURCE_FILE_BYTES) {
    throw invalidArgument("剧本源文件超过 32 MiB 只读上限: " + relativePath);
  }
  let buffer;
  try {
    buffer = await fs.readFile(targetReal);
  } catch {
    throw invalidArgument("剧本源文件读取失败: " + relativePath);
  }
  assertReadableTextBuffer(buffer, relativePath);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw invalidArgument("剧本源不是合法的 UTF-8 文本: " + relativePath);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text;
}

function assertReadableTextBuffer(buffer, relativePath) {
  if (!buffer || buffer.length === 0) return;
  const b = buffer;
  const bad = () => invalidArgument("剧本源不是可读的 UTF-8 文本文件: " + relativePath);
  if (
    (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) ||
    (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) ||
    (b.length >= 4 && b[0] === 0x00 && b[1] === 0x00 && b[2] === 0xfe && b[3] === 0xff) ||
    (b.length >= 4 && b[0] === 0xff && b[1] === 0xfe && b[2] === 0x00 && b[3] === 0x00)
  ) {
    throw bad();
  }
  for (let i = 0; i < b.length; i++) {
    if (b[i] === 0x00) throw bad();
  }
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) throw bad();
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) throw bad();
  if (b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) throw bad();
  if (b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) throw bad();
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05 || b[2] === 0x07)) throw bad();
  if (
    b.length >= 12 &&
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
  ) {
    throw bad();
  }
}

function buildListResponse(base, pageItems, startOffset, totalCount) {
  const build = (slice, count) => {
    const nextOffset = startOffset + count < totalCount ? startOffset + count : null;
    return {
      ok: true,
      action: "list",
      scope: base.scope,
      ...(base.scope === "session" ? { sessionId: base.sessionId } : {}),
      offset: startOffset,
      limit: base.limit,
      total: totalCount,
      items: slice,
      nextOffset,
      done: nextOffset === null,
      truncated: nextOffset !== null,
      revision: base.revision,
      revisionTracked: false,
      warnings: base.warnings,
    };
  };
  let response = build(pageItems, pageItems.length);
  if (byteLen(response) <= RESP_BUDGET) return response;
  let lo = 0;
  let hi = pageItems.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = build(pageItems.slice(0, mid), mid);
    if (byteLen(candidate) <= RESP_BUDGET) lo = mid;
    else hi = mid - 1;
  }
  return build(pageItems.slice(0, lo), lo);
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
    const cp = text.codePointAt(start);
    end = Math.min(text.length, start + (cp > 0xffff ? 2 : 1));
  }
  return end;
}

function buildSourceResponse(base, fullText, requestedOffset, limit) {
  const total = fullText.length;
  const startOffset = clampSourceStart(fullText, requestedOffset);
  const initialTake = Math.min(limit, Math.max(0, total - startOffset));
  const make = (count) => {
    const end = computeSourceEnd(fullText, startOffset, count);
    const text = redactSecrets(fullText.slice(startOffset, end));
    const nextOffset = end < total ? end : null;
    return {
      ok: true,
      action: "source",
      scope: base.scope,
      ...(base.scope === "session" ? { sessionId: base.sessionId } : {}),
      path: base.path,
      sourceOrigin: base.sourceOrigin,
      offset: startOffset,
      limit,
      sourceChars: total,
      text,
      nextOffset,
      done: nextOffset === null,
      truncated: nextOffset !== null,
      revision: base.revision,
      revisionTracked: false,
      warnings: base.warnings,
    };
  };
  let take = initialTake;
  let response = make(take);
  let guard = 0;
  while (byteLen(response) > RESP_BUDGET && take > 0 && guard < 100) {
    guard += 1;
    const end = computeSourceEnd(fullText, startOffset, take);
    const chunk = redactSecrets(fullText.slice(startOffset, end));
    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    const over = byteLen(response) - RESP_BUDGET;
    const avg = chunkBytes / Math.max(1, chunk.length);
    const reduction = Math.max(1, Math.min(take, Math.ceil(over / Math.max(1, avg)) + 16));
    take = Math.max(1, take - reduction);
    response = make(take);
  }
  return redactSecrets(response);
}

async function handleReadList(ctx, args, sc) {
  const { offset, limit } = readPaging(args, { defaultLimit: 20, maxLimit: 100, label: "list" });
  const host = requireRpcHost(ctx);
  const callArgs = sc.scope === "session" ? { sessionId: sc.sessionId } : {};
  let raw;
  try {
    raw = await host.rpc("listResources", callArgs);
  } catch (error) {
    throw wrapHostError(error);
  }
  const resources = extractHostResources(raw);
  const all = [];
  for (const item of resources) {
    const projected = safeListProjection(item);
    if (projected) all.push(projected);
  }
  all.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const revision = stateRevision(all);
  const pageItems = all.slice(offset, offset + limit);
  const response = buildListResponse(
    {
      scope: sc.scope,
      sessionId: sc.sessionId,
      limit,
      revision,
      warnings: scopeWarnings(sc),
    },
    pageItems,
    offset,
    all.length,
  );
  return redactSecrets(response);
}

async function handleReadInfo(ctx, args, sc) {
  const hasPath = args.path !== undefined;
  const hasCardPath = args.cardPath !== undefined;
  if (hasPath && hasCardPath) {
    throw invalidArgument("info 只能提供 path 或 cardPath 之一");
  }
  let ref;
  if (hasCardPath) {
    ref = validateCardPath(args.cardPath);
  } else if (hasPath) {
    if (typeof args.path === "string" && args.path.startsWith("cards/")) {
      ref = validateCardPath(args.path);
    } else {
      ref = validateResourcePath(args.path, ["materials", "scripts"], { rejectBinary: true });
    }
  } else {
    throw invalidArgument("info 需要提供 path（materials/...、scripts/... 或 cards/*.json）或 cardPath（cards/...json）");
  }
  const script = await rpcScriptInfo(ctx, ref, sc);
  if (!script) {
    return {
      ok: true,
      action: "info",
      scope: sc.scope,
      ...scopeFields(sc),
      path: ref,
      found: false,
      script: null,
      revision: null,
      revisionTracked: false,
      warnings: scopeWarnings(sc),
    };
  }
  const record = recordFromScript(script, ref);
  return redactSecrets({
    ok: true,
    action: "info",
    scope: sc.scope,
    ...scopeFields(sc),
    path: ref,
    found: true,
    script: record.summary,
    revision: record.revision,
    revisionTracked: false,
    warnings: scopeWarnings(sc),
  });
}

async function handleReadSource(ctx, args, sc) {
  if (args.cardPath !== undefined) {
    throw invalidArgument("source 只接受资源库剧本路径 path（materials/...），不接受 cardPath");
  }
  const scriptPath = validateResourcePath(args.path, ["materials"], { rejectBinary: true });
  const { offset, limit } = readPaging(args, {
    defaultLimit: 6000,
    maxLimit: 12000,
    label: "source",
  });
  const host = requireRpcHost(ctx);
  const callArgs = Object.assign({ path: scriptPath }, scopeFields(sc));
  let fullText = null;
  let sourceOrigin = "host-rpc";
  const warnings = scopeWarnings(sc);
  try {
    const raw = await host.rpc("getResource", callArgs);
    const text = extractSourceText(raw);
    if (text === null) {
      throw new HostError("宿主 getResource 未返回可读的 text 字段", { errorCode: "HOST_ERROR" });
    }
    fullText = text;
  } catch (error) {
    if (!isUnsupportedMethodError(error)) throw wrapHostError(error);
    fullText = await readSourceFile(ctx, scriptPath);
    sourceOrigin = "resource-file";
    warnings.push(FALLBACK_WARNING);
  }
  const startOffset = Math.min(offset, fullText.length);
  const revision = stateRevision({ path: scriptPath, sourceChars: fullText.length, text: fullText });
  return buildSourceResponse(
    {
      scope: sc.scope,
      sessionId: sc.sessionId,
      path: scriptPath,
      sourceOrigin,
      revision,
      warnings: uniqueWarnings(warnings),
    },
    fullText,
    startOffset,
    limit,
  );
}

async function handleWriteImport(ctx, args, sc, expectedRevision) {
  const payload = normalizeImportPayload(args);
  const host = requireRpcHost(ctx);
  const hasCardPath = args.cardPath !== undefined;
  let cardPath = null;
  let before = emptyRecord();
  let target;
  let method;
  let callArgs;

  if (hasCardPath) {
    cardPath = validateCardPath(args.cardPath);
    const beforeScript = await rpcScriptInfo(ctx, cardPath, sc);
    before = beforeScript ? recordFromScript(beforeScript, cardPath) : emptyRecord();
    assertRevision(before.revision, expectedRevision, { allowCreate: true, label: "script import" });
    target = cardPath;
    method = "importScript";
    callArgs = Object.assign({ cardPath, payload }, scopeFields(sc));
  } else {
    assertRevision(null, expectedRevision, { allowCreate: true, label: "script import" });
    target = "materials/" + payload.name;
    method = "importSource";
    callArgs = Object.assign({ payload }, scopeFields(sc));
  }

  const stamp = await saveSnapshot(ctx, sc, target, before.revision ?? null, {
    action: "import",
    mode: hasCardPath ? "card" : "library",
    target,
    name: payload.name,
    textBytes: Buffer.byteLength(payload.text, "utf8"),
    before: before.summary,
  });

  let raw;
  try {
    raw = await host.rpc(method, callArgs);
  } catch (error) {
    await removeSnapshotQuietly(ctx, sc, target, stamp);
    throw wrapHostError(error);
  }

  const item = extractOutcomeItem(raw);
  let resultPath = target;
  if (item && typeof item.path === "string" && item.path) {
    try {
      resultPath = validateResourcePath(item.path, ["materials", "scripts"], { rejectBinary: true });
    } catch {
      resultPath = cardPath || target;
    }
  }
  const postRef = cardPath || resultPath;
  const fallbackPath = resultPath || (cardPath || target);
  const postRead = await safeScriptInfo(ctx, postRef, sc);
  let postRecord = null;
  const problems = [];
  if (!postRead.ok) {
    problems.push("写后重读失败：" + postRead.error.message);
  } else if (!postRead.script) {
    problems.push("写后重读未找到剧本信息（写入可能未生效或不可见）");
  } else {
    postRecord = recordFromScript(postRead.script, fallbackPath);
    problems.push(...outcomeProblems(item, postRecord, fallbackPath));
  }
  const verified = problems.length === 0 && postRecord !== null;
  const changed = postRecord
    ? !isDeepStrictEqual(before.summary, postRecord.summary)
    : null;
  const warnings = uniqueWarnings(
    scopeWarnings(
      sc,
      problems.map((problem) => "写后验证失败：verified:false；" + problem),
    ),
  );
  return redactSecrets({
    ok: true,
    action: "import",
    scope: sc.scope,
    ...scopeFields(sc),
    snapshot: stamp,
    targetPath: resultPath,
    revisionBefore: before.revision ?? null,
    revisionAfter: postRecord ? postRecord.revision : null,
    revisionTracked: false,
    changed,
    verified,
    undoSupported: false,
    summaryBefore: before.summary ?? null,
    summaryAfter: postRecord ? postRecord.summary : null,
    warnings,
  });
}

async function handleWriteBind(ctx, args, sc, expectedRevision) {
  const cardPath = validateCardPath(args.cardPath);
  const scriptPath = validateResourcePath(args.path, ["materials", "scripts"], { rejectBinary: true });
  const host = requireRpcHost(ctx);
  const beforeScript = await rpcScriptInfo(ctx, cardPath, sc);
  const before = beforeScript ? recordFromScript(beforeScript, cardPath) : emptyRecord();
  assertRevision(before.revision, expectedRevision, { allowCreate: true, label: "script bind" });
  const stamp = await saveSnapshot(ctx, sc, cardPath, before.revision ?? null, {
    action: "bind",
    cardPath,
    path: scriptPath,
    before: before.summary,
  });
  let raw;
  try {
    raw = await host.rpc("bindScript", Object.assign({ cardPath, path: scriptPath }, scopeFields(sc)));
  } catch (error) {
    await removeSnapshotQuietly(ctx, sc, cardPath, stamp);
    throw wrapHostError(error);
  }
  const item = extractOutcomeItem(raw);
  let fallbackPath = cardPath;
  if (item && typeof item.path === "string") {
    try {
      fallbackPath = validateResourcePath(item.path, ["materials", "scripts"], { rejectBinary: true });
    } catch {
      fallbackPath = cardPath;
    }
  }
  const postRead = await safeScriptInfo(ctx, cardPath, sc);
  let postRecord = null;
  const problems = [];
  if (!postRead.ok) {
    problems.push("写后重读失败：" + postRead.error.message);
  } else if (!postRead.script) {
    problems.push("写后重读未找到角色卡绑定剧本信息（绑定可能未生效）");
  } else {
    postRecord = recordFromScript(postRead.script, fallbackPath);
    problems.push(...outcomeProblems(item, postRecord, fallbackPath));
  }
  const verified = problems.length === 0 && postRecord !== null;
  const changed = postRecord
    ? !isDeepStrictEqual(before.summary, postRecord.summary)
    : null;
  return redactSecrets({
    ok: true,
    action: "bind",
    scope: sc.scope,
    ...scopeFields(sc),
    snapshot: stamp,
    cardPath,
    path: scriptPath,
    revisionBefore: before.revision ?? null,
    revisionAfter: postRecord ? postRecord.revision : null,
    revisionTracked: false,
    changed,
    verified,
    undoSupported: false,
    summaryBefore: before.summary ?? null,
    summaryAfter: postRecord ? postRecord.summary : null,
    warnings: uniqueWarnings(
      scopeWarnings(
        sc,
        problems.map((problem) => "写后验证失败：verified:false；" + problem),
      ),
    ),
  });
}

async function verifyAbsentOutcome(ctx, ref, sc, before, raw, options) {
  const postRead = await safeScriptInfo(ctx, ref, sc);
  let after = null;
  const problems = [];
  if (!postRead.ok) {
    problems.push("写后重读失败：" + postRead.error.message);
  } else if (postRead.script) {
    after = recordFromScript(postRead.script, options.fallbackPath || ref);
    problems.push(options.stillPresentMessage);
  }
  if (isObject(raw)) {
    if (options.action === "unbind" && raw.unbound === false) {
      problems.push("宿主返回 unbound:false，解绑未生效");
    }
    if (options.action === "delete") {
      if (raw.deleted === false || raw.removed === false) {
        problems.push("宿主返回未删除标记");
      }
      if (typeof raw.deleted === "string" && raw.deleted !== ref) {
        problems.push("宿主返回的已删除路径与请求不一致");
      }
      if (typeof raw.removed === "string" && raw.removed !== ref) {
        problems.push("宿主返回的已删除路径与请求不一致");
      }
    }
  }
  const verified = problems.length === 0 && postRead.ok && !postRead.script;
  const changed = postRead.ok
    ? !isDeepStrictEqual(before.summary ?? null, after ? after.summary : null)
    : null;
  return {
    verified,
    changed,
    after,
    problems,
  };
}

async function handleWriteUnbind(ctx, args, sc, expectedRevision) {
  const cardPath = validateCardPath(args.cardPath);
  const host = requireRpcHost(ctx);
  const beforeScript = await rpcScriptInfo(ctx, cardPath, sc);
  const before = beforeScript ? recordFromScript(beforeScript, cardPath) : emptyRecord();
  assertRevision(before.revision, expectedRevision, { allowCreate: true, label: "script unbind" });
  const stamp = await saveSnapshot(ctx, sc, cardPath, before.revision ?? null, {
    action: "unbind",
    cardPath,
    before: before.summary,
  });
  let raw;
  try {
    raw = await host.rpc("deleteScript", Object.assign({ cardPath }, scopeFields(sc)));
  } catch (error) {
    await removeSnapshotQuietly(ctx, sc, cardPath, stamp);
    throw wrapHostError(error);
  }
  const outcome = await verifyAbsentOutcome(ctx, cardPath, sc, before, raw, {
    action: "unbind",
    fallbackPath: cardPath,
    stillPresentMessage: "写后角色卡仍绑定剧本，解绑未生效",
  });
  return redactSecrets({
    ok: true,
    action: "unbind",
    scope: sc.scope,
    ...scopeFields(sc),
    snapshot: stamp,
    cardPath,
    revisionBefore: before.revision ?? null,
    revisionAfter: outcome.after ? outcome.after.revision : null,
    revisionTracked: false,
    changed: outcome.changed,
    verified: outcome.verified,
    undoSupported: false,
    summaryBefore: before.summary ?? null,
    summaryAfter: outcome.after ? outcome.after.summary : null,
    warnings: uniqueWarnings(
      scopeWarnings(
        sc,
        outcome.problems.map((problem) => "写后验证失败：verified:false；" + problem),
      ),
    ),
  });
}

async function handleWriteDelete(ctx, args, sc, expectedRevision) {
  const scriptPath = validateResourcePath(args.path, ["materials"], { rejectBinary: false });
  const host = requireRpcHost(ctx);
  const beforeScript = await rpcScriptInfo(ctx, scriptPath, sc);
  if (!beforeScript) {
    throw invalidArgument("剧本不存在，无法删除: " + scriptPath);
  }
  const before = recordFromScript(beforeScript, scriptPath);
  assertRevision(before.revision, expectedRevision, { allowCreate: false, label: "script delete" });
  const stamp = await saveSnapshot(ctx, sc, scriptPath, before.revision ?? null, {
    action: "delete",
    path: scriptPath,
    before: before.summary,
  });
  let raw;
  try {
    raw = await host.rpc("deleteResource", Object.assign({ path: scriptPath }, scopeFields(sc)));
  } catch (error) {
    await removeSnapshotQuietly(ctx, sc, scriptPath, stamp);
    throw wrapHostError(error);
  }
  const outcome = await verifyAbsentOutcome(ctx, scriptPath, sc, before, raw, {
    action: "delete",
    fallbackPath: scriptPath,
    stillPresentMessage: "写后剧本仍可读，删除未生效",
  });
  return redactSecrets({
    ok: true,
    action: "delete",
    scope: sc.scope,
    ...scopeFields(sc),
    snapshot: stamp,
    path: scriptPath,
    revisionBefore: before.revision,
    revisionAfter: outcome.after ? outcome.after.revision : null,
    revisionTracked: false,
    changed: outcome.changed,
    verified: outcome.verified,
    undoSupported: false,
    summaryBefore: before.summary,
    summaryAfter: outcome.after ? outcome.after.summary : null,
    warnings: uniqueWarnings(
      scopeWarnings(
        sc,
        outcome.problems.map((problem) => "写后验证失败：verified:false；" + problem),
      ),
    ),
  });
}

const READ_TOOL = {
  name: "tavern_script_read",
  description:
    "读取酒馆剧本库（作用域 global 或 session；session 仍在全局资源库并透传 sessionId）。" +
    "action=list 分页列出 materials/ 下可读剧本摘要（过滤二进制/非剧本资源）；" +
    "action=info 按 path（materials/... 或 scripts/...）或 cardPath（cards/*.json 已绑定剧本）读取剧本摘要与 revision；" +
    "action=source 按 path（materials/...）读取剧本文本并支持 offset/limit 字符分页，优先宿主 getResource RPC，无该能力时回退只读资源文件分页并标记 sourceOrigin=resource-file。" +
    "响应通常包含 total/nextOffset/done/truncated 与 revision；revision 为本地 stateRevision（revisionTracked:false）。单页响应对齐 30720 字节预算。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: {
        type: "string",
        enum: READ_ACTIONS,
        description: "list=列出剧本摘要；info=读取剧本摘要/revision；source=读取剧本文本（字符分页）。",
      },
      scope: {
        type: "string",
        enum: SCOPES,
        description: "必填。global=全局剧本库；session=会话作用域（需 sessionId，当前宿主存储仍为全局）。",
      },
      sessionId: {
        type: "string",
        description: "scope=session 时必填；scope=global 时不得提供。",
      },
      path: {
        type: "string",
        description: "info/source 的剧本资源路径（materials/... 或 scripts/...；source 仅支持 materials/...）。不接受绝对路径、反斜杠、盘符或 .. 穿越。",
      },
      cardPath: {
        type: "string",
        description: "info 可选：cards/<角色名>.json，读取该角色卡当前绑定的剧本摘要；不能与 path 同时提供。",
      },
      offset: {
        type: "integer",
        minimum: 0,
        default: 0,
        description: "list 的条目光标或 source 的字符偏移；必须为非负安全整数。",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 12000,
        description: "list 默认 20、最大 100 条；source 默认 6000、最大 12000 字符。实际分页还会按 30720 字节响应预算收缩。",
      },
    },
    required: ["action", "scope"],
  },
  handler: async (ctx, args) => {
    const input = isObject(args) ? args : {};
    if (typeof input.action !== "string" || !READ_ACTIONS.includes(input.action)) {
      throw methodNotAllowed("剧本读取 action 必须是 list、info 或 source");
    }
    const sc = resolveScope(input);
    let result;
    if (input.action === "list") result = await handleReadList(ctx, input, sc);
    else if (input.action === "info") result = await handleReadInfo(ctx, input, sc);
    else result = await handleReadSource(ctx, input, sc);
    return toolResult(result);
  },
};

const WRITE_TOOL = {
  name: "tavern_script_write",
  description:
    "写入酒馆剧本库（必须显式 scope、confirm:true 与 expectedRevision；所有写入仅经宿主 RPC，不直接写磁盘）。" +
    "action=import 从 payload {name,text} 导入剧本文本（通用库走 importSource；提供 cardPath 时走 importScript 导入到该角色卡，expectedRevision:null 仅用于新建/未绑定）；" +
    "action=bind 将 cardPath 绑定到 path（materials/... 或 scripts/...；session 必须提供 sessionId）；" +
    "action=unbind 通过宿主 deleteScript 解除 cardPath 当前绑定；" +
    "action=delete 通过宿主 deleteResource 删除 materials/... 剧本资源。" +
    "写前保存资源快照（失败自动移除），写后重读校验并返回 verified/changed；宿主无原生 revision，使用本地 stateRevision（revisionTracked:false，best-effort）并在 warnings 说明未验证项；undoSupported:false。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: {
        type: "string",
        enum: WRITE_ACTIONS,
        description: "import=导入剧本；bind=把剧本绑定到角色卡；unbind=解除角色卡剧本绑定；delete=删除资源库剧本。",
      },
      scope: {
        type: "string",
        enum: SCOPES,
        description: "必填。global 或 session；scope=global 时不得提供 sessionId。",
      },
      sessionId: {
        type: "string",
        description: "scope=session 时必填（bind 会话绑定必需），并随宿主 RPC 透传。",
      },
      cardPath: {
        type: "string",
        description: "cards/<角色名>.json。import 可选（提供则导入并绑定到该角色卡）；bind/unbind 必填。",
      },
      path: {
        type: "string",
        description: "资源路径：import 无 cardPath 时不需要；bind 必填（materials/... 或 scripts/...）；delete 必填（materials/...）；unbind 不需要。",
      },
      payload: {
        type: "object",
        additionalProperties: true,
        description: "import 必填：{name: 合法资源名（不含路径分隔符）, text: 非空剧本文本}；也兼容字符串 payload + name 参数。禁止包含密钥/凭据字段。",
        properties: {
          name: { type: "string" },
          text: { type: "string" },
        },
        required: ["name", "text"],
      },
      name: {
        type: "string",
        description: "仅当 payload 为字符串时可用作资源名。",
      },
      expectedRevision: {
        type: ["string", "null"],
        description: "必填。读取结果中的 revision（sha256:<64位小写十六进制> 或 64 位十六进制）原样传入；仅新建/不存在场景显式传 null，其余必须严格匹配否则 REVISION_CONFLICT。",
      },
      confirm: {
        type: "boolean",
        description: "必填 true；所有剧本库写入（含 import/bind/unbind/delete）都需显式确认。",
      },
    },
    required: ["action", "scope", "expectedRevision", "confirm"],
  },
  handler: async (ctx, args) => {
    const input = isObject(args) ? args : {};
    if (typeof input.action !== "string" || !WRITE_ACTIONS.includes(input.action)) {
      throw methodNotAllowed("剧本写入 action 必须是 import、bind、unbind 或 delete");
    }
    const sc = resolveScope(input);
    requireConfirm(input, "剧本库写入（" + input.action + "）");
    const expectedRevision = expectedRevisionFrom(input);
    assertNoSecretFields(input);
    let result;
    if (input.action === "import") {
      result = await handleWriteImport(ctx, input, sc, expectedRevision);
    } else if (input.action === "bind") {
      result = await handleWriteBind(ctx, input, sc, expectedRevision);
    } else if (input.action === "unbind") {
      result = await handleWriteUnbind(ctx, input, sc, expectedRevision);
    } else {
      result = await handleWriteDelete(ctx, input, sc, expectedRevision);
    }
    return toolResult(result);
  },
};

export const tools = (ctx) => [
  {
    ...READ_TOOL,
    handler: (args) => READ_TOOL.handler(ctx, args),
  },
  {
    ...WRITE_TOOL,
    handler: (args) => WRITE_TOOL.handler(ctx, args),
  },
];
