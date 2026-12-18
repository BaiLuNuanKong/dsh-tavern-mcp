import { isDeepStrictEqual } from "node:util";
import { HostError } from "./host.js";
import { isSecretKey, stateRevision } from "./guards.js";
import { BUDGET } from "./budget.js";

// Pure whitelist / redaction / sizing helpers for Task 14 (stage + plugin tools).
// No host access and no filesystem access happens in this module.

export const RESP_BUDGET = BUDGET - 2048;
export const STAGE_SCOPES = ["global", "session"];
export const PLUGIN_SCOPES = ["global", "session", "card"];
export const FORBIDDEN_TOKENS = ["install", "enable", "disable", "remove", "uninstall", "cast", "generate", "generation", "roll", "reroll", "turn", "advance", "upload", "install"];

const CREDENTIAL_TEXT_RE = /(?:api[-_]?key|secret|token|cookie|authorization|password)["']?\s*[=:]\s*["']?[^\s"',;}&\]]+/i;
const BEARER_RE = /^Bearer\s+\S+/i;

const methodNotAllowed = (message) => new HostError(message, { errorCode: "METHOD_NOT_ALLOWED" });
export const invalidArgument = (message) => new HostError(message, { errorCode: "INVALID_ARGUMENT" });

export function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isSecretField(key) {
  return isSecretKey(String(key));
}

function isUnsetSecret(value) {
  return value === undefined || value === null || value === "" || value === false;
}

function redactString(value) {
  return CREDENTIAL_TEXT_RE.test(value) || BEARER_RE.test(value) ? "[redacted]" : value;
}

// Deep clone that never lets a secret-key value or credential-looking string through.
// Secret-key fields become { set: boolean } so callers can see configured state only.
export function redactAdapter(value) {
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map(redactAdapter);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = isSecretField(key) ? { set: !isUnsetSecret(item) } : redactAdapter(item);
    }
    return out;
  }
  return value;
}

export function findSecretPaths(value, base = "", out = []) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => findSecretPaths(item, base ? base + "[" + index + "]" : "[" + index + "]", out));
    return out;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      const path = base ? base + "." + key : key;
      if (isSecretField(key)) out.push(path);
      findSecretPaths(item, path, out);
    }
    return out;
  }
  if (typeof value === "string" && (CREDENTIAL_TEXT_RE.test(value) || BEARER_RE.test(value))) out.push(base || "$");
  return out;
}

// Reject secret-key fields (and credential-looking string values) before any host RPC or snapshot.
export function assertNoSecretFields(value, label = "payload") {
  const paths = findSecretPaths(value);
  if (paths.length > 0) {
    const shown = paths.slice(0, 8).join(", ");
    throw methodNotAllowed("secret fields cannot be written (" + label + ": " + shown + "); key/credential writes are not allowed");
  }
}

export function byteLength(value) {
  return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
}

export function fitsResponse(value, budget = RESP_BUDGET) {
  return byteLength(value) <= budget;
}

function sliceCodeUnits(text, maxUnits) {
  let end = Math.min(text.length, maxUnits);
  if (end > 0 && end < text.length) {
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

function clipToBytes(text, maxBytes) {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) low = mid;
    else high = mid - 1;
  }
  if (low > 0 && /[\uD800-\uDBFF]/.test(text[low - 1] || "")) low -= 1;
  return text.slice(0, low);
}

// Shrink an already-redacted response so it always serializes within the response budget.
// Scalar receipt fields stay; bulky fields are replaced by byte-clipped previews and marked.
export function fitResponse(obj, budget = RESP_BUDGET) {
  if (fitsResponse(obj, budget)) return obj;
  const totalBytes = byteLength(obj);
  const base = {};
  const omitted = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === "truncated" || key === "originalBytes" || key === "preview" || key === "previews" || key === "hint") continue;
    const isScalar = value === null || typeof value !== "object";
    const entryBytes = byteLength({ [key]: value }) - 2;
    if (isScalar && entryBytes <= 512) base[key] = value;
    else if (typeof value === "string" && entryBytes <= 1024) base[key] = sliceCodeUnits(value, 256);
    else omitted[key] = value;
  }
  base.truncated = true;
  base.originalBytes = totalBytes;
  base.hint = "响应超过 30720 字节预算，已裁剪大字段；请使用 offset/limit 分页或收窄 scope/action 后重试。";
  const previews = {};
  let used = byteLength(base);
  for (const [key, value] of Object.entries(omitted)) {
    const text = JSON.stringify(value) ?? String(value);
    const overhead = byteLength({ [key]: { truncated: true, totalChars: text.length, preview: "" } });
    const room = budget - used - overhead - 16;
    if (room < 64) break;
    const chunk = clipToBytes(text, room);
    if (!chunk) break;
    previews[key] = { truncated: true, totalChars: text.length, preview: chunk };
    used += byteLength({ [key]: previews[key] }) - 2;
  }
  if (Object.keys(previews).length > 0) base.previews = previews;
  if (fitsResponse(base, budget)) return base;
  const minimal = { truncated: true, originalBytes: totalBytes };
  for (const key of ["ok", "action", "scope", "plugin", "handler", "revision", "revisionTracked", "snapshot", "revisionBefore", "revisionAfter", "changed", "verified", "undoSupported"]) {
    if (key in obj && (obj[key] === null || typeof obj[key] !== "object") && byteLength({ [key]: obj[key] }) <= 512) minimal[key] = obj[key];
  }
  if (fitsResponse(minimal, budget)) return minimal;
  return { ok: obj.ok === true, truncated: true, originalBytes: totalBytes };
}

function clipEntryValue(value) {
  const text = JSON.stringify(value) ?? "null";
  if (Buffer.byteLength(text, "utf8") <= 4096) return { value, valueTruncated: false };
  return { value: { truncated: true, totalBytes: Buffer.byteLength(text, "utf8"), preview: clipToBytes(text, 2048) }, valueTruncated: true };
}

// Deterministic, sorted-key paging for variable maps. Values are redacted before paging.
// Oversized single values are clipped (valueTruncated:true) so a page always fits the budget.
export function paginateVariables(rawVariables, { offset = 0, limit = 50 } = {}, budget = RESP_BUDGET) {
  if (!Number.isInteger(offset) || offset < 0) throw invalidArgument("offset must be a non-negative integer");
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw invalidArgument("limit must be an integer between 1 and 200");
  const source = isPlainObject(rawVariables) ? rawVariables : {};
  const all = Object.keys(source).sort();
  const total = all.length;
  const redacted = redactAdapter(source);
  const entries = [];
  let index = offset;
  let truncatedByBudget = false;
  while (index < total && entries.length < limit) {
    const key = all[index];
    const clipped = clipEntryValue(redacted[key]);
    const entry = { key, value: clipped.value };
    if (clipped.valueTruncated) entry.valueTruncated = true;
    const candidate = entries.concat([entry]);
    const nextOffset = index + 1 < total ? index + 1 : null;
    const envelope = { entries: candidate, total, offset, limit, nextOffset, truncated: nextOffset !== null };
    if (entries.length > 0 && byteLength(envelope) > budget - 1024) { truncatedByBudget = true; break; }
    entries.push(entry);
    index += 1;
  }
  if (index < total && entries.length >= limit) {
    // normal page boundary; any remaining data is indicated by nextOffset
  } else if (index < total) {
    truncatedByBudget = true;
  }
  const nextOffset = index < total ? index : null;
  return {
    entries,
    total,
    offset,
    limit,
    nextOffset,
    truncated: nextOffset !== null || truncatedByBudget,
    ...(truncatedByBudget ? { truncatedByBudget: true } : {}),
  };
}

// Snapshot scope reflects the storage the selected handler actually mutates.
// fate-dice:save-global-settings writes global settings even when the caller requests session/card.
export function snapshotScopeKey(scopeInfo, entry) {
  if (entry && entry.storageScope === "global") return "global";
  if (scopeInfo.scope === "session") return "session:" + scopeInfo.sessionId;
  if (scopeInfo.scope === "card") return "card:" + scopeInfo.card;
  return "global";
}

// ── Stage whitelist ────────────────────────────────────────────────────────
export const STAGE_READ_ACTIONS = ["state", "settings", "assets", "engine", "history"];
export const STAGE_WRITE_ACTIONS = ["update-settings", "update-engine-config"];
export const STAGE_READ_SPECS = Object.freeze({
  state: Object.freeze({ rpc: "getStageRuntimeStatus", scopes: ["global", "session"], buildArgs: () => ({}), tracked: false }),
  settings: Object.freeze({ rpc: "getAutoCastSettings", scopes: ["global", "session"], buildArgs: () => ({}), tracked: true }),
  assets: Object.freeze({ rpc: "getCgGallery", scopes: ["global", "session"], buildArgs: (a, s) => stageAssetsArgs(a, s), tracked: false }),
  engine: Object.freeze({ rpc: "getAssetEngineSettings", scopes: ["global", "session"], buildArgs: () => ({}), tracked: true }),
  history: Object.freeze({ rpc: "getStageModHistory", scopes: ["session"], buildArgs: (a, s) => ({ sessionId: s.sessionId }), tracked: false }),
});
function stageAssetsArgs(args, scopeInfo) {
  const out = {};
  if (scopeInfo.scope === "session") out.sessionId = scopeInfo.sessionId;
  if (args.cursor !== undefined) { if (typeof args.cursor !== "string") throw invalidArgument("cursor must be a string"); out.cursor = args.cursor; }
  if (args.limit !== undefined) { if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100) throw invalidArgument("limit must be an integer between 1 and 100"); out.limit = args.limit; }
  if (args.source !== undefined) { if (typeof args.source !== "string" || !args.source) throw invalidArgument("source must be a non-empty string"); out.source = args.source; }
  if (args.order !== undefined) { if (typeof args.order !== "string" || !args.order) throw invalidArgument("order must be a non-empty string"); out.order = args.order; }
  return out;
}
export const STAGE_SETTINGS_PATCH_KEYS = Object.freeze(["enabled", "level", "sprites", "voices", "music"]);
export const STAGE_ENGINE_PATCH_KEYS = Object.freeze(["stageToggles", "dialogue", "dialogueTheme", "dialogueThemes", "directorModel", "dimensions", "actionCaps", "judge"]);
export const STAGE_WRITE_SPECS = Object.freeze({
  "update-settings": Object.freeze({
    scopes: ["global", "session"],
    readRpc: "getAutoCastSettings",
    writeRpc: "saveAutoCastSettings",
    patchKeys: STAGE_SETTINGS_PATCH_KEYS,
    target: "stage:update-settings",
  }),
  "update-engine-config": Object.freeze({
    scopes: ["global", "session"],
    readRpc: "getAssetEngineSettings",
    writeRpc: "saveAssetEngineSettings",
    patchKeys: STAGE_ENGINE_PATCH_KEYS,
    target: "stage:update-engine-config",
  }),
});
export function validateStagePatch(action, patch) {
  const spec = STAGE_WRITE_SPECS[action];
  if (!isPlainObject(patch)) throw invalidArgument("patch must be a JSON object");
  const keys = Object.keys(patch);
  if (keys.length === 0) throw invalidArgument("patch must contain at least one field");
  for (const key of keys) {
    if (!spec.patchKeys.includes(key)) throw invalidArgument("patch field is not allowed for " + action + ": " + key + " (allowed: " + spec.patchKeys.join(", ") + ")");
  }
  if (action === "update-settings") {
    for (const key of ["enabled", "sprites", "voices", "music"]) {
      if (key in patch && typeof patch[key] !== "boolean") throw invalidArgument("patch." + key + " must be a boolean");
    }
    if ("level" in patch && (typeof patch.level !== "string" || patch.level.trim().length === 0)) throw invalidArgument("patch.level must be a non-empty string");
  } else {
    for (const key of ["dialogueTheme", "directorModel"]) {
      if (key in patch && typeof patch[key] !== "string") throw invalidArgument("patch." + key + " must be a string");
    }
    for (const key of ["stageToggles", "dialogue", "dimensions", "actionCaps", "judge"]) {
      if (key in patch && !isPlainObject(patch[key])) throw invalidArgument("patch." + key + " must be an object");
    }
    if ("dialogueThemes" in patch && !Array.isArray(patch.dialogueThemes)) throw invalidArgument("patch.dialogueThemes must be an array");
  }
}

// ── Plugin whitelist ───────────────────────────────────────────────────────
export const PLUGIN_READ_ACTIONS = ["list", "state", "config", "variables"];
export const PLUGIN_WRITE_ACTIONS = ["update-config", "set-variables"];
export const VARIABLES_PLUGIN = "variables";

export const PLUGIN_IDS = Object.freeze(["narrative-damper", "fate-dice", "plot-compass", "side-director", "variables"]);

export const PLUGIN_WHITELIST = Object.freeze([
  // narrative-damper: core settings RPC only (never setNarrativeDamperKey).
  Object.freeze({ plugin: "narrative-damper", kind: "narrative-damper", handler: "getNarrativeDamperSettings", mode: "read", actions: ["state", "config"], scopes: ["global", "session"], default: true }),
  Object.freeze({ plugin: "narrative-damper", kind: "narrative-damper", handler: "updateNarrativeDamperSettings", mode: "write", actions: ["config"], scopes: ["global", "session"], default: true, globalConfig: true }),
  // fate-dice: exact handler names.
  Object.freeze({ plugin: "fate-dice", pluginId: "dsh-tavern-fate-dice", handler: "fate-dice:workbench", mode: "read", actions: ["state", "config"], scopes: ["global", "session", "card"], default: true }),
  Object.freeze({ plugin: "fate-dice", pluginId: "dsh-tavern-fate-dice", handler: "fate-dice:save-global-settings", mode: "write", actions: ["config"], scopes: ["global", "session", "card"], default: true, globalConfig: true, storageScope: "global", argsStyle: "settings", readbackPath: ["globalSettings"] }),
  // plot-compass: gameId-scoped handlers (session only).
  Object.freeze({ plugin: "plot-compass", pluginId: "dsh-tavern-plot-compass", handler: "plot-compass:state", mode: "read", actions: ["state", "config"], scopes: ["session"], default: true }),
  Object.freeze({ plugin: "plot-compass", pluginId: "dsh-tavern-plot-compass", handler: "plot-compass:set-goal", mode: "write", actions: ["config"], scopes: ["session"], globalConfig: false, argsStyle: "patch", readbackMap: Object.freeze({ text: ["plotCompass", "goal", "text"], horizon: ["plotCompass", "goal", "horizon"], enabled: ["plotCompass", "goal", "enabled"] }), readbackComparators: Object.freeze({ text: "trimmed-string" }) }),
  Object.freeze({ plugin: "plot-compass", pluginId: "dsh-tavern-plot-compass", handler: "plot-compass:set-preferences", mode: "write", actions: ["config"], scopes: ["session"], globalConfig: false, argsStyle: "patch", readbackMap: Object.freeze({ strength: ["plotCompass", "strength"], pace: ["plotCompass", "pace"], blindBox: ["plotCompass", "blindBox"], attachPreset: ["plotCompass", "attachPreset"], customDirective: ["plotCompass", "customDirective"], autoUpdateInterval: ["plotCompass", "autoUpdateInterval"], maxRoutes: ["plotCompass", "maxRoutes"], goal: ["plotCompass", "goal"] }), readbackComparators: Object.freeze({ customDirective: "trimmed-string", goal: "plot-goal" }) }),
  Object.freeze({ plugin: "plot-compass", pluginId: "dsh-tavern-plot-compass", handler: "plot-compass:set-enabled", mode: "write", actions: ["config"], scopes: ["session"], globalConfig: false, argsStyle: "patch", readbackMap: Object.freeze({ enabled: ["enabled"] }) }),
  Object.freeze({ plugin: "plot-compass", pluginId: "dsh-tavern-plot-compass", handler: "plot-compass:set-model", mode: "write", actions: ["config"], scopes: ["session"], globalConfig: false, argsStyle: "patch", readbackMap: Object.freeze({ model: ["modelSelection"] }) }),
  Object.freeze({ plugin: "plot-compass", pluginId: "dsh-tavern-plot-compass", handler: "plot-compass:set-timeout", mode: "write", actions: ["config"], scopes: ["session"], globalConfig: false, argsStyle: "patch", readbackMap: Object.freeze({ idleTimeoutSec: ["idleTimeoutSec"] }) }),
  // side-director (plugin id dsh-tavern-story-director): gameId-scoped handlers (session only).
  Object.freeze({ plugin: "side-director", pluginId: "dsh-tavern-story-director", handler: "dsh-tavern-story-director/state", mode: "read", actions: ["state", "config"], scopes: ["session"], default: true }),
  Object.freeze({ plugin: "side-director", pluginId: "dsh-tavern-story-director", handler: "dsh-tavern-story-director/models", mode: "read", actions: ["config"], scopes: ["session"] }),
  Object.freeze({ plugin: "side-director", pluginId: "dsh-tavern-story-director", handler: "dsh-tavern-story-director/characters", mode: "read", actions: ["config"], scopes: ["session"] }),
  Object.freeze({ plugin: "side-director", pluginId: "dsh-tavern-story-director", handler: "dsh-tavern-story-director/set-model", mode: "write", actions: ["config"], scopes: ["session"], globalConfig: false, argsStyle: "patch", readbackMap: Object.freeze({ selection: ["model"] }) }),
  Object.freeze({ plugin: "side-director", pluginId: "dsh-tavern-story-director", handler: "dsh-tavern-story-director/save-character", mode: "write", actions: ["config"], scopes: ["session"], globalConfig: false, argsStyle: "patch", readbackHandler: "dsh-tavern-story-director/characters", readbackMode: "archive-entry", readbackPath: ["characters"], readbackKey: "name", readbackComparators: Object.freeze({ name: "trimmed-string", aliases: "trimmed-string-array", identity: "trimmed-string", personality: "trimmed-string", appearance: "trimmed-string", speechStyle: "trimmed-string", narrativeRole: "trimmed-string" }) }),
]);

export const PLUGIN_RESERVED_PATCH_KEYS = Object.freeze(["gameId", "sessionId", "handler", "plugin", "action", "scope", "confirm", "expectedRevision", "path", "card"]);

export function isKnownPlugin(plugin) {
  return typeof plugin === "string" && PLUGIN_IDS.includes(plugin);
}

export function selectWhitelistedEntry({ plugin, mode, action, scope, handler }) {
  if (!isKnownPlugin(plugin) || plugin === VARIABLES_PLUGIN) return null;
  const candidates = PLUGIN_WHITELIST.filter((entry) =>
    entry.plugin === plugin && entry.mode === mode && entry.actions.includes(action) && entry.scopes.includes(scope));
  if (candidates.length === 0) return null;
  if (handler !== undefined) {
    const found = candidates.find((entry) => entry.handler === handler);
    return found || null;
  }
  const defaults = candidates.filter((entry) => entry.default === true);
  if (defaults.length === 1) return defaults[0];
  return null;
}

export function whitelistedHandlersFor({ plugin, mode, action, scope }) {
  return PLUGIN_WHITELIST
    .filter((entry) => entry.plugin === plugin && entry.mode === mode && entry.actions.includes(action) && entry.scopes.includes(scope))
    .map((entry) => entry.handler);
}

export function listPluginDescriptors() {
  return PLUGIN_IDS.map((id) => {
    if (id === VARIABLES_PLUGIN) {
      return {
        id,
        kind: "variables",
        scopes: ["session"],
        readActions: ["variables"],
        writeActions: ["set-variables"],
        writeScopes: ["session"],
        note: "仅支持 scope=session：经 getSession 投影定位消息滑条变量，写入走 updateMvuPanelVariables（option.type=message，整对象替换）；宿主没有经 RPC 暴露 global/character 变量值，getCardVariableBindings 仅为卡片资源绑定元数据，不能当作变量读写。",
      };
    }
    const entries = PLUGIN_WHITELIST.filter((entry) => entry.plugin === id);
    const scopes = [...new Set(entries.flatMap((entry) => entry.scopes))];
    const readActions = [...new Set(entries.filter((entry) => entry.mode === "read").flatMap((entry) => entry.actions).map((action) => action === "config" ? "config" : action))];
    const writeActions = [...new Set(entries.filter((entry) => entry.mode === "write").flatMap((entry) => entry.actions))];
    return {
      id,
      kind: entries[0].kind === "narrative-damper" ? "core-settings" : "plugin-handler",
      scopes,
      readActions: readActions.sort(),
      writeActions: [...new Set(writeActions.map((action) => action === "config" ? "update-config" : action))].sort(),
      handlers: entries.map((entry) => ({ handler: entry.handler, mode: entry.mode, actions: [...entry.actions], scopes: [...entry.scopes], ...(entry.storageScope ? { storageScope: entry.storageScope } : {}) })),
    };
  });
}

export function pluginReadRevision(data) {
  return { revision: stateRevision(data), revisionTracked: false };
}
