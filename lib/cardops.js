import { isDeepStrictEqual } from "node:util";
import { contentRoot } from "./cardfile.js";
import { BUDGET } from "./budget.js";

const RESP_BUDGET = BUDGET - 2048;
const MAX_ISSUES = 60;
const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
const TEXT_FIELDS = [
  "name", "description", "personality", "scenario", "first_mes",
  "mes_example", "system_prompt", "post_history_instructions", "creator_notes",
];

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export function metaSummary(shell) {
  const m = isObj(shell?.meta) ? shell.meta : {};
  return {
    id: typeof m.id === "string" ? m.id : null,
    importedAt: typeof m.importedAt === "number" ? m.importedAt : null,
    updatedAt: typeof m.updatedAt === "number" ? m.updatedAt : null,
    revisionHistory: Array.isArray(m.revisionHistory) ? m.revisionHistory.length : 0,
  };
}

export function summarizeShell(shell) {
  const raw = isObj(shell?.raw) ? shell.raw : {};
  const { root } = contentRoot(shell);
  const cb = isObj(root.character_book) && Array.isArray(root.character_book.entries) ? root.character_book.entries : [];
  const ext = isObj(root.extensions) ? root.extensions : {};
  const regex = Array.isArray(ext.regex_scripts) ? ext.regex_scripts.length : 0;
  const th = isObj(ext.tavern_helper) && Array.isArray(ext.tavern_helper.scripts) ? ext.tavern_helper.scripts.length : 0;
  return {
    name: typeof root.name === "string" ? root.name : null,
    spec: typeof raw.spec === "string" ? raw.spec : null,
    worldBookEntries: cb.length,
    extensionKeys: Object.keys(ext),
    descriptionChars: typeof root.description === "string" ? root.description.length : 0,
    regexScripts: regex,
    tavernHelperScripts: th,
  };
}

export function validateShell(shell) {
  let errorCount = 0;
  let warningCount = 0;
  let issuesTotal = 0;
  let truncated = false;
  const issues = [];
  const add = (severity, code, path, message) => {
    issuesTotal++;
    if (severity === "error") errorCount++;
    else warningCount++;
    if (issues.length < MAX_ISSUES) issues.push({ severity, code, path, message });
    else truncated = true;
  };

  const raw = isObj(shell?.raw) ? shell.raw : null;
  if (!raw) {
    add("error", "BAD_SHELL", "/raw", "shell.raw must be an object");
    return { valid: false, errorCount, warningCount, issues, issuesTotal, truncated };
  }

  // Dangerous keys anywhere in raw (JSON.parse can create own __proto__ keys).
  const scanStack = [{ value: raw, path: "/raw" }];
  let scanned = 0;
  const seen = new Set();
  while (scanStack.length && scanned < 200000) {
    const { value, path } = scanStack.pop();
    if (value === null || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    scanned++;
    for (const key of Object.keys(value)) {
      if (FORBIDDEN.has(key)) add("error", "DANGEROUS_KEY", path + "/" + key, "forbidden key: " + key);
      const child = value[key];
      if (child !== null && typeof child === "object") scanStack.push({ value: child, path: path + "/" + key });
    }
  }

  const spec = typeof raw.spec === "string" ? raw.spec : null;
  const modern = spec === "chara_card_v2" || spec === "chara_card_v3";
  if (spec === null) add("warning", "MISSING_SPEC", "/raw/spec", "raw.spec is missing");
  if (modern && !isObj(raw.data)) {
    add("error", spec === "chara_card_v3" ? "MISSING_V3_DATA" : "MISSING_V2_DATA", "/raw/data", spec + " content must live under raw.data");
  }
  if (modern && isObj(raw.data) && Array.isArray(raw.character_book?.entries) && raw.character_book.entries.length) {
    add("warning", "MISPLACED_TOP_LEVEL_BOOK", "/raw/character_book", "v2/v3 character_book should live under raw.data; top-level legacy copy found");
  }
  if (modern && isObj(raw.data) && isObj(raw.extensions) && Object.keys(raw.extensions).length) {
    add("warning", "MISPLACED_TOP_LEVEL_EXTENSIONS", "/raw/extensions", "v2/v3 extensions should live under raw.data; top-level legacy copy found");
  }

  const { root, prefix } = contentRoot(shell);
  if (!isObj(root)) {
    add("error", "BAD_CONTENT_ROOT", prefix, "content root must be an object");
    return { valid: errorCount === 0, errorCount, warningCount, issues, issuesTotal, truncated };
  }
  if (typeof root.name !== "string" || root.name.trim() === "") add("warning", "MISSING_NAME", prefix + "/name", "card name is missing or empty");
  for (const field of TEXT_FIELDS) {
    if (root[field] !== undefined && typeof root[field] !== "string") {
      add("warning", "FIELD_TYPE_INVALID", prefix + "/" + field, field + " should be a string");
    }
  }
  if (root.alternate_greetings !== undefined && !Array.isArray(root.alternate_greetings)) {
    add("warning", "ALTERNATE_GREETINGS_INVALID", prefix + "/alternate_greetings", "alternate_greetings should be an array");
  }
  if (root.character_book !== undefined && root.character_book !== null) {
    if (!isObj(root.character_book)) {
      add("error", "CHARACTER_BOOK_INVALID", prefix + "/character_book", "character_book must be an object or null");
    } else if (root.character_book.entries !== undefined && !Array.isArray(root.character_book.entries)) {
      add("error", "CHARACTER_BOOK_ENTRIES_INVALID", prefix + "/character_book/entries", "character_book.entries must be an array");
    } else if (Array.isArray(root.character_book.entries)) {
      const ids = new Set();
      root.character_book.entries.forEach((entry, i) => {
        const p = prefix + "/character_book/entries/" + i;
        if (!isObj(entry)) {
          add("error", "ENTRY_INVALID", p, "worldbook entry must be an object");
          return;
        }
        if (entry.id !== undefined && entry.id !== null) {
          const idKey = String(entry.id);
          if (ids.has(idKey)) add("error", "DUPLICATE_ENTRY_ID", p + "/id", "duplicate worldbook entry id: " + idKey);
          else ids.add(idKey);
        } else {
          add("warning", "ENTRY_NO_ID", p, "worldbook entry has no id");
        }
        if (!Array.isArray(entry.keys) || entry.keys.length === 0) {
          add("warning", "ENTRY_KEYS_INVALID", p + "/keys", "worldbook entry keys should be a non-empty array");
        }
        if (entry.content !== undefined && typeof entry.content !== "string") {
          add("error", "ENTRY_CONTENT_INVALID", p + "/content", "worldbook entry content must be a string");
        } else if (typeof entry.content === "string" && entry.content.trim() === "") {
          add("warning", "ENTRY_CONTENT_EMPTY", p + "/content", "worldbook entry content is empty");
        }
      });
    }
  }
  if (root.extensions !== undefined && root.extensions !== null) {
    if (!isObj(root.extensions)) {
      add("error", "EXTENSIONS_INVALID", prefix + "/extensions", "extensions must be an object");
    } else {
      const ext = root.extensions;
      if (ext.regex_scripts !== undefined) {
        if (!Array.isArray(ext.regex_scripts)) {
          add("error", "REGEX_SCRIPTS_INVALID", prefix + "/extensions/regex_scripts", "regex_scripts must be an array");
        } else {
          ext.regex_scripts.forEach((s, i) => {
            const p = prefix + "/extensions/regex_scripts/" + i;
            if (!isObj(s) || typeof s.findRegex !== "string" || typeof s.replaceString !== "string") {
              add("error", "REGEX_SCRIPT_INVALID", p, "regex script must be an object with string findRegex and replaceString");
            }
          });
        }
      }
      if (ext.tavern_helper !== undefined) {
        if (!isObj(ext.tavern_helper)) {
          add("error", "TAVERN_HELPER_INVALID", prefix + "/extensions/tavern_helper", "tavern_helper must be an object");
        } else if (ext.tavern_helper.scripts !== undefined) {
          if (!Array.isArray(ext.tavern_helper.scripts)) {
            add("error", "TAVERN_HELPER_SCRIPTS_INVALID", prefix + "/extensions/tavern_helper/scripts", "tavern_helper.scripts must be an array");
          } else {
            ext.tavern_helper.scripts.forEach((s, i) => {
              if (!isObj(s)) add("error", "TAVERN_HELPER_SCRIPT_INVALID", prefix + "/extensions/tavern_helper/scripts/" + i, "tavern helper script must be an object");
            });
          }
        }
      }
    }
  }
  return { valid: errorCount === 0, errorCount, warningCount, issues, issuesTotal, truncated };
}

export function applyExpectedUpdate(beforeRaw, patch, rawOperations) {
  try {
    const raw = structuredClone(beforeRaw);
    if (isObj(patch)) {
      const { root } = contentRoot({ raw });
      if (!isObj(root)) return { known: false };
      for (const key of Object.keys(patch)) {
        if (FORBIDDEN.has(key)) return { known: false };
        root[key] = structuredClone(patch[key]);
      }
    }
    if (Array.isArray(rawOperations)) {
      for (const operation of rawOperations) {
        if (!isObj(operation) || typeof operation.path !== "string" || !operation.path.startsWith("/")) return { known: false };
        const parts = operation.path.slice(1).split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
        if (!parts.length || parts.some((p) => FORBIDDEN.has(p))) return { known: false };
        let parent = raw;
        for (const part of parts.slice(0, -1)) {
          if (Array.isArray(parent)) {
            if (!/^\d+$/.test(part) || Number(part) >= parent.length) return { known: false };
            parent = parent[Number(part)];
          } else if (isObj(parent)) {
            if (!Object.prototype.hasOwnProperty.call(parent, part)) {
              if (operation.op === "delete") { parent = undefined; break; }
              parent[part] = {};
            }
            parent = parent[part];
          } else return { known: false };
        }
        if (parent === undefined) continue;
        const key = parts.at(-1);
        if (operation.op === "set") {
          if (!Object.prototype.hasOwnProperty.call(operation, "value")) return { known: false };
          if (Array.isArray(parent)) {
            if (key === "-") parent.push(structuredClone(operation.value));
            else if (/^\d+$/.test(key) && Number(key) <= parent.length) parent[Number(key)] = structuredClone(operation.value);
            else return { known: false };
          } else if (isObj(parent)) parent[key] = structuredClone(operation.value);
          else return { known: false };
        } else if (operation.op === "delete") {
          if (Array.isArray(parent)) {
            if (!/^\d+$/.test(key) || Number(key) >= parent.length) return { known: false };
            parent.splice(Number(key), 1);
          } else if (isObj(parent)) {
            delete parent[key];
          } else return { known: false };
        } else return { known: false };
      }
    }
    return { known: true, raw };
  } catch {
    return { known: false };
  }
}

export function rawFromPayload(payload) {
  if (payload && typeof payload === "object" && ["png", "charx"].includes(payload.kind)) return { known: false };
  if (payload && typeof payload === "object" && payload.kind === "text") {
    try {
      const raw = JSON.parse(payload.text);
      return raw && typeof raw === "object" && !Array.isArray(raw) ? { known: true, raw } : { known: false };
    } catch {
      return { known: false };
    }
  }
  if (payload && typeof payload === "object" && payload.kind === "dsh-tavern-character-workspace" && isObj(payload.raw)) {
    return { known: true, raw: structuredClone(payload.raw) };
  }
  if (isObj(payload)) return { known: true, raw: structuredClone(payload) };
  return { known: false };
}

function entryKey(entry, index) {
  if (isObj(entry) && entry.id !== undefined && entry.id !== null) return "id:" + String(entry.id);
  return "index:" + index;
}

function diffList(beforeList, afterList, keyOf, detailOf) {
  const beforeMap = new Map();
  const afterMap = new Map();
  (Array.isArray(beforeList) ? beforeList : []).forEach((item, i) => beforeMap.set(keyOf(item, i), item));
  (Array.isArray(afterList) ? afterList : []).forEach((item, i) => afterMap.set(keyOf(item, i), item));
  const added = [];
  const removed = [];
  const modified = [];
  for (const [key, item] of afterMap) if (!beforeMap.has(key)) added.push(detailOf(item, key, "added"));
  for (const [key, item] of beforeMap) if (!afterMap.has(key)) removed.push(detailOf(item, key, "removed"));
  for (const [key, item] of afterMap) {
    if (!beforeMap.has(key)) continue;
    const prev = beforeMap.get(key);
    if (isDeepStrictEqual(prev, item)) continue;
    const fields = [];
    const keys = new Set([...Object.keys(isObj(prev) ? prev : {}), ...Object.keys(isObj(item) ? item : {})]);
    for (const f of keys) if (!isDeepStrictEqual(prev?.[f], item?.[f])) fields.push(f);
    modified.push({ ...detailOf(item, key, "modified"), fields });
  }
  return {
    beforeCount: Array.isArray(beforeList) ? beforeList.length : 0,
    afterCount: Array.isArray(afterList) ? afterList.length : 0,
    addedCount: added.length,
    removedCount: removed.length,
    modifiedCount: modified.length,
    added, removed, modified,
  };
}

function worldDetail(entry, key) {
  const e = isObj(entry) ? entry : {};
  return {
    ref: key,
    id: e.id ?? null,
    keys: Array.isArray(e.keys) ? e.keys.slice(0, 8).map((k) => String(k).slice(0, 80)) : [],
    contentChars: typeof e.content === "string" ? e.content.length : 0,
  };
}

function scriptDetail(entry, key) {
  const e = isObj(entry) ? entry : {};
  return { ref: key, id: e.id ?? e.name ?? e.scriptName ?? null, name: typeof e.name === "string" ? e.name : null };
}

function buildDiff(beforeRoot, afterRoot) {
  const excluded = new Set(["character_book", "extensions"]);
  const allFields = new Set([...Object.keys(beforeRoot), ...Object.keys(afterRoot)]);
  const fieldsChanged = [];
  for (const f of [...allFields].sort()) {
    if (excluded.has(f)) continue;
    if (!isDeepStrictEqual(beforeRoot[f], afterRoot[f])) fieldsChanged.push(f);
  }
  const beforeEntries = isObj(beforeRoot.character_book) && Array.isArray(beforeRoot.character_book.entries) ? beforeRoot.character_book.entries : [];
  const afterEntries = isObj(afterRoot.character_book) && Array.isArray(afterRoot.character_book.entries) ? afterRoot.character_book.entries : [];
  const worldBook = diffList(beforeEntries, afterEntries, entryKey, worldDetail);

  const be = isObj(beforeRoot.extensions) ? beforeRoot.extensions : {};
  const ae = isObj(afterRoot.extensions) ? afterRoot.extensions : {};
  const bKeys = new Set(Object.keys(be));
  const aKeys = new Set(Object.keys(ae));
  const extAdded = [...aKeys].filter((k) => !bKeys.has(k)).sort();
  const extRemoved = [...bKeys].filter((k) => !aKeys.has(k)).sort();
  const extChanged = [...aKeys].filter((k) => bKeys.has(k) && !isDeepStrictEqual(be[k], ae[k])).sort();

  const regexScripts = diffList(be.regex_scripts, ae.regex_scripts, entryKey, scriptDetail);
  const thBefore = isObj(be.tavern_helper) ? be.tavern_helper : null;
  const thAfter = isObj(ae.tavern_helper) ? ae.tavern_helper : null;
  const thScripts = diffList(thBefore?.scripts, thAfter?.scripts, entryKey, scriptDetail);
  const tavernHelper = {
    changed: !isDeepStrictEqual(thBefore, thAfter),
    scripts: thScripts,
    variablesChanged: !isDeepStrictEqual(thBefore?.variables, thAfter?.variables),
  };

  const same = isDeepStrictEqual(beforeRoot, afterRoot);
  return {
    same,
    fields: { changed: fieldsChanged, changedCount: fieldsChanged.length },
    worldBook,
    extensions: { added: extAdded, removed: extRemoved, changed: extChanged },
    regexScripts,
    tavernHelper,
    truncated: false,
  };
}

function compactDiff(full, textBudget) {
  const limit = Math.max(0, Math.min(50, textBudget));
  let truncated = false;
  const trim = (list) => {
    if (list.length > limit) { truncated = true; return list.slice(0, limit); }
    return list;
  };
  const trimStrings = (list) => {
    if (list.length > Math.max(limit, 20)) { truncated = true; return list.slice(0, Math.max(limit, 20)); }
    return list;
  };
  const out = structuredClone(full);
  out.fields.changed = trimStrings(out.fields.changed);
  out.worldBook.added = trim(out.worldBook.added);
  out.worldBook.removed = trim(out.worldBook.removed);
  out.worldBook.modified = trim(out.worldBook.modified);
  out.regexScripts.added = trim(out.regexScripts.added);
  out.regexScripts.removed = trim(out.regexScripts.removed);
  out.regexScripts.modified = trim(out.regexScripts.modified);
  out.tavernHelper.scripts.added = trim(out.tavernHelper.scripts.added);
  out.tavernHelper.scripts.removed = trim(out.tavernHelper.scripts.removed);
  out.tavernHelper.scripts.modified = trim(out.tavernHelper.scripts.modified);
  out.extensions.added = trimStrings(out.extensions.added);
  out.extensions.removed = trimStrings(out.extensions.removed);
  out.extensions.changed = trimStrings(out.extensions.changed);
  out.truncated = full.truncated || truncated;
  return out;
}

export function diffRawCards(beforeRaw, afterRaw) {
  const beforeRoot = contentRoot({ raw: beforeRaw }).root;
  const afterRoot = contentRoot({ raw: afterRaw }).root;
  const full = buildDiff(isObj(beforeRoot) ? beforeRoot : {}, isObj(afterRoot) ? afterRoot : {});
  let out = compactDiff(full, 50);
  let limit = 50;
  while (Buffer.byteLength(JSON.stringify(out), "utf8") > RESP_BUDGET && limit > 0) {
    limit = Math.floor(limit / 2);
    out = compactDiff(full, limit);
  }
  return out;
}
