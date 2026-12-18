import { isDeepStrictEqual } from "node:util";
import { HostError } from "../lib/host.js";
import { BUDGET, toolResult } from "../lib/budget.js";
import {
  parseScope,
  requireConfirm,
  assertRevision,
  redactSecrets,
  isSecretKey,
} from "../lib/guards.js";

const RESP_BUDGET = BUDGET - 2048; // 30720 bytes, shared response contract
const HEX_REVISION_RE = /^[0-9a-f]{64}$/;
const READ_ACTIONS = ["get", "preview"];
const WRITE_ACTIONS = ["write-global", "import-global", "set-override", "set-overrides"];
const GLOBAL_WRITE_ACTIONS = ["write-global", "import-global"];
const SESSION_WRITE_ACTIONS = ["set-override", "set-overrides"];
const LAYERS = ["all", "global", "preset", "card"];
const PLACEMENTS = new Set([1, 2, 3, 5, 6]);
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

const methodNotAllowed = (message) => new HostError(message, { errorCode: "METHOD_NOT_ALLOWED" });
const invalidArgument = (message) => new HostError(message, { errorCode: "INVALID_ARGUMENT" });
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const byteLen = (value) => Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
const asArgs = (args) => (isObject(args) ? args : {});

function redactedText(value) {
  return String(redactSecrets(String(value ?? "")));
}

function wrapHostError(error, fallbackCode = "HOST_ERROR") {
  const rawMessage = String(error?.message ?? error ?? "");
  const message = redactSecrets(rawMessage);
  if (/正则已被其他窗口修改|刷新后重试/.test(rawMessage)) {
    return new HostError(message, { errorCode: "REVISION_CONFLICT", httpStatus: error?.httpStatus });
  }
  if (error instanceof HostError && error.errorCode) {
    return message === error.message
      ? error
      : new HostError(message, { errorCode: error.errorCode, httpStatus: error.httpStatus });
  }
  if (error instanceof HostError) {
    return new HostError(message, { errorCode: fallbackCode, httpStatus: error.httpStatus });
  }
  return new HostError(message, { errorCode: fallbackCode });
}

function assertNoSecretKeys(value) {
  const seen = new WeakSet();
  const walk = (node) => {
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

function requireExpectedRevision(args) {
  if (!Object.hasOwn(args, "expectedRevision") || args.expectedRevision === undefined || args.expectedRevision === null) {
    throw methodNotAllowed("expectedRevision is required for regex writes; read the current revision first");
  }
  const revision = args.expectedRevision;
  if (typeof revision !== "string" || !HEX_REVISION_RE.test(revision)) {
    throw invalidArgument("expectedRevision must be a 64-character lowercase sha256 hex revision from tavern_regex_read");
  }
  return revision;
}

function readInt(value, fallback, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null) return fallback;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw invalidArgument(name + " must be an integer between " + min + " and " + max);
  }
  return n;
}

function normalizeOverrides(value) {
  const source = isObject(value) ? value : {};
  const group = (key) => {
    const out = {};
    const items = isObject(source[key]) ? source[key] : {};
    for (const [rawKey, rawValue] of Object.entries(items)) {
      const k = String(rawKey).trim();
      if (k && typeof rawValue === "boolean") out[k] = rawValue;
    }
    return out;
  };
  return { preset: group("preset"), card: group("card") };
}

function normalizePlacement(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(Number).filter((n) => PLACEMENTS.has(n)))].sort((a, b) => a - b);
}

function summarizeRead(raw) {
  const value = isObject(raw) ? raw : {};
  const globalScripts = Array.isArray(value.global) ? value.global : [];
  const presetScripts = isObject(value.preset) && Array.isArray(value.preset.scripts) ? value.preset.scripts : [];
  const cardScripts = isObject(value.card) && Array.isArray(value.card.scripts) ? value.card.scripts : [];
  const overrides = normalizeOverrides(value.overrides);
  return {
    revision: typeof value.revision === "string" ? value.revision : null,
    globalCount: globalScripts.length,
    globalEnabled: globalScripts.filter((s) => s && s.enabled === true).length,
    globalInvalid: globalScripts.filter((s) => s && s.invalid === true).length,
    presetCount: presetScripts.length,
    cardCount: cardScripts.length,
    overrides: {
      presetCount: Object.keys(overrides.preset).length,
      cardCount: Object.keys(overrides.card).length,
    },
  };
}

function layerStats(scripts) {
  const list = Array.isArray(scripts) ? scripts : [];
  return {
    count: list.length,
    enabled: list.filter((s) => s && s.enabled === true).length,
    invalid: list.filter((s) => s && s.invalid === true).length,
  };
}

const isHighSurrogate = (code) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code) => code >= 0xdc00 && code <= 0xdfff;

function safeCodeUnitCut(text, index) {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  if (isHighSurrogate(text.charCodeAt(index - 1)) && isLowSurrogate(text.charCodeAt(index))) {
    return index - 1;
  }
  return index;
}

function sliceCodeUnitsSafe(text, end) {
  return text.slice(0, safeCodeUnitCut(text, end));
}

function cloneStringsShrunk(value, cap) {
  if (typeof value === "string") {
    return value.length > cap ? sliceCodeUnitsSafe(value, cap) : value;
  }
  if (Array.isArray(value)) {
    const out = value.slice(0, 100).map((item) => cloneStringsShrunk(item, cap));
    if (value.length > 100) out.push("[truncated " + (value.length - 100) + " items]");
    return out;
  }
  if (isObject(value)) {
    const out = {};
    for (const [key, child] of Object.entries(value)) out[key] = cloneStringsShrunk(child, cap);
    return out;
  }
  return value;
}

function shrinkEntryStrings(entry, cap) {
  let changed = false;
  const walk = (value) => {
    if (typeof value === "string") {
      if (value.length > cap) {
        changed = true;
        return sliceCodeUnitsSafe(value, cap);
      }
      return value;
    }
    if (Array.isArray(value)) return value.slice(0, 100).map(walk);
    if (isObject(value)) {
      const out = {};
      for (const [key, child] of Object.entries(value)) out[key] = walk(child);
      return out;
    }
    return value;
  };
  const copy = walk(entry);
  if (changed) copy.textTruncated = true;
  return copy;
}

function uniqueWarnings(list) {
  const out = [];
  for (const item of list) {
    const text = String(item ?? "");
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

function clipTextToBytes(text, maxBytes) {
  if (typeof text !== "string") return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return sliceCodeUnitsSafe(text, lo);
}

function fitListPayload(payload) {
  if (byteLen(payload) <= RESP_BUDGET) return payload;
  const out = payload;
  out.truncated = true;
  out.warnings = uniqueWarnings([
    ...(Array.isArray(out.warnings) ? out.warnings : []),
    "响应超过 30720 字节预算，已按条目/文本截断",
  ]);

  // Prefer pagination: drop trailing entries while keeping nextOffset honest.
  let paginated = false;
  const trimForBudget = () => {
    while (Array.isArray(out.entries) && out.entries.length > 1 && byteLen(out) > RESP_BUDGET) {
      out.entries = out.entries.slice(0, -1);
      const next = out.offset + out.entries.length;
      out.nextOffset = next < out.total ? next : null;
      paginated = true;
    }
  };
  trimForBudget();
  if (paginated) {
    out.warnings = uniqueWarnings([...out.warnings, "分页结果因响应预算收缩，可用 nextOffset 继续读取"]);
    trimForBudget();
  }
  if (byteLen(out) <= RESP_BUDGET) return out;

  // Single entry still too large (or metadata too large): shrink string leaves.
  for (const cap of [2048, 1024, 512, 256, 128, 64, 32, 16, 8]) {
    out.entries = (Array.isArray(out.entries) ? out.entries : []).map((entry) => shrinkEntryStrings(entry, cap));
    out.warnings = uniqueWarnings([...out.warnings, "部分条目文本因响应预算被截断"]);
    if (byteLen(out) <= RESP_BUDGET) return out;
  }

  // Last resort for unusually large warning/overrides metadata.
  if (byteLen(out) > RESP_BUDGET) {
    const ov = normalizeOverrides(out.overrides);
    out.overrides = { preset: {}, card: {} };
    out.overridesTruncated = true;
    out.overridesCounts = { preset: Object.keys(ov.preset).length, card: Object.keys(ov.card).length };
  }
  if (byteLen(out) > RESP_BUDGET) {
    if (typeof out.warning === "string") out.warning = clipTextToBytes(out.warning, 256);
    out.warnings = (Array.isArray(out.warnings) ? out.warnings : []).slice(0, 10).map((w) => clipTextToBytes(String(w), 256));
  }
  if (byteLen(out) > RESP_BUDGET) {
    out.entries = Array.isArray(out.entries) ? out.entries.slice(0, 1).map((e) => cloneStringsShrunk(e, 64)) : [];
    out.warnings = ["响应超过 30720 字节预算，已截断详细信息"];
  }
  return out;
}

function fitPreviewPayload(payload) {
  const out = payload;
  const originalText = typeof out.text === "string" ? out.text : "";
  out.totalChars = originalText.length;
  if (byteLen(out) <= RESP_BUDGET) return out;
  out.truncated = true;
  out.warnings = uniqueWarnings([
    ...(Array.isArray(out.warnings) ? out.warnings : []),
    "预览文本超过 30720 字节预算，已截断（truncated）",
  ]);
  let lo = 0;
  let hi = originalText.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const trial = { ...out, text: originalText.slice(0, mid) };
    if (byteLen(trial) <= RESP_BUDGET) lo = mid;
    else hi = mid - 1;
  }
  out.text = sliceCodeUnitsSafe(originalText, lo);
  // If non-text fields (e.g. large applied arrays) still overflow, shrink them.
  if (byteLen(out) > RESP_BUDGET) {
    out.applied = cloneStringsShrunk(out.applied, 128);
    out.warnings = out.warnings.map((w) => clipTextToBytes(String(w), 256)).slice(0, 20);
  }
  if (byteLen(out) > RESP_BUDGET) {
    out.applied = Array.isArray(out.applied) ? out.applied.slice(0, 10) : null;
    out.warnings = [out.warnings[0]];
  }
  return out;
}

async function rpcCall(ctx, method, args) {
  try {
    return await ctx.host.rpc(method, args);
  } catch (error) {
    throw wrapHostError(error);
  }
}

async function readRegexState(ctx, scope, sessionId) {
  const args = scope === "session" ? { sessionId } : {};
  try {
    const raw = await ctx.host.rpc("getRegexManager", args);
    return isObject(raw) ? raw : {};
  } catch (error) {
    throw wrapHostError(error);
  }
}

function snapshotSelector(scope, sessionId) {
  return {
    domain: "regex",
    target: "global",
    scope: scope === "session" ? "session:" + sessionId : "global",
  };
}

function buildEntries(raw) {
  const globalScripts = Array.isArray(raw.global) ? raw.global : [];
  const preset = isObject(raw.preset) ? raw.preset : null;
  const card = isObject(raw.card) ? raw.card : null;
  const presetScripts = preset && Array.isArray(preset.scripts) ? preset.scripts : [];
  const cardScripts = card && Array.isArray(card.scripts) ? card.scripts : [];
  const entries = [];
  for (const script of globalScripts) entries.push({ ...(isObject(script) ? script : {}), layer: "global" });
  if (preset) {
    for (const script of presetScripts) entries.push({ ...(isObject(script) ? script : {}), layer: "preset" });
  }
  if (card) {
    for (const script of cardScripts) entries.push({ ...(isObject(script) ? script : {}), layer: "card" });
  }
  return { globalScripts, preset, card, presetScripts, cardScripts, entries };
}

async function handleGet(ctx, args, scope, sessionId) {
  const offset = readInt(args.offset, 0, "offset", { min: 0 });
  const limit = readInt(args.limit, DEFAULT_LIMIT, "limit", { min: 1, max: MAX_LIMIT });
  const layer = args.layer === undefined ? "all" : args.layer;
  if (typeof layer !== "string" || !LAYERS.includes(layer)) {
    throw invalidArgument("layer must be one of: " + LAYERS.join(", "));
  }
  const raw = await readRegexState(ctx, scope, sessionId);
  const { globalScripts, preset, card, presetScripts, cardScripts, entries } = buildEntries(raw);
  const filtered = layer === "all" ? entries : entries.filter((entry) => entry.layer === layer);
  const total = filtered.length;
  const pageEnd = Math.min(total, offset + limit);
  const page = filtered.slice(offset, pageEnd);
  const nextOffset = pageEnd < total ? pageEnd : null;
  const revisionTracked = typeof raw.revision === "string" && raw.revision.length > 0;
  const warnings = [];
  if (!revisionTracked) warnings.push("宿主未返回 regex revision；revisionTracked:false");
  if (Number(raw.migrated) > 0) warnings.push("宿主迁移了 " + Number(raw.migrated) + " 条旧版正则数据");
  if (raw.warning) warnings.push(String(raw.warning));

  const base = {
    ok: true,
    action: "get",
    scope,
    ...(scope === "session" ? { sessionId } : {}),
    revision: revisionTracked ? raw.revision : null,
    revisionTracked,
    mode: typeof raw.mode === "string" ? raw.mode : "",
    migrated: Number.isFinite(Number(raw.migrated)) ? Number(raw.migrated) : 0,
    overrides: normalizeOverrides(raw.overrides),
    layers: {
      global: layerStats(globalScripts),
      preset: preset
        ? { name: preset.name ?? null, path: preset.path ?? null, ...layerStats(presetScripts) }
        : null,
      card: card ? { name: card.name ?? null, path: card.path ?? null, ...layerStats(cardScripts) } : null,
    },
    layer,
    total,
    offset,
    limit,
    entries: page,
    nextOffset,
    truncated: nextOffset !== null,
    warnings,
  };
  const redacted = redactSecrets(base);
  return toolResult(fitListPayload(redacted));
}

async function handlePreview(ctx, args, scope, sessionId) {
  if (typeof args.text !== "string") throw invalidArgument("text must be a string for preview");
  if (args.scripts !== undefined && !Array.isArray(args.scripts)) {
    throw invalidArgument("scripts must be an array when provided for preview");
  }
  const rpcArgs = { text: args.text };
  if (args.scripts !== undefined) rpcArgs.scripts = args.scripts;
  for (const key of ["placement", "depth", "isMarkdown", "isEdit"]) {
    if (args[key] !== undefined) rpcArgs[key] = args[key];
  }
  const raw = await rpcCall(ctx, "previewRegexScripts", rpcArgs);
  const result = isObject(raw) ? raw : {};
  const hostWarnings = Array.isArray(result.warnings) ? result.warnings.map((w) => String(w)) : [];
  const payload = redactSecrets({
    ok: true,
    action: "preview",
    scope,
    ...(scope === "session" ? { sessionId } : {}),
    revision: null,
    revisionTracked: false,
    text: typeof result.text === "string" ? result.text : "",
    changed: result.changed === true,
    applied: result.applied ?? null,
    warnings: uniqueWarnings([
      "preview 为无状态预览，不读取或跟踪资源 revision（revisionTracked:false）",
      ...hostWarnings,
    ]),
    truncated: false,
  });
  return toolResult(fitPreviewPayload(payload));
}

function validateScriptsForWrite(scripts) {
  if (!Array.isArray(scripts)) throw invalidArgument("scripts must be an array");
  return scripts.map((script, index) => {
    if (!isObject(script)) throw invalidArgument("scripts[" + index + "] must be an object");
    if (typeof script.findRegex !== "string" || script.findRegex.trim() === "") {
      throw invalidArgument("scripts[" + index + "].findRegex must be a non-empty string");
    }
    return script;
  });
}

function validateOverrideChange(change, label) {
  if (!isObject(change)) throw invalidArgument(label + " must be an object");
  if (change.source !== "preset" && change.source !== "card") {
    throw invalidArgument(label + ".source must be preset or card");
  }
  if (typeof change.key !== "string" || change.key.trim() === "") {
    throw invalidArgument(label + ".key must be a non-empty string");
  }
  if (!Object.hasOwn(change, "enabled") || (typeof change.enabled !== "boolean" && change.enabled !== null)) {
    throw invalidArgument(label + ".enabled must be a boolean or null");
  }
  return { source: change.source, key: change.key.trim(), enabled: change.enabled };
}

function applyOverrideChanges(beforeOverrides, changes) {
  const next = {
    preset: { ...beforeOverrides.preset },
    card: { ...beforeOverrides.card },
  };
  for (const change of changes) {
    if (change.source !== "preset" && change.source !== "card") continue;
    if (change.enabled === null) delete next[change.source][change.key];
    else next[change.source][change.key] = change.enabled;
  }
  return next;
}

function collectWarnings(raw, prefix) {
  if (!isObject(raw) || !raw.warning) return [];
  return [prefix + String(raw.warning)];
}

function expectedScriptProblems(inputs, postGlobal) {
  const problems = [];
  if (!Array.isArray(postGlobal)) return ["写后重读未返回 global 列表"];
  if (postGlobal.length !== inputs.length) {
    problems.push("写后重读条目数 " + postGlobal.length + " 与请求数 " + inputs.length + " 不一致");
    return problems;
  }
  for (let index = 0; index < inputs.length; index++) {
    const input = inputs[index];
    const out = isObject(postGlobal[index]) ? postGlobal[index] : {};
    const label = "第 " + (index + 1) + " 条正则";
    if (out.findRegex !== input.findRegex) {
      problems.push(label + " findRegex 与写入请求不一致");
      continue;
    }
    if (input.id !== undefined && String(input.id).trim() !== "" && String(out.id) !== String(input.id).trim()) {
      problems.push(label + " id 与写入请求不一致");
    }
    const rawName = input.name !== undefined ? input.name : input.scriptName;
    if (rawName !== undefined) {
      const expectedName = String(rawName ?? "").trim().slice(0, 120) || "未命名正则";
      if (out.name !== expectedName) problems.push(label + " name 与写入请求不一致");
    }
    if (input.replaceString !== undefined && out.replaceString !== String(input.replaceString ?? "")) {
      problems.push(label + " replaceString 与写入请求不一致");
    }
    if (Array.isArray(input.placement)) {
      if (!isDeepStrictEqual(out.placement ?? [], normalizePlacement(input.placement))) {
        problems.push(label + " placement 与写入请求不一致");
      }
    }
    const expectedSourceEnabled = input.disabled !== true && input.enabled !== false;
    if (out.sourceEnabled !== expectedSourceEnabled) problems.push(label + " sourceEnabled 与写入请求不一致");
    if (out.enabled !== expectedSourceEnabled) problems.push(label + " enabled 与写入请求不一致");
  }
  return problems;
}

async function handleGlobalWrite(ctx, action, args, expectedRevision) {
  const selector = snapshotSelector("global", null);
  const before = await readRegexState(ctx, "global", null);
  assertRevision(before.revision ?? null, expectedRevision, { label: "regex global" });
  const scripts = action === "write-global" ? validateScriptsForWrite(args.scripts) : null;
  const stamp = ctx.resourceSnapshots.save({
    ...selector,
    revisionBefore: before.revision ?? null,
    payload: before,
  });

  let writeResult;
  try {
    if (action === "write-global") {
      writeResult = await ctx.host.rpc("writeGlobalRegexes", { revision: expectedRevision, scripts });
    } else {
      const payload = { revision: expectedRevision };
      if (args.fileName !== undefined) payload.fileName = args.fileName;
      payload.text = args.text;
      writeResult = await ctx.host.rpc("importRegexes", payload);
    }
  } catch (error) {
    ctx.resourceSnapshots.remove(selector, stamp);
    const wrapped = wrapHostError(error);
    if (wrapped.errorCode === "REVISION_CONFLICT") {
      let actual = null;
      try {
        const current = await readRegexState(ctx, "global", null);
        actual = current.revision ?? null;
      } catch { /* best effort actual revision lookup */ }
      throw new HostError(
        "正则 revision 冲突：期望 " + expectedRevision + "，实际 " + (actual ?? "unknown") + "；" + wrapped.message,
        { errorCode: "REVISION_CONFLICT", httpStatus: wrapped.httpStatus },
      );
    }
    throw wrapped;
  }

  const result = isObject(writeResult) ? writeResult : {};
  let post = null;
  let postError = null;
  try {
    post = await readRegexState(ctx, "global", null);
  } catch (error) {
    postError = error;
  }

  const warnings = [];
  const problems = [];
  const beforeGlobal = Array.isArray(before.global) ? before.global : [];
  const postGlobal = post && Array.isArray(post.global) ? post.global : null;
  const resultGlobal = Array.isArray(result.global) ? result.global : null;
  const rawEqual = resultGlobal && postGlobal ? isDeepStrictEqual(resultGlobal, postGlobal) : null;

  if (!isObject(writeResult)) problems.push("宿主写入结果格式无效");
  if (postError) {
    problems.push("写后重读失败: " + String(postError.message ?? postError));
  } else if (!post) {
    problems.push("写后重读未返回状态");
  } else {
    if (!Array.isArray(post.global)) problems.push("写后重读缺少 global 列表");
    if (result.revision === undefined || result.revision === null) {
      problems.push("宿主写入结果缺少 revision");
    } else if (result.revision !== post.revision) {
      problems.push("宿主返回 revision 与写后重读 revision 不一致");
    }
    if (resultGlobal && postGlobal && !rawEqual) {
      problems.push("宿主返回 global 与写后重读 global 不一致");
    }
    if (action === "write-global") {
      problems.push(...expectedScriptProblems(scripts, postGlobal));
    } else {
      const imported = Number.isInteger(result.imported) && result.imported >= 0 ? result.imported : null;
      if (imported === null) {
        problems.push("宿主导入结果缺少有效 imported 计数");
      } else if (postGlobal && postGlobal.length !== beforeGlobal.length + imported) {
        problems.push("写后重读条目数 " + postGlobal.length + " 与写前 " + beforeGlobal.length + "+导入 " + imported + " 不一致");
      }
    }
    if (
      typeof before.revision === "string" &&
      typeof post.revision === "string" &&
      before.revision === post.revision &&
      postGlobal &&
      !isDeepStrictEqual(beforeGlobal, postGlobal)
    ) {
      problems.push("global 内容已变化但 revision 未变化，宿主 revision 不可信");
    }
  }

  const revisionTracked =
    typeof before.revision === "string" && before.revision.length > 0 &&
    typeof (post?.revision ?? result.revision) === "string" && String(post?.revision ?? result.revision).length > 0;
  if (!revisionTracked) warnings.push("宿主未完整提供 regex revision；revisionTracked:false");
  if (Number(before.migrated) > 0) warnings.push("写前宿主迁移了 " + Number(before.migrated) + " 条旧版正则数据");
  if (Number(post?.migrated) > 0 && Number(post?.migrated) !== Number(before.migrated)) {
    warnings.push("写后宿主迁移了 " + Number(post.migrated) + " 条旧版正则数据");
  }
  warnings.push(...collectWarnings(before, "写前宿主警告: "));
  warnings.push(...collectWarnings(post, "写后宿主警告: "));

  const changed = post
    ? !isDeepStrictEqual(beforeGlobal, postGlobal ?? []) || before.revision !== post.revision
    : null;
  const revisionAfter = post?.revision ?? (typeof result.revision === "string" ? result.revision : null);
  const verificationWarnings = problems.map((problem) => "写后验证失败：" + problem);
  const receipt = {
    ok: true,
    action,
    scope: "global",
    snapshot: stamp,
    revisionBefore: before.revision ?? null,
    revisionAfter,
    revisionTracked,
    changed,
    verified: problems.length === 0,
    undoSupported: false,
    summaryBefore: summarizeRead(before),
    summaryAfter: post ? summarizeRead(post) : null,
    bytesBefore: byteLen(beforeGlobal),
    bytesAfter: postGlobal ? byteLen(postGlobal) : null,
    rawEqual,
    warnings: uniqueWarnings([...warnings, ...verificationWarnings]),
  };
  return toolResult(redactSecrets(receipt));
}

async function handleSessionOverrideWrite(ctx, action, args, sessionId, expectedRevision, normalizedChanges) {
  const selector = snapshotSelector("session", sessionId);
  const before = await readRegexState(ctx, "session", sessionId);
  assertRevision(before.revision ?? null, expectedRevision, { label: "regex global revision (best-effort for session overrides)" });
  const stamp = ctx.resourceSnapshots.save({
    ...selector,
    revisionBefore: before.revision ?? null,
    payload: before,
  });

  let writeResult;
  try {
    if (action === "set-override") {
      const change = normalizedChanges[0];
      writeResult = await ctx.host.rpc("setRegexOverride", {
        sessionId,
        source: change.source,
        key: change.key,
        enabled: change.enabled,
      });
    } else {
      writeResult = await ctx.host.rpc("setRegexOverrides", {
        sessionId,
        changes: normalizedChanges.map((c) => ({ source: c.source, key: c.key, enabled: c.enabled })),
      });
    }
  } catch (error) {
    ctx.resourceSnapshots.remove(selector, stamp);
    const wrapped = wrapHostError(error);
    if (wrapped.errorCode === "REVISION_CONFLICT") {
      let actual = null;
      try {
        const current = await readRegexState(ctx, "session", sessionId);
        actual = current.revision ?? null;
      } catch { /* best effort actual revision lookup */ }
      throw new HostError(
        "正则 revision 冲突（会话覆盖 best-effort 校验）：期望 " + expectedRevision + "，实际 " + (actual ?? "unknown") + "；" + wrapped.message,
        { errorCode: "REVISION_CONFLICT", httpStatus: wrapped.httpStatus },
      );
    }
    throw wrapped;
  }

  const result = isObject(writeResult) ? writeResult : {};
  let post = null;
  let postError = null;
  try {
    post = await readRegexState(ctx, "session", sessionId);
  } catch (error) {
    postError = error;
  }

  const beforeOverrides = normalizeOverrides(before.overrides);
  const expectedOverrides = applyOverrideChanges(beforeOverrides, normalizedChanges);
  const warnings = [
    "宿主会话正则覆盖层不接受也不返回 revision；expectedRevision 按全局正则 revision 做 best-effort 乐观校验，revisionTracked:false",
  ];
  const problems = [];
  if (!isObject(writeResult)) problems.push("宿主写入结果格式无效");
  if (postError) {
    problems.push("写后重读失败: " + String(postError.message ?? postError));
  } else if (!post) {
    problems.push("写后重读未返回状态");
  } else {
    const postOverrides = normalizeOverrides(post.overrides);
    if (!isDeepStrictEqual(postOverrides, expectedOverrides)) {
      problems.push("写后重读 overrides 与期望不一致");
    }
    if (!Object.hasOwn(result, "overrides")) {
      problems.push("宿主写入结果缺少 overrides");
    } else if (!isDeepStrictEqual(normalizeOverrides(result.overrides), postOverrides)) {
      problems.push("宿主返回 overrides 与写后重读不一致");
    }
    if (typeof before.revision === "string" && post.revision !== before.revision) {
      warnings.push("全局正则 revision 在会话覆盖写入期间发生变化（best-effort 并发观测）");
    }
  }
  warnings.push(...collectWarnings(before, "写前宿主警告: "));
  warnings.push(...collectWarnings(post, "写后宿主警告: "));
  const verificationWarnings = problems.map((problem) => "写后验证失败：" + problem);
  const changed = post ? !isDeepStrictEqual(beforeOverrides, normalizeOverrides(post.overrides)) : null;
  const receipt = {
    ok: true,
    action,
    scope: "session",
    sessionId,
    snapshot: stamp,
    revisionBefore: before.revision ?? null,
    revisionAfter: post?.revision ?? null,
    revisionTracked: false,
    changed,
    verified: problems.length === 0,
    undoSupported: false,
    summaryBefore: summarizeRead(before),
    summaryAfter: post ? summarizeRead(post) : null,
    warnings: uniqueWarnings([...warnings, ...verificationWarnings]),
  };
  return toolResult(redactSecrets(receipt));
}

export const domain = "regex";

export function tools(ctx) {
  return [
    {
      name: "tavern_regex_read",
      description:
        "读取正则库/预览正则（宿主只读 RPC）。动作：get 读取 global 或 session 作用域的全局/预设/卡正则与覆盖层，按 offset/limit 分页并受 32KB 预算约束，条目截断会标记 truncated/warnings；preview 预览文本替换结果，不写入、不建快照。必须显式传 scope（global 或 session；session 还需 sessionId）。敏感字段和凭据型文本会脱敏。",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: READ_ACTIONS, description: "get：读正则与覆盖层；preview：预览文本经正则替换的结果。" },
          scope: { type: "string", enum: ["global", "session"], description: "必填。global 读全局正则；session 需同时提供 sessionId。" },
          sessionId: { type: "string", description: "scope=session 时必填的会话 id；scope=global 时不得提供。" },
          offset: { type: "integer", minimum: 0, description: "get 的条目起始偏移，默认 0。" },
          limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT, description: "get 每页条目数，默认 20，最多 100；仍受 30720 字节响应预算约束。" },
          layer: { type: "string", enum: LAYERS, description: "get 过滤层：all（默认）/global/preset/card。" },
          text: { type: "string", description: "preview 必需：待替换文本。" },
          scripts: { type: "array", description: "preview 可选：用于预览的正则脚本数组（原样转发宿主 previewRegexScripts）。" },
          placement: { type: "number", description: "preview 可选：替换位置（1/2/3/5/6）。" },
          depth: { type: "number", description: "preview 可选：对话深度。" },
          isMarkdown: { type: "boolean", description: "preview 可选：是否按 Markdown 处理。" },
          isEdit: { type: "boolean", description: "preview 可选：是否编辑场景。" },
        },
        required: ["action", "scope"],
      },
      async handler(rawArgs) {
        const args = asArgs(rawArgs);
        if (!READ_ACTIONS.includes(args.action)) {
          throw methodNotAllowed("unsupported tavern_regex_read action; allowed: " + READ_ACTIONS.join(", "));
        }
        const { scope, sessionId } = parseScope(args, { allowed: ["global", "session"] });
        if (args.action === "get") return await handleGet(ctx, args, scope, sessionId);
        return await handlePreview(ctx, args, scope, sessionId);
      },
    },
    {
      name: "tavern_regex_write",
      description:
        "写入正则库/会话覆盖开关（宿主 RPC 薄包装）。动作：write-global 整表写入全局正则；import-global 导入全局正则；set-override 设置会话单条正则覆盖；set-overrides 批量设置覆盖（bulk）。所有动作必须显式 scope 与 expectedRevision（64 位小写 sha256，来自 tavern_regex_read）；global 写及 bulk 覆盖必须 confirm:true。写前校验 revision 并在 stateDir/resource-snapshots 下保存脱敏快照，失败会删除快照；写后重读校验，未通过时返回 verified:false 与 warnings 并保留快照。宿主不支持的自动撤销返回 undoSupported:false。禁止写入密钥/凭据字段，禁止直接写 Tavern 目录。",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: WRITE_ACTIONS, description: "write-global/import-global/set-override/set-overrides。" },
          scope: { type: "string", enum: ["global", "session"], description: "必填。全局写仅 scope=global；会话覆盖仅 scope=session 且需 sessionId。" },
          sessionId: { type: "string", description: "scope=session 时必填；scope=global 时不得提供。" },
          expectedRevision: { type: "string", description: "必填：64 位小写 sha256 正则 revision（来自 tavern_regex_read）。原样传给支持 revision 的宿主 RPC；会话覆盖按全局 revision 做 best-effort 校验。缺失/格式错误在 RPC 前拒绝；过期 revision 返回 REVISION_CONFLICT 且零写入。" },
          confirm: { type: "boolean", description: "global 写（write-global/import-global）与 bulk set-overrides 必须为 true。" },
          scripts: { type: "array", description: "write-global 必需：全局正则数组，条目需含非空 findRegex。" },
          text: { type: "string", description: "import-global 必需：待导入的正则库文本（宿主解析）。" },
          fileName: { type: "string", description: "import-global 可选：导入文件名，原样转发宿主。" },
          source: { type: "string", enum: ["preset", "card"], description: "set-override 必需：覆盖来源层。" },
          key: { type: "string", description: "set-override 必需：正则键（宿主 regex key）。" },
          enabled: { type: ["boolean", "null"], description: "set-override 必需：true/false 设置覆盖开关，null 移除覆盖。" },
          changes: { type: "array", description: "set-overrides 必需：1..200 条 {source,key,enabled} 变更数组，enabled 可为 true/false/null。" },
        },
        required: ["action", "scope", "expectedRevision"],
      },
      async handler(rawArgs) {
        const args = asArgs(rawArgs);
        if (!WRITE_ACTIONS.includes(args.action)) {
          throw methodNotAllowed("unsupported tavern_regex_write action; allowed: " + WRITE_ACTIONS.join(", "));
        }
        const action = args.action;
        const { scope, sessionId } = parseScope(args, { allowed: ["global", "session"] });
        assertNoSecretKeys(args);
        if (GLOBAL_WRITE_ACTIONS.includes(action) && scope !== "global") {
          throw methodNotAllowed(action + " requires scope=global");
        }
        if (SESSION_WRITE_ACTIONS.includes(action) && scope !== "session") {
          throw methodNotAllowed(action + " requires scope=session with sessionId");
        }
        if (GLOBAL_WRITE_ACTIONS.includes(action)) requireConfirm(args, "global regex write");
        if (action === "set-overrides") requireConfirm(args, "bulk regex override update");
        const expectedRevision = requireExpectedRevision(args);

        if (action === "write-global") {
          validateScriptsForWrite(args.scripts);
          return await handleGlobalWrite(ctx, action, args, expectedRevision);
        }
        if (action === "import-global") {
          if (typeof args.text !== "string" || args.text.length === 0) {
            throw invalidArgument("text must be a non-empty string for import-global");
          }
          if (args.fileName !== undefined && typeof args.fileName !== "string") {
            throw invalidArgument("fileName must be a string when provided");
          }
          return await handleGlobalWrite(ctx, action, args, expectedRevision);
        }
        if (action === "set-override") {
          const change = validateOverrideChange(args, "set-override");
          return await handleSessionOverrideWrite(ctx, action, args, sessionId, expectedRevision, [change]);
        }
        if (!Array.isArray(args.changes) || args.changes.length < 1 || args.changes.length > 200) {
          throw invalidArgument("changes must be an array of 1..200 override changes");
        }
        const normalizedChanges = args.changes.map((change, index) => validateOverrideChange(change, "changes[" + index + "]"));
        return await handleSessionOverrideWrite(ctx, action, args, sessionId, expectedRevision, normalizedChanges);
      },
    },
  ];
}
