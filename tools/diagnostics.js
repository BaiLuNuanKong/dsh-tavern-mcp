import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { HostError } from "../lib/host.js";
import { BUDGET, toolResult } from "../lib/budget.js";
import { isSecretKey, parseScope } from "../lib/guards.js";

export const domain = "diagnostics";

const RESP_BUDGET = BUDGET - 2048;
const ACTIONS = ["inventory", "compatibility", "patch-status", "patch-client", "export-logs"];
const SCOPES = ["global", "session"];
const ALLOWED_SCOPES = {
  inventory: ["global", "session"],
  compatibility: ["global"],
  "patch-status": ["global"],
  "patch-client": ["global"],
  "export-logs": ["session"],
};

const methodNotAllowed = (message) => new HostError(message, { errorCode: "METHOD_NOT_ALLOWED" });
const invalidArgument = (message) => new HostError(message, { errorCode: "INVALID_ARGUMENT" });
const hostError = (message) => new HostError(message, { errorCode: "HOST_ERROR" });

function asArgs(raw) {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

function intArg(value, { name, def, min, max }) {
  if (value === undefined) return def;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw invalidArgument(`${name} 必须是 ${min} 到 ${max} 之间的整数`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

// lib/guards.js redactSecrets() replaces a whole string once it finds a single
// token=/cookie segment. Logs and diagnostic text need surrounding context, so
// this module redacts only the sensitive value in place and keeps the rest.
const SECRET_KEY_SOURCE =
  "[A-Za-z0-9_-]*(?:token|secret)[A-Za-z0-9_-]*|api[_-]?key|x-api-key|password|passwd|proxy-authorization|authorization|set-cookie|cookie";
const QUOTED_DOUBLE_SECRET_RE = new RegExp(
  `("(?:${SECRET_KEY_SOURCE})"\\s*:\\s*)"(?:\\\\.|[^"\\\\\\r\\n])*"`,
  "gi",
);
const QUOTED_SINGLE_SECRET_RE = new RegExp(
  `('(?:${SECRET_KEY_SOURCE})'\\s*:\\s*)'(?:\\\\.|[^'\\\\\\r\\n])*'`,
  "gi",
);
const KEY_DOUBLE_VALUE_RE = new RegExp(
  `(\\b(?:${SECRET_KEY_SOURCE})\\b["']?\\s*[:=]\\s*)"(?:\\\\.|[^"\\\\\\r\\n])*"`,
  "gi",
);
const KEY_SINGLE_VALUE_RE = new RegExp(
  `(\\b(?:${SECRET_KEY_SOURCE})\\b["']?\\s*[:=]\\s*)'(?:\\\\.|[^'\\\\\\r\\n])*'`,
  "gi",
);
const INLINE_HEADER_RE = /\b(proxy-authorization|authorization|set-cookie|cookie)(\s*[:=]\s*)[^\r\n]*/gi;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const INLINE_KV_RE =
  /(\b(?:[A-Za-z0-9_-]*token|[A-Za-z0-9_-]*secret|api[_-]?key|x-api-key|password|passwd|proxy-authorization|authorization|set-cookie|cookie)\b["']?\s*[:=]\s*)(["']?)([^\s"'&;,}\r\n]+)/gi;

function redactText(text) {
  if (typeof text !== "string" || text.length === 0) return text;
  // Quoted keys/values (JSON, JSONL, embedded JSON): consume the whole quoted
  // value, including cookie pairs separated by semicolons and escaped quotes.
  let out = text.replace(QUOTED_DOUBLE_SECRET_RE, (_m, prefix) => `${prefix}"[redacted]"`);
  out = out.replace(QUOTED_SINGLE_SECRET_RE, (_m, prefix) => `${prefix}'[redacted]'`);
  out = out.replace(KEY_DOUBLE_VALUE_RE, (_m, prefix) => `${prefix}"[redacted]"`);
  out = out.replace(KEY_SINGLE_VALUE_RE, (_m, prefix) => `${prefix}'[redacted]'`);
  out = out.replace(INLINE_HEADER_RE, (_m, name, sep) => `${name}${sep}[redacted]`);
  out = out.replace(AUTH_SCHEME_RE, (_m, scheme) => `${scheme} [redacted]`);
  out = out.replace(INLINE_KV_RE, (_m, prefix, quote) => `${prefix}${quote}[redacted]`);
  return out;
}

function redactDeep(value, seen = new WeakSet()) {
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value.toISOString();
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  let out;
  if (Array.isArray(value)) {
    out = value.map((item) => redactDeep(item, seen));
  } else {
    out = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = isSecretKey(key) ? "[redacted]" : redactDeep(val, seen);
    }
  }
  seen.delete(value);
  return out;
}

// ---------------------------------------------------------------------------
// Response budget helpers
// ---------------------------------------------------------------------------

function byteLengthOf(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function fits(value) {
  return byteLengthOf(value) <= RESP_BUDGET;
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

// Return an end offset that never splits a UTF-16 surrogate pair.
function safeSliceEnd(text, end) {
  let out = Math.max(0, Math.min(text.length, end));
  if (out > 0 && out < text.length && isHighSurrogate(text.charCodeAt(out - 1)) && isLowSurrogate(text.charCodeAt(out))) {
    out -= 1;
  }
  return out;
}

// Return a start offset that never splits a UTF-16 surrogate pair.
function safeSliceStart(text, start) {
  let out = Math.max(0, Math.min(text.length, start));
  if (out > 0 && out < text.length && isHighSurrogate(text.charCodeAt(out - 1)) && isLowSurrogate(text.charCodeAt(out))) {
    out += 1;
  }
  return out;
}

function truncateChars(text, maxChars) {
  if (text.length <= maxChars) return text;
  return text.slice(0, safeSliceEnd(text, maxChars));
}

// Surrogate-safe equivalent of lib/budget.js clipText.
function clipTextSafe(text, from, maxChars, byteBudget = BUDGET - 2048) {
  const totalChars = text.length;
  const start = safeSliceStart(text, from);
  if (start >= totalChars) {
    return { text: "", from: start, to: totalChars, totalChars, done: true };
  }
  let to = Math.min(totalChars, start + Math.max(1, maxChars));
  to = safeSliceEnd(text, to);
  if (to === start) {
    // Always consume at least one full code point so paging makes progress.
    const codePoint = text.codePointAt(start);
    to = Math.min(totalChars, start + (codePoint > 0xffff ? 2 : 1));
  }
  let slice = text.slice(start, to);
  const budget = Math.max(1, byteBudget);
  while (Buffer.byteLength(slice, "utf8") > budget && to > start) {
    const width = to - start;
    let next = safeSliceEnd(text, start + Math.max(0, width - Math.max(1, Math.ceil(width / 4))));
    if (next <= start) {
      const codePoint = text.codePointAt(start);
      next = Math.min(totalChars, start + (codePoint > 0xffff ? 2 : 1));
    }
    if (next >= to) break;
    to = next;
    slice = text.slice(start, to);
  }
  return { text: slice, from: start, to, totalChars, done: to >= totalChars };
}

const SHRINK_STRING_CHARS = 1024;
const SHRINK_ARRAY_ITEMS = 50;

function shrinkDeep(value, seen = new WeakSet()) {
  if (typeof value === "string") {
    if (value.length > SHRINK_STRING_CHARS) {
      return `${truncateChars(value, SHRINK_STRING_CHARS)}…[已截断 ${value.length - SHRINK_STRING_CHARS} 字符]`;
    }
    return value;
  }
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  let out;
  if (Array.isArray(value)) {
    out = value.slice(0, SHRINK_ARRAY_ITEMS).map((item) => shrinkDeep(item, seen));
    if (value.length > SHRINK_ARRAY_ITEMS) {
      out.push(`…[已截断 ${value.length - SHRINK_ARRAY_ITEMS} 项]`);
    }
  } else {
    out = {};
    for (const [key, val] of Object.entries(value)) out[key] = shrinkDeep(val, seen);
  }
  seen.delete(value);
  return out;
}

// Last-resort fit for small metadata payloads (compatibility, patch-status,
// patch-client fallback, export metadata). Inventory and patch-client paging
// do their own budget-aware trimming so offsets stay truthful.
function budgeted(payload) {
  if (fits(payload)) return payload;
  const shrunk = shrinkDeep(payload);
  if (shrunk && typeof shrunk === "object" && !Array.isArray(shrunk)) {
    shrunk.truncated = true;
    if (!Array.isArray(shrunk.warnings)) shrunk.warnings = [];
    shrunk.warnings = [...shrunk.warnings, "响应超出 30720 字节上限，超长字段已截断"];
    if (fits(shrunk)) return shrunk;
  }
  const warnings = Array.isArray(payload?.warnings)
    ? payload.warnings.slice(0, 3).map((w) => truncateChars(redactText(String(w)), 200))
    : [];
  return {
    ok: payload?.ok === true,
    action: payload?.action,
    scope: payload?.scope,
    truncated: true,
    warnings: [...warnings, "响应超出 30720 字节上限，内容已省略"],
  };
}

// ---------------------------------------------------------------------------
// Host RPC bridge
// ---------------------------------------------------------------------------

function hostErrorMessage(err) {
  const raw = typeof err?.message === "string" && err.message.length > 0 ? err.message : String(err ?? "未知宿主错误");
  return { raw, safe: truncateChars(redactText(raw), 1000) };
}

async function callHost(ctx, method, args) {
  const host = ctx?.host;
  if (!host || typeof host.rpc !== "function") {
    throw methodNotAllowed("宿主 RPC 接口不可用（ctx.host.rpc 缺失）");
  }
  let resp;
  try {
    resp = await host.rpc(method, args);
  } catch (err) {
    const { raw, safe } = hostErrorMessage(err);
    let code = typeof err?.errorCode === "string" && err.errorCode.length > 0 ? err.errorCode : null;
    if (!code) {
      code = /unknown method|no such method|method not found|method not allowed|not allowed|unsupported|not implemented|未实现|不支持|未知方法|不存在|未找到/i.test(raw)
        ? "METHOD_NOT_ALLOWED"
        : "HOST_ERROR";
    }
    throw new HostError(safe, { errorCode: code, httpStatus: err?.httpStatus });
  }
  return resp;
}

// ---------------------------------------------------------------------------
// inventory
// ---------------------------------------------------------------------------

function computeInventoryTotals(rows) {
  let loaded = 0;
  let archived = 0;
  let knownDiskBytes = 0;
  let unknownDiskSize = 0;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    if (row.loaded === true) loaded++;
    if (row.archived === true) archived++;
    if (typeof row.diskBytes === "number" && Number.isFinite(row.diskBytes)) knownDiskBytes += row.diskBytes;
    else unknownDiskSize++;
  }
  return { sessions: rows.length, loaded, archived, knownDiskBytes, unknownDiskSize };
}

async function runInventory(ctx, args, scopeInfo) {
  const offset = intArg(args.offset, { name: "offset", def: 0, min: 0, max: Number.MAX_SAFE_INTEGER });
  const limit = intArg(args.limit, { name: "limit", def: 20, min: 1, max: 100 });
  const resp = await callHost(ctx, "getSessionInventory", {});
  const allRawRows = Array.isArray(resp?.rows) ? resp.rows : [];
  const scopedRows =
    scopeInfo.scope === "session"
      ? allRawRows.filter((row) => row && typeof row === "object" && row.sessionId === scopeInfo.sessionId)
      : allRawRows;

  let totals;
  if (
    scopeInfo.scope === "global" &&
    resp?.totals &&
    typeof resp.totals === "object" &&
    !Array.isArray(resp.totals)
  ) {
    totals = redactDeep(resp.totals);
  } else {
    totals = computeInventoryTotals(scopedRows);
  }
  let memory = redactDeep(resp?.memory ?? null);
  let capturedAt = redactDeep(resp?.capturedAt ?? null);
  const sessionField = scopeInfo.scope === "session" ? { sessionId: scopeInfo.sessionId } : {};

  let rows = redactDeep(scopedRows.slice(offset, offset + limit));
  let fieldTrimmed = false;
  let droppedRows = false;
  let emptyPage = false;

  const build = () => {
    const nextOffset =
      !emptyPage && rows.length > 0 && offset + rows.length < scopedRows.length ? offset + rows.length : null;
    const truncated = nextOffset !== null || fieldTrimmed || droppedRows || emptyPage;
    const warnings = [];
    if (fieldTrimmed) warnings.push("部分字段超出显示上限，已截断显示");
    if (droppedRows) warnings.push("响应超出 30720 字节上限，已缩减本页行数；可用 offset/limit 继续分页");
    if (emptyPage) warnings.push("该页内容超出 30720 字节上限，无法展示；请改用更小的 limit 或按会话筛选");
    return {
      ok: true,
      action: "inventory",
      scope: scopeInfo.scope,
      ...sessionField,
      capturedAt,
      totals,
      memory,
      total: scopedRows.length,
      offset,
      limit,
      rows,
      nextOffset,
      truncated,
      warnings,
    };
  };

  let payload = build();
  if (!fits(payload)) {
    rows = shrinkDeep(rows);
    fieldTrimmed = true;
    payload = build();
    let guard = 0;
    while (!fits(payload) && rows.length > 1 && guard < 100) {
      rows = rows.slice(0, -1);
      droppedRows = true;
      payload = build();
      guard++;
    }
    if (!fits(payload)) {
      totals = shrinkDeep(totals);
      memory = shrinkDeep(memory);
      capturedAt = shrinkDeep(capturedAt);
      fieldTrimmed = true;
      payload = build();
    }
    if (!fits(payload)) {
      rows = [];
      emptyPage = true;
      payload = build();
    }
  }
  return payload;
}

// ---------------------------------------------------------------------------
// export-logs
// ---------------------------------------------------------------------------

function decodeExportPayload(resp) {
  if (resp === null || resp === undefined) return null;
  if (Buffer.isBuffer(resp)) {
    return resp.length > 0 ? { filename: "tavern-logs.json", buffer: resp } : null;
  }
  if (typeof resp !== "object") return null;
  const filename = typeof resp.filename === "string" ? resp.filename : "tavern-logs.json";

  if (typeof resp.base64 === "string" && resp.base64.trim().length > 0) {
    let clean = resp.base64.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
    if (clean.length === 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
      throw hostError("宿主返回的日志导出 base64 内容无效");
    }
    while (clean.length % 4 !== 0) clean += "=";
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
      throw hostError("宿主返回的日志导出 base64 内容无效");
    }
    const buffer = Buffer.from(clean, "base64");
    return buffer.length > 0 ? { filename, buffer } : null;
  }
  if (typeof resp.text === "string") {
    const buffer = Buffer.from(resp.text, "utf8");
    return buffer.length > 0 ? { filename, buffer } : null;
  }
  if (typeof resp.content === "string") {
    const buffer = Buffer.from(resp.content, "utf8");
    return buffer.length > 0 ? { filename, buffer } : null;
  }
  if (Buffer.isBuffer(resp.buffer)) {
    return resp.buffer.length > 0 ? { filename, buffer: resp.buffer } : null;
  }
  if (resp.buffer instanceof Uint8Array) {
    const buffer = Buffer.from(resp.buffer);
    return buffer.length > 0 ? { filename, buffer } : null;
  }
  if (resp.buffer && typeof resp.buffer === "object" && resp.buffer.type === "Buffer" && Array.isArray(resp.buffer.data)) {
    const buffer = Buffer.from(resp.buffer.data);
    return buffer.length > 0 ? { filename, buffer } : null;
  }
  if (resp.type === "Buffer" && Array.isArray(resp.data)) {
    const buffer = Buffer.from(resp.data);
    return buffer.length > 0 ? { filename, buffer } : null;
  }
  return null;
}

function sanitizeExportBuffer(buffer) {
  const raw = buffer.toString("utf8").replace(/^\uFEFF/, "");
  if (raw.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(raw);
    return { buffer: Buffer.from(JSON.stringify(redactDeep(parsed)), "utf8"), isJson: true };
  } catch {
    // Not a single JSON document: handle JSONL/multi-object logs line by line.
  }
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const hasFinalEol = /\r?\n$/.test(raw);
  const lines = raw.split(/\r?\n/);
  if (hasFinalEol) lines.pop();
  let parsedLines = 0;
  let nonEmptyLines = 0;
  let allJson = true;
  const out = lines.map((line) => {
    if (line.trim().length === 0) return line;
    nonEmptyLines += 1;
    try {
      const parsed = JSON.parse(line);
      parsedLines += 1;
      return JSON.stringify(redactDeep(parsed));
    } catch {
      allJson = false;
      return redactText(line);
    }
  });
  const isJson = nonEmptyLines > 0 && parsedLines === nonEmptyLines && allJson;
  return { buffer: Buffer.from(out.join(eol) + (hasFinalEol ? eol : ""), "utf8"), isJson };
}

function buildExportFilename(rawFilename, isJson, sha256) {
  let base = typeof rawFilename === "string" ? rawFilename : "";
  base = base.replace(/\0/g, "").split(/[\\/]/).pop() || "";
  base = redactText(base);
  base = base
    .replace(/[^\p{L}\p{N}._-]+/gu, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/^[._]+/, "")
    .replace(/[._]+$/, "");
  const extMatch = base.match(/\.(json|log|txt)$/i);
  const ext = extMatch ? `.${extMatch[1].toLowerCase()}` : isJson ? ".json" : ".log";
  let stem = extMatch ? base.slice(0, -extMatch[0].length) : base;
  stem = stem
    .replace(/\.{2,}/g, "_")
    .replace(/^[._]+/, "")
    .replace(/[._]+$/, "");
  if (stem.length > 60) stem = truncateChars(stem, 60);
  stem = stem.replace(/[._]+$/, "") || "tavern-logs";
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  let name = `${stamp}-${sha256.slice(0, 8)}-${stem}${ext}`;
  if (name.length > 120) name = `${stamp}-${sha256.slice(0, 8)}-${truncateChars(stem, 40)}${ext}`;
  if (name.includes("..") || name.includes("/") || name.includes("\\")) {
    name = `${stamp}-${sha256.slice(0, 8)}-tavern-logs${ext}`;
  }
  return name;
}

function prepareSafeExportDir(stateDir) {
  const root = resolve(stateDir);
  mkdirSync(root, { recursive: true });
  const base = realpathSync.native(root);
  let currentReal = base;
  let currentLexical = root;
  for (const part of ["exports", "diagnostics"]) {
    const nextLexical = join(currentLexical, part);
    const expectedReal = join(currentReal, part);
    let lst;
    try {
      lst = lstatSync(nextLexical);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
      try {
        mkdirSync(nextLexical);
      } catch (mkErr) {
        if (mkErr?.code !== "EEXIST") throw mkErr;
      }
      lst = lstatSync(nextLexical);
    }
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw invalidArgument("导出目录路径包含符号链接或非目录组件，已拒绝访问");
    }
    const real = realpathSync.native(nextLexical);
    if (real !== expectedReal) {
      throw invalidArgument("导出目录路径包含符号链接/联接点或越界，已拒绝写入");
    }
    const rel = relative(base, real);
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
      throw invalidArgument("导出目录路径越界，已拒绝写入");
    }
    currentReal = real;
    currentLexical = nextLexical;
  }
  return currentLexical;
}

async function runExportLogs(ctx, scopeInfo) {
  const sessionId = scopeInfo.sessionId;
  // The host handler accepts {sessionId}; never request delivery=url because
  // that returns a tokenized download URL which must not reach the model.
  const resp = await callHost(ctx, "exportTavernLogs", { sessionId });
  const decoded = decodeExportPayload(resp);
  if (!decoded) throw hostError("宿主返回的日志导出内容为空或缺少可读内容");

  const sanitized = sanitizeExportBuffer(decoded.buffer);
  if (!sanitized) throw hostError("宿主返回的日志导出内容为空");

  const stateDir = ctx?.stateDir;
  if (typeof stateDir !== "string" || stateDir.trim().length === 0) {
    throw invalidArgument("stateDir 不可用，无法写入日志导出");
  }
  const safeBuffer = sanitized.buffer;
  const sha256 = createHash("sha256").update(safeBuffer).digest("hex");
  let filename = buildExportFilename(decoded.filename, sanitized.isJson, sha256);
  let exportsDir = "";
  let fullPath = "";

  const warnings = [];
  let verified = false;
  let wrote = false;
  try {
    exportsDir = prepareSafeExportDir(stateDir);
    const ensureContained = (candidate) => {
      const rel = relative(exportsDir, candidate);
      if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
        throw invalidArgument("导出路径越界，已拒绝写入");
      }
    };
    const ext = extname(filename);
    const stem = filename.slice(0, filename.length - ext.length);
    for (let attempt = 0; attempt < 100; attempt++) {
      const candidateName = attempt === 0 ? filename : `${stem}-${attempt}${ext}`;
      const candidate = resolve(exportsDir, candidateName);
      ensureContained(candidate);
      try {
        // O_EXCL ("wx") never follows or overwrites an existing file/symlink.
        writeFileSync(candidate, safeBuffer, { flag: "wx" });
        fullPath = candidate;
        filename = basename(candidate);
        wrote = true;
        break;
      } catch (writeErr) {
        if (writeErr?.code === "EEXIST") continue;
        throw writeErr;
      }
    }
    if (!wrote) throw new HostError("同名导出文件过多，无法写入", { errorCode: "IO_ERROR" });
    const reread = readFileSync(fullPath);
    const rereadHash = createHash("sha256").update(reread).digest("hex");
    verified = reread.length === safeBuffer.length && rereadHash === sha256;
    if (!verified) warnings.push("导出文件写入后校验不一致，请检查磁盘并重新导出");
  } catch (err) {
    if (err instanceof HostError) throw err;
    if (wrote && fullPath) {
      try {
        unlinkSync(fullPath);
      } catch {
        // best-effort cleanup of a failed local export
      }
    }
    throw new HostError("写入日志导出文件失败: " + truncateChars(redactText(String(err?.message ?? err)), 500), {
      errorCode: "IO_ERROR",
    });
  }

  return budgeted({
    ok: true,
    action: "export-logs",
    scope: "session",
    sessionId,
    filename,
    path: fullPath,
    bytes: safeBuffer.length,
    sha256,
    redacted: true,
    truncated: false,
    verified,
    warnings,
  });
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

async function runDiagnostics(ctx, rawArgs) {
  const args = asArgs(rawArgs);
  const action = args.action;
  if (typeof action !== "string" || !ACTIONS.includes(action)) {
    throw methodNotAllowed("action 无效：必须是 inventory、compatibility、patch-status、patch-client 或 export-logs 之一");
  }
  const scopeInfo = parseScope(args, { allowed: ALLOWED_SCOPES[action] });

  switch (action) {
    case "inventory":
      return runInventory(ctx, args, scopeInfo);

    case "compatibility": {
      const resp = await callHost(ctx, "getHostCompatibility", {});
      return budgeted({
        ok: true,
        action,
        scope: "global",
        compatibility: redactDeep(resp?.compatibility ?? null),
        truncated: false,
        warnings: [],
      });
    }

    case "patch-status": {
      const resp = await callHost(ctx, "getSessionPatchStatus", {});
      return budgeted({
        ok: true,
        action,
        scope: "global",
        patch: redactDeep(resp?.patch ?? null),
        truncated: false,
        warnings: [],
      });
    }

    case "patch-client": {
      const offset = intArg(args.offset, { name: "offset", def: 0, min: 0, max: Number.MAX_SAFE_INTEGER });
      const limit = intArg(args.limit, { name: "limit", def: 6000, min: 1, max: 12000 });
      const resp = await callHost(ctx, "getSessionPatchClient", {});
      const skipped = resp?.skipped === true;
      const source = redactText(typeof resp?.source === "string" ? resp.source : "");
      const rawReason = typeof resp?.reason === "string" ? resp.reason : null;
      const reason = rawReason === null ? null : truncateChars(redactText(rawReason), 1000);
      const warnings = rawReason !== null && rawReason.length > 1000 ? ["宿主返回的原因过长，已截断显示"] : [];

      let clipBudget = RESP_BUDGET - 1024;
      let page = null;
      for (let attempt = 0; attempt < 8; attempt++) {
        const clip = clipTextSafe(source, offset, limit, Math.max(1, clipBudget));
        const candidate = {
          ok: true,
          action,
          scope: "global",
          source: clip.text,
          skipped,
          ...(reason !== null ? { reason } : {}),
          offset: clip.from,
          limit,
          totalChars: clip.totalChars,
          nextOffset: clip.done ? null : clip.to,
          truncated: !clip.done,
          warnings,
        };
        const size = byteLengthOf(candidate);
        if (size <= RESP_BUDGET) {
          page = candidate;
          break;
        }
        const sourceBytes = Buffer.byteLength(clip.text, "utf8");
        const reduced = Math.min(clipBudget - (size - RESP_BUDGET) - 256, Math.floor(sourceBytes * 0.7));
        if (sourceBytes === 0 || reduced < 1) break;
        clipBudget = reduced;
      }
      if (!page) {
        page = {
          ok: true,
          action,
          scope: "global",
          source: "",
          skipped,
          ...(reason !== null ? { reason } : {}),
          offset,
          limit,
          totalChars: source.length,
          nextOffset: null,
          truncated: true,
          warnings: [...warnings, "响应超出 30720 字节上限，无法返回源码片段"],
        };
      }
      return page;
    }

    case "export-logs":
      return runExportLogs(ctx, scopeInfo);

    default:
      throw methodNotAllowed("不支持的 action");
  }
}

export const tools = (ctx) => [
  {
    name: "tavern_diagnostics",
    description:
      "诊断与日志导出（只读宿主 RPC，日志导出会脱敏写入 MCP 状态目录）：" +
      "action=inventory 读取会话清单（可加 scope=session + sessionId 筛选），" +
      "compatibility 查看宿主兼容性，patch-status 查看会话补丁状态，" +
      "patch-client 分页读取补丁客户端源码，export-logs 导出脱敏日志（必须 scope=session + sessionId，返回路径、字节数与 sha256，不返回日志正文）。" +
      "必须显式指定 action 与 scope；不会修改 Tavern 数据或资源。",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ACTIONS,
          description: "诊断动作：inventory | compatibility | patch-status | patch-client | export-logs",
        },
        scope: {
          type: "string",
          enum: SCOPES,
          description: "显式作用域：global（宿主/清单级）或 session（必须同时提供 sessionId）",
        },
        sessionId: {
          type: "string",
          description: "会话 ID；scope=session 时必填，inventory 按会话筛选，export-logs 导出该会话绑定酒馆对话的日志",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "分页起始偏移（inventory 按行，默认 0；patch-client 按字符，默认 0）",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 12000,
          description: "分页上限（inventory 为 1-100，默认 20；patch-client 为 1-12000 字符，默认 6000）",
        },
      },
      required: ["action", "scope"],
    },
    handler: async (rawArgs) => toolResult(await runDiagnostics(ctx, rawArgs)),
  },
];
