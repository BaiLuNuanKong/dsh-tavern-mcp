import { isDeepStrictEqual } from "node:util";
import { HostError } from "../lib/host.js";
import { BUDGET, toolResult } from "../lib/budget.js";
import {
  parseScope,
  requireConfirm,
  assertRevision,
  stateRevision,
  redactSecrets,
  isSecretKey,
} from "../lib/guards.js";

export const domain = "conversation-settings";

const RESP_BUDGET = BUDGET - 2048;
const READ_ACTIONS = ["get-background-model", "get-candidate-prefs", "get-guidance-shortcuts"];
const WRITE_ACTIONS = ["set-background-model", "save-guidance-shortcuts"];
const ACTION_SCOPES = {
  "get-background-model": ["session"],
  "set-background-model": ["session"],
  "get-candidate-prefs": ["global"],
  "get-guidance-shortcuts": ["global"],
  "save-guidance-shortcuts": ["global"],
};
const READ_ALLOWED_KEYS = {
  "get-background-model": new Set(["action", "scope", "sessionId", "field", "offset", "limit"]),
  "get-candidate-prefs": new Set(["action", "scope"]),
  "get-guidance-shortcuts": new Set(["action", "scope"]),
};
const BACKGROUND_WRITE_KEYS = new Set([
  "action", "scope", "sessionId", "expectedRevision",
  "backgroundModel", "backgroundTasks", "webSearchEnabled", "candidateTabs",
  "storyOutputToolCall", "disabledForegroundTools",
]);
const GUIDANCE_WRITE_KEYS = new Set([
  "action", "scope", "expectedRevision", "confirm", "mode", "items", "expected",
]);
const BACKGROUND_PATCH_FIELDS = [
  "backgroundModel", "backgroundTasks", "webSearchEnabled", "candidateTabs",
  "storyOutputToolCall", "disabledForegroundTools",
];
const BACKGROUND_STATE_FIELDS = [...BACKGROUND_PATCH_FIELDS];
const BACKGROUND_OPTIONAL_FIELDS = ["foregroundTools", "mvuCard", "modelCatalog", "modModels", "modModelSlots", "scoringCatalog", "requestTools"];
const BIG_ARRAY_FIELDS = ["foregroundTools", "modelCatalog", "modModels", "modModelSlots", "scoringCatalog", "requestTools"];
const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 100;
const SHORTCUT_MODES = ["story", "script"];
const SHORTCUT_DEFAULTS = Object.freeze({
  story: Object.freeze(["让对手戏角色更主动", "多点暧昧动作", "增加突发插曲", "场景换到白天户外"]),
  script: Object.freeze(["侧重角色行动", "直接开新场景"]),
});
const TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,120}$/;
const SETTINGS_BOUND_TOOLS = new Set(["submit_story", "read_story_context"]);
const RENAMED_LOREBOOK_TOOLS = new Map([
  ["worldbook_list", "list_lorebook"],
  ["worldbook_grep", "grep_lorebook"],
  ["tavern_read_worldbook", "tavern_lorebook"],
  ["tavern_update_worldbook", "tavern_lorebook"],
  ["tavern_read_lorebook", "tavern_lorebook"],
  ["tavern_update_lorebook", "tavern_lorebook"],
]);
const LOREBOOK_ACTIONS = new Map([
  ["read_lorebook", "read"],
  ["grep_lorebook", "search"],
  ["list_lorebook", "list"],
]);
const BEST_EFFORT_WARNING = "revision 由 MCP 根据宿主返回值计算（宿主无原子 revision 锁，仅 best-effort 校验）";
const BUDGET_WARNING = "响应超过 30720 字节预算，已裁剪大字段/文本";

const methodNotAllowed = (message) => new HostError(message, { errorCode: "METHOD_NOT_ALLOWED" });
const invalidArgument = (message) => new HostError(message, { errorCode: "INVALID_ARGUMENT" });
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const byteLen = (value) => Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
const hasProvided = (args, key) => Object.hasOwn(args, key) && args[key] !== undefined;

function uniqueWarnings(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item === "string" && item.trim() !== "" && !out.includes(item)) out.push(item);
  }
  return out;
}

function wrapHostError(error, fallbackCode = "HOST_ERROR") {
  const rawMessage = String(error?.message ?? error ?? "宿主 RPC 失败");
  const message = redactSecrets(rawMessage);
  const code = error?.errorCode ?? error?.code;
  if (code === "CANDIDATE_SHORTCUTS_CHANGED" || /快捷提示已在别处更新/.test(rawMessage)) {
    return new HostError(message, { errorCode: "REVISION_CONFLICT", httpStatus: error?.httpStatus });
  }
  if (error instanceof HostError && error.errorCode) {
    return message === error.message
      ? error
      : new HostError(message, { errorCode: error.errorCode, httpStatus: error.httpStatus });
  }
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code)) {
    return new HostError(message, { errorCode: code, httpStatus: error?.httpStatus });
  }
  return new HostError(message, { errorCode: fallbackCode, httpStatus: error?.httpStatus });
}

// Match credential-looking free text as well as secret field names. Values are
// rejected without echoing the matched text, so tokens never appear in errors.
const SECRET_TEXT_RE = /(?:api[-_]?key|secret|token|cookie|authorization|password)["']?\s*[=:]\s*["']?[^\s"',;&\]]+/i;
const BEARER_RE = /^Bearer\s+\S+/i;

function assertNoSecretKeys(value) {
  const seen = new WeakSet();
  const walk = (node) => {
    if (typeof node === "string") {
      if (SECRET_TEXT_RE.test(node) || BEARER_RE.test(node)) {
        throw methodNotAllowed("secret or credential-like text is not writable in conversation settings");
      }
      return;
    }
    if (!node || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const [key, child] of Object.entries(node)) {
      if (isSecretKey(key)) {
        throw methodNotAllowed("secret or credential fields are not writable (field: " + key + ")");
      }
      walk(child);
    }
  };
  walk(value);
}

function checkUnknownArgs(args, allowed, action) {
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) throw invalidArgument("unsupported argument for " + action + ": " + key);
  }
}

function parseAction(args, allowedActions, toolName) {
  if (!isObject(args)) {
    throw methodNotAllowed("action is required; pass one of: " + allowedActions.join(", "));
  }
  assertNoSecretKeys(args);
  const action = args.action;
  if (typeof action !== "string" || !allowedActions.includes(action)) {
    throw methodNotAllowed("unsupported action for " + toolName + "; expected one of: " + allowedActions.join(", "));
  }
  return action;
}

function optionalInt(args, key, { min, max, fallback }) {
  if (!Object.hasOwn(args, key) || args[key] === undefined) return fallback;
  const value = args[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw invalidArgument(key + " must be an integer between " + min + " and " + max);
  }
  return value;
}

function requireExpectedRevision(args) {
  if (!Object.hasOwn(args, "expectedRevision") || args.expectedRevision === undefined) {
    throw methodNotAllowed("expectedRevision is required for conversation settings writes; read the current revision first");
  }
  const revision = args.expectedRevision;
  if (revision === null) return null;
  if (typeof revision !== "string" || revision.length === 0) {
    throw invalidArgument("expectedRevision must be the revision string returned by tavern_conversation_settings_read (or null only for create)");
  }
  return revision;
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}
function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}
function safeSlice(text, end) {
  if (end <= 0) return "";
  if (end >= text.length) return text;
  if (isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) return text.slice(0, end - 1);
  return text.slice(0, end);
}

function deepShrink(value, { maxString = Infinity, maxArray = Infinity } = {}) {
  let changed = false;
  const walk = (node) => {
    if (typeof node === "string") {
      if (node.length > maxString) {
        changed = true;
        return safeSlice(node, maxString) + "…";
      }
      return node;
    }
    if (Array.isArray(node)) {
      let list = node;
      if (list.length > maxArray) {
        changed = true;
        list = list.slice(0, maxArray);
      }
      return list.map(walk);
    }
    if (isObject(node)) {
      const out = {};
      for (const [key, child] of Object.entries(node)) out[key] = walk(child);
      return out;
    }
    return node;
  };
  return { value: walk(value), changed };
}

function backgroundState(raw) {
  const source = isObject(raw) ? raw : {};
  return {
    backgroundModel: source.backgroundModel ?? null,
    backgroundTasks: source.backgroundTasks ?? null,
    webSearchEnabled: source.webSearchEnabled ?? null,
    candidateTabs: source.candidateTabs ?? null,
    storyOutputToolCall: source.storyOutputToolCall ?? null,
    disabledForegroundTools: Array.isArray(source.disabledForegroundTools) ? source.disabledForegroundTools : [],
  };
}

function summarizeBackground(state) {
  if (!isObject(state)) return null;
  return {
    backgroundModel: state.backgroundModel ?? null,
    backgroundTasks: state.backgroundTasks ?? null,
    webSearchEnabled: state.webSearchEnabled ?? null,
    candidateTabs: state.candidateTabs ?? null,
    storyOutputToolCall: state.storyOutputToolCall ?? null,
    disabledForegroundToolsCount: Array.isArray(state.disabledForegroundTools) ? state.disabledForegroundTools.length : 0,
  };
}

function normalizeConfiguredBackgroundTasks(value) {
  const input = isObject(value) ? value : {};
  return {
    variables: true,
    foregroundCandidates: input.foregroundCandidates === true,
    preset: input.preset === true,
    worldbookScreening: false,
  };
}

function lorebookToolName(name) {
  return RENAMED_LOREBOOK_TOOLS.get(name) ?? name;
}

function normalizeHostDisabledForegroundTools(value) {
  if (!Array.isArray(value)) return [];
  const names = value
    .filter((name) => typeof name === "string" && TOOL_NAME_RE.test(name) && !SETTINGS_BOUND_TOOLS.has(name))
    .map((name) => {
      if (name === "skill" || name === "tavern_read_skill_reference") return "tavern_use_skill";
      return name === "query_lorebook" || LOREBOOK_ACTIONS.has(lorebookToolName(name)) ? "query_lorebook" : lorebookToolName(name);
    });
  return [...new Set(names)].slice(0, 200);
}

function validateBackgroundModel(value) {
  if (value === null) return null;
  if (!isObject(value)) throw invalidArgument("backgroundModel must be an object with provider/model or null");
  const allowed = new Set(["provider", "model", "reasoningEffort"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw invalidArgument("unsupported backgroundModel field: " + key);
  }
  if (typeof value.provider !== "string" || value.provider.trim() === "") {
    throw invalidArgument("backgroundModel.provider must be a non-empty string");
  }
  if (typeof value.model !== "string" || value.model.trim() === "") {
    throw invalidArgument("backgroundModel.model must be a non-empty string");
  }
  const out = { provider: value.provider.trim(), model: value.model.trim() };
  if (value.reasoningEffort !== undefined && value.reasoningEffort !== null) {
    if (typeof value.reasoningEffort !== "string" || value.reasoningEffort.trim() === "") {
      throw invalidArgument("backgroundModel.reasoningEffort must be a non-empty string when provided");
    }
    out.reasoningEffort = value.reasoningEffort.trim();
  }
  return out;
}

function validateBackgroundTasks(value) {
  if (!isObject(value)) throw invalidArgument("backgroundTasks must be an object of boolean fields");
  const allowed = new Set(["variables", "foregroundCandidates", "preset", "worldbookScreening"]);
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (!allowed.has(key)) throw invalidArgument("unsupported backgroundTasks field: " + key);
    if (typeof child !== "boolean") throw invalidArgument("backgroundTasks." + key + " must be a boolean");
    out[key] = child;
  }
  return out;
}

function validateDisabledForegroundTools(value) {
  if (!Array.isArray(value)) throw invalidArgument("disabledForegroundTools must be an array of tool names");
  if (value.length > 200) throw invalidArgument("disabledForegroundTools accepts at most 200 tool names");
  const out = [];
  for (const name of value) {
    if (typeof name !== "string" || !TOOL_NAME_RE.test(name)) {
      throw invalidArgument("disabledForegroundTools contains an invalid tool name");
    }
    out.push(name);
  }
  return out;
}

function validateBackgroundPatch(args) {
  const patch = {};
  if (hasProvided(args, "backgroundModel")) patch.backgroundModel = validateBackgroundModel(args.backgroundModel);
  if (hasProvided(args, "backgroundTasks")) patch.backgroundTasks = validateBackgroundTasks(args.backgroundTasks);
  if (hasProvided(args, "webSearchEnabled")) {
    if (typeof args.webSearchEnabled !== "boolean") throw invalidArgument("webSearchEnabled must be a boolean");
    patch.webSearchEnabled = args.webSearchEnabled;
  }
  if (hasProvided(args, "candidateTabs")) {
    if (typeof args.candidateTabs !== "boolean") throw invalidArgument("candidateTabs must be a boolean");
    patch.candidateTabs = args.candidateTabs;
  }
  if (hasProvided(args, "storyOutputToolCall")) {
    if (typeof args.storyOutputToolCall !== "boolean") throw invalidArgument("storyOutputToolCall must be a boolean");
    patch.storyOutputToolCall = args.storyOutputToolCall;
  }
  if (hasProvided(args, "disabledForegroundTools")) {
    patch.disabledForegroundTools = validateDisabledForegroundTools(args.disabledForegroundTools);
  }
  if (Object.keys(patch).length === 0) {
    throw invalidArgument("set-background-model requires at least one writable setting field");
  }
  return patch;
}

function validateShortcutItems(value, label) {
  if (!Array.isArray(value)) throw invalidArgument(label + " must be an array of non-empty strings");
  const out = [];
  for (const item of value) {
    if (typeof item !== "string") throw invalidArgument(label + " must contain only strings");
    const text = item.trim();
    if (text === "") throw invalidArgument(label + " must not contain empty strings");
    out.push(text);
  }
  if (new Set(out).size !== out.length) throw invalidArgument(label + " must not contain duplicate items");
  return out;
}

function validateGuidanceChange(args) {
  const mode = args.mode;
  if (mode !== "story" && mode !== "script") throw invalidArgument("mode must be either story or script");
  if (!Object.hasOwn(args, "items") || args.items === undefined) {
    throw invalidArgument("items is required (array of shortcuts, or null to reset that mode to defaults)");
  }
  const items = args.items === null ? null : validateShortcutItems(args.items, "items");
  if (!Object.hasOwn(args, "expected") || args.expected === undefined) {
    throw invalidArgument("expected is required and must be the current shortcut list for the selected mode");
  }
  const expected = validateShortcutItems(args.expected, "expected");
  return { mode, items, expected };
}

function expectedBackgroundState(before, patch) {
  const expected = structuredClone(before);
  if (Object.hasOwn(patch, "backgroundModel")) {
    expected.backgroundModel = patch.backgroundModel === null ? null : structuredClone(patch.backgroundModel);
  }
  if (Object.hasOwn(patch, "backgroundTasks")) {
    expected.backgroundTasks = normalizeConfiguredBackgroundTasks({
      ...(isObject(before.backgroundTasks) ? before.backgroundTasks : {}),
      ...patch.backgroundTasks,
    });
  }
  if (Object.hasOwn(patch, "webSearchEnabled")) expected.webSearchEnabled = patch.webSearchEnabled;
  if (Object.hasOwn(patch, "candidateTabs")) expected.candidateTabs = patch.candidateTabs;
  if (Object.hasOwn(patch, "storyOutputToolCall")) expected.storyOutputToolCall = patch.storyOutputToolCall;
  if (Object.hasOwn(patch, "disabledForegroundTools")) {
    expected.disabledForegroundTools = normalizeHostDisabledForegroundTools(patch.disabledForegroundTools);
  }
  return expected;
}

function backgroundProblems(expected, post) {
  const problems = [];
  for (const field of BACKGROUND_STATE_FIELDS) {
    if (!isDeepStrictEqual(post[field], expected[field])) {
      problems.push("字段 " + field + " 与请求/写前状态不一致");
    }
  }
  return problems;
}

function summarizeShortcuts(value) {
  if (!isObject(value)) return null;
  const out = {};
  for (const mode of SHORTCUT_MODES) {
    if (Array.isArray(value[mode])) out[mode] = [...value[mode]];
  }
  return out;
}

function fitWriteReceipt(receipt) {
  if (byteLen(receipt) <= RESP_BUDGET) return receipt;
  receipt.truncated = true;
  receipt.warnings = uniqueWarnings([
    ...(Array.isArray(receipt.warnings) ? receipt.warnings : []),
    "写回执摘要因响应预算超过 30720 字节被裁剪",
  ]);
  for (const cap of [1000, 256, 64, 16]) {
    for (const field of ["summaryBefore", "summaryAfter"]) {
      if (receipt[field] === null || receipt[field] === undefined) continue;
      const shrunk = deepShrink(receipt[field], { maxString: cap, maxArray: 20 });
      if (shrunk.changed) receipt[field] = shrunk.value;
    }
    if (byteLen(receipt) <= RESP_BUDGET) return receipt;
  }
  receipt.warnings = receipt.warnings
    .slice(0, 12)
    .map((warning) => typeof warning === "string" && warning.length > 256 ? safeSlice(warning, 256) + "…" : String(warning));
  for (const field of ["summaryBefore", "summaryAfter"]) {
    if (receipt[field] === null || receipt[field] === undefined) continue;
    receipt[field] = deepShrink(receipt[field], { maxString: 16, maxArray: 5 }).value;
  }
  return receipt;
}

function fitGuidanceReadPayload(out) {
  if (byteLen(out) <= RESP_BUDGET) return out;
  out.truncated = true;
  out.warnings = uniqueWarnings([
    ...(Array.isArray(out.warnings) ? out.warnings : []),
    "快捷指令响应超过 30720 字节预算，已裁剪文本/条目",
  ]);
  for (const [cap, maxArray] of [[2000, Infinity], [500, Infinity], [128, 50], [32, 20], [8, 10], [1, 5]]) {
    const shrunk = deepShrink(out.shortcuts, { maxString: cap, maxArray });
    if (shrunk.changed) {
      out.shortcuts = shrunk.value;
      out.truncatedFields = {
        ...(isObject(out.truncatedFields) ? out.truncatedFields : {}),
        shortcuts: { truncated: true, stringCap: cap, maxItems: Number.isFinite(maxArray) ? maxArray : null },
      };
    }
    if (byteLen(out) <= RESP_BUDGET) return out;
  }
  out.shortcuts = { story: [], script: [] };
  out.warnings = uniqueWarnings([...out.warnings, "快捷指令内容过大，响应中已省略列表内容"]);
  return out;
}

function fitSimpleReadPayload(out, fields, warning) {
  if (byteLen(out) <= RESP_BUDGET) return out;
  out.truncated = true;
  out.warnings = uniqueWarnings([...(Array.isArray(out.warnings) ? out.warnings : []), warning]);
  const truncatedFields = isObject(out.truncatedFields) ? out.truncatedFields : {};
  for (const cap of [2000, 500, 128, 32, 8, 1]) {
    for (const field of fields) {
      if (!Object.hasOwn(out, field)) continue;
      const shrunk = deepShrink(out[field], { maxString: cap, maxArray: 20 });
      if (shrunk.changed) {
        out[field] = shrunk.value;
        truncatedFields[field] = { truncated: true, stringCap: cap };
      }
    }
    if (byteLen(out) <= RESP_BUDGET) break;
  }
  if (Object.keys(truncatedFields).length > 0) out.truncatedFields = truncatedFields;
  return out;
}

function ensureBackgroundBudget(out) {
  if (byteLen(out) <= RESP_BUDGET) return out;
  out.truncated = true;
  const truncatedFields = isObject(out.truncatedFields) ? out.truncatedFields : {};
  out.truncatedFields = truncatedFields;
  out.warnings = uniqueWarnings([...(Array.isArray(out.warnings) ? out.warnings : []), BUDGET_WARNING]);

  const optionalPresent = BACKGROUND_OPTIONAL_FIELDS.filter((field) => Object.hasOwn(out, field));
  for (const cap of [2000, 500, 128, 32, 8]) {
    for (const field of optionalPresent) {
      if (!Object.hasOwn(out, field)) continue;
      const shrunk = deepShrink(out[field], { maxString: cap });
      if (shrunk.changed) {
        out[field] = shrunk.value;
        truncatedFields[field] = { ...(isObject(truncatedFields[field]) ? truncatedFields[field] : {}), shrunk: true };
      }
    }
    if (byteLen(out) <= RESP_BUDGET) return out;
  }

  const dropOrder = ["requestTools", "scoringCatalog", "modelCatalog", "modModels", "modModelSlots", "foregroundTools", "mvuCard"];
  for (const field of dropOrder) {
    if (!Object.hasOwn(out, field)) continue;
    const value = out[field];
    const total = Array.isArray(value) ? value.length : 1;
    const previous = isObject(truncatedFields[field]) ? truncatedFields[field] : {};
    delete out[field];
    truncatedFields[field] = { ...previous, omitted: true, total, reason: "budget" };
    if (byteLen(out) <= RESP_BUDGET) {
      out.warnings = uniqueWarnings([...out.warnings, "部分大字段因响应预算被省略"]);
      return out;
    }
  }

  if (Array.isArray(out.disabledForegroundTools) && out.disabledForegroundTools.length > 0) {
    const total = out.disabledForegroundTools.length;
    while (out.disabledForegroundTools.length > 0 && byteLen(out) > RESP_BUDGET) out.disabledForegroundTools.pop();
    if (out.disabledForegroundTools.length < total) {
      truncatedFields.disabledForegroundTools = {
        ...(isObject(truncatedFields.disabledForegroundTools) ? truncatedFields.disabledForegroundTools : {}),
        total,
        shown: out.disabledForegroundTools.length,
        omittedCount: total - out.disabledForegroundTools.length,
        reason: "budget",
      };
    }
    if (byteLen(out) <= RESP_BUDGET) return out;
  }

  const coreFields = ["backgroundModel", "backgroundTasks", "webSearchEnabled", "candidateTabs", "storyOutputToolCall"];
  for (const cap of [500, 128, 32, 8, 1]) {
    for (const field of coreFields) {
      if (!Object.hasOwn(out, field)) continue;
      const shrunk = deepShrink(out[field], { maxString: cap, maxArray: 10 });
      if (shrunk.changed) {
        out[field] = shrunk.value;
        truncatedFields[field] = { ...(isObject(truncatedFields[field]) ? truncatedFields[field] : {}), shrunk: true };
      }
    }
    if (byteLen(out) <= RESP_BUDGET) return out;
  }

  out.warnings = out.warnings.slice(0, 12).map((warning) => warning.length > 128 ? safeSlice(warning, 128) + "…" : warning);
  if (byteLen(out) > RESP_BUDGET) out.warnings = [BUDGET_WARNING];
  return out;
}

function buildBackgroundReadResponse(raw, { sessionId, field, offset, limit }) {
  const core = {
    ok: true,
    action: "get-background-model",
    scope: "session",
    sessionId,
    backgroundModel: raw.backgroundModel ?? null,
    backgroundTasks: raw.backgroundTasks ?? null,
    webSearchEnabled: typeof raw.webSearchEnabled === "boolean" ? raw.webSearchEnabled : null,
    candidateTabs: typeof raw.candidateTabs === "boolean" ? raw.candidateTabs : null,
    storyOutputToolCall: typeof raw.storyOutputToolCall === "boolean" ? raw.storyOutputToolCall : null,
    disabledForegroundTools: Array.isArray(raw.disabledForegroundTools) ? [...raw.disabledForegroundTools] : [],
    revision: stateRevision(backgroundState(raw)),
    revisionTracked: true,
    warnings: [],
  };

  if (field !== null) {
    const list = raw[field];
    if (!Array.isArray(list)) {
      throw new HostError("宿主响应缺少数组字段: " + field, { errorCode: "HOST_ERROR" });
    }
    const end = Math.min(list.length, offset + limit);
    const items = list.slice(offset, end);
    const out = {
      ...core,
      field,
      items,
      total: list.length,
      offset,
      limit,
      nextOffset: end < list.length ? end : null,
      truncated: offset > 0 || end < list.length,
    };
    if (out.truncated) {
      out.warnings = uniqueWarnings([...out.warnings, "字段 " + field + " 共 " + list.length + " 项，仅返回分页范围"]);
    }
    if (byteLen(out) > RESP_BUDGET) {
      out.truncated = true;
      out.warnings = uniqueWarnings([...out.warnings, BUDGET_WARNING]);
      for (const cap of [2000, 500, 128, 32, 8]) {
        const shrunk = deepShrink(out.items, { maxString: cap });
        if (shrunk.changed) out.items = shrunk.value;
        if (byteLen(out) <= RESP_BUDGET) break;
      }
      while (out.items.length > 0 && byteLen(out) > RESP_BUDGET) {
        out.items = out.items.slice(0, -1);
        const next = offset + out.items.length;
        out.nextOffset = next < list.length ? next : null;
        out.truncated = true;
      }
      if (byteLen(out) > RESP_BUDGET) return ensureBackgroundBudget({ ...core, ...out, warnings: uniqueWarnings(out.warnings) });
    }
    return out;
  }

  const out = { ...core };
  const truncatedFields = {};
  const pagedFields = [];
  for (const optional of BIG_ARRAY_FIELDS) {
    if (!Object.hasOwn(raw, optional) || raw[optional] === undefined) continue;
    const list = raw[optional];
    if (!Array.isArray(list)) {
      const shrunk = deepShrink(list, { maxString: 2000, maxArray: 30 });
      out[optional] = shrunk.value;
      if (shrunk.changed) truncatedFields[optional] = { truncated: true, reason: "shrink" };
      continue;
    }
    const end = Math.min(list.length, offset + limit);
    out[optional] = list.slice(offset, end);
    if (offset > 0 || end < list.length) {
      truncatedFields[optional] = {
        total: list.length,
        offset,
        shown: out[optional].length,
        nextOffset: end < list.length ? end : null,
      };
      pagedFields.push(optional);
    }
  }
  if (Object.hasOwn(raw, "mvuCard") && raw.mvuCard !== undefined) {
    const shrunk = deepShrink(raw.mvuCard, { maxString: 2000, maxArray: 30 });
    out.mvuCard = shrunk.value;
    if (shrunk.changed) truncatedFields.mvuCard = { truncated: true, reason: "shrink" };
  }
  if (Object.keys(truncatedFields).length > 0) {
    out.truncated = true;
    out.truncatedFields = truncatedFields;
    if (pagedFields.length > 0) {
      out.warnings = uniqueWarnings([
        ...out.warnings,
        "大字段 " + pagedFields.join(", ") + " 按 offset/limit 裁剪；可用 field 单独读取某个数组",
      ]);
    }
    if (Object.keys(truncatedFields).some((field) => truncatedFields[field].reason === "shrink")) {
      out.warnings = uniqueWarnings([...out.warnings, "部分大字段文本因响应预算被裁剪"]);
    }
  }
  return ensureBackgroundBudget(out);
}

async function handleBackgroundRead(ctx, { sessionId, field, offset, limit }) {
  let raw;
  try {
    raw = await ctx.host.rpc("getConversationBackgroundModel", { sessionId });
  } catch (error) {
    throw wrapHostError(error);
  }
  if (!isObject(raw)) throw new HostError("宿主返回的本局设置无效", { errorCode: "HOST_ERROR" });
  return redactSecrets(buildBackgroundReadResponse(raw, { sessionId, field, offset, limit }));
}

async function handleCandidatePrefsRead(ctx) {
  let raw;
  try {
    raw = await ctx.host.rpc("getCandidatePreferences", {});
  } catch (error) {
    throw wrapHostError(error);
  }
  if (!isObject(raw)) throw new HostError("宿主返回的候选偏好无效", { errorCode: "HOST_ERROR" });
  const prefs = {
    candidatePickMode: raw.candidatePickMode ?? null,
    candidateDismissMode: raw.candidateDismissMode ?? null,
    candidateAutoGenerate: raw.candidateAutoGenerate ?? null,
    candidateTabs: raw.candidateTabs ?? null,
  };
  const out = {
    ok: true,
    action: "get-candidate-prefs",
    scope: "global",
    ...prefs,
    revision: stateRevision(prefs),
    revisionTracked: true,
    warnings: [],
  };
  return redactSecrets(fitSimpleReadPayload(out, Object.keys(prefs), "候选偏好响应超过 30720 字节预算，已裁剪文本"));
}

async function handleGuidanceRead(ctx) {
  let raw;
  try {
    raw = await ctx.host.rpc("getCandidateGuidanceShortcuts", {});
  } catch (error) {
    throw wrapHostError(error);
  }
  if (!isObject(raw)) throw new HostError("宿主返回的候选快捷指令无效", { errorCode: "HOST_ERROR" });
  const shortcuts = raw.shortcuts ?? null;
  const out = {
    ok: true,
    action: "get-guidance-shortcuts",
    scope: "global",
    shortcuts,
    revision: stateRevision({ shortcuts }),
    revisionTracked: true,
    warnings: [],
  };
  return redactSecrets(fitGuidanceReadPayload(out));
}

function backgroundSelector(sessionId) {
  return { domain, target: "background-model", scope: "session:" + sessionId };
}

function guidanceSelector() {
  return { domain, target: "guidance-shortcuts", scope: "global" };
}

async function handleBackgroundWrite(ctx, { sessionId, expectedRevision, patch }) {
  let beforeRaw;
  try {
    beforeRaw = await ctx.host.rpc("getConversationBackgroundModel", { sessionId });
  } catch (error) {
    throw wrapHostError(error);
  }
  if (!isObject(beforeRaw)) throw new HostError("宿主返回的本局设置无效", { errorCode: "HOST_ERROR" });
  const beforeState = backgroundState(beforeRaw);
  const beforeRevision = stateRevision(beforeState);
  assertRevision(beforeRevision, expectedRevision, { allowCreate: false, label: "conversation background settings" });

  const selector = backgroundSelector(sessionId);
  const stamp = ctx.resourceSnapshots.save({
    ...selector,
    revisionBefore: beforeRevision,
    payload: beforeState,
  });

  try {
    await ctx.host.rpc("setConversationBackgroundModel", { sessionId, ...patch });
  } catch (error) {
    try { ctx.resourceSnapshots.remove(selector, stamp); } catch { /* snapshot removal is best effort */ }
    throw wrapHostError(error);
  }

  let postState = null;
  let postRaw;
  let rereadFailure = null;
  try {
    postRaw = await ctx.host.rpc("getConversationBackgroundModel", { sessionId });
    if (!isObject(postRaw)) throw new HostError("宿主返回的本局设置无效", { errorCode: "HOST_ERROR" });
    postState = backgroundState(postRaw);
  } catch (error) {
    rereadFailure = wrapHostError(error);
  }

  const expectedState = expectedBackgroundState(beforeState, patch);
  const problems = [];
  if (rereadFailure) problems.push("写后重读失败：" + rereadFailure.message);
  else problems.push(...backgroundProblems(expectedState, postState));

  const changed = rereadFailure ? null : !isDeepStrictEqual(beforeState, postState);
  const warnings = uniqueWarnings([
    BEST_EFFORT_WARNING,
    ...problems.map((problem) => "写后验证失败：" + problem),
  ]);
  const receipt = {
    ok: true,
    action: "set-background-model",
    scope: "session",
    sessionId,
    snapshot: stamp,
    revisionBefore: beforeRevision,
    revisionAfter: postState ? stateRevision(postState) : null,
    revisionTracked: true,
    changed,
    verified: problems.length === 0,
    undoSupported: false,
    summaryBefore: summarizeBackground(beforeState),
    summaryAfter: postState ? summarizeBackground(postState) : null,
    warnings,
  };
  return fitWriteReceipt(redactSecrets(receipt));
}

async function handleGuidanceWrite(ctx, change, expectedRevision) {
  let beforeRaw;
  try {
    beforeRaw = await ctx.host.rpc("getCandidateGuidanceShortcuts", {});
  } catch (error) {
    throw wrapHostError(error);
  }
  if (!isObject(beforeRaw)) throw new HostError("宿主返回的候选快捷指令无效", { errorCode: "HOST_ERROR" });
  const beforeShortcuts = beforeRaw.shortcuts ?? null;
  const beforeRevision = stateRevision({ shortcuts: beforeShortcuts });
  assertRevision(beforeRevision, expectedRevision, { allowCreate: false, label: "candidate guidance shortcuts" });

  const selector = guidanceSelector();
  const stamp = ctx.resourceSnapshots.save({
    ...selector,
    revisionBefore: beforeRevision,
    payload: { shortcuts: beforeShortcuts },
  });

  try {
    await ctx.host.rpc("saveCandidateGuidanceShortcuts", change);
  } catch (error) {
    try { ctx.resourceSnapshots.remove(selector, stamp); } catch { /* snapshot removal is best effort */ }
    throw wrapHostError(error);
  }

  let postShortcuts = null;
  let rereadFailure = null;
  try {
    const postRaw = await ctx.host.rpc("getCandidateGuidanceShortcuts", {});
    if (!isObject(postRaw)) throw new HostError("宿主返回的候选快捷指令无效", { errorCode: "HOST_ERROR" });
    postShortcuts = postRaw.shortcuts ?? null;
  } catch (error) {
    rereadFailure = wrapHostError(error);
  }

  const expectedItems = change.items === null ? [...SHORTCUT_DEFAULTS[change.mode]] : change.items;
  const problems = [];
  if (rereadFailure) {
    problems.push("写后重读失败：" + rereadFailure.message);
  } else if (!isObject(postShortcuts)) {
    problems.push("写后重读缺少 shortcuts 对象");
  } else {
    if (!Array.isArray(postShortcuts[change.mode]) || !isDeepStrictEqual(postShortcuts[change.mode], expectedItems)) {
      problems.push("模式 " + change.mode + " 的快捷提示与请求不一致");
    }
    if (isObject(beforeShortcuts)) {
      for (const other of SHORTCUT_MODES) {
        if (other === change.mode) continue;
        if (Array.isArray(beforeShortcuts[other]) && !isDeepStrictEqual(postShortcuts[other], beforeShortcuts[other])) {
          problems.push("未请求修改的 " + other + " 模式发生变化");
        }
      }
    }
  }

  const changed = rereadFailure ? null : !isDeepStrictEqual(beforeShortcuts, postShortcuts);
  const warnings = uniqueWarnings([
    BEST_EFFORT_WARNING,
    ...problems.map((problem) => "写后验证失败：" + problem),
  ]);
  const receipt = {
    ok: true,
    action: "save-guidance-shortcuts",
    scope: "global",
    snapshot: stamp,
    revisionBefore: beforeRevision,
    revisionAfter: rereadFailure ? null : stateRevision({ shortcuts: postShortcuts }),
    revisionTracked: true,
    changed,
    verified: problems.length === 0,
    undoSupported: false,
    summaryBefore: summarizeShortcuts(beforeShortcuts),
    summaryAfter: rereadFailure ? null : summarizeShortcuts(postShortcuts),
    warnings,
  };
  return fitWriteReceipt(redactSecrets(receipt));
}

async function runRead(ctx, args) {
  const action = parseAction(args, READ_ACTIONS, "tavern_conversation_settings_read");
  const scopeInfo = parseScope(args, { allowed: ACTION_SCOPES[action] });
  checkUnknownArgs(args, READ_ALLOWED_KEYS[action], action);

  if (action === "get-background-model") {
    let field = null;
    if (hasProvided(args, "field")) {
      if (typeof args.field !== "string" || !BIG_ARRAY_FIELDS.includes(args.field)) {
        throw invalidArgument("field must be one of: " + BIG_ARRAY_FIELDS.join(", "));
      }
      field = args.field;
    }
    const offset = optionalInt(args, "offset", { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 });
    const limit = optionalInt(args, "limit", { min: 1, max: MAX_LIMIT, fallback: DEFAULT_LIMIT });
    return handleBackgroundRead(ctx, { sessionId: scopeInfo.sessionId, field, offset, limit });
  }
  if (hasProvided(args, "field") || hasProvided(args, "offset") || hasProvided(args, "limit")) {
    throw invalidArgument("field/offset/limit are only supported for get-background-model");
  }
  if (action === "get-candidate-prefs") return handleCandidatePrefsRead(ctx);
  return handleGuidanceRead(ctx);
}

async function runWrite(ctx, args) {
  const action = parseAction(args, WRITE_ACTIONS, "tavern_conversation_settings_write");

  if (action === "set-background-model") {
    const scopeInfo = parseScope(args, { allowed: ACTION_SCOPES[action] });
    checkUnknownArgs(args, BACKGROUND_WRITE_KEYS, action);
    const expectedRevision = requireExpectedRevision(args);
    const patch = validateBackgroundPatch(args);
    return handleBackgroundWrite(ctx, { sessionId: scopeInfo.sessionId, expectedRevision, patch });
  }

  parseScope(args, { allowed: ACTION_SCOPES[action] });
  checkUnknownArgs(args, GUIDANCE_WRITE_KEYS, action);
  requireConfirm(args, "global conversation settings writes require confirmation");
  const expectedRevision = requireExpectedRevision(args);
  const change = validateGuidanceChange(args);
  return handleGuidanceWrite(ctx, change, expectedRevision);
}

export function tools(ctx) {
  return [
    {
      name: "tavern_conversation_settings_read",
      description:
        "读取本局/全局对话设置（仅宿主只读 RPC，不写入、不触发候选或游玩回合）。动作：get-background-model（scope=session 且传 sessionId）读取当前会话后台模型、后台任务、联网/候选 Tab/剧情工具调用开关、禁用前台工具及可选大数组；get-candidate-prefs（scope=global）读取候选挑选/关闭/自动生成偏好；get-guidance-shortcuts（scope=global）读取故事/剧本快捷指令。必须显式传 scope 且按动作匹配作用域。大数组默认按 offset/limit 裁剪（也可用 field 单独分页读取某个数组），响应限制在 30720 字节；返回 stateRevision 计算的 revision（best-effort）并脱敏敏感字段。",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: READ_ACTIONS,
            description: "get-background-model：读会话设置；get-candidate-prefs：读全局候选偏好；get-guidance-shortcuts：读全局快捷指令。",
          },
          scope: {
            type: "string",
            enum: ["global", "session"],
            description: "必填。get-background-model 仅允许 session；get-candidate-prefs 与 get-guidance-shortcuts 仅允许 global。",
          },
          sessionId: { type: "string", description: "scope=session 时必填且非空；global 动作不得传。" },
          field: {
            type: "string",
            enum: BIG_ARRAY_FIELDS,
            description: "仅 get-background-model：单独分页读取指定大数组字段，响应包含 field/items/total/offset/nextOffset。",
          },
          offset: { type: "integer", minimum: 0, default: 0, description: "仅 get-background-model：大数组/field 分页起点，默认 0。" },
          limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT, description: "仅 get-background-model：每个大数组或 field 最多返回条目数，默认 8，最大 100。" },
        },
        required: ["action", "scope"],
        additionalProperties: false,
      },
      handler: async (args) => toolResult(await runRead(ctx, args)),
    },
    {
      name: "tavern_conversation_settings_write",
      description:
        "修改对话设置（经宿主 RPC；写前保存资源快照，写后重读校验，失败如实报告 verified/warnings）。动作：set-background-model（scope=session 且传 sessionId）修改本局背景模型、后台任务或非密钥开关，至少提供一个可写字段，需 expectedRevision，不启动候选或游玩回合；save-guidance-shortcuts（scope=global 且 confirm:true）保存故事或剧本快捷指令，参数为 mode、items（字符串数组；null 重置该模式为默认）、expected（该模式当前列表 CAS 期望），需 expectedRevision。宿主没有原子 revision 锁，revision 为 MCP best-effort 状态修订号；密钥/凭据字段禁止写入，非法参数在调用宿主前拒绝。",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: WRITE_ACTIONS, description: "set-background-model：写会话设置；save-guidance-shortcuts：写全局候选快捷指令。" },
          scope: { type: "string", enum: ["global", "session"], description: "必填。set-background-model 仅允许 session；save-guidance-shortcuts 仅允许 global。" },
          sessionId: { type: "string", description: "scope=session 时必填；global 写动作不得传。" },
          expectedRevision: {
            type: ["string", "null"],
            description: "必填。读取操作返回的 revision；既有设置必须精确匹配当前修订号，过期或不匹配返回 REVISION_CONFLICT 且不写入；null 仅用于新建（现有设置会冲突）。",
          },
          confirm: { type: "boolean", description: "scope=global 的写入必须传 true，否则拒绝。" },
          backgroundModel: {
            type: ["object", "null"],
            description: "set-background-model：后台模型 {provider, model, reasoningEffort?}，或 null 清空；provider/model 必须非空。",
            properties: {
              provider: { type: "string" },
              model: { type: "string" },
              reasoningEffort: { type: "string" },
            },
            required: ["provider", "model"],
            additionalProperties: false,
          },
          backgroundTasks: {
            type: "object",
            description: "set-background-model：后台任务开关，仅 variables/foregroundCandidates/preset/worldbookScreening 布尔字段（宿主会规范化 variables=true）。",
            properties: {
              variables: { type: "boolean" },
              foregroundCandidates: { type: "boolean" },
              preset: { type: "boolean" },
              worldbookScreening: { type: "boolean" },
            },
            additionalProperties: false,
          },
          webSearchEnabled: { type: "boolean", description: "set-background-model：是否启用联网搜索。" },
          candidateTabs: { type: "boolean", description: "set-background-model：候选项是否以 Tab 方式展示。" },
          storyOutputToolCall: { type: "boolean", description: "set-background-model：剧情输出是否走工具调用。" },
          disabledForegroundTools: {
            type: "array",
            items: { type: "string", pattern: "^[A-Za-z0-9_.:-]{1,120}$" },
            maxItems: 200,
            description: "set-background-model：本局禁用前台工具名称列表（最多 200 项）。",
          },
          mode: { type: "string", enum: SHORTCUT_MODES, description: "save-guidance-shortcuts：story 或 script。" },
          items: {
            type: ["array", "null"],
            items: { type: "string" },
            description: "save-guidance-shortcuts：该模式的新快捷提示数组（非空字符串、去重）；传 null 重置为默认。",
          },
          expected: {
            type: "array",
            items: { type: "string" },
            description: "save-guidance-shortcuts：当前该模式快捷提示列表，用于宿主 CAS 校验；不一致返回 REVISION_CONFLICT。",
          },
        },
        required: ["action", "scope", "expectedRevision"],
        additionalProperties: false,
      },
      handler: async (args) => toolResult(await runWrite(ctx, args)),
    },
  ];
}
