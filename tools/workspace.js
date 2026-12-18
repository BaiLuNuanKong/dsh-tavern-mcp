// Task 15: workspace read/write tools.
// Read actions are local read-only access to the resource workspace.
// Write actions are registered ONLY when the host advertises the atomic
// workspace write capability; this module never writes Tavern files directly.
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { HostError } from "../lib/host.js";
import { toolResult } from "../lib/budget.js";
import {
  assertRevision,
  invalidArgument,
  isSecretKey,
  parseScope,
  redactSecrets,
  requireConfirm,
  stateRevision,
} from "../lib/guards.js";

export const domain = "workspace";

const RESP_BUDGET = 30720;
const READ_ACTIONS = ["list", "read", "stat"];
const WRITE_ACTIONS = ["write-text", "create-dir", "delete"];
const MAX_LIMIT = 200;
const DEFAULT_LIST_LIMIT = 100;
const MAX_READ_BYTES = 16384;
const MAX_BASE64_BYTES = 16384;
const MAX_FILE_LOAD = 8 * 1024 * 1024;
const CAP_WRITE = "workspace.write";
const WRITE_METHODS = ["writeWorkspaceText", "createWorkspaceDirectory", "deleteWorkspacePath"];

const methodNotAllowed = (message) => new HostError(message, { errorCode: "METHOD_NOT_ALLOWED" });
const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");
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
    // ignore host capability probe errors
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

function parsePaging(args, defaultLimit) {
  const offset = args.offset === undefined ? 0 : args.offset;
  const limit = args.limit === undefined ? defaultLimit : args.limit;
  if (!Number.isInteger(offset) || offset < 0) throw invalidArgument("offset must be a non-negative integer");
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw invalidArgument("limit must be an integer between 1 and " + MAX_LIMIT);
  return { offset, limit };
}

function workspaceRoot(ctx) {
  if (!ctx || typeof ctx.dataDir !== "string" || !ctx.dataDir) throw methodNotAllowed("workspace is unavailable: dataDir missing");
  return resolve(ctx.dataDir, "data", "resources");
}

function normalizeRelPath(raw, { allowRoot = false } = {}) {
  if (raw === undefined || raw === null) {
    if (allowRoot) return "";
    throw invalidArgument("path is required");
  }
  if (typeof raw !== "string") throw invalidArgument("path must be a string");
  if (raw === "") {
    if (allowRoot) return "";
    throw invalidArgument("path must not be empty");
  }
  if (raw.includes("\0")) throw invalidArgument("path contains NUL");
  if (raw.includes("\\")) throw invalidArgument("path must use forward slashes");
  if (raw.startsWith("/") || raw.startsWith("~") || /^[A-Za-z]:/.test(raw) || isAbsolute(raw)) {
    throw invalidArgument("absolute paths are not allowed");
  }
  const segments = raw.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") throw invalidArgument("path traversal or empty segment is not allowed");
    if (seg.includes("\0")) throw invalidArgument("path contains NUL");
  }
  return segments.join("/");
}

async function resolveInside(ctx, rel, { mustExist = false } = {}) {
  const root = workspaceRoot(ctx);
  let rootReal;
  try {
    rootReal = await realpath(root);
  } catch {
    if (mustExist) throw invalidArgument("workspace root does not exist");
    return { root, rootReal: root, full: resolve(root, ...(rel ? rel.split("/") : [])) };
  }
  let cursor = root;
  if (rel) {
    for (const seg of rel.split("/")) {
      cursor = join(cursor, seg);
      let st;
      try {
        st = await lstat(cursor);
      } catch (e) {
        if (e?.code === "ENOENT") {
          if (mustExist) throw invalidArgument("path not found: " + rel);
          return { root, rootReal, full: resolve(rootReal, ...rel.split("/")), missing: true };
        }
        throw invalidArgument("path is not accessible: " + rel);
      }
      if (st.isSymbolicLink()) throw invalidArgument("symlink path is not allowed: " + rel);
    }
  }
  const full = resolve(rootReal, ...(rel ? rel.split("/") : []));
  const back = relative(rootReal, full);
  if (back === ".." || back.startsWith(".." + sep) || isAbsolute(back)) {
    throw invalidArgument("path escapes workspace root");
  }
  let st;
  try {
    st = await lstat(full);
  } catch (e) {
    if (e?.code === "ENOENT") {
      if (mustExist) throw invalidArgument("path not found: " + rel);
      return { root, rootReal, full, missing: true };
    }
    throw invalidArgument("path is not accessible: " + rel);
  }
  // Final realpath containment double-check (defends against symlinked ancestors).
  let real;
  try {
    real = await realpath(full);
  } catch {
    throw invalidArgument("path is not accessible: " + rel);
  }
  const realBack = relative(rootReal, real);
  if (realBack === ".." || realBack.startsWith(".." + sep) || isAbsolute(realBack)) {
    throw invalidArgument("path escapes workspace root");
  }
  return { root, rootReal, full: real, stat: st, missing: false };
}

async function revisionForPath(full, st) {
  if (!st) return null;
  if (st.isFile()) {
    if (st.size > MAX_FILE_LOAD) {
      // Large files: hash via bounded throw-away? Avoid loading unbounded input.
      throw invalidArgument("file too large for revision tracking: " + st.size + " bytes");
    }
    const buf = await readFile(full);
    return "sha256:" + sha256Hex(buf);
  }
  if (st.isDirectory()) {
    const names = (await readdir(full)).sort();
    return stateRevision({ type: "dir", names });
  }
  return stateRevision({ type: "other", size: st.size });
}

function detectBinary(buf) {
  if (buf.includes(0)) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return false;
  } catch {
    return true;
  }
}

function baseReceipt(extra) {
  return {
    ok: true,
    revisionTracked: false,
    warnings: ["workspace: revisionTracked=false（本地工作区无宿主 revision RPC，仅返回内容哈希供核对）"],
    ...extra,
  };
}

async function handleRead(ctx, rawArgs) {
  const args = asArgs(rawArgs);
  if (!READ_ACTIONS.includes(args.action)) {
    throw methodNotAllowed("unsupported tavern_workspace_read action; allowed: " + READ_ACTIONS.join(", "));
  }
  const withoutPath = { ...args };
  delete withoutPath.path;
  parseScope(withoutPath, { allowed: ["global"] });
  if (Object.hasOwn(args, "path") && args.path !== undefined && typeof args.path !== "string") {
    throw invalidArgument("path must be a string");
  }
  const allowRoot = args.action === "list";
  const rel = normalizeRelPath(args.path, { allowRoot });

  if (args.action === "list") {
    const { offset, limit } = parsePaging(args, DEFAULT_LIST_LIMIT);
    const target = await resolveInside(ctx, rel, { mustExist: true });
    if (!target.stat.isDirectory()) throw invalidArgument("list requires a directory path");
    const dirents = await readdir(target.full, { withFileTypes: true });
    const all = [];
    for (const d of dirents) {
      if (d.isSymbolicLink()) continue;
      let st;
      try {
        st = await lstat(join(target.full, d.name));
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      all.push({
        name: d.name,
        type: st.isDirectory() ? "dir" : st.isFile() ? "file" : "other",
        size: st.size,
        mtime: st.mtime.toISOString(),
      });
    }
    all.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const revision = stateRevision(all.map((e) => [e.name, e.type, e.size]));
    const total = all.length;
    let entries = all.slice(offset, offset + limit);
    let nextOffset = offset + entries.length < total ? offset + entries.length : null;
    const build = () => baseReceipt({
      scope: "global",
      revision,
      path: rel,
      total,
      offset,
      limit,
      entries,
      nextOffset,
      truncated: nextOffset !== null,
    });
    let receipt = build();
    while (byteLength(receipt) > RESP_BUDGET && entries.length > 1) {
      entries = entries.slice(0, Math.max(1, Math.floor(entries.length / 2)));
      nextOffset = offset + entries.length < total ? offset + entries.length : null;
      receipt = build();
    }
    if (byteLength(receipt) > RESP_BUDGET) throw invalidArgument("response exceeds budget");
    return toolResult(receipt);
  }

  const target = await resolveInside(ctx, rel, { mustExist: true });
  const st = target.stat;

  if (args.action === "stat") {
    const revision = await revisionForPath(target.full, st);
    let sha256 = null;
    if (st.isFile()) {
      const buf = await readFile(target.full);
      sha256 = sha256Hex(buf);
    }
    const receipt = baseReceipt({
      scope: "global",
      revision,
      path: rel,
      type: st.isDirectory() ? "dir" : st.isFile() ? "file" : "other",
      size: st.size,
      mtime: st.mtime.toISOString(),
      sha256,
    });
    if (byteLength(receipt) > RESP_BUDGET) throw invalidArgument("response exceeds budget");
    return toolResult(receipt);
  }

  // read
  if (!st.isFile()) throw invalidArgument("read requires a file path");
  if (st.size > MAX_FILE_LOAD) throw invalidArgument("file too large to read safely (" + st.size + " bytes)");
  const encoding = args.encoding === undefined ? "text" : args.encoding;
  if (encoding !== "text" && encoding !== "base64") throw invalidArgument("encoding must be text or base64");
  const offset = args.offset === undefined ? 0 : args.offset;
  if (!Number.isInteger(offset) || offset < 0) throw invalidArgument("offset must be a non-negative integer");
  const requestedLimit = args.limit === undefined ? null : args.limit;
  if (requestedLimit !== null && (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > MAX_LIMIT * 1000)) {
    throw invalidArgument("limit must be a positive integer");
  }
  const buf = await readFile(target.full);
  const revision = "sha256:" + sha256Hex(buf);
  if (offset > buf.length) throw invalidArgument("offset beyond end of file");
  const binary = detectBinary(buf);
  if (binary && encoding !== "base64") {
    throw invalidArgument("binary file detected; pass encoding=base64 for bounded base64 reading");
  }
  if (encoding === "base64") {
    const maxBytes = Math.min(requestedLimit ?? MAX_BASE64_BYTES, MAX_BASE64_BYTES);
    const end = Math.min(buf.length, offset + maxBytes);
    const chunk = buf.subarray(offset, end);
    const nextOffset = end < buf.length ? end : null;
    const receipt = baseReceipt({
      scope: "global",
      revision,
      path: rel,
      encoding: "base64",
      totalBytes: buf.length,
      offset,
      bytes: chunk.length,
      data: chunk.toString("base64"),
      nextOffset,
      truncated: nextOffset !== null,
    });
    if (byteLength(receipt) > RESP_BUDGET) throw invalidArgument("response exceeds budget");
    return toolResult(receipt);
  }
  if (offset < buf.length) {
    // Ensure offset is on a UTF-8 code point boundary.
    if ((buf[offset] & 0xc0) === 0x80) throw invalidArgument("offset is not on a UTF-8 character boundary");
  }
  const requested = requestedLimit ?? MAX_READ_BYTES;
  let end = Math.min(buf.length, offset + requested, offset + MAX_READ_BYTES);
  // Do not split a multi-byte UTF-8 sequence.
  while (end > offset && end < buf.length && (buf[end] & 0xc0) === 0x80) end--;
  if (end === offset && offset < buf.length) {
    // Single code point longer than allowed window (max 4 bytes); extend to boundary.
    end = Math.min(buf.length, offset + 4);
    while (end < buf.length && (buf[end] & 0xc0) === 0x80) end++;
  }
  let text = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(offset, end));
  const makeReceipt = () => {
    const nextOffset = end < buf.length ? end : null;
    return baseReceipt({
      scope: "global",
      revision,
      path: rel,
      encoding: "text",
      totalBytes: buf.length,
      offset,
      bytes: end - offset,
      text,
      nextOffset,
      truncated: nextOffset !== null,
    });
  };
  let receipt = makeReceipt();
  while (byteLength(receipt) > RESP_BUDGET && text.length > 0) {
    // Shrink the window to fit the response budget, preserving UTF-8 boundaries.
    const over = byteLength(receipt) - RESP_BUDGET;
    const shrinkBytes = Math.max(1, Math.min(end - offset, Math.ceil(over / 2) + 4));
    end = Math.max(offset, end - shrinkBytes);
    while (end > offset && (buf[end] & 0xc0) === 0x80) end--;
    if (end === offset) break;
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(offset, end));
    receipt = makeReceipt();
  }
  if (byteLength(receipt) > RESP_BUDGET) throw invalidArgument("response exceeds budget");
  return toolResult(receipt);
}

function validateExpectedRevision(args) {
  if (!Object.hasOwn(args, "expectedRevision") || args.expectedRevision === undefined) {
    throw methodNotAllowed("expectedRevision is required for workspace writes; pass the current revision from read/stat or null to create-if-absent");
  }
  const expected = args.expectedRevision;
  if (expected !== null && (typeof expected !== "string" || expected.length === 0)) {
    throw invalidArgument("expectedRevision must be a revision string or null");
  }
  return expected;
}

async function handleWrite(ctx, rawArgs) {
  const args = asArgs(rawArgs);
  if (!WRITE_ACTIONS.includes(args.action)) {
    throw methodNotAllowed("unsupported tavern_workspace_write action; allowed: " + WRITE_ACTIONS.join(", "));
  }
  if (!hostSupports(ctx, CAP_WRITE, WRITE_METHODS)) {
    throw methodNotAllowed("host does not expose atomic workspace write RPC; tavern_workspace_write is unavailable");
  }
  assertNoSecretKeys(args);
  const withoutPath = { ...args };
  delete withoutPath.path;
  parseScope(withoutPath, { allowed: ["global"] });
  requireConfirm(args, "workspace write (" + args.action + ")");
  const expected = validateExpectedRevision(args);
  const rel = normalizeRelPath(args.path);
  if (args.action === "delete" && expected === null) {
    throw methodNotAllowed("delete requires the current revision (expectedRevision cannot be null)");
  }

  const text = args.text;
  if (args.action === "write-text") {
    if (typeof text !== "string") throw invalidArgument("text is required and must be a string for write-text");
    if (Buffer.byteLength(text, "utf8") > MAX_FILE_LOAD) throw invalidArgument("text too large");
  }
  if (args.action === "delete" && args.recursive !== undefined && typeof args.recursive !== "boolean") {
    throw invalidArgument("recursive must be a boolean");
  }

  const target = await resolveInside(ctx, rel, { mustExist: false });
  const exists = !target.missing;
  if (exists && args.action === "write-text" && target.stat.isDirectory()) {
    throw invalidArgument("path is a directory; write-text requires a file path");
  }
  if (exists && target.stat.isDirectory() && args.action === "delete" && args.recursive !== true) {
    // Deleting a directory through host RPC: require explicit recursive flag.
    throw invalidArgument("path is a directory; pass recursive:true to delete it");
  }
  const currentRevision = exists ? await revisionForPath(target.full, target.stat) : null;
  if (args.action === "delete" && !exists) throw invalidArgument("path not found: " + rel);
  const allowCreate = args.action === "write-text" || args.action === "create-dir";
  assertRevision(currentRevision, expected, { allowCreate, label: "workspace:" + rel });

  let beforeSummary = { path: rel, exists, type: exists ? (target.stat.isDirectory() ? "dir" : "file") : null, size: exists ? target.stat.size : 0, revision: currentRevision };
  const payload = { path: rel, action: args.action, prior: beforeSummary };
  if (exists && target.stat.isFile()) {
    const oldBuf = await readFile(target.full);
    if (detectBinary(oldBuf)) payload.beforeBase64 = oldBuf.toString("base64");
    else payload.beforeText = oldBuf.toString("utf8");
  }
  let saved;
  try {
    saved = ctx.resourceSnapshots.save({
      domain: "workspace",
      target: rel,
      scope: "global",
      payload,
      revisionBefore: currentRevision,
    });
  } catch (e) {
    if (e instanceof HostError) throw e;
    throw new HostError("failed to save workspace snapshot: " + redactSecrets(String(e?.message ?? e)), { errorCode: "SNAPSHOT_FAILED" });
  }
  const stamp = typeof saved === "string" ? saved : saved?.stamp;
  const discardSnapshot = () => {
    try {
      ctx.resourceSnapshots.remove({ domain: "workspace", target: rel, scope: "global" }, stamp);
    } catch {
      // best effort rollback of the audit snapshot
    }
  };

  const rpcArgs = { path: rel, expectedRevision: expected };
  if (args.action === "write-text") rpcArgs.text = text;
  if (args.action === "create-dir") rpcArgs.explicit = true;
  if (args.action === "delete" && args.recursive === true) rpcArgs.recursive = true;
  const rpcName = args.action === "write-text" ? "writeWorkspaceText" : args.action === "create-dir" ? "createWorkspaceDirectory" : "deleteWorkspacePath";
  let hostResult;
  try {
    hostResult = await ctx.host.rpc(rpcName, rpcArgs);
  } catch (e) {
    discardSnapshot();
    const rawMessage = String(e?.message ?? e).replace(/[A-Za-z0-9_%+\/.-]{12,}/g, (m) => (/secret|token|cookie|bearer/i.test(m) ? "[redacted]" : m));
    const safeMessage = redactSecrets(rawMessage);
    const code = e instanceof HostError && e.errorCode
      ? e.errorCode
      : /revision|stale|conflict|冲突|版本/i.test(safeMessage)
        ? "REVISION_CONFLICT"
        : "HOST_ERROR";
    throw new HostError("workspace write RPC failed (" + rpcName + "): " + safeMessage, { errorCode: code });
  }

  // Re-read through the local workspace and verify the post-write state.
  const warnings = ["workspace: revisionTracked=false（本地工作区无宿主 revision RPC，仅返回内容哈希供核对）"];
  let afterExists = false;
  let afterStat = null;
  let afterBuffer = null;
  let afterRevision = null;
  try {
    const a = await resolveInside(ctx, rel, { mustExist: false });
    afterExists = !a.missing;
    afterStat = a.stat ?? null;
    if (afterExists && afterStat.isFile()) afterBuffer = await readFile(a.full);
    afterRevision = afterExists ? await revisionForPath(a.full, afterStat) : null;
  } catch (e) {
    warnings.push("写后重读失败：" + redactSecrets(String(e?.message ?? e)));
  }

  let verified = false;
  let changed = false;
  let rawEqual;
  if (args.action === "write-text") {
    verified = afterExists && afterStat?.isFile() && afterBuffer !== null && afterBuffer.toString("utf8") === text && detectBinary(afterBuffer) === false;
    rawEqual = verified;
    changed = verified && text !== (payload.beforeText ?? null) || (verified && !exists);
    if (!verified && afterExists && afterStat?.isFile() && afterBuffer !== null) {
      rawEqual = afterBuffer.toString("utf8") === text;
    }
  } else if (args.action === "create-dir") {
    verified = afterExists && !!afterStat?.isDirectory();
    changed = verified && (!exists || currentRevision !== afterRevision);
    rawEqual = verified ? true : false;
  } else {
    verified = !afterExists;
    changed = verified;
    rawEqual = undefined;
  }
  if (typeof hostResult?.warning === "string" && hostResult.warning) warnings.push("宿主提示：" + redactSecrets(hostResult.warning));
  if (!verified) {
    warnings.push("写后校验未通过或状态与预期不一致；已保留快照 " + String(stamp ?? "") + " 供人工核查");
  }

  const bytesBefore = exists && target.stat.isFile() ? target.stat.size : 0;
  const bytesAfter = afterExists && afterStat?.isFile() ? afterStat.size : 0;
  const receipt = {
    ok: true,
    scope: "global",
    snapshot: stamp,
    revisionBefore: currentRevision,
    revisionAfter: afterRevision,
    revisionTracked: false,
    changed,
    verified,
    undoSupported: false,
    summaryBefore: beforeSummary,
    summaryAfter: { path: rel, exists: afterExists, type: afterStat ? (afterStat.isDirectory() ? "dir" : "file") : null, size: afterStat?.size ?? 0, revision: afterRevision },
    bytesBefore,
    bytesAfter,
    rawEqual,
    warnings,
    validation: { verified, rawEqual, hostRpc: rpcName },
  };
  if (byteLength(receipt) > RESP_BUDGET) {
    delete receipt.validation;
    if (byteLength(receipt) > RESP_BUDGET) throw invalidArgument("response exceeds budget");
  }
  return toolResult(receipt);
}

export function tools(ctx) {
  const list = [
    {
      name: "tavern_workspace_read",
      description:
        "只读查看资源工作区（resources 目录）内的文件与目录，不写入、不调用写接口。动作：list 列出目录（分页）；read 读取文件内容（文本按字节分页并受 30720 字节响应预算约束；二进制文件需显式 encoding=base64 且单页最大 16KB 原始字节）；stat 查看条目大小/类型/sha256。必须显式传 scope=global。拒绝绝对路径、反斜杠、.. 路径段与符号链接逃逸。",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: READ_ACTIONS, description: "list/read/stat。" },
          scope: { type: "string", enum: ["global"], description: "必填，只支持 global。" },
          path: { type: "string", description: "相对于资源工作区的路径；list 可省略或传空串表示根目录。" },
          offset: { type: "integer", minimum: 0, description: "list 条目偏移或 read 字节偏移，默认 0。" },
          limit: { type: "integer", minimum: 1, description: "list/read 每页上限（list 最大 200；read 最大 16KB 原始字节且受响应预算约束）。" },
          encoding: { type: "string", enum: ["text", "base64"], description: "read 的编码，默认 text；二进制文件必须用 base64。" },
        },
        required: ["action", "scope"],
      },
      async handler(rawArgs) {
        return handleRead(ctx, rawArgs);
      },
    },
  ];
  if (hostSupports(ctx, CAP_WRITE, WRITE_METHODS)) {
    list.push({
      name: "tavern_workspace_write",
      description:
        "通过宿主原子写 RPC 修改资源工作区（仅在宿主声明支持 workspace.write 能力时注册；不存在 RPC 时本工具不会出现，也不会直接写磁盘）。动作：write-text 写入文件（可创建缺失文件）、create-dir 创建目录、delete 删除条目（目录需 recursive:true）。必须显式传 scope=global、confirm:true 与 expectedRevision（缺失时用 null 表示仅新建）；写前保存快照，写后重读校验，校验失败保留快照并返回 warnings；undoSupported=false。",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: WRITE_ACTIONS, description: "write-text/create-dir/delete。" },
          scope: { type: "string", enum: ["global"], description: "必填，只支持 global。" },
          path: { type: "string", description: "相对于资源工作区的目标路径。" },
          text: { type: "string", description: "write-text 必填的 UTF-8 文本内容。" },
          expectedRevision: { type: ["string", "null"], description: "必填。当前 revision；null 仅用于创建不存在的新条目。" },
          confirm: { type: "boolean", description: "必填 true，确认执行全局工作区写入。" },
          recursive: { type: "boolean", description: "delete 目录时需为 true。" },
        },
        required: ["action", "scope", "path", "expectedRevision", "confirm"],
      },
      async handler(rawArgs) {
        return handleWrite(ctx, rawArgs);
      },
    });
  }
  return list;
}
