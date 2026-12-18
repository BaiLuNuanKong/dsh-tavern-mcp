import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { HostError } from "../lib/host.js";
import { BUDGET, toolResult } from "../lib/budget.js";
import {
  parseScope,
  requireConfirm,
  assertRevision,
  stateRevision,
  redactSecrets,
} from "../lib/guards.js";

export const domain = "transfer";

const RESP_BUDGET = BUDGET - 2048; // 30720 bytes
const DEFAULT_CATALOG_LIMIT = 50;
const MAX_CATALOG_LIMIT = 200;
const PREVIEW_TTL_MS = 15 * 60 * 1000;
const KINDS = ["transfer-bundle", "settings-bundle"];
const EXPORT_SUBDIR = join("exports", "transfer");
const IMPORT_KINDS = new Set(KINDS);
const TRANSFER_SELECTION_PART_RE = /^[a-z0-9][a-z0-9-]*$/;
const NO_UNDO_BUNDLE = "settings-bundle 导入不支持撤销（宿主未提供 undo，undoSupported:false）";

const previewStore = new Map();

const methodNotAllowed = (message) => new HostError(message, { errorCode: "METHOD_NOT_ALLOWED" });
const invalidArgument = (message) => new HostError(message, { errorCode: "INVALID_ARGUMENT" });
const contentChanged = (message) => new HostError(message, { errorCode: "CONTENT_CHANGED" });
const previewExpired = (message) => new HostError(message, { errorCode: "PREVIEW_EXPIRED" });
const conflict = (message) => new HostError(message, { errorCode: "REVISION_CONFLICT" });

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const asArgs = (args) => (isObject(args) ? args : {});
const byteLen = (value) => Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
const sha256Hex = (value) => createHash("sha256").update(value).digest("hex");
const sha256Prefixed = (value) => "sha256:" + sha256Hex(value);
const redactedText = (value) => String(redactSecrets(String(value ?? "")));

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function requireExpectedRevision(args, label = "写操作") {
  if (args.expectedRevision === undefined || args.expectedRevision === null) {
    throw methodNotAllowed(label + " 需要 expectedRevision（先调用读或 preview 获取当前 revision）");
  }
  return args.expectedRevision;
}

function parseIntegerArg(value, name, { fallback, min, max } = {}) {
  if (value === undefined || value === null) return fallback;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < min || (max !== undefined && n > max)) {
    throw invalidArgument(name + " 必须是 " + min + (max !== undefined ? ".." + max : "+") + " 的整数");
  }
  return n;
}

function wrapHostError(error, prefix) {
  const message = redactedText(prefix + "：" + (error?.message ?? error));
  if (error instanceof HostError) return new HostError(message, { errorCode: error.errorCode });
  return new HostError(message, { errorCode: "HOST_ERROR" });
}

function truncateStringBytes(str, maxBytes) {
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  const suffix = "…[truncated]";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  let out = "";
  let used = 0;
  for (const ch of str) {
    const b = Buffer.byteLength(ch, "utf8");
    if (used + b > budget) break;
    out += ch;
    used += b;
  }
  return out + suffix;
}

// Remove body mass from a response until it fits RESP_BUDGET. Keeps honest
// truncation markers and never emits raw oversized payloads.
function fitToBudget(input, budget = RESP_BUDGET) {
  if (byteLen(input) <= budget) {
    if (!isObject(input) || input.truncated === undefined) return input;
    return input;
  }
  const out = isObject(input) ? { ...input } : { value: input };
  out.truncated = true;
  const notes = [];
  if (Array.isArray(out.warnings)) out.warnings = [...out.warnings];
  else out.warnings = [];
  const addNote = (text) => {
    notes.push(text);
    if (!out.warnings.includes(text)) out.warnings.push(text);
  };

  const findArrays = (node, path, acc) => {
    if (Array.isArray(node)) {
      if (node.length > 1) acc.push({ path, arr: node });
      return;
    }
    if (!isObject(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "warnings") continue;
      if (Array.isArray(value)) {
        if (value.length > 1) acc.push({ path: [...path, key], arr: value });
      } else if (isObject(value)) {
        findArrays(value, [...path, key], acc);
      }
    }
  };
  const getParent = (path) => {
    let parent = out;
    for (let i = 0; i < path.length - 1; i++) parent = parent[path[i]];
    return parent;
  };
  const replaceAt = (path, value) => {
    if (path.length === 0) return value;
    const parent = getParent(path);
    parent[path[path.length - 1]] = value;
    return out;
  };

  let guard = 0;
  while (byteLen(out) > budget && guard++ < 40) {
    const arrays = [];
    findArrays(out, [], arrays);
    if (arrays.length === 0) break;
    arrays.sort((a, b) => byteLen(b.arr) - byteLen(a.arr));
    const target = arrays[0];
    const nextLen = Math.max(1, Math.floor(target.arr.length / 2));
    const shortened = target.arr.slice(0, nextLen);
    replaceAt(target.path, shortened);
    addNote("响应超过预算，部分列表已截断（保留前 " + nextLen + " 项）");
  }

  const collectStrings = (node, path, acc) => {
    if (!isObject(node) && !Array.isArray(node)) return;
    if (Array.isArray(node)) {
      node.forEach((value, index) => {
        if (typeof value === "string" && value.length > 80) acc.push({ path: [...path, index], value });
        else collectStrings(value, [...path, index], acc);
      });
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "warnings") continue;
      if (typeof value === "string" && value.length > 80) acc.push({ path: [...path, key], value });
      else collectStrings(value, [...path, key], acc);
    }
  };
  const setPath = (path, value) => {
    const parent = getParent(path);
    parent[path[path.length - 1]] = value;
  };
  guard = 0;
  while (byteLen(out) > budget && guard++ < 60) {
    const strings = [];
    collectStrings(out, [], strings);
    if (strings.length === 0) break;
    strings.sort((a, b) => byteLen(b.value) - byteLen(a.value));
    const target = strings[0];
    const currentBytes = Buffer.byteLength(target.value, "utf8");
    const nextBytes = Math.max(64, Math.min(currentBytes - 256, Math.floor(currentBytes * 0.6)));
    setPath(target.path, truncateStringBytes(target.value, nextBytes));
    addNote("响应超过预算，过长文本已截断");
  }

  if (byteLen(out) > budget) {
    const minimal = {
      ok: out.ok === true,
      action: out.action ?? null,
      kind: out.kind ?? null,
      scope: out.scope ?? "global",
      truncated: true,
      warnings: ["响应超过预算，已收缩为最小回执"],
    };
    return minimal;
  }
  return out;
}

function cloneJson(value) {
  try { return structuredClone(value); } catch { return JSON.parse(JSON.stringify(value)); }
}

function safeFilename(raw, fallback) {
  let name = String(raw ?? "").trim();
  name = name.replace(/^.*[\\/]/, "");
  name = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_");
  name = name.replace(/\.{2,}/g, ".");
  name = name.replace(/^\.+|\.+$/g, "");
  if (!name) name = fallback;
  if (name.length > 140) {
    const ext = extname(name).slice(0, 24);
    name = name.slice(0, 140 - ext.length) + ext;
  }
  return name || fallback;
}

function isInside(dir, candidate) {
  const base = resolve(dir);
  const target = resolve(candidate);
  let rel;
  try { rel = relative(base, target); } catch { return false; }
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

function ensureSafeDirChain(ctx, parts, label, { create = true } = {}) {
  const root = resolve(ctx.stateDir);
  if (create) {
    try { mkdirSync(root, { recursive: true }); } catch (error) {
      throw new HostError(label + " 创建失败：" + redactedText(error?.message ?? error), { errorCode: "IO_ERROR" });
    }
  }
  let baseReal;
  try { baseReal = realpathSync.native(root); } catch (error) {
    if (!create && (error?.code === "ENOENT" || error?.code === "ENOTDIR")) return null;
    throw new HostError(label + " 不可用：" + redactedText(error?.message ?? error), { errorCode: "IO_ERROR" });
  }
  let currentReal = baseReal;
  let currentLexical = root;
  for (const part of parts) {
    const nextLexical = join(currentLexical, part);
    const expectedReal = join(currentReal, part);
    let stat = null;
    try { stat = lstatSync(nextLexical); } catch (error) {
      if (error?.code !== "ENOENT") {
        throw new HostError(label + " 读取失败：" + redactedText(error?.message ?? error), { errorCode: "IO_ERROR" });
      }
    }
    if (!stat) {
      if (!create) return null;
      try { mkdirSync(nextLexical); } catch (error) {
        if (error?.code !== "EEXIST") {
          throw new HostError(label + " 创建失败：" + redactedText(error?.message ?? error), { errorCode: "IO_ERROR" });
        }
      }
      try { stat = lstatSync(nextLexical); } catch (error) {
        throw new HostError(label + " 读取失败：" + redactedText(error?.message ?? error), { errorCode: "IO_ERROR" });
      }
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw invalidArgument(label + " 路径包含符号链接或非目录组件，已拒绝访问");
    }
    let real;
    try { real = realpathSync.native(nextLexical); } catch (error) {
      throw new HostError(label + " 路径不可用：" + redactedText(error?.message ?? error), { errorCode: "IO_ERROR" });
    }
    if (real !== expectedReal) {
      throw invalidArgument(label + " 路径包含符号链接/联接点或越界，已拒绝访问");
    }
    if (!isInside(baseReal, real)) {
      throw invalidArgument(label + " 路径越出 stateDir，已拒绝访问");
    }
    currentReal = real;
    currentLexical = nextLexical;
  }
  return currentLexical;
}

function exportDirOf(ctx) {
  return ensureSafeDirChain(ctx, ["exports", "transfer"], "导出目录", { create: true });
}

function writeExportFile(ctx, rawFilename, fallback, data) {
  const dir = exportDirOf(ctx);
  const filename = safeFilename(rawFilename, fallback);
  const ext = extname(filename);
  const stem = filename.slice(0, filename.length - ext.length);
  let target = null;
  for (let i = 0; i < 100 && target === null; i++) {
    const candidate = join(dir, i === 0 ? filename : stem + "-" + i + ext);
    if (!isInside(dir, candidate)) throw invalidArgument("导出文件名不合法");
    try {
      writeFileSync(candidate, data, { flag: "wx" });
      target = candidate;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw new HostError("写入导出文件失败：" + redactedText(error?.message ?? error), { errorCode: "IO_ERROR" });
      }
    }
  }
  for (let i = 0; target === null && i < 20; i++) {
    const candidate = join(dir, stem + "-" + randomUUID().slice(0, 8) + ext);
    if (!isInside(dir, candidate)) throw invalidArgument("导出文件名不合法");
    try {
      writeFileSync(candidate, data, { flag: "wx" });
      target = candidate;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw new HostError("写入导出文件失败：" + redactedText(error?.message ?? error), { errorCode: "IO_ERROR" });
      }
    }
  }
  if (target === null) throw new HostError("同名导出文件过多，无法写入", { errorCode: "IO_ERROR" });
  const finalName = basename(target);
  const readBack = readFileSync(target);
  const expectedHash = sha256Hex(data);
  const actualHash = sha256Hex(readBack);
  const verified = expectedHash === actualHash;
  const warnings = [];
  if (!verified) warnings.push("写后重读导出文件哈希不一致");
  return {
    filename: finalName,
    path: target,
    bytes: typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.length,
    sha256: expectedHash,
    hostSha256: actualHash,
    verified,
    warnings,
  };
}

function exportReceipt(action, fileReceipt, extra = {}) {
  return {
    ok: true,
    action,
    scope: "global",
    filename: fileReceipt.filename,
    path: fileReceipt.path,
    bytes: fileReceipt.bytes,
    sha256: fileReceipt.sha256,
    saved: true,
    verified: fileReceipt.verified,
    snapshot: null,
    revisionBefore: null,
    revisionAfter: null,
    revisionTracked: false,
    changed: false,
    undoSupported: false,
    summaryBefore: null,
    summaryAfter: { filename: fileReceipt.filename, bytes: fileReceipt.bytes, sha256: fileReceipt.sha256 },
    truncated: false,
    ...extra,
    warnings: [...(extra.warnings ?? []), ...fileReceipt.warnings],
  };
}

function catalogSummary(raw) {
  if (!isObject(raw)) return null;
  const parts = Array.isArray(raw.parts) ? raw.parts : [];
  return {
    name: isObject(raw.tavern) ? (raw.tavern.name ?? raw.tavern.tag ?? null) : null,
    tavern: isObject(raw.tavern) ? (raw.tavern.name ?? raw.tavern.tag ?? null) : null,
    parts: parts.length,
    items: parts.reduce((sum, part) => sum + (Array.isArray(part?.items) ? part.items.length : 0), 0),
  };
}

async function fetchCatalogState(ctx, prefix) {
  let raw;
  try {
    raw = await ctx.host.rpc("getTransferCatalog", {});
  } catch (error) {
    throw wrapHostError(error, prefix ?? "读取迁移目录失败");
  }
  return { raw, revision: stateRevision(raw), summary: catalogSummary(raw) };
}

function requireAction(args, allowed, toolName) {
  if (!nonEmptyString(args.action)) throw methodNotAllowed(toolName + " 需要 action");
  if (!allowed.includes(args.action)) {
    throw methodNotAllowed(toolName + " 不支持动作：" + String(args.action));
  }
  return args.action;
}

function buildCatalogPayload(raw, args) {
  const limit = parseIntegerArg(args.limit, "limit", { fallback: DEFAULT_CATALOG_LIMIT, min: 1, max: MAX_CATALOG_LIMIT });
  const offset = parseIntegerArg(args.offset, "offset", { fallback: 0, min: 0 });
  const kindFilter = nonEmptyString(args.kind) ? args.kind.trim() : null;
  const rawParts = Array.isArray(raw?.parts) ? raw.parts : [];
  const partsSummary = rawParts.map((part) => ({
    kind: String(part?.kind ?? ""),
    group: String(part?.group ?? ""),
    label: String(part?.label ?? ""),
    unit: String(part?.unit ?? ""),
    supported: part?.supported !== false,
    note: String(part?.note ?? ""),
    bytes: Number(part?.bytes) || 0,
    count: Array.isArray(part?.items) ? part.items.length : 0,
  }));
  const flat = [];
  for (const part of rawParts) {
    const kind = String(part?.kind ?? "");
    if (kindFilter && kind !== kindFilter) continue;
    const items = Array.isArray(part?.items) ? part.items : [];
    for (const item of items) {
      if (isObject(item)) flat.push({ ...item, part: kind });
      else flat.push({ part: kind, value: item });
    }
  }
  const total = flat.length;
  const slice = flat.slice(offset, offset + limit);
  const revision = stateRevision(raw);
  const warnings = [];
  if (kindFilter && !rawParts.some((p) => String(p?.kind ?? "") === kindFilter)) {
    warnings.push("未找到板块：" + kindFilter);
  }
  const payload = {
    ok: true,
    action: "catalog",
    scope: "global",
    revision,
    expectedRevision: revision,
    revisionTracked: true,
    tavern: raw?.tavern ?? null,
    groups: Array.isArray(raw?.groups) ? raw.groups : [],
    parts: partsSummary,
    kind: kindFilter,
    total,
    offset,
    limit: slice.length,
    declaredLimit: limit,
    items: slice,
    hasMore: offset + slice.length < total,
    nextOffset: offset + slice.length < total ? offset + slice.length : null,
    truncated: false,
    warnings,
  };
  const redacted = redactSecrets(payload);
  if (byteLen(redacted) <= RESP_BUDGET) return redacted;

  const out = redacted;
  out.truncated = true;
  out.warnings.push("响应超过预算，items 已截断；请使用 offset/nextOffset 继续分页");
  const finishPage = (page) => {
    page.limit = page.items.length;
    page.nextOffset = page.offset + page.items.length < page.total ? page.offset + page.items.length : null;
    page.hasMore = page.nextOffset !== null;
    page.truncated = true;
    return page;
  };
  // Always keep at least one item for fitToBudget; if that single item alone
  // cannot fit, advance past it explicitly instead of returning a consumed page.
  while (out.items.length > 1 && byteLen(out) > RESP_BUDGET) {
    out.items.pop();
  }
  if (byteLen(out) <= RESP_BUDGET) return finishPage(out);

  out.parts = out.parts.map((p) => ({ kind: p.kind, label: p.label, count: p.count }));
  out.groups = [];
  out.tavern = isObject(out.tavern) ? { name: out.tavern.name ?? out.tavern.tag ?? null } : out.tavern;
  if (byteLen(out) <= RESP_BUDGET) return finishPage(out);

  const fitted = fitToBudget(out, RESP_BUDGET);
  if (isObject(fitted) && Array.isArray(fitted.items) && fitted.items.length > 0 &&
      fitted.offset === out.offset && fitted.total === out.total && byteLen(fitted) <= RESP_BUDGET) {
    return finishPage(fitted);
  }

  const skippedOffset = out.offset + 1;
  out.items = [];
  out.parts = [];
  out.groups = [];
  out.tavern = null;
  out.nextOffset = skippedOffset < out.total ? skippedOffset : null;
  out.hasMore = out.nextOffset !== null;
  out.limit = 0;
  out.warnings = ["offset=" + out.offset + " 的条目脱敏后仍超过响应预算，已跳过该条目并以 nextOffset 继续分页（可减小 limit 排查）"];
  return out;
}

async function handleRead(ctx, rawArgs) {
  const args = asArgs(rawArgs);
  parseScope(args, { allowed: ["global"] });
  const action = requireAction(args, ["catalog", "export-progress", "import-progress"], "tavern_transfer_read");

  if (action === "catalog") {
    const state = await fetchCatalogState(ctx);
    return toolResult(buildCatalogPayload(state.raw, args));
  }

  if (action === "export-progress") {
    const exportId = nonEmptyString(args.exportId) ? args.exportId.trim() : null;
    if (!exportId) throw invalidArgument("export-progress 需要非空 exportId");
    let result;
    try {
      result = await ctx.host.rpc("getTransferExportProgress", { exportId });
    } catch (error) {
      throw wrapHostError(error, "读取导出进度失败");
    }
    const payload = redactSecrets({
      ok: true,
      action: "export-progress",
      scope: "global",
      exportId,
      revision: null,
      revisionTracked: false,
      progress: isObject(result) ? result : {},
      truncated: false,
      warnings: [],
    });
    const out = fitToBudget(payload);
    out.scope = "global";
    out.action = "export-progress";
    delete out.value;
    return toolResult(out);
  }

  // import-progress
  let token = nonEmptyString(args.token) ? args.token.trim() : null;
  if (!token && nonEmptyString(args.previewToken)) {
    const entry = previewStore.get(args.previewToken.trim());
    if (!entry) throw invalidArgument("previewToken 无效或已过期");
    if (Date.now() > entry.expiresAtMs) {
      previewStore.delete(args.previewToken.trim());
      throw previewExpired("previewToken 已过期，请重新 preview");
    }
    token = entry.hostToken;
  }
  if (!token) throw invalidArgument("import-progress 需要 token 或 previewToken");
  let result;
  try {
    result = await ctx.host.rpc("getTransferImportProgress", { token });
  } catch (error) {
    throw wrapHostError(error, "读取导入进度失败");
  }
  const payload = redactSecrets({
    ok: true,
    action: "import-progress",
    scope: "global",
    revision: null,
    revisionTracked: false,
    progress: isObject(result) ? result : {},
    truncated: false,
    warnings: [],
  });
  const out = fitToBudget(payload);
  out.scope = "global";
  out.action = "import-progress";
  delete out.value;
  return toolResult(out);
}

function validateSelection(selection) {
  if (!isObject(selection)) throw invalidArgument("selection 必须是对象（例如 {\"cards\":true}）");
  const keys = Object.keys(selection);
  if (keys.length === 0) throw invalidArgument("selection 至少选择一个板块");
  let chosen = false;
  for (const key of keys) {
    if (!TRANSFER_SELECTION_PART_RE.test(key)) throw invalidArgument("selection 板块名不合法：" + key);
    const value = selection[key];
    if (value === true) { chosen = true; continue; }
    if (value === false || value === null || value === undefined) continue;
    if (Array.isArray(value)) {
      if (!value.every((v) => typeof v === "string" && v.length > 0)) throw invalidArgument("selection." + key + " 必须是字符串数组或 true");
      if (value.length > 0) chosen = true;
      continue;
    }
    throw invalidArgument("selection." + key + " 必须是 true、false 或字符串数组");
  }
  if (!chosen) throw invalidArgument("selection 至少选择一个板块（值需为 true 或非空数组）");
  return selection;
}

function validatePolicies(policies) {
  if (policies === undefined || policies === null) return {};
  if (!isObject(policies)) throw invalidArgument("policies 必须是对象");
  return policies;
}

function validateApplySelection(selection) {
  if (selection === undefined || selection === null) return null;
  if (!isObject(selection)) throw invalidArgument("selection 必须是对象或 null");
  return selection;
}

function validateInclude(include, { requireAny = false } = {}) {
  if (include === undefined || include === null) {
    if (requireAny) throw invalidArgument("include 至少需要 preset:true 或 systemPrompts:true");
    return undefined;
  }
  if (!isObject(include)) throw invalidArgument("include 必须是对象");
  const out = {};
  for (const key of ["preset", "systemPrompts"]) {
    if (include[key] === undefined) continue;
    if (typeof include[key] !== "boolean") throw invalidArgument("include." + key + " 必须是布尔值");
    out[key] = include[key];
  }
  if (requireAny && out.preset !== true && out.systemPrompts !== true) {
    throw invalidArgument("include 至少需要 preset:true 或 systemPrompts:true");
  }
  return out;
}

function sanitizeSettingsText(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  if (parsed !== undefined && (isObject(parsed) || Array.isArray(parsed))) {
    const cleaned = redactSecrets(parsed);
    const serialized = JSON.stringify(cleaned, null, 2) + "\n";
    return { text: serialized, redacted: serialized !== text, parsed: cleaned };
  }
  const cleaned = redactedText(text);
  return { text: cleaned, redacted: cleaned !== text, parsed: null };
}

async function handleExport(ctx, rawArgs) {
  const args = asArgs(rawArgs);
  parseScope(args, { allowed: ["global"] });
  const action = requireAction(args, ["create", "migration-script", "settings-bundle"], "tavern_transfer_export");
  // Validate the export directory before any host RPC so symlink/junction escapes fail closed.
  exportDirOf(ctx);

  if (action === "create") {
    requireConfirm(args, "导出迁移包");
    const selection = validateSelection(args.selection);
    if (args.includeImages !== undefined && typeof args.includeImages !== "boolean") {
      throw invalidArgument("includeImages 必须是布尔值");
    }
    if (args.name !== undefined && args.name !== null && typeof args.name !== "string") throw invalidArgument("name 必须是字符串");
    if (args.exportId !== undefined && args.exportId !== null && !nonEmptyString(args.exportId)) throw invalidArgument("exportId 必须是非空字符串");
    const rpcArgs = { selection };
    if (args.includeImages !== undefined) rpcArgs.includeImages = args.includeImages;
    if (nonEmptyString(args.name)) rpcArgs.name = args.name.trim();
    if (nonEmptyString(args.exportId)) rpcArgs.exportId = args.exportId.trim();
    let res;
    try {
      res = await ctx.host.rpc("createTransferExport", rpcArgs);
    } catch (error) {
      throw wrapHostError(error, "创建导出包失败");
    }
    const fallbackName = "dsh-tavern-export.zip";
    const filename = safeFilename(res?.filename, fallbackName);
    const base = {
      action: "create",
      name: isObject(res) ? (res.name ?? null) : null,
      totals: isObject(res) && isObject(res.totals) ? res.totals : null,
      parts: isObject(res) && isObject(res.parts) ? res.parts : null,
      hostBytes: isObject(res) ? Number(res.bytes) || null : null,
    };
    if (!nonEmptyString(res?.base64)) {
      const warnings = [];
      if (nonEmptyString(res?.downloadUrl)) {
        warnings.push("导出包超过宿主内联下载阈值（16 MiB），当前 MCP 通道无法获取下载令牌，未写入导出文件");
      } else {
        warnings.push("宿主未返回导出包内容，未写入导出文件");
      }
      const payload = {
        ok: true,
        action: "create",
        scope: "global",
        filename,
        path: null,
        bytes: 0,
        sha256: null,
        saved: false,
        verified: false,
        snapshot: null,
        revisionBefore: null,
        revisionAfter: null,
        revisionTracked: false,
        changed: false,
        undoSupported: false,
        ...base,
        truncated: false,
        warnings,
      };
      return toolResult(fitToBudget(payload));
    }
    const buffer = Buffer.from(res.base64, "base64");
    if (buffer.length === 0) throw new HostError("宿主返回的导出包为空", { errorCode: "EXPORT_FAILED" });
    const fileReceipt = writeExportFile(ctx, filename, fallbackName, buffer);
    const extraWarnings = [];
    if (base.hostBytes && base.hostBytes !== buffer.length) {
      extraWarnings.push("宿主报告字节数 " + base.hostBytes + " 与实际解码字节数 " + buffer.length + " 不一致");
    }
    const payload = redactSecrets(exportReceipt("create", fileReceipt, {
      ...base,
      warnings: extraWarnings,
    }));
    return toolResult(fitToBudget(payload));
  }

  if (action === "migration-script") {
    requireConfirm(args, "导出 SillyTavern 迁移脚本");
    let res;
    try {
      res = await ctx.host.rpc("exportSillyTavernMigrationScript", {});
    } catch (error) {
      throw wrapHostError(error, "导出迁移脚本失败");
    }
    if (!nonEmptyString(res?.text)) throw new HostError("宿主未返回迁移脚本内容", { errorCode: "EXPORT_FAILED" });
    const filename = safeFilename(res.filename, "dsh-tavern-migration-script.js");
    const fileReceipt = writeExportFile(ctx, filename, "dsh-tavern-migration-script.js", res.text);
    const payload = redactSecrets(exportReceipt("migration-script", fileReceipt));
    return toolResult(fitToBudget(payload));
  }

  // settings-bundle
  requireConfirm(args, "导出设置包");
  const include = validateInclude(args.include, { requireAny: true });
  if (args.presetPath !== undefined && args.presetPath !== null && typeof args.presetPath !== "string") {
    throw invalidArgument("presetPath 必须是字符串");
  }
  if (args.name !== undefined && args.name !== null && typeof args.name !== "string") throw invalidArgument("name 必须是字符串");
  const rpcArgs = { include };
  if (nonEmptyString(args.presetPath)) rpcArgs.presetPath = args.presetPath.trim();
  if (nonEmptyString(args.name)) rpcArgs.name = args.name.trim();
  let res;
  try {
    res = await ctx.host.rpc("exportSettingsBundle", rpcArgs);
  } catch (error) {
    throw wrapHostError(error, "导出设置包失败");
  }
  if (!nonEmptyString(res?.text)) throw new HostError("宿主未返回设置包内容", { errorCode: "EXPORT_FAILED" });
  const sanitized = sanitizeSettingsText(res.text);
  const filename = safeFilename(res.name ?? res.filename, "settings-bundle.dshpreset.json");
  const fileReceipt = writeExportFile(ctx, filename, "settings-bundle.dshpreset.json", sanitized.text);
  const payload = redactSecrets(exportReceipt("settings-bundle", fileReceipt, {
    name: isObject(res) ? (res.name ?? null) : null,
    redacted: sanitized.redacted,
    warnings: sanitized.redacted ? ["设置包中疑似密钥字段已脱敏为 [redacted]"] : [],
  }));
  return toolResult(fitToBudget(payload));
}

function readSettingsPayloadFromPath(ctx, rawPath) {
  if (!nonEmptyString(rawPath)) throw invalidArgument("bundlePath 必须是非空字符串");
  const rawCandidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(ctx.stateDir, rawPath);
  const dir = ensureSafeDirChain(ctx, ["exports", "transfer"], "设置包目录", { create: false });
  if (!dir) throw invalidArgument("设置包文件不存在：" + basename(rawCandidate));
  let linkStat;
  try { linkStat = lstatSync(rawCandidate); } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      throw invalidArgument("设置包文件不存在：" + basename(rawCandidate));
    }
    throw invalidArgument("无法读取设置包文件");
  }
  if (linkStat.isSymbolicLink()) throw invalidArgument("bundlePath 不能指向符号链接");
  let candidate;
  let canonicalDir;
  try {
    candidate = realpathSync.native(rawCandidate);
    canonicalDir = realpathSync.native(dir);
  } catch { throw invalidArgument("无法读取设置包文件"); }
  if (!isInside(canonicalDir, candidate)) {
    throw invalidArgument("bundlePath 必须位于 stateDir/exports/transfer/ 内");
  }
  let stat;
  try { stat = lstatSync(candidate); } catch { throw invalidArgument("无法读取设置包文件"); }
  if (!stat.isFile()) throw invalidArgument("bundlePath 必须指向文件");
  let text;
  try { text = readFileSync(candidate, "utf8"); } catch (error) { throw invalidArgument("读取设置包失败：" + redactedText(error.message ?? error)); }
  return { name: basename(candidate), text };
}

function normalizeSettingsPayload(input, source = "payload") {
  if (typeof input === "string") {
    const text = input;
    if (text.trim().length === 0) throw invalidArgument("settings-bundle 内容不能为空");
    return { payload: { name: "settings-bundle.dshpreset.json", text }, contentBytes: Buffer.from(text, "utf8") };
  }
  if (!isObject(input)) throw invalidArgument("settings-bundle 需要 payload（文本或 {name,text|fileB64}）或 path");
  const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : "settings-bundle.dshpreset.json";
  if (typeof input.text === "string") {
    if (input.text.trim().length === 0) throw invalidArgument("settings-bundle 内容不能为空");
    return { payload: { name, text: input.text }, contentBytes: Buffer.from(input.text, "utf8") };
  }
  if (typeof input.fileB64 === "string") {
    if (input.fileB64.trim().length === 0) throw invalidArgument("settings-bundle fileB64 不能为空");
    const buf = Buffer.from(input.fileB64, "base64");
    if (buf.length === 0) throw invalidArgument("settings-bundle fileB64 无法解码");
    const payload = { name, fileB64: input.fileB64 };
    if (typeof input.type === "string" && input.type.trim()) payload.type = input.type.trim();
    return { payload, contentBytes: buf };
  }
  throw invalidArgument("settings-bundle " + source + " 需要 text 或 fileB64");
}

function analyzeSettingsContent(contentBytes, name) {
  const text = contentBytes.toString("utf8");
  let parsed;
  try { parsed = JSON.parse(text); } catch {
    throw invalidArgument("settings-bundle 内容必须是合法 JSON 设置包");
  }
  if (!isObject(parsed)) throw invalidArgument("settings-bundle 内容必须是 JSON 对象");
  return {
    name,
    format: parsed.spec === "dsh-tavern.bundle" ? "dsh-tavern.bundle" : "settings-json",
    spec: typeof parsed.spec === "string" ? parsed.spec : null,
    hasPreset: isObject(parsed.preset),
    hasSystemPrompts: Array.isArray(parsed.systemPrompts) || isObject(parsed.systemPrompts),
  };
}

function settingsHashOf(contentBytes) {
  return "sha256:" + sha256Hex(contentBytes);
}

// The host preview RPC only exposes catalog summary metadata (and caches the
// uploaded archive by uploadId); it does not return archive bytes. This hash
// therefore binds the preview summary/catalog view, not raw archive bytes.
function snapshotSettingsPayload(settingsPayload) {
  const name = typeof settingsPayload?.name === "string" ? redactedText(settingsPayload.name) : null;
  let bytes = null;
  if (typeof settingsPayload?.text === "string") {
    bytes = Buffer.from(settingsPayload.text, "utf8");
  } else if (typeof settingsPayload?.fileB64 === "string") {
    bytes = Buffer.from(settingsPayload.fileB64, "base64");
  }
  if (bytes === null) return { name, format: "unavailable", content: null };
  const text = bytes.toString("utf8");
  try {
    const parsed = JSON.parse(text);
    return { name, format: "json", content: redactSecrets(parsed) };
  } catch {
    return { name, format: "text", content: redactedText(text) };
  }
}

function bundleHashOf(bundle) {
  return stateRevision(bundle ?? {});
}

function storePreview(entry) {
  const token = "pv-" + randomUUID();
  previewStore.set(token, entry);
  return token;
}

function sweepPreviewStore() {
  const now = Date.now();
  // Keep expired entries briefly so apply can report PREVIEW_EXPIRED instead of
  // pretending the token never existed; purge only after a one-day grace period.
  const graceMs = 24 * 60 * 60 * 1000;
  for (const [token, entry] of previewStore) {
    if (now > entry.expiresAtMs + graceMs) previewStore.delete(token);
  }
}

async function handleImport(ctx, rawArgs) {
  const args = asArgs(rawArgs);
  parseScope(args, { allowed: ["global"] });
  const action = requireAction(args, ["preview", "apply", "undo"], "tavern_transfer_import");
  sweepPreviewStore();

  if (action === "preview") {
    if (!nonEmptyString(args.kind) || !IMPORT_KINDS.has(args.kind)) {
      throw invalidArgument("kind 必须是 transfer-bundle 或 settings-bundle");
    }
    const kind = args.kind;
    if (kind === "transfer-bundle") {
      if (!nonEmptyString(args.uploadId)) throw invalidArgument("transfer-bundle preview 需要非空 uploadId（宿主导入上传句柄）");
      let res;
      try {
        res = await ctx.host.rpc("previewTransferBundle", { uploadId: args.uploadId.trim() });
      } catch (error) {
        throw wrapHostError(error, "预览导入包失败");
      }
      if (!nonEmptyString(res?.token)) throw new HostError("宿主未返回预览会话 token", { errorCode: "PREVIEW_FAILED" });
      const bundle = isObject(res.bundle) ? res.bundle : {};
      const contentHash = bundleHashOf(bundle);
      const state = await fetchCatalogState(ctx, "读取导入前状态失败");
      const expiresAtMs = Date.now() + PREVIEW_TTL_MS;
      const expectedRevision = state.revision;
      const summary = {
        name: typeof bundle.name === "string" ? bundle.name : null,
        bytes: Number(bundle.bytes) || 0,
        totals: isObject(bundle.totals) ? bundle.totals : null,
        parts: isObject(bundle.parts) ? bundle.parts : null,
        canApply: bundle.canApply === true,
        issues: Array.isArray(bundle.issues) ? bundle.issues : [],
      };
      const previewToken = storePreview({
        kind,
        hostToken: res.token,
        uploadId: args.uploadId.trim(),
        contentHash,
        expectedRevision,
        expiresAtMs,
        createdAt: Date.now(),
        summary,
      });
      const payload = {
        ok: true,
        action: "preview",
        kind,
        scope: "global",
        previewToken,
        contentHash,
        expectedRevision,
        revision: expectedRevision,
        revisionTracked: true,
        expiresAt: new Date(expiresAtMs).toISOString(),
        ttlSeconds: Math.floor(PREVIEW_TTL_MS / 1000),
        bundle: redactSecrets(bundle),
        summary: redactSecrets(summary),
        undoSupported: true,
        truncated: false,
        warnings: bundle.canApply === false ? ["宿主预览标记为不可直接应用，请检查 issues"] : [],
      };
      return toolResult(fitToBudget(payload));
    }

    // settings-bundle preview
    let normalized;
    if (nonEmptyString(args.bundlePath)) {
      const fromPath = readSettingsPayloadFromPath(ctx, args.bundlePath);
      normalized = normalizeSettingsPayload(fromPath, "bundlePath");
    } else if (args.payload !== undefined && args.payload !== null) {
      normalized = normalizeSettingsPayload(args.payload, "payload");
    } else {
      throw invalidArgument("settings-bundle preview 需要 payload 或 path");
    }
    const summary = analyzeSettingsContent(normalized.contentBytes, normalized.payload.name);
    const contentHash = settingsHashOf(normalized.contentBytes);
    const state = await fetchCatalogState(ctx, "读取导入前状态失败");
    const expectedRevision = state.revision;
    const expiresAtMs = Date.now() + PREVIEW_TTL_MS;
    const previewToken = storePreview({
      kind,
      payload: cloneJson(normalized.payload),
      contentHash,
      expectedRevision,
      expiresAtMs,
      createdAt: Date.now(),
      summary,
    });
    const payload = {
      ok: true,
      action: "preview",
      kind,
      scope: "global",
      previewToken,
      contentHash,
      expectedRevision,
      revision: expectedRevision,
      revisionTracked: true,
      expiresAt: new Date(expiresAtMs).toISOString(),
      ttlSeconds: Math.floor(PREVIEW_TTL_MS / 1000),
      summary,
      undoSupported: false,
      truncated: false,
      warnings: [],
    };
    return toolResult(fitToBudget(payload));
  }

  if (action === "apply") {
    requireConfirm(args, "应用导入");
    if (!nonEmptyString(args.kind) || !IMPORT_KINDS.has(args.kind)) {
      throw invalidArgument("kind 必须是 transfer-bundle 或 settings-bundle");
    }
    const kind = args.kind;
    if (!nonEmptyString(args.previewToken)) throw invalidArgument("apply 需要 previewToken（先调用 preview）");
    const expectedRevisionArg = requireExpectedRevision(args, "tavern_transfer_import apply");
    const previewToken = args.previewToken.trim();
    const entry = previewStore.get(previewToken);
    if (!entry) throw invalidArgument("previewToken 无效或已使用，请重新 preview");
    if (entry.kind !== kind) throw invalidArgument("previewToken 对应的 kind 不匹配");
    if (Date.now() > entry.expiresAtMs) {
      previewStore.delete(previewToken);
      throw previewExpired("previewToken 已过期，请重新 preview");
    }
    if (args.contentHash !== undefined && args.contentHash !== null) {
      if (typeof args.contentHash !== "string" || args.contentHash !== entry.contentHash) {
        throw contentChanged("导入包内容 hash 与 preview 不一致，请重新 preview");
      }
    }

    let settingsPayload = null;
    let policies = null;
    let selection = null;
    let include;
    if (kind === "transfer-bundle") {
      policies = validatePolicies(args.policies);
      selection = validateApplySelection(args.selection);
    } else {
      include = validateInclude(args.include, { requireAny: false });
    }

    // Validate everything synchronous (including expectedRevision) before any
    // await, RPC or local file read.
    if (entry.expectedRevision !== expectedRevisionArg) {
      throw conflict("previewToken 绑定的 expectedRevision=" + entry.expectedRevision + " 与传入 expectedRevision=" + String(expectedRevisionArg) + " 不一致");
    }
    if (entry.inFlight === true) {
      throw invalidArgument("previewToken 正在被应用，不能并发重复 apply");
    }
    // Atomically claim the token synchronously before the first await. The
    // flag is released on any pre-commit failure; a successful write consumes
    // the token below.
    entry.inFlight = true;
    let beforeState;
    let selector;
    let stamp = null;
    let result;
    try {
      if (kind === "transfer-bundle") {
        // Re-read host preview (cached per uploadId) to make sure uploaded content did not change.
        let fresh;
        try {
          fresh = await ctx.host.rpc("previewTransferBundle", { uploadId: entry.uploadId });
        } catch (error) {
          throw wrapHostError(error, "无法复核导入包内容");
        }
        const freshHash = bundleHashOf(isObject(fresh?.bundle) ? fresh.bundle : {});
        if (freshHash !== entry.contentHash) {
          throw contentChanged("导入包内容在 preview 后发生变化，请重新 preview");
        }
      } else {
        if (args.payload !== undefined && args.payload !== null) {
          const normalized = normalizeSettingsPayload(args.payload, "payload");
          const hash = settingsHashOf(normalized.contentBytes);
          if (hash !== entry.contentHash) throw contentChanged("设置包内容与 preview 不一致，请重新 preview");
          analyzeSettingsContent(normalized.contentBytes, normalized.payload.name);
          settingsPayload = normalized.payload;
        } else if (nonEmptyString(args.bundlePath)) {
          const fromPath = readSettingsPayloadFromPath(ctx, args.bundlePath);
          const normalized = normalizeSettingsPayload(fromPath, "path");
          const hash = settingsHashOf(normalized.contentBytes);
          if (hash !== entry.contentHash) throw contentChanged("设置包内容与 preview 不一致，请重新 preview");
          settingsPayload = normalized.payload;
        } else {
          settingsPayload = cloneJson(entry.payload);
        }
        if (!settingsPayload) throw invalidArgument("缺少设置包 payload");
      }

      beforeState = await fetchCatalogState(ctx, "读取导入前状态失败");
      assertRevision(beforeState.revision, expectedRevisionArg, { label: "导入前状态" });
      if (beforeState.revision !== entry.expectedRevision) {
        throw conflict("preview 后状态已变化：期望 " + entry.expectedRevision + "，实际 " + beforeState.revision);
      }

      selector = { domain: "transfer", target: kind, scope: "global" };
      const snapshotPayload = {
        kind,
        contentHash: entry.contentHash,
        expectedRevision: entry.expectedRevision,
        revisionBefore: beforeState.revision,
        summary: entry.summary,
        summaryBefore: beforeState.summary,
        selection,
        policies,
        ...(include !== undefined ? { include } : {}),
        ...(kind === "settings-bundle" ? {
          settingsPayload: snapshotSettingsPayload(settingsPayload),
          settingsPayloadName: settingsPayload?.name ?? null,
        } : {}),
        snapshotRestorable: false,
        restoreMode: kind === "transfer-bundle" ? "host-undo-required" : "reapply-redacted-settings",
        restore: {
          fullPriorStateIncluded: false,
          byReapply: kind === "settings-bundle",
          requiresHostUndo: kind === "transfer-bundle",
          redacted: true,
          note: kind === "transfer-bundle"
            ? "快照仅含脱敏元数据与导入前目录摘要，不含宿主旧资源完整内容；撤销依赖宿主 undoToken"
            : "快照含脱敏后的设置内容与导入前目录摘要，不含宿主旧资源完整内容；脱敏字段无法还原，恢复需导入前备份并按受保护写入流程重放",
        },
      };
      stamp = ctx.resourceSnapshots.save({
        ...selector,
        revisionBefore: beforeState.revision,
        payload: snapshotPayload,
      });

      try {
        if (kind === "transfer-bundle") {
          result = await ctx.host.rpc("applyTransferBundle", {
            token: entry.hostToken,
            policies,
            selection,
          });
        } else {
          const rpcArgs = { payload: settingsPayload };
          if (include !== undefined) rpcArgs.include = include;
          result = await ctx.host.rpc("importSettingsBundle", rpcArgs);
        }
      } catch (error) {
        try { ctx.resourceSnapshots.remove(selector, stamp); } catch { /* snapshot removal is best effort */ }
        stamp = null;
        throw wrapHostError(error, "应用导入失败");
      }
    } catch (error) {
      if (stamp !== null && selector) {
        try { ctx.resourceSnapshots.remove(selector, stamp); } catch { /* snapshot removal is best effort */ }
      }
      throw error;
    } finally {
      entry.inFlight = false;
    }

    // consume the preview token after a successful write
    previewStore.delete(previewToken);
    const hostResult = isObject(result) ? result : {};
    const undoToken = typeof hostResult.undoToken === "string" && hostResult.undoToken.length > 0 ? hostResult.undoToken : null;
    const undoSupported = kind === "transfer-bundle" && undoToken !== null;
    const warnings = [];
    let afterState = null;
    try {
      afterState = await fetchCatalogState(ctx, "写后重读状态失败");
    } catch (error) {
      warnings.push("写后重读状态失败：" + redactedText(error?.message ?? error));
    }
    const afterRevision = afterState ? afterState.revision : null;
    const changed = afterRevision !== null && afterRevision !== beforeState.revision;
    const verified = changed;
    if (afterState && !changed) warnings.push("写后重读状态未变化，无法确认导入已生效");
    const sanitizedResult = redactSecrets(hostResult);
    const payload = {
      ok: true,
      action: "apply",
      kind,
      scope: "global",
      applied: true,
      changed,
      verified,
      undoSupported,
      revisionBefore: beforeState.revision,
      revisionAfter: afterRevision,
      revisionTracked: true,
      snapshot: stamp,
      snapshotRestorable: false,
      snapshotRestoreMode: kind === "transfer-bundle" ? "host-undo-required" : "reapply-redacted-settings",
      summaryBefore: beforeState.summary,
      summaryAfter: afterState ? afterState.summary : null,
      result: sanitizedResult,
      truncated: false,
      warnings,
    };
    if (undoSupported) payload.undoToken = undoToken;
    return toolResult(fitToBudget(payload));
  }

  // undo
  if (!nonEmptyString(args.kind) || !IMPORT_KINDS.has(args.kind)) {
    throw invalidArgument("kind 必须是 transfer-bundle 或 settings-bundle");
  }
  const kind = args.kind;
  if (kind !== "transfer-bundle") throw methodNotAllowed(NO_UNDO_BUNDLE);
  requireConfirm(args, "撤销导入");
  const expectedRevisionArg = requireExpectedRevision(args, "tavern_transfer_import undo");
  if (!nonEmptyString(args.undoToken)) throw invalidArgument("undo 需要非空 undoToken（由 apply 回执返回）");
  const undoToken = args.undoToken.trim();

  const beforeState = await fetchCatalogState(ctx, "读取撤销前状态失败");
  assertRevision(beforeState.revision, expectedRevisionArg, { label: "撤销前状态" });

  const selector = { domain: "transfer", target: "undo-transfer-bundle", scope: "global" };
  const stamp = ctx.resourceSnapshots.save({
    ...selector,
    revisionBefore: beforeState.revision,
    payload: {
      kind,
      undoTokenHash: sha256Prefixed(undoToken),
      expectedRevision: expectedRevisionArg,
    },
  });

  let result;
  try {
    result = await ctx.host.rpc("undoTransferImport", { token: undoToken });
  } catch (error) {
    try { ctx.resourceSnapshots.remove(selector, stamp); } catch { /* best effort */ }
    const message = redactedText(error?.message ?? error);
    const unsupported = error?.errorCode === "METHOD_NOT_ALLOWED" || /not support|不支持|未知方法|method not found/i.test(message);
    const payload = {
      ok: true,
      action: "undo",
      kind,
      scope: "global",
      undone: false,
      undoSupported: !unsupported,
      changed: false,
      verified: false,
      revisionBefore: beforeState.revision,
      revisionAfter: null,
      revisionTracked: true,
      snapshot: null,
      summaryBefore: beforeState.summary,
      summaryAfter: null,
      removed: 0,
      skipped: 0,
      result: null,
      truncated: false,
      warnings: ["撤销失败：" + message + (unsupported ? "（宿主不支持撤销，undoSupported:false）" : "")],
    };
    return toolResult(fitToBudget(payload));
  }

  const hostResult = isObject(result) ? result : {};
  const removedList = Array.isArray(hostResult.removed) ? hostResult.removed : [];
  const skippedList = Array.isArray(hostResult.skipped) ? hostResult.skipped : [];
  const warnings = [];
  for (const item of skippedList.slice(0, 20)) {
    const title = item?.title || item?.path || "未知条目";
    const reason = item?.reason || "宿主跳过";
    warnings.push(redactedText("跳过 " + String(item?.kind ?? "条目") + "「" + title + "」：" + reason));
  }
  if (skippedList.length > 20) warnings.push("其余 " + (skippedList.length - 20) + " 条跳过原因未展示");
  if (removedList.length === 0) warnings.push("宿主未移除任何文件，无法确认撤销生效");

  let afterState = null;
  try {
    afterState = await fetchCatalogState(ctx, "撤销后重读状态失败");
  } catch (error) {
    warnings.push("撤销后重读状态失败：" + redactedText(error?.message ?? error));
  }
  const afterRevision = afterState ? afterState.revision : null;
  const changed = afterRevision !== null && afterRevision !== beforeState.revision;
  if (afterState && !changed) warnings.push("撤销后重读状态未变化，无法确认已恢复");
  const undone = removedList.length > 0 && skippedList.length === 0;
  const verified = undone && changed;
  const payload = {
    ok: true,
    action: "undo",
    kind,
    scope: "global",
    undone,
    undoSupported: true,
    changed,
    verified,
    revisionBefore: beforeState.revision,
    revisionAfter: afterRevision,
    revisionTracked: true,
    snapshot: stamp,
    summaryBefore: beforeState.summary,
    summaryAfter: afterState ? afterState.summary : null,
    removed: removedList.length,
    skipped: skippedList.length,
    result: redactSecrets(hostResult),
    truncated: false,
    warnings,
  };
  return toolResult(fitToBudget(payload));
}

export const tools = (ctx) => [
  {
    name: "tavern_transfer_read",
    description:
      "读取导出/导入迁移目录与进度（仅 global 作用域）。action=catalog 返回迁移目录并按 items 分页（offset/limit，可选 kind 过滤）；export-progress 需 exportId；import-progress 需宿主 token 或 previewToken。所有读取都只走宿主 RPC，超预算自动截断。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["catalog", "export-progress", "import-progress"], description: "catalog 读目录；export-progress 查导出进度；import-progress 查导入进度" },
        scope: { type: "string", enum: ["global"], description: "必须显式传 global" },
        kind: { type: "string", description: "catalog 可选：只返回指定板块（如 cards）的条目" },
        offset: { type: "integer", minimum: 0, description: "catalog 分页起始偏移，默认 0" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "catalog 每页条数，默认 50，最大 200" },
        exportId: { type: "string", description: "export-progress 必填：导出任务 id" },
        token: { type: "string", description: "import-progress 可用：宿主导入会话 token" },
        previewToken: { type: "string", description: "import-progress 可用：preview 返回的 previewToken" },
      },
      required: ["action", "scope"],
    },
    handler: async (args) => await handleRead(ctx, args),
  },
  {
    name: "tavern_transfer_export",
    description:
      "导出迁移包、SillyTavern 迁移脚本或设置包（仅 global 作用域，必须 confirm:true）。只写入 MCP 状态目录 stateDir/exports/transfer/ 下，返回绝对路径、bytes、sha256，不回传大正文；设置包导出前会脱敏疑似密钥字段。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "migration-script", "settings-bundle"], description: "create 导出迁移包；migration-script 导出迁移脚本；settings-bundle 导出设置包" },
        scope: { type: "string", enum: ["global"], description: "必须显式传 global" },
        confirm: { type: "boolean", description: "必须为 true（写入 MCP 导出目录的确认）" },
        selection: { type: "object", description: "create 必填：板块选择对象，例如 {\"cards\":true} 或 {\"cards\":[\"cards/a.json\"]}" },
        includeImages: { type: "boolean", description: "create 可选：是否包含图片；默认沿用宿主 true，仅在显式 false 时排除图片" },
        name: { type: "string", description: "create/settings-bundle 可选：导出名称" },
        exportId: { type: "string", description: "create 可选：导出任务 id，用于查询进度" },
        include: { type: "object", description: "settings-bundle 必填：{\"preset\":true}、{\"systemPrompts\":true} 至少一项为 true" },
        presetPath: { type: "string", description: "settings-bundle 可选：指定要导出的预设路径" },
      },
      required: ["action", "scope"],
    },
    handler: async (args) => await handleExport(ctx, args),
  },
  {
    name: "tavern_transfer_import",
    description:
      "预览、应用或撤销导入（仅 global 作用域）。preview 绑定内容 hash、expectedRevision 与 15 分钟有效期返回 previewToken，零快照零写入；contentHash 绑定宿主预览摘要而非压缩包原始字节；apply 必须 confirm:true、匹配 previewToken + expectedRevision，写前保存脱敏资源快照（不含旧资源完整内容，不可独立还原完整旧状态），经宿主 RPC 写入并重读验证；undo 仅 transfer-bundle 宿主支持，响应标注 undoSupported。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["preview", "apply", "undo"], description: "preview 预览并领取 token；apply 应用导入；undo 撤销导入" },
        scope: { type: "string", enum: ["global"], description: "必须显式传 global" },
        kind: { type: "string", enum: ["transfer-bundle", "settings-bundle"], description: "导入类型" },
        uploadId: { type: "string", description: "transfer-bundle preview 必填：宿主上传句柄" },
        payload: { description: "settings-bundle preview/apply 可选：设置包文本或 {name,text|fileB64} 对象" },
        bundlePath: { type: "string", description: "settings-bundle preview/apply 可选：stateDir/exports/transfer/ 内的设置包文件路径" },
        confirm: { type: "boolean", description: "apply/undo 必须为 true" },
        expectedRevision: { type: "string", description: "apply/undo 必填：preview 返回或当前读到的 revision" },
        previewToken: { type: "string", description: "apply 必填：preview 返回的 previewToken" },
        contentHash: { type: "string", description: "apply 可选：再次校验预览摘要 hash（宿主仅返回摘要并缓存 uploadId，不能校验压缩包原始字节）" },
        policies: { type: "object", description: "apply 可选：transfer-bundle 冲突策略" },
        selection: { type: "object", description: "apply 可选：transfer-bundle 应用范围选择" },
        include: { type: "object", description: "apply 可选：settings-bundle 导入范围 {preset,systemPrompts}" },
        undoToken: { type: "string", description: "undo 必填：apply 回执返回的 undoToken" },
      },
      required: ["action", "scope"],
    },
    handler: async (args) => await handleImport(ctx, args),
  },
];
