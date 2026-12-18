import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, parse as parsePath } from "node:path";
import { HostError } from "../lib/host.js";
import {
  assertRevision,
  isSecretKey,
  parseScope,
  redactSecrets,
  requireConfirm,
  stateRevision,
} from "../lib/guards.js";
import { invalidArgument } from "../lib/guards.js";
import { toolResult } from "../lib/budget.js";
import { fitBudget } from "./observe.js";

export const domain = "worldbook";

const RESP_BUDGET = 30720;
const WORLD_BOOK_PATH_RE = /^worldbooks\/[^/\\:\u0000-\u001f]+\.json$/;
const CARD_PATH_RE = /^cards\/[^/\\:\u0000-\u001f]+\.json$/;
const INVALID_NAME_RE = /[<>:"/\\|?*\u0000-\u001f]/;
const RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

const ACTIONS = {
  import: { scopes: ["global"] },
  export: { scopes: ["global", "session", "card"] },
  delete: { scopes: ["global", "session", "card"] },
  rename: { scopes: ["global"] },
  bindings: { scopes: ["session", "card"] },
  bind: { scopes: ["session", "card"] },
  unbind: { scopes: ["session", "card"] },
  "set-global": { scopes: ["global"] },
};

const methodNotAllowed = (message) => new HostError(message, { errorCode: "METHOD_NOT_ALLOWED" });
const hostError = (message, errorCode = "HOST_ERROR") => new HostError(message, { errorCode });

function isPlain(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function redacted(value) {
  return String(redactSecrets(String(value ?? "")));
}

function wrapHostError(error, fallbackCode = "HOST_ERROR") {
  const raw = String(error?.message ?? error ?? "host error");
  const clean = redacted(raw);
  const httpStatus = error instanceof HostError ? error.httpStatus : undefined;
  if (/未知方法|unknown method|method not found|no such method|method not supported/i.test(raw)) {
    return new HostError("宿主不支持该方法（METHOD_NOT_ALLOWED）: " + clean, { errorCode: "METHOD_NOT_ALLOWED", httpStatus });
  }
  if (/文件已存在|已被其他窗口修改|刷新后重试|当前游戏已变化/i.test(raw)) {
    return new HostError("修订冲突: " + clean, { errorCode: "REVISION_CONFLICT", httpStatus });
  }
  if (error instanceof HostError && error.errorCode) {
    return new HostError(clean, { errorCode: error.errorCode, httpStatus });
  }
  return new HostError(clean, { errorCode: fallbackCode, httpStatus });
}

async function rpc(ctx, method, args) {
  if (!ctx || !ctx.host || typeof ctx.host.rpc !== "function") {
    throw hostError("host rpc is not configured", "CONFIG_ERROR");
  }
  try {
    return await ctx.host.rpc(method, args);
  } catch (error) {
    throw wrapHostError(error);
  }
}

function assertNoSecretKeys(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertNoSecretKeys(item, seen);
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    if (isSecretKey(key)) {
      throw methodNotAllowed("secret or credential fields are not writable (field: " + key + ")");
    }
    assertNoSecretKeys(nested, seen);
  }
}

function requireExpectedRevision(args, label) {
  if (!Object.hasOwn(args, "expectedRevision") || args.expectedRevision === undefined) {
    throw methodNotAllowed("expectedRevision is required for " + label + " writes; read the current revision first");
  }
  const revision = args.expectedRevision;
  if (typeof revision !== "string" || revision.trim().length === 0) {
    throw invalidArgument("expectedRevision must be a non-empty revision string");
  }
  return revision;
}

function requireCreationRevision(args, label) {
  if (!Object.hasOwn(args, "expectedRevision") || args.expectedRevision === undefined) {
    throw methodNotAllowed("expectedRevision is required for " + label + "; pass expectedRevision:null only when creating");
  }
  const revision = args.expectedRevision;
  if (revision === null) return null;
  throw new HostError(
    label + " revision conflict: expected null (create only if absent), actual " + JSON.stringify(revision),
    { errorCode: "REVISION_CONFLICT" },
  );
}

function requireResourceSnapshots(ctx) {
  if (!ctx || !ctx.resourceSnapshots || typeof ctx.resourceSnapshots.save !== "function") {
    throw hostError("resourceSnapshots is not configured", "CONFIG_ERROR");
  }
  return ctx.resourceSnapshots;
}

function requireStateDir(ctx) {
  if (typeof ctx?.stateDir !== "string" || ctx.stateDir.length === 0) {
    throw hostError("stateDir is not configured", "CONFIG_ERROR");
  }
  return ctx.stateDir;
}

function removeSnapshotSafe(snapshots, selector, stamp) {
  if (!snapshots || typeof snapshots.remove !== "function" || stamp === undefined) return;
  try {
    snapshots.remove(selector, stamp);
  } catch {
    // Snapshot cleanup must not mask the original write error.
  }
}

function validateResourceName(value, field = "name") {
  if (typeof value !== "string") throw invalidArgument(field + " must be a string");
  const normalized = value.normalize("NFC").trim();
  if (normalized.length === 0 || normalized === "." || normalized === "..") {
    throw invalidArgument(field + " must be a valid resource file name");
  }
  if (INVALID_NAME_RE.test(normalized)) throw invalidArgument(field + " contains illegal file name characters");
  if (/[. ]$/.test(normalized)) throw invalidArgument(field + " must not end with a dot or space");
  if (RESERVED_NAME_RE.test(normalized)) throw invalidArgument(field + " is a reserved Windows file name");
  return normalized;
}

function normalizeRenameName(value, field = "name") {
  const normalized = validateResourceName(value, field);
  const parsed = parsePath(normalized);
  const stem = parsed.ext.toLowerCase() === ".json" ? parsed.name : (parsed.ext ? parsed.name : normalized);
  if (!stem || stem === "." || stem === "..") throw invalidArgument(field + " must contain a usable file stem");
  return validateResourceName(stem + ".json", field);
}

function deriveImportPath(name) {
  const parsed = parsePath(name);
  const stem = parsed.name;
  if (!stem || stem === "." || stem === "..") throw invalidArgument("payload.name has no usable file stem");
  return "worldbooks/" + stem.normalize("NFC") + ".json";
}

function validatePayload(args) {
  if (!isPlain(args.payload)) throw invalidArgument("payload must be an object {name,text}");
  if (typeof args.payload.text !== "string" || args.payload.text.trim().length === 0) {
    throw invalidArgument("payload.text must be a non-empty JSON string");
  }
  let parsed;
  try {
    parsed = JSON.parse(args.payload.text);
  } catch {
    throw invalidArgument("payload.text must contain valid worldbook JSON");
  }
  if (!isPlain(parsed)) throw invalidArgument("payload.text must contain a JSON object");
  let name = "未命名世界书.json";
  if (args.payload.name !== undefined) {
    if (typeof args.payload.name !== "string") throw invalidArgument("payload.name must be a string");
    name = validateResourceName(args.payload.name, "payload.name");
  }
  return { payload: args.payload, target: deriveImportPath(name) };
}

function normalizeSource(value, field = "source") {
  if (typeof value === "string") {
    if (value.includes("\0") || !WORLD_BOOK_PATH_RE.test(value)) {
      throw invalidArgument(field + " must be a standalone worldbook path like worldbooks/<name>.json");
    }
    return { kind: "standalone", path: value };
  }
  if (isPlain(value)) {
    if (value.kind === "card") {
      const cardPath = value.cardPath ?? value.path;
      if (typeof cardPath !== "string" || cardPath.includes("\0") || !CARD_PATH_RE.test(cardPath)) {
        throw invalidArgument(field + ".cardPath must be a valid card path like cards/<name>.json");
      }
      return { kind: "card", cardPath };
    }
    if (value.kind === undefined || value.kind === "standalone") {
      const path = value.path;
      if (typeof path !== "string" || path.includes("\0") || !WORLD_BOOK_PATH_RE.test(path)) {
        throw invalidArgument(field + ".path must be a standalone worldbook path like worldbooks/<name>.json");
      }
      return { kind: "standalone", path };
    }
  }
  throw invalidArgument(field + " must be a worldbook source string or {kind:'standalone',path}|{kind:'card',cardPath}");
}

function normalizeStandalone(value, field = "source") {
  const source = normalizeSource(value, field);
  if (source.kind !== "standalone") {
    throw methodNotAllowed(field + " must be a standalone worldbook source for this action");
  }
  return source;
}

function sourceKey(source) {
  return source.kind === "card" ? "card:" + source.cardPath : "standalone:" + source.path;
}

function nativeRevision(raw) {
  const value = raw?.revision;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function revisionInfo(raw, fallbackValue, label = "worldbook") {
  const native = nativeRevision(raw);
  if (native) return { revision: native, native: true };
  const virtual = stateRevision(fallbackValue ?? raw ?? null);
  return { revision: virtual, native: false, label };
}

function summaryOf(raw, source) {
  const view = isPlain(raw?.view) ? raw.view : {};
  return {
    source: raw?.source ?? source ?? null,
    name: typeof raw?.name === "string" ? raw.name : (typeof view.name === "string" ? view.name : ""),
    revision: nativeRevision(raw),
    globalEnabled: typeof raw?.globalEnabled === "boolean" ? raw.globalEnabled : (typeof view.globalEnabled === "boolean" ? view.globalEnabled : undefined),
  };
}

function revisionTrackedWarning(label) {
  return "宿主未完整提供 " + label + " revision；revisionTracked:false";
}

function isNotFoundError(error) {
  const message = String(error?.message ?? error ?? "");
  return /不存在|not found|missing|no such/i.test(message);
}

function isMissingWorldbookResult(raw) {
  if (!isPlain(raw)) return false;
  if (raw.missing === true || raw.present === false || raw.removed === true) return true;
  if (isPlain(raw.view) && raw.view.available === false) return true;
  return false;
}

async function resolveSessionCard(ctx, sessionId) {
  const list = await rpc(ctx, "listWorldBooks", { sessionId });
  const cardPath = isPlain(list) ? list.sessionCardPath : null;
  if (typeof cardPath !== "string" || cardPath.length === 0 || !CARD_PATH_RE.test(cardPath)) {
    throw new HostError("session has no active character card (sessionCardPath is missing)", { errorCode: "INVALID_ARGUMENT" });
  }
  return cardPath;
}

function requestedCardPath(args, sc) {
  if (sc.scope !== "card") return null;
  for (const field of ["cardPath", "card", "path"]) {
    if (args[field] !== undefined) {
      if (typeof args[field] !== "string" || args[field] !== sc.card) {
        throw invalidArgument("card path fields must agree with scope=card");
      }
    }
  }
  return sc.card;
}

function validateCardScopeSource(args, cardPath) {
  if (args.source === undefined) return { kind: "card", cardPath };
  const source = normalizeSource(args.source, "source");
  if (source.kind !== "card" || source.cardPath !== cardPath) {
    throw invalidArgument("card scope source must be the same card as the scoped card path");
  }
  return source;
}

function scopeString(sc) {
  if (sc.scope === "session") return "session:" + sc.sessionId;
  if (sc.scope === "card") return "card:" + sc.card;
  return "global";
}

function scopeFields(sc) {
  if (sc.scope === "session") return { sessionId: sc.sessionId };
  if (sc.scope === "card") return { card: sc.card };
  return {};
}

function writeReceipt({ action, sc, snapshot, revisionBefore, revisionAfter, revisionTracked, changed, verified, summaryBefore, summaryAfter, warnings, extra = {} }) {
  return {
    ok: true,
    action,
    scope: sc.scope,
    ...scopeFields(sc),
    snapshot,
    revisionBefore: revisionBefore ?? null,
    revisionAfter: revisionAfter ?? null,
    revisionTracked: Boolean(revisionTracked),
    changed: Boolean(changed),
    verified: Boolean(verified),
    undoSupported: false,
    summaryBefore: summaryBefore ?? null,
    summaryAfter: summaryAfter ?? null,
    warnings: Array.isArray(warnings) ? warnings : [],
    ...extra,
  };
}

function respond(payload) {
  return toolResult(fitBudget(redactSecrets(payload), RESP_BUDGET));
}

function catalogWorldbookPaths(catalog) {
  const paths = new Set();
  const rows = [];
  if (Array.isArray(catalog)) rows.push(...catalog);
  if (isPlain(catalog)) {
    if (Array.isArray(catalog.standalone)) rows.push(...catalog.standalone);
    if (Array.isArray(catalog.embedded)) rows.push(...catalog.embedded);
    if (Array.isArray(catalog.books)) rows.push(...catalog.books);
  }
  for (const row of rows) {
    if (typeof row === "string") {
      if (WORLD_BOOK_PATH_RE.test(row)) paths.add(row);
      continue;
    }
    if (!isPlain(row)) continue;
    if (typeof row.path === "string" && WORLD_BOOK_PATH_RE.test(row.path)) paths.add(row.path);
    if (isPlain(row.source) && row.source.kind === "standalone" && typeof row.source.path === "string") paths.add(row.source.path);
  }
  return paths;
}

function safeExportBase(name, fallback) {
  const raw = typeof name === "string" && name.trim() ? name : fallback;
  const cleaned = raw.normalize("NFC").replace(/\.json$/i, "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/[. ]+$/g, "").slice(0, 80);
  return cleaned || fallback;
}

function writeExportArtifact(ctx, subdir, baseName, bytes) {
  const stateDir = requireStateDir(ctx);
  const dir = join(stateDir, "exports", subdir);
  mkdirSync(dir, { recursive: true });
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const base = safeExportBase(baseName, subdir);
  const path = join(dir, base + "." + sha256.slice(0, 12) + ".json");
  writeFileSync(path, bytes);
  return { path, sha256 };
}

async function runImport(ctx, args, sc) {
  const { payload, target } = validatePayload(args);
  requireConfirm(args, "worldbook import creates a new standalone worldbook");
  requireCreationRevision(args, "worldbook import");
  const snapshots = requireResourceSnapshots(ctx);

  const catalog = await rpc(ctx, "listWorldBooks", {});
  if (catalogWorldbookPaths(catalog).has(target)) {
    throw new HostError(
      "worldbook import revision conflict: expected null (create only if absent), actual " + JSON.stringify(target),
      { errorCode: "REVISION_CONFLICT" },
    );
  }

  const selector = { domain: "worldbook", target, scope: "global" };
  const snapshot = snapshots.save({ ...selector, revisionBefore: null, payload: null });
  let imported;
  try {
    imported = await rpc(ctx, "importWorldBook", { payload });
  } catch (error) {
    removeSnapshotSafe(snapshots, selector, snapshot);
    throw error;
  }

  const problems = [];
  const warnings = ["worldbook import 前目标不存在，无写前 revision；revisionTracked:false"];
  let createdPath = target;
  if (isPlain(imported?.worldBook)) {
    const candidate = imported.worldBook.path ?? imported.worldBook.source?.path;
    if (typeof candidate === "string" && WORLD_BOOK_PATH_RE.test(candidate)) createdPath = candidate;
  } else {
    problems.push("宿主 importWorldBook 未返回 worldBook");
  }

  let afterRaw = null;
  try {
    afterRaw = await rpc(ctx, "getWorldBook", { source: { kind: "standalone", path: createdPath } });
  } catch (error) {
    problems.push("写后重读失败: " + redacted(error?.message ?? error));
  }
  const afterSummary = afterRaw ? summaryOf(afterRaw, { kind: "standalone", path: createdPath }) : null;
  const revisionAfter = nativeRevision(afterRaw);
  if (afterRaw && !revisionAfter) warnings.push("宿主写后重读未提供 worldbook revision；revisionTracked:false");

  return writeReceipt({
    action: "import",
    sc,
    snapshot,
    revisionBefore: null,
    revisionAfter,
    revisionTracked: false,
    changed: true,
    verified: problems.length === 0 && afterRaw !== null,
    summaryBefore: null,
    summaryAfter: afterSummary,
    warnings: [...warnings, ...problems],
    extra: { path: createdPath, revision: revisionAfter },
  });
}

async function runExport(ctx, args, sc) {
  requireStateDir(ctx);
  let source;
  if (sc.scope === "global") {
    const raw = args.source !== undefined ? args.source : args.worldbookPath;
    if (raw === undefined) throw invalidArgument("source is required for worldbook export");
    source = normalizeStandalone(raw, "source");
  } else if (sc.scope === "card") {
    const cardPath = requestedCardPath(args, sc);
    source = validateCardScopeSource(args, cardPath);
  } else {
    if (args.source !== undefined) throw invalidArgument("session scope resolves the card from sessionId; do not pass source");
    const cardPath = await resolveSessionCard(ctx, sc.sessionId);
    source = { kind: "card", cardPath };
  }

  const response = await rpc(ctx, "exportWorldBook", { source });
  const worldBook = response?.worldBook;
  if (!isPlain(worldBook) || worldBook.document === undefined) {
    throw hostError("宿主 exportWorldBook 未返回 worldBook.document");
  }
  const name = typeof worldBook.name === "string" && worldBook.name ? worldBook.name : "worldbook";
  const text = typeof worldBook.document === "string" ? worldBook.document : JSON.stringify(worldBook.document);
  const bytes = Buffer.from(text, "utf8");
  const artifact = writeExportArtifact(ctx, "worldbooks", name, bytes);
  return {
    ok: true,
    action: "export",
    scope: sc.scope,
    ...scopeFields(sc),
    name,
    path: artifact.path,
    bytes: bytes.length,
    sha256: artifact.sha256,
  };
}

async function runDelete(ctx, args, sc) {
  let source;
  let target;
  let cardPath = null;
  if (sc.scope === "global") {
    const raw = args.source !== undefined ? args.source : args.worldbookPath;
    if (raw === undefined) throw invalidArgument("source is required for global worldbook delete");
    source = normalizeStandalone(raw, "source");
    target = source.path;
  } else if (sc.scope === "card") {
    cardPath = requestedCardPath(args, sc);
    source = validateCardScopeSource(args, cardPath);
    target = cardPath;
  } else {
    if (args.source !== undefined) throw invalidArgument("session scope resolves the card from sessionId; do not pass source");
  }

  requireConfirm(args, "worldbook delete is destructive");
  const expected = requireExpectedRevision(args, "worldbook delete");
  const snapshots = requireResourceSnapshots(ctx);

  if (sc.scope === "session") {
    cardPath = await resolveSessionCard(ctx, sc.sessionId);
    source = { kind: "card", cardPath };
    target = cardPath;
  }

  const before = await rpc(ctx, "getWorldBook", { source });
  const beforeInfo = revisionInfo(before, before, "worldbook delete");
  assertRevision(beforeInfo.revision, expected, { label: "worldbook delete " + target });
  const beforeSummary = summaryOf(before, source);
  const selector = { domain: "worldbook", target, scope: scopeString(sc) };
  const snapshot = snapshots.save({
    ...selector,
    revisionBefore: beforeInfo.revision,
    payload: { source, worldbook: before },
  });

  let deleted;
  try {
    deleted = await rpc(ctx, "deleteWorldBook", { source });
  } catch (error) {
    removeSnapshotSafe(snapshots, selector, snapshot);
    throw error;
  }

  const problems = [];
  const warnings = [revisionTrackedWarning("worldbook delete")];
  let missing = false;
  try {
    let afterRaw = await rpc(ctx, "getWorldBook", { source });
    if (source.kind === "card") {
      try {
        const catalog = await rpc(ctx, "listWorldBooks", {});
        const embedded = Array.isArray(catalog?.embedded) ? catalog.embedded : [];
        const stillPresent = embedded.some((row) => isPlain(row) && (row.cardPath === source.cardPath || row.source?.cardPath === source.cardPath));
        if (!stillPresent || isMissingWorldbookResult(afterRaw)) missing = true;
        else problems.push("写后验证失败：人物卡内嵌世界书仍存在 " + source.cardPath);
      } catch (error) {
        problems.push("写后重读校验失败: " + redacted(error?.message ?? error));
      }
    } else if (isMissingWorldbookResult(afterRaw)) {
      missing = true;
    } else {
      problems.push("写后验证失败：删除后仍可读取世界书 " + target);
    }
  } catch (error) {
    if (isNotFoundError(error)) missing = true;
    else problems.push("写后重读失败: " + redacted(error?.message ?? error));
  }
  if (!missing && problems.length === 0) problems.push("写后验证失败：无法确认世界书已删除 " + target);

  return writeReceipt({
    action: "delete",
    sc,
    snapshot,
    revisionBefore: beforeInfo.revision,
    revisionAfter: null,
    revisionTracked: false,
    changed: true,
    verified: problems.length === 0 && missing,
    summaryBefore: beforeSummary,
    summaryAfter: null,
    warnings: [...warnings, ...problems],
    extra: {
      target,
      ...(cardPath ? { cardPath } : {}),
      removed: deleted?.removed ?? null,
      kind: deleted?.kind ?? null,
    },
  });
}

async function runRename(ctx, args, sc) {
  const raw = args.source !== undefined ? args.source : args.worldbookPath;
  if (raw === undefined) throw invalidArgument("source is required for worldbook rename");
  const source = normalizeStandalone(raw, "source");
  const name = normalizeRenameName(args.name, "name");
  requireConfirm(args, "worldbook rename modifies the resource path");
  const expected = requireExpectedRevision(args, "worldbook rename");
  const snapshots = requireResourceSnapshots(ctx);

  const before = await rpc(ctx, "getWorldBook", { source });
  const beforeInfo = revisionInfo(before, before, "worldbook rename");
  assertRevision(beforeInfo.revision, expected, { label: "worldbook rename " + source.path });
  const beforeSummary = summaryOf(before, source);
  const selector = { domain: "worldbook", target: source.path, scope: "global" };
  const snapshot = snapshots.save({
    ...selector,
    revisionBefore: beforeInfo.revision,
    payload: { source, worldbook: before },
  });

  let renamed;
  try {
    renamed = await rpc(ctx, "renameResource", { path: source.path, name });
  } catch (error) {
    removeSnapshotSafe(snapshots, selector, snapshot);
    throw error;
  }

  const problems = [];
  const warnings = [];
  const newPath = isPlain(renamed?.resource) && typeof renamed.resource.path === "string" ? renamed.resource.path : null;
  let afterRaw = null;
  let afterSummary = null;
  if (!newPath || !WORLD_BOOK_PATH_RE.test(newPath)) {
    problems.push("写后验证失败：宿主 renameResource 未返回合法的新世界书路径");
  } else {
    try {
      afterRaw = await rpc(ctx, "getWorldBook", { source: { kind: "standalone", path: newPath } });
      afterSummary = summaryOf(afterRaw, { kind: "standalone", path: newPath });
    } catch (error) {
      problems.push("写后重读新路径失败: " + redacted(error?.message ?? error));
    }
    if (newPath !== source.path) {
      try {
        await rpc(ctx, "getWorldBook", { source });
        problems.push("写后验证失败：旧路径仍可读取 " + source.path);
      } catch (error) {
        if (!isNotFoundError(error)) problems.push("写后重读旧路径失败: " + redacted(error?.message ?? error));
      }
    }
  }
  const revisionAfter = nativeRevision(afterRaw);
  const revisionTracked = Boolean(beforeInfo.native && revisionAfter);
  if (!revisionTracked) warnings.push(revisionTrackedWarning("worldbook rename"));

  return writeReceipt({
    action: "rename",
    sc,
    snapshot,
    revisionBefore: beforeInfo.revision,
    revisionAfter,
    revisionTracked,
    changed: Boolean(newPath && newPath !== source.path),
    verified: problems.length === 0 && afterRaw !== null,
    summaryBefore: beforeSummary,
    summaryAfter: afterSummary,
    warnings: [...warnings, ...problems],
    extra: { oldPath: source.path, path: newPath, target: newPath ?? source.path },
  });
}

async function runSetGlobal(ctx, args, sc) {
  if (typeof args.enabled !== "boolean") throw invalidArgument("enabled must be a boolean");
  const raw = args.source !== undefined ? args.source : args.worldbookPath;
  if (raw === undefined) throw invalidArgument("source is required for set-global");
  const source = normalizeStandalone(raw, "source");
  requireConfirm(args, "worldbook set-global changes the global worldbook selection");
  const expected = requireExpectedRevision(args, "worldbook set-global");
  const snapshots = requireResourceSnapshots(ctx);

  const before = await rpc(ctx, "getWorldBook", { source });
  const beforeInfo = revisionInfo(before, before, "worldbook set-global");
  assertRevision(beforeInfo.revision, expected, { label: "worldbook set-global " + source.path });
  const beforeSummary = summaryOf(before, source);
  const selector = { domain: "worldbook", target: source.path, scope: "global" };
  const snapshot = snapshots.save({
    ...selector,
    revisionBefore: beforeInfo.revision,
    payload: { source, revision: beforeInfo.revision, globalEnabled: beforeSummary.globalEnabled, name: beforeSummary.name },
  });

  let result;
  try {
    result = await rpc(ctx, "setGlobalWorldBook", { source, enabled: args.enabled, lean: true });
  } catch (error) {
    removeSnapshotSafe(snapshots, selector, snapshot);
    throw error;
  }

  const problems = [];
  const warnings = [];
  let afterRaw = null;
  let afterSummary = null;
  try {
    afterRaw = await rpc(ctx, "getWorldBook", { source });
    afterSummary = summaryOf(afterRaw, source);
  } catch (error) {
    problems.push("写后重读失败: " + redacted(error?.message ?? error));
  }
  const afterNative = nativeRevision(afterRaw);
  const hostRevision = typeof result?.revision === "string" && result.revision.length > 0 ? result.revision : null;
  const revisionAfter = afterNative ?? hostRevision;
  const revisionTracked = Boolean(beforeInfo.native && afterNative);
  if (!revisionTracked) warnings.push(revisionTrackedWarning("worldbook set-global"));

  if (afterSummary && afterSummary.globalEnabled !== args.enabled) {
    problems.push("写后验证失败：globalEnabled 期望 " + args.enabled + "，实际 " + String(afterSummary.globalEnabled));
  }
  if (typeof result?.globalEnabled === "boolean" && result.globalEnabled !== args.enabled) {
    problems.push("写后验证失败：宿主返回的 globalEnabled 与请求不一致");
  }
  if (hostRevision && afterNative && hostRevision !== afterNative) {
    problems.push("写后验证失败：宿主返回 revision 与写后重读 revision 不一致");
  }
  // setGlobal only updates the host's global binding table, not the worldbook file itself,
  // so an unchanged worldbook revision after toggling globalEnabled is expected host behavior.
  const changed = afterSummary ? beforeSummary.globalEnabled !== afterSummary.globalEnabled : true;

  return writeReceipt({
    action: "set-global",
    sc,
    snapshot,
    revisionBefore: beforeInfo.revision,
    revisionAfter,
    revisionTracked,
    changed,
    verified: problems.length === 0 && afterRaw !== null,
    summaryBefore: beforeSummary,
    summaryAfter: afterSummary,
    warnings: [...warnings, ...problems],
    extra: { source, enabled: args.enabled, globalEnabled: afterSummary?.globalEnabled, revision: revisionAfter },
  });
}

function normalizeBinding(raw) {
  const sources = [];
  const seen = new Set();
  const add = (value) => {
    if (!isPlain(value)) return;
    let source;
    if (value.kind === "card" || (value.cardPath !== undefined && value.path === undefined)) {
      if (typeof value.cardPath !== "string" || !CARD_PATH_RE.test(value.cardPath)) return;
      source = { kind: "card", cardPath: value.cardPath };
    } else if (typeof value.path === "string" && WORLD_BOOK_PATH_RE.test(value.path)) {
      source = { kind: "standalone", path: value.path };
    } else {
      return;
    }
    const key = sourceKey(source);
    if (!seen.has(key)) {
      seen.add(key);
      sources.push(source);
    }
  };
  if (isPlain(raw)) {
    if (Array.isArray(raw.books)) for (const book of raw.books) add(book?.source ?? book);
    if (raw.source !== null && raw.source !== undefined) add(raw.source);
    else if (!Array.isArray(raw.books)) add(raw);
  }
  return sources;
}

function sameSource(a, b) {
  return sourceKey(a) === sourceKey(b);
}

function sameSourceList(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (!sameSource(a[i], b[i])) return false;
  return true;
}

async function runBindingAction(ctx, args, sc) {
  const action = args.action;
  let source = null;
  let sources = null;
  let cardPath;
  if (sc.scope === "card") {
    cardPath = requestedCardPath(args, sc);
  } else if (sc.scope === "session") {
    if (args.cardPath !== undefined || args.card !== undefined || args.path !== undefined) {
      throw methodNotAllowed("session scope must not include card/path arguments");
    }
  }

  if (action === "bindings") {
    if (!Array.isArray(args.sources)) throw invalidArgument("sources must be an array of worldbook sources");
    sources = args.sources.map((item, index) => normalizeSource(item, "sources[" + index + "]"));
    const keys = new Set();
    for (const item of sources) {
      const key = sourceKey(item);
      if (keys.has(key)) throw invalidArgument("sources must not contain duplicate bindings");
      keys.add(key);
    }
  } else {
    const raw = args.source !== undefined ? args.source : args.worldbookPath;
    if (raw === undefined) throw invalidArgument("source is required for worldbook " + action);
    source = normalizeSource(raw, "source");
  }

  requireConfirm(args, "worldbook " + action + " modifies card worldbook bindings");
  const expected = requireExpectedRevision(args, "worldbook " + action);
  const snapshots = requireResourceSnapshots(ctx);
  if (sc.scope === "session") cardPath = await resolveSessionCard(ctx, sc.sessionId);

  const current = await rpc(ctx, "getWorldBookBinding", { cardPath });
  const beforeBinding = isPlain(current) ? current.binding : null;
  const beforeSources = normalizeBinding(beforeBinding);
  const beforeRevision = stateRevision(beforeBinding ?? null);
  assertRevision(beforeRevision, expected, { label: "worldbook " + action + " " + cardPath });

  const selector = { domain: "worldbook", target: cardPath, scope: scopeString(sc) };
  const snapshot = snapshots.save({
    ...selector,
    revisionBefore: beforeRevision,
    payload: { cardPath, binding: beforeBinding },
  });

  let response;
  try {
    if (action === "bindings") {
      response = await rpc(ctx, "setWorldBookBindings", { cardPath, sources });
    } else if (action === "bind") {
      response = await rpc(ctx, "bindWorldBook", { cardPath, source });
    } else {
      response = await rpc(ctx, "unbindWorldBook", { cardPath, source });
    }
  } catch (error) {
    removeSnapshotSafe(snapshots, selector, snapshot);
    throw error;
  }

  const problems = [];
  const warnings = ["卡片世界书绑定无宿主 native revision，使用 stateRevision 虚拟修订；revisionTracked:false"];
  let afterBinding = null;
  try {
    const next = await rpc(ctx, "getWorldBookBinding", { cardPath });
    afterBinding = isPlain(next) ? next.binding : null;
  } catch (error) {
    problems.push("写后重读失败: " + redacted(error?.message ?? error));
  }
  const afterSources = normalizeBinding(afterBinding);
  if (afterBinding !== null) {
    if (action === "bindings") {
      if (!sameSourceList(afterSources, sources)) {
        problems.push("写后验证失败：重读绑定列表与请求的 sources 不一致");
      }
    } else if (action === "bind") {
      if (!afterSources.some((item) => sameSource(item, source))) {
        problems.push("写后验证失败：绑定后未找到目标世界书 " + sourceKey(source));
      }
    } else if (afterSources.some((item) => sameSource(item, source))) {
      problems.push("写后验证失败：解绑后仍存在目标世界书 " + sourceKey(source));
    }
  } else if (problems.length === 0) {
    problems.push("写后验证失败：宿主未返回可用的 binding");
  }
  const afterRevision = afterBinding !== null ? stateRevision(afterBinding) : null;
  const changed = JSON.stringify(beforeBinding) !== JSON.stringify(afterBinding) || JSON.stringify(beforeSources) !== JSON.stringify(afterSources);

  return writeReceipt({
    action,
    sc,
    snapshot,
    revisionBefore: beforeRevision,
    revisionAfter: afterRevision,
    revisionTracked: false,
    changed,
    verified: problems.length === 0 && afterBinding !== null,
    summaryBefore: { sources: beforeSources, binding: beforeBinding },
    summaryAfter: { sources: afterSources, binding: afterBinding },
    warnings: [...warnings, ...problems],
    extra: {
      cardPath,
      ...(action === "bindings" ? { sources } : { source }),
      binding: afterBinding ?? response?.binding ?? null,
      revision: afterRevision,
    },
  });
}

async function route(ctx, rawArgs) {
  const args = isPlain(rawArgs) ? rawArgs : {};
  const action = args.action;
  if (typeof action !== "string" || !Object.hasOwn(ACTIONS, action)) {
    throw methodNotAllowed("unknown worldbook action: " + String(action) + "; allowed: " + Object.keys(ACTIONS).join(", "));
  }

  const scopeArgs = { ...args };
  if (scopeArgs.scope === "card" && scopeArgs.card === undefined && scopeArgs.path === undefined && typeof scopeArgs.cardPath === "string") {
    scopeArgs.card = scopeArgs.cardPath;
  }
  const sc = parseScope(scopeArgs, { allowed: ACTIONS[action].scopes });
  if (sc.scope === "card" && args.sessionId !== undefined) {
    throw methodNotAllowed("card scope must not include sessionId");
  }
  assertNoSecretKeys(args);

  let payload;
  switch (action) {
    case "import":
      payload = await runImport(ctx, args, sc);
      break;
    case "export":
      payload = await runExport(ctx, args, sc);
      break;
    case "delete":
      payload = await runDelete(ctx, args, sc);
      break;
    case "rename":
      payload = await runRename(ctx, args, sc);
      break;
    case "set-global":
      payload = await runSetGlobal(ctx, args, sc);
      break;
    case "bindings":
    case "bind":
    case "unbind":
      payload = await runBindingAction(ctx, args, sc);
      break;
    default:
      throw methodNotAllowed("unknown worldbook action: " + action);
  }
  return toolResult(fitBudget(redactSecrets(payload), RESP_BUDGET));
}

export const tools = (ctx) => [
  {
    name: "tavern_worldbook_admin",
    description:
      "世界书生命周期管理（按宿主 RPC 适配）：import 新建独立世界书（global，仅创建 expectedRevision:null 且必须 confirm:true）；export 只读导出到 MCP stateDir/exports/worldbooks（global/session/card，不写酒馆目录、不建快照）；delete 删除独立或内嵌世界书；rename 重命名独立世界书；bindings/bind/unbind 替换、添加或解除会话/人物卡世界书绑定；set-global 切换独立世界书的全局启用。所有操作必须显式传 scope（global|session|card）；写入需要 expectedRevision，删除/全局写入等破坏性动作还必须 confirm:true。绑定无宿主 revision，使用 stateRevision 虚拟修订并如实标记 revisionTracked:false。写前保存资源快照，写后重读校验并返回 verified/warnings；宿主缺少对应方法时返回 METHOD_NOT_ALLOWED，绝不直接写盘。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["import", "export", "delete", "rename", "bindings", "bind", "unbind", "set-global"] },
        scope: { type: "string", enum: ["global", "session", "card"], description: "作用域；import/rename/set-global 仅 global，bind/bindings/unbind 仅 session/card，export/delete 支持全部" },
        sessionId: { type: "string", description: "scope=session 时必填" },
        card: { type: "string", description: "scope=card 时的卡片路径 cards/<name>.json" },
        cardPath: { type: "string", description: "卡片路径别名（与 card 一致）" },
        source: { description: "世界书来源：独立路径字符串、{kind:'standalone',path} 或 {kind:'card',cardPath}" },
        worldbookPath: { type: "string", description: "独立世界书路径别名（global 操作可用，避免 path 字段）" },
        payload: {
          type: "object",
          properties: { name: { type: "string" }, text: { type: "string", description: "世界书 JSON 文本" } },
          required: ["text"],
          description: "import 时的世界书 JSON 载荷 {name,text}",
        },
        name: { type: "string", description: "rename 的新文件名" },
        enabled: { type: "boolean", description: "set-global 时是否启用全局世界书" },
        sources: { type: "array", description: "bindings 时按顺序替换的 worldbook 来源数组", items: {} },
        expectedRevision: { description: "写入必填：当前 revision；仅 import 新建可用 null" },
        confirm: { type: "boolean", description: "破坏性/全局写入必须为 true" },
      },
      required: ["action", "scope"],
    },
    async handler(args) {
      return route(ctx, args);
    },
  },
];
