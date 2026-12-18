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

export const domain = "skill";

const RESP_BUDGET = BUDGET - 2048; // 30720 UTF-8 bytes for the serialized tool result
const SCOPES = ["global", "session", "card"];
const READ_ACTIONS = ["list", "get", "defaults", "assignments"];
const WRITE_ACTIONS = ["edit", "import", "delete", "assign", "set-default"];
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REVISION_RE = /^sha256:[0-9a-f]{64}$/;
const REFERENCE_PATH_RE = /^references\/[a-zA-Z0-9_./-]+\.md$/;
const ROLES = ["card", "foreground", "background"];
const BASE64_RE = /^[A-Za-z0-9+/=]+$/;
const BOM_RE = /^\uFEFF/;
const MAX_CONTENT_CHARS = 100000;
const MAX_REFERENCES = 30;
const DEFAULT_READ_LIMIT = 30;
const MAX_READ_LIMIT = 100;
const DEFAULT_MAX_CHARS = 12000;
const MAX_GET_MAX_CHARS = 100000;
const SUMMARY_DESCRIPTION_CAP = 4000;
const SUMMARY_PURPOSE_CAP = 1000;
const PAGINATED_WARNING =
  "结果较大，已分页/截断返回（truncated；请使用 offset/limit 或 nextOffset 继续读取）";

const methodNotAllowed = (message) => new HostError(message, { errorCode: "METHOD_NOT_ALLOWED" });
const invalidArgument = (message) => new HostError(message, { errorCode: "INVALID_ARGUMENT" });
const conflictError = (message) => new HostError(message, { errorCode: "REVISION_CONFLICT" });

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPresent(value) {
  return value !== undefined && value !== null && value !== "";
}

function byteLength(text) {
  return Buffer.byteLength(String(text), "utf8");
}

function localRevisionWarning() {
  return "宿主未提供或接受 Skill 库 revision；revisionTracked:false，revision 由 stateRevision 在本地计算（best-effort 乐观锁）";
}

function isUnsupportedHostError(error) {
  if (!error) return false;
  const raw = error && typeof error === "object" ? error : null;
  const errorCode = String((raw && (raw.errorCode || raw.code)) || "").toUpperCase();
  if (
    [
      "METHOD_NOT_ALLOWED",
      "UNKNOWN_METHOD",
      "UNSUPPORTED_METHOD",
      "NOT_IMPLEMENTED",
      "UNKNOWN_RPC",
      "RPC_NOT_FOUND",
      "NO_SUCH_METHOD",
      "FEATURE_DISABLED",
    ].includes(errorCode)
  ) {
    return true;
  }
  const status = Number(raw && (raw.httpStatus || raw.status));
  if (status === 404 || status === 405) return true;
  const message = raw && typeof raw.message === "string" ? raw.message : String(error);
  return /(unknown method|unsupported method|unknown rpc|rpc method not found|method not found|not implemented|feature disabled|no such method|未知方法|未实现|不支持|不可用)/i.test(
    message,
  );
}

function wrapHostError(error, fallbackCode = "HOST_ERROR") {
  const raw = error && typeof error === "object" ? error : null;
  const originalMessage = raw && typeof raw.message === "string" ? raw.message : String(error);
  const message = String(redactSecrets(originalMessage)) || "Skill host error";
  let code = fallbackCode;
  if (isUnsupportedHostError(error)) {
    code = "METHOD_NOT_ALLOWED";
  } else if (error instanceof HostError && typeof error.errorCode === "string" && error.errorCode) {
    code = error.errorCode;
  } else if (raw && typeof raw.errorCode === "string" && raw.errorCode) {
    code = raw.errorCode;
  } else if (/revision conflict|版本冲突|已被其他窗口修改/i.test(originalMessage)) {
    code = "REVISION_CONFLICT";
  }
  return new HostError(message, { errorCode: code });
}

function assertNoSecretKeys(value, seen = new WeakSet(), depth = 0) {
  if (depth > 24 || value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertNoSecretKeys(item, seen, depth + 1);
    seen.delete(value);
    return;
  }
  for (const key of Object.keys(value)) {
    if (isSecretKey(key)) {
      throw methodNotAllowed(
        "secret/credential fields are not accepted by Skill tools; rejected field name: " + key,
      );
    }
    assertNoSecretKeys(value[key], seen, depth + 1);
  }
  seen.delete(value);
}

function assertScopeParamConflicts(args, info) {
  if (info.scope === "session" && (isPresent(args.card) || isPresent(args.path))) {
    throw methodNotAllowed("scope=session must not include card/path");
  }
  if (info.scope === "card" && isPresent(args.sessionId)) {
    throw methodNotAllowed("scope=card must not include sessionId");
  }
}

function readExpectedRevision(args) {
  if (!Object.prototype.hasOwnProperty.call(args, "expectedRevision") || args.expectedRevision === undefined) {
    throw methodNotAllowed(
      "expectedRevision is required; pass the revision shown by reads, or null only when creating",
    );
  }
  const expected = args.expectedRevision;
  if (expected === null) return null;
  if (typeof expected !== "string" || !REVISION_RE.test(expected)) {
    throw invalidArgument("expectedRevision must be a sha256 revision string returned by reads, or null only when creating");
  }
  return expected;
}

function validateSkillName(value, field = "name") {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 64 ||
    !SKILL_NAME_RE.test(value)
  ) {
    throw invalidArgument(field + " must be a lowercase slug matching /^[a-z0-9]+(?:-[a-z0-9]+)*$/ (max 64 chars)");
  }
  return value;
}

function validateEditContent(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_CONTENT_CHARS) {
    throw invalidArgument("content must be a non-empty string of at most 100000 characters");
  }
  return value;
}

function isValidReferencePath(value) {
  if (typeof value !== "string" || !REFERENCE_PATH_RE.test(value)) return false;
  const parts = value.split("/");
  if (parts.length < 2) return false;
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") return false;
  }
  return true;
}

function validateReferencesInput(references) {
  if (!Array.isArray(references)) throw invalidArgument("references must be an array");
  if (references.length > MAX_REFERENCES) {
    throw invalidArgument("references must contain at most 30 entries");
  }
  const seen = new Set();
  return references.map((item, index) => {
    if (!isObject(item)) throw invalidArgument("references[" + index + "] must be an object with path and content");
    const refPath = item.path;
    if (!isValidReferencePath(refPath)) {
      throw invalidArgument(
        "references[" + index + "].path must be a relative Markdown path under references/ (e.g. references/notes.md)",
      );
    }
    if (seen.has(refPath)) throw invalidArgument("duplicate reference path: " + refPath);
    seen.add(refPath);
    if (typeof item.content !== "string" || item.content.length > MAX_CONTENT_CHARS) {
      throw invalidArgument("references[" + index + "].content must be a string of at most 100000 characters");
    }
    return { path: refPath, content: item.content };
  });
}

function normalizeAgentsInput(agents) {
  if (!Array.isArray(agents)) {
    throw invalidArgument("agents must be an array of roles: " + ROLES.join(", "));
  }
  const out = [];
  for (const role of agents) {
    if (typeof role !== "string" || !ROLES.includes(role)) {
      throw invalidArgument("agents must contain only: " + ROLES.join(", "));
    }
    if (!out.includes(role)) out.push(role);
  }
  return out;
}

function parseFrontmatterName(text) {
  if (typeof text !== "string") return null;
  const clean = text.replace(BOM_RE, "");
  const doc = clean.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!doc) return null;
  const match = doc[1].match(/^name:\s*["']?([a-z0-9][a-z0-9-]{0,63})["']?\s*$/m);
  return match ? match[1] : null;
}

function parseListPaging(args) {
  let offset = args.offset;
  if (offset === undefined) offset = 0;
  if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
    throw invalidArgument("offset must be a non-negative integer");
  }
  let limit = args.limit;
  if (limit === undefined) limit = DEFAULT_READ_LIMIT;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_READ_LIMIT) {
    throw invalidArgument("limit must be an integer between 1 and 100");
  }
  return { offset, limit };
}

function parseGetPaging(args) {
  let offset = args.offset;
  if (offset === undefined) offset = args.contentOffset;
  if (offset === undefined) offset = 0;
  if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
    throw invalidArgument("offset must be a non-negative integer");
  }
  let maxChars = args.maxChars;
  if (maxChars === undefined) maxChars = args.limit;
  if (maxChars === undefined) maxChars = DEFAULT_MAX_CHARS;
  if (
    typeof maxChars !== "number" ||
    !Number.isInteger(maxChars) ||
    maxChars < 1 ||
    maxChars > MAX_GET_MAX_CHARS
  ) {
    throw invalidArgument("maxChars must be an integer between 1 and 100000");
  }
  return { offset, maxChars };
}

function capText(value, max) {
  if (typeof value !== "string") return value == null ? "" : String(value);
  return value.length > max ? value.slice(0, max) + "…" : value;
}

function normalizeSkillSummary(raw) {
  const item = isObject(raw) ? raw : {};
  const rawDescription = item.description == null ? "" : String(item.description);
  const rawPurpose = item.purpose == null ? "" : String(item.purpose);
  const description = capText(rawDescription, SUMMARY_DESCRIPTION_CAP);
  const purpose = capText(rawPurpose, SUMMARY_PURPOSE_CAP);
  const summary = {
    name: typeof item.name === "string" ? item.name : String(item.name ?? ""),
    source: item.source ?? null,
    description,
    purpose,
    agents: Array.isArray(item.agents) ? item.agents.map((role) => String(role)) : [],
    modelInvocable: item.modelInvocable ?? null,
    userInvocable: item.userInvocable ?? null,
    defaultEnabled: item.defaultEnabled ?? null,
  };
  if (rawDescription.length > SUMMARY_DESCRIPTION_CAP || rawPurpose.length > SUMMARY_PURPOSE_CAP) {
    Object.defineProperty(summary, "__clipped", { value: true, enumerable: false });
  }
  return summary;
}

function normalizeWritingSkills(rawSkills) {
  const list = Array.isArray(rawSkills) ? rawSkills : [];
  return list.filter(isObject).map((item) => ({
    name: typeof item.name === "string" ? item.name : String(item.name ?? ""),
    description: typeof item.description === "string" ? item.description : "",
    enabled: item.enabled === true,
  }));
}

function listRevision(summaries) {
  return stateRevision({ skills: summaries });
}

function defaultsRevision(skills) {
  return stateRevision({
    skills: skills.map((item) => ({ name: item.name, description: item.description, enabled: item.enabled })),
  });
}

async function loadSkillSummaries(ctx) {
  const res = await ctx.host.rpc("listSkills", {});
  const raw = isObject(res) && Array.isArray(res.skills) ? res.skills : [];
  return raw.map(normalizeSkillSummary);
}

async function loadWritingDefaults(ctx, info) {
  if (info.scope === "global") {
    const res = await ctx.host.rpc("getDefaultWritingSkills", {});
    return normalizeWritingSkills(isObject(res) ? res.skills : []);
  }
  const res = await ctx.host.rpc("getConversationWritingSkills", { sessionId: info.sessionId });
  return normalizeWritingSkills(isObject(res) ? res.skills : []);
}

function skillState(skill) {
  if (!skill || typeof skill !== "object") return null;
  return {
    name: skill.name ?? null,
    source: skill.source ?? null,
    content: typeof skill.content === "string" ? skill.content : "",
    description: skill.description ?? "",
    purpose: skill.purpose ?? null,
    agents: Array.isArray(skill.agents) ? skill.agents.map((role) => String(role)) : [],
    modelInvocable: skill.modelInvocable ?? null,
    userInvocable: skill.userInvocable ?? null,
  };
}

function skillMeta(skill) {
  const state = skillState(skill);
  if (!state) return null;
  return {
    name: state.name,
    source: state.source,
    description: state.description,
    purpose: state.purpose,
    agents: state.agents.slice(),
    modelInvocable: state.modelInvocable,
    userInvocable: state.userInvocable,
  };
}

function referencesState(references) {
  const list = Array.isArray(references) ? references : [];
  return list.filter(isObject).map((ref) => ({
    path: typeof ref.path === "string" ? ref.path : String(ref.path ?? ""),
    content: typeof ref.content === "string" ? ref.content : "",
  }));
}

function emptyBundle() {
  return { skill: null, references: [] };
}

function bundleState(bundle) {
  return {
    skill: skillState(bundle ? bundle.skill : null),
    references: referencesState(bundle ? bundle.references : []),
  };
}

function bundleRevision(bundle) {
  if (!bundle || !bundle.skill) return null;
  return stateRevision(bundleState(bundle));
}

function summarizeBundle(bundle) {
  if (!bundle || !bundle.skill) return { exists: false };
  const skill = bundle.skill;
  const refs = referencesState(bundle.references);
  return {
    exists: true,
    name: skill.name ?? "",
    source: skill.source ?? null,
    agents: Array.isArray(skill.agents) ? skill.agents.map((role) => String(role)) : [],
    contentChars: typeof skill.content === "string" ? skill.content.length : 0,
    references: refs.length,
  };
}

function bundleBytes(bundle) {
  if (!bundle || !bundle.skill || typeof bundle.skill.content !== "string") return 0;
  return byteLength(bundle.skill.content);
}

async function loadSkillBundle(ctx, name) {
  try {
    const res = await ctx.host.rpc("getSkill", { name });
    if (!isObject(res)) return emptyBundle();
    const skill = isObject(res.skill) ? res.skill : null;
    if (!skill) return emptyBundle();
    const references = Array.isArray(res.references) ? res.references : [];
    return { skill, references };
  } catch (error) {
    const message = error && typeof error.message === "string" ? error.message : "";
    if (/Skill\s*不存在|not\s+found|不存在/i.test(message)) return emptyBundle();
    throw error;
  }
}

async function safePostLoad(ctx, name) {
  try {
    return { bundle: await loadSkillBundle(ctx, name), error: null };
  } catch (error) {
    return { bundle: emptyBundle(), error: wrapHostError(error, "HOST_ERROR").message };
  }
}

function fitPaged({ items, offset, limit, baseWarnings, buildReceipt, paginatedWarning }) {
  let kept = items.slice(offset, offset + limit);
  let trimmedByBudget = false;
  const make = () => {
    const nextOffset = offset + kept.length < items.length ? offset + kept.length : null;
    const truncated = nextOffset !== null || trimmedByBudget;
    const warnings = baseWarnings.slice();
    if (truncated) warnings.push(paginatedWarning);
    const receipt = buildReceipt(kept, { nextOffset, truncated, warnings });
    return redactSecrets(receipt);
  };
  let receipt = make();
  let guard = 0;
  while (byteLength(JSON.stringify(receipt)) > RESP_BUDGET && kept.length > 0) {
    kept = kept.slice(0, -1);
    trimmedByBudget = true;
    receipt = make();
    guard += 1;
    if (guard > items.length + 5) break;
  }
  return receipt;
}

async function saveSnapshot(ctx, selector, payload, revisionBefore) {
  const store = ctx.resourceSnapshots;
  if (!store || typeof store.save !== "function") {
    throw new HostError("resource snapshot store is unavailable; refusing to write without a snapshot", {
      errorCode: "SNAPSHOT_FAILED",
    });
  }
  return await store.save({
    domain: selector.domain,
    target: selector.target,
    scope: selector.scope,
    payload,
    revisionBefore,
  });
}

async function removeSnapshotQuietly(ctx, selector, stamp) {
  try {
    const store = ctx.resourceSnapshots;
    if (store && typeof store.remove === "function") await store.remove(selector, stamp);
  } catch {
    // The original write error is more useful than a cleanup failure.
  }
}

function selectorFor(target, info) {
  const scope = info.scope === "global" ? "global" : info.scope === "session" ? "session:" + info.sessionId : "card:" + info.card;
  return { domain: "skill", target, scope };
}

function scopeFields(info) {
  return info.scope === "session" ? { sessionId: info.sessionId } : info.scope === "card" ? { card: info.card } : {};
}

function hostWarnings(result) {
  if (!isObject(result) || !Array.isArray(result.warnings)) return [];
  return result.warnings.filter((item) => typeof item === "string" && item.length > 0);
}

function buildWriteReceipt({ action, info, target, stamp, revisionBefore, revisionAfter, changed, verified, problems, summaryBefore, summaryAfter, bytesBefore, bytesAfter, rawEqual, writeResult }) {
  const warnings = [localRevisionWarning()];
  for (const warning of hostWarnings(writeResult)) warnings.push(warning);
  for (const problem of problems) warnings.push("写后校验失败：" + problem);
  return {
    ok: true,
    action,
    scope: info.scope,
    ...scopeFields(info),
    target,
    snapshot: stamp,
    revisionBefore: revisionBefore ?? null,
    revisionAfter: revisionAfter ?? null,
    revisionTracked: false,
    changed: Boolean(changed),
    verified: Boolean(verified),
    undoSupported: false,
    summaryBefore,
    summaryAfter,
    bytesBefore: typeof bytesBefore === "number" ? bytesBefore : 0,
    bytesAfter: typeof bytesAfter === "number" ? bytesAfter : 0,
    rawEqual: rawEqual === undefined ? null : rawEqual,
    warnings,
  };
}

function finalizeWriteReceipt(receipt) {
  let safe = redactSecrets(receipt);
  let guard = 0;
  while (byteLength(JSON.stringify(safe)) > RESP_BUDGET && Array.isArray(safe.warnings) && safe.warnings.length > 0) {
    safe = { ...safe, warnings: safe.warnings.slice(0, -1) };
    guard += 1;
    if (guard > 200) break;
  }
  if (byteLength(JSON.stringify(safe)) > RESP_BUDGET) {
    safe = { ...safe, warnings: ["输出较大，警告已截断（truncated）"] };
  }
  return safe;
}

async function readList(ctx, args, info) {
  const { offset, limit } = parseListPaging(args);
  const summaries = await loadSkillSummaries(ctx);
  const revision = listRevision(summaries);
  const listWarnings = [localRevisionWarning()];
  if (summaries.some((summary) => summary.__clipped === true)) {
    listWarnings.push("部分 Skill 摘要的 description/purpose 过长，已截断（truncated）");
  }
  const receipt = fitPaged({
    items: summaries,
    offset,
    limit,
    baseWarnings: listWarnings,
    paginatedWarning: PAGINATED_WARNING,
    buildReceipt: (kept, state) => ({
      ok: true,
      action: "list",
      scope: info.scope,
      skills: kept,
      total: summaries.length,
      count: kept.length,
      offset,
      limit,
      nextOffset: state.nextOffset,
      truncated: state.truncated,
      revision,
      revisionTracked: false,
      warnings: state.warnings,
    }),
  });
  return toolResult(receipt);
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function clampSourceStart(text, offset) {
  if (offset > text.length) return offset;
  if (offset > 0 && offset < text.length && isLowSurrogate(text.charCodeAt(offset)) && isHighSurrogate(text.charCodeAt(offset - 1))) {
    return offset + 1;
  }
  return offset;
}

function computeSourceEnd(text, start, limit) {
  if (start >= text.length) return Math.min(start, text.length);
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

async function readGet(ctx, args, info) {
  const name = validateSkillName(args.name);
  const { offset, maxChars } = parseGetPaging(args);
  if (args.referencePath !== undefined && !isValidReferencePath(args.referencePath)) {
    throw invalidArgument("referencePath must be a relative Markdown path under references/");
  }
  const bundle = await loadSkillBundle(ctx, name);
  const base = [localRevisionWarning()];
  if (!bundle.skill) {
    const receipt = redactSecrets({
      ok: true,
      action: "get",
      scope: info.scope,
      ...scopeFields(info),
      name,
      found: false,
      skill: null,
      content: "",
      contentFrom: 0,
      contentTo: 0,
      contentTotalChars: 0,
      references: [],
      done: true,
      nextOffset: null,
      truncated: false,
      revision: null,
      revisionTracked: false,
      warnings: base,
    });
    return toolResult(receipt);
  }
  const revision = bundleRevision(bundle);
  const refs = referencesState(bundle.references);
  let sourceContent = typeof bundle.skill.content === "string" ? bundle.skill.content : "";
  let referencePath = null;
  if (args.referencePath !== undefined) {
    referencePath = args.referencePath;
    const foundRef = refs.find((ref) => ref.path === referencePath);
    if (!foundRef) throw invalidArgument("referencePath was not found in this Skill: " + referencePath);
    sourceContent = foundRef.content;
  }
  const total = sourceContent.length;
  const from = clampSourceStart(sourceContent, offset);
  const meta = skillMeta(bundle.skill);
  const refsMeta = refs.map((ref) => ({ path: ref.path, chars: ref.content.length }));
  const build = (len) => {
    const to = from >= total ? Math.max(from, total) : computeSourceEnd(sourceContent, from, len);
    const slice = from < total ? sourceContent.slice(from, to) : "";
    const done = to >= total;
    const truncated = !done;
    const warnings = base.slice();
    if (truncated) {
      warnings.push(
        "Skill 内容较大，已分页/截断返回（contentFrom=" + from + "，contentTo=" + to + "，contentTotalChars=" + total + "；请使用 nextOffset 继续读取）",
      );
    }
    return redactSecrets({
      ok: true,
      action: "get",
      scope: info.scope,
      ...scopeFields(info),
      name,
      found: true,
      skill: meta,
      ...(referencePath !== null ? { referencePath } : {}),
      content: slice,
      contentFrom: from,
      contentTo: to,
      contentTotalChars: total,
      references: refsMeta,
      done,
      nextOffset: done ? null : to,
      truncated,
      revision,
      revisionTracked: false,
      warnings,
    });
  };
  let len = from >= total ? 0 : Math.min(maxChars, total - from);
  let receipt = build(len);
  let guard = 0;
  while (byteLength(JSON.stringify(receipt)) > RESP_BUDGET && len > 1) {
    len = Math.max(1, Math.floor(len * 0.75));
    receipt = build(len);
    guard += 1;
    if (guard > 60) break;
  }
  return toolResult(receipt);
}

async function readDefaults(ctx, args, info) {
  const { offset, limit } = parseListPaging(args);
  if (info.scope !== "global" && info.scope !== "session") {
    throw methodNotAllowed("defaults 仅支持 scope=global 或 scope=session：宿主没有卡片范围的写作 Skill 设置 API");
  }
  const skills = await loadWritingDefaults(ctx, info);
  const revision = defaultsRevision(skills);
  const receipt = fitPaged({
    items: skills,
    offset,
    limit,
    baseWarnings: [localRevisionWarning()],
    paginatedWarning: PAGINATED_WARNING,
    buildReceipt: (kept, state) => ({
      ok: true,
      action: "defaults",
      scope: info.scope,
      ...scopeFields(info),
      skills: kept,
      total: skills.length,
      count: kept.length,
      offset,
      limit,
      nextOffset: state.nextOffset,
      truncated: state.truncated,
      revision,
      revisionTracked: false,
      warnings: state.warnings,
    }),
  });
  return toolResult(receipt);
}

async function readAssignments(ctx, args, info) {
  const { offset, limit } = parseListPaging(args);
  if (info.scope !== "global") {
    throw methodNotAllowed("assignments 仅支持 scope=global：宿主没有该范围的 Skill 分配查询 API");
  }
  const summaries = await loadSkillSummaries(ctx);
  const revision = listRevision(summaries);
  const assignments = summaries.map((item) => ({ name: item.name, agents: item.agents.slice() }));
  const receipt = fitPaged({
    items: assignments,
    offset,
    limit,
    baseWarnings: [localRevisionWarning()],
    paginatedWarning: PAGINATED_WARNING,
    buildReceipt: (kept, state) => ({
      ok: true,
      action: "assignments",
      scope: info.scope,
      assignments: kept,
      total: assignments.length,
      count: kept.length,
      offset,
      limit,
      nextOffset: state.nextOffset,
      truncated: state.truncated,
      revision,
      revisionTracked: false,
      warnings: state.warnings,
    }),
  });
  return toolResult(receipt);
}

async function writeEdit(ctx, args, info, expectedRevision) {
  const name = validateSkillName(args.name);
  const content = validateEditContent(args.content);
  const references = args.references !== undefined ? validateReferencesInput(args.references) : undefined;
  const target = "skill:" + name;
  const before = await loadSkillBundle(ctx, name);
  const beforeRevision = bundleRevision(before);
  assertRevision(beforeRevision, expectedRevision, { allowCreate: false, label: target });
  if (!before.skill) throw invalidArgument("Skill 不存在: " + name);
  const selector = selectorFor(target, info);
  const stamp = await saveSnapshot(ctx, selector, bundleState(before), beforeRevision);
  let writeResult;
  try {
    writeResult = await ctx.host.rpc("editSkill", {
      name,
      content,
      ...(references !== undefined ? { references } : {}),
    });
  } catch (error) {
    await removeSnapshotQuietly(ctx, selector, stamp);
    throw error;
  }
  const post = await safePostLoad(ctx, name);
  const problems = [];
  if (post.error) problems.push("写后回读失败：" + post.error);
  const expectedContent = content.replace(BOM_RE, "");
  const expectedRefs = references !== undefined ? references : referencesState(before.references);
  if (!post.bundle.skill) {
    problems.push("写入后重新读取未找到 Skill");
  } else {
    if ((post.bundle.skill.content ?? "") !== expectedContent) {
      problems.push("写入后重新读取的 content 与写入请求不一致");
    }
    if (!isDeepStrictEqual(referencesState(post.bundle.references), referencesState(expectedRefs))) {
      problems.push("写入后重新读取的 references 与写入前/请求不一致");
    }
  }
  const afterRevision = bundleRevision(post.bundle);
  const rawEqual =
    isObject(writeResult) && isObject(writeResult.skill) && post.bundle.skill
      ? isDeepStrictEqual(skillState(writeResult.skill), skillState(post.bundle.skill))
      : null;
  const receipt = buildWriteReceipt({
    action: "edit",
    info,
    target,
    stamp,
    revisionBefore: beforeRevision,
    revisionAfter: afterRevision,
    changed: !isDeepStrictEqual(bundleState(before), bundleState(post.bundle)),
    verified: problems.length === 0,
    problems,
    summaryBefore: summarizeBundle(before),
    summaryAfter: summarizeBundle(post.bundle),
    bytesBefore: bundleBytes(before),
    bytesAfter: bundleBytes(post.bundle),
    rawEqual,
    writeResult,
  });
  return toolResult(finalizeWriteReceipt(receipt));
}

async function writeAssign(ctx, args, info, expectedRevision) {
  const name = validateSkillName(args.name);
  const agents = normalizeAgentsInput(args.agents);
  const target = "skill:" + name;
  const before = await loadSkillBundle(ctx, name);
  const beforeRevision = bundleRevision(before);
  assertRevision(beforeRevision, expectedRevision, { allowCreate: false, label: target });
  if (!before.skill) throw invalidArgument("Skill 不存在: " + name);
  const selector = selectorFor(target, info);
  const stamp = await saveSnapshot(ctx, selector, bundleState(before), beforeRevision);
  let writeResult;
  try {
    writeResult = await ctx.host.rpc("assignSkill", { name, agents });
  } catch (error) {
    await removeSnapshotQuietly(ctx, selector, stamp);
    throw error;
  }
  const post = await safePostLoad(ctx, name);
  const problems = [];
  if (post.error) problems.push("写后回读失败：" + post.error);
  if (!post.bundle.skill) {
    problems.push("写入后重新读取未找到 Skill");
  } else {
    const expectedSkill = { ...skillState(before.skill), agents: agents.slice() };
    if (!isDeepStrictEqual(skillState(post.bundle.skill), expectedSkill)) {
      problems.push("写入后重新读取的 Skill 字段/agents 与预期不一致");
    }
    if (!isDeepStrictEqual(referencesState(post.bundle.references), referencesState(before.references))) {
      problems.push("写入后重新读取的 references 与写入前不一致");
    }
  }
  const afterRevision = bundleRevision(post.bundle);
  const rawEqual =
    isObject(writeResult) && isObject(writeResult.skill) && post.bundle.skill
      ? isDeepStrictEqual(skillState(writeResult.skill), skillState(post.bundle.skill))
      : null;
  const receipt = buildWriteReceipt({
    action: "assign",
    info,
    target,
    stamp,
    revisionBefore: beforeRevision,
    revisionAfter: afterRevision,
    changed: !isDeepStrictEqual(bundleState(before), bundleState(post.bundle)),
    verified: problems.length === 0,
    problems,
    summaryBefore: summarizeBundle(before),
    summaryAfter: summarizeBundle(post.bundle),
    bytesBefore: bundleBytes(before),
    bytesAfter: bundleBytes(post.bundle),
    rawEqual,
    writeResult,
  });
  return toolResult(finalizeWriteReceipt(receipt));
}

async function writeDelete(ctx, args, info, expectedRevision) {
  const name = validateSkillName(args.name);
  const target = "skill:" + name;
  const before = await loadSkillBundle(ctx, name);
  const beforeRevision = bundleRevision(before);
  assertRevision(beforeRevision, expectedRevision, { allowCreate: false, label: target });
  if (!before.skill) throw invalidArgument("Skill 不存在: " + name);
  const selector = selectorFor(target, info);
  const stamp = await saveSnapshot(ctx, selector, bundleState(before), beforeRevision);
  let writeResult;
  try {
    writeResult = await ctx.host.rpc("deleteSkill", { name });
  } catch (error) {
    await removeSnapshotQuietly(ctx, selector, stamp);
    throw error;
  }
  const post = await safePostLoad(ctx, name);
  const problems = [];
  if (post.error) problems.push("写后回读失败：" + post.error);
  if (post.bundle.skill) problems.push("删除后重新读取仍找到 Skill");
  const afterRevision = bundleRevision(post.bundle);
  const rawEqual =
    isObject(writeResult) && Object.prototype.hasOwnProperty.call(writeResult, "deleted")
      ? writeResult.deleted === true && !post.bundle.skill
      : null;
  const receipt = buildWriteReceipt({
    action: "delete",
    info,
    target,
    stamp,
    revisionBefore: beforeRevision,
    revisionAfter: afterRevision,
    changed: Boolean(before.skill) && !post.bundle.skill,
    verified: problems.length === 0,
    problems,
    summaryBefore: summarizeBundle(before),
    summaryAfter: summarizeBundle(post.bundle),
    bytesBefore: bundleBytes(before),
    bytesAfter: bundleBytes(post.bundle),
    rawEqual,
    writeResult,
  });
  return toolResult(finalizeWriteReceipt(receipt));
}

function summarizeWritingSettings(skills) {
  return {
    skills: skills.map((item) => ({ name: item.name, enabled: item.enabled })),
    count: skills.length,
  };
}

async function writeSetDefault(ctx, args, info, expectedRevision) {
  const name = validateSkillName(args.name);
  if (typeof args.enabled !== "boolean") throw invalidArgument("enabled must be a boolean");
  const enabled = args.enabled;
  const target = info.scope === "global" ? "default-writing" : "conversation-writing";
  const before = await loadWritingDefaults(ctx, info);
  const beforeRevision = defaultsRevision(before);
  assertRevision(beforeRevision, expectedRevision, { allowCreate: false, label: target });
  const selector = selectorFor(target, info);
  const stamp = await saveSnapshot(ctx, selector, { skills: before }, beforeRevision);
  let writeResult;
  try {
    if (info.scope === "global") {
      writeResult = await ctx.host.rpc("setDefaultWritingSkill", { name, enabled });
    } else {
      writeResult = await ctx.host.rpc("setConversationWritingSkill", {
        sessionId: info.sessionId,
        name,
        enabled,
      });
    }
  } catch (error) {
    await removeSnapshotQuietly(ctx, selector, stamp);
    throw error;
  }
  let after = [];
  let postError = null;
  try {
    after = await loadWritingDefaults(ctx, info);
  } catch (error) {
    postError = wrapHostError(error, "HOST_ERROR").message;
  }
  const expected = before.map((item) => (item.name === name ? { ...item, enabled } : item));
  const problems = [];
  if (postError) problems.push("写后回读失败：" + postError);
  const matched = !postError && isDeepStrictEqual(after, expected);
  if (!postError && !matched) problems.push("写入后重新读取的写作 Skill 设置与请求不一致（name/enabled）");
  const afterRevision = postError ? null : defaultsRevision(after);
  const rawEqual = postError ? false : matched;
  const receipt = buildWriteReceipt({
    action: "set-default",
    info,
    target,
    stamp,
    revisionBefore: beforeRevision,
    revisionAfter: afterRevision,
    changed: !isDeepStrictEqual(before, after),
    verified: problems.length === 0,
    problems,
    summaryBefore: summarizeWritingSettings(before),
    summaryAfter: summarizeWritingSettings(after),
    bytesBefore: byteLength(JSON.stringify(before)),
    bytesAfter: byteLength(JSON.stringify(after)),
    rawEqual,
    writeResult,
  });
  return toolResult(finalizeWriteReceipt(receipt));
}

async function writeImport(ctx, args, info, expectedRevision) {
  if (args.overwrite !== undefined && typeof args.overwrite !== "boolean") {
    throw invalidArgument("overwrite must be a boolean");
  }
  if (args.name !== undefined) validateSkillName(args.name);
  const hasTextProp = Object.prototype.hasOwnProperty.call(args, "text") && args.text !== undefined;
  const hasFileProp = Object.prototype.hasOwnProperty.call(args, "fileB64") && args.fileB64 !== undefined;
  if (hasTextProp && typeof args.text !== "string") throw invalidArgument("text must be a SKILL.md string");
  if (hasFileProp && typeof args.fileB64 !== "string") throw invalidArgument("fileB64 must be a base64 zip string");
  const hasText = typeof args.text === "string";
  const hasFile = typeof args.fileB64 === "string";
  if (hasText === hasFile) {
    throw invalidArgument("import requires exactly one of text (SKILL.md string) or fileB64 (zip base64)");
  }
  if (hasText && args.text.length === 0) throw invalidArgument("text must be a non-empty SKILL.md string");
  if (hasFile && (args.fileB64.length === 0 || !BASE64_RE.test(args.fileB64))) {
    throw invalidArgument("fileB64 must be a non-empty base64 string");
  }
  const overwrite = args.overwrite === true;
  const parsedTextName = hasText ? parseFrontmatterName(args.text) : null;
  if (args.name !== undefined && parsedTextName !== null && args.name !== parsedTextName) {
    throw invalidArgument("import name must match the SKILL.md frontmatter name when both are provided");
  }
  const knownName = args.name !== undefined ? args.name : parsedTextName;
  let target;
  let beforeBundle = emptyBundle();
  let beforeRevision = null;
  let beforeLibrary = null;
  let selector;
  let importArgs;
  let stamp;
  if (knownName) {
    target = "skill:" + knownName;
    beforeBundle = await loadSkillBundle(ctx, knownName);
    beforeRevision = bundleRevision(beforeBundle);
    assertRevision(beforeRevision, expectedRevision, { allowCreate: true, label: target });
    if (beforeBundle.skill && overwrite !== true) {
      throw conflictError("导入冲突：Skill 已存在（" + knownName + "）；如需覆盖请传 overwrite:true（overwrite）并重新读取 revision");
    }
    selector = selectorFor(target, info);
    importArgs = { overwrite, ...(hasText ? { text: args.text } : { fileB64: args.fileB64 }) };
    stamp = await saveSnapshot(ctx, selector, bundleState(beforeBundle), beforeRevision);
  } else {
    target = "skill-library";
    beforeLibrary = await loadSkillSummaries(ctx);
    beforeRevision = listRevision(beforeLibrary);
    assertRevision(beforeRevision, expectedRevision, { allowCreate: true, label: target });
    selector = selectorFor(target, info);
    importArgs = { overwrite, ...(hasText ? { text: args.text } : { fileB64: args.fileB64 }) };
    stamp = await saveSnapshot(ctx, selector, { skills: beforeLibrary }, beforeRevision);
  }
  let writeResult;
  try {
    writeResult = await ctx.host.rpc("importSkill", importArgs);
    if (isObject(writeResult) && writeResult.conflict === true) {
      throw conflictError(
        "导入冲突：宿主报告目标 Skill 已存在（" +
          (writeResult.name ?? knownName ?? "unknown") +
          "）；如需覆盖请传 overwrite:true（overwrite）并重新读取 revision",
      );
    }
  } catch (error) {
    await removeSnapshotQuietly(ctx, selector, stamp);
    throw error;
  }
  const skillResult = isObject(writeResult) && isObject(writeResult.skill) ? writeResult.skill : null;
  const actualName =
    skillResult && typeof skillResult.name === "string" && skillResult.name.length > 0
      ? skillResult.name
      : isObject(writeResult) && typeof writeResult.name === "string" && writeResult.name.length > 0
        ? writeResult.name
        : knownName;
  let post = { bundle: emptyBundle(), error: null };
  const problems = [];
  if (typeof actualName === "string" && actualName.length > 0) {
    post = await safePostLoad(ctx, actualName);
    if (post.error) problems.push("写后回读失败：" + post.error);
    if (!post.bundle.skill) {
      problems.push("写入后重新读取未找到导入的 Skill");
    } else {
      if (post.bundle.skill.name !== actualName) {
        problems.push("写入后重新读取的 Skill 名称与宿主返回不一致");
      }
      if (typeof skillResult?.content === "string" && post.bundle.skill.content !== skillResult.content) {
        problems.push("写入后重新读取的 content 与宿主返回不一致");
      }
    }
  } else {
    problems.push("宿主未返回可识别的导入 Skill 名称，无法完成写后回读校验");
  }
  const afterRevision = bundleRevision(post.bundle);
  const rawEqual =
    typeof skillResult?.content === "string" && post.bundle.skill
      ? post.bundle.skill.content === skillResult.content
      : null;
  const beforeSummary = knownName ? summarizeBundle(beforeBundle) : { exists: false };
  const afterSummary = summarizeBundle(post.bundle);
  const changed = knownName
    ? !isDeepStrictEqual(bundleState(beforeBundle), bundleState(post.bundle))
    : Boolean(post.bundle.skill);
  const receipt = buildWriteReceipt({
    action: "import",
    info,
    target,
    stamp,
    revisionBefore: beforeRevision,
    revisionAfter: afterRevision,
    changed,
    verified: problems.length === 0,
    problems,
    summaryBefore: beforeSummary,
    summaryAfter: afterSummary,
    bytesBefore: bundleBytes(beforeBundle),
    bytesAfter: bundleBytes(post.bundle),
    rawEqual,
    writeResult,
  });
  return toolResult(finalizeWriteReceipt(receipt));
}

async function handleRead(ctx, rawArgs) {
  const args = isObject(rawArgs) ? rawArgs : {};
  try {
    assertNoSecretKeys(args);
    const action = args.action;
    if (typeof action !== "string" || !READ_ACTIONS.includes(action)) {
      throw methodNotAllowed("action must be one of: " + READ_ACTIONS.join(", "));
    }
    const info = parseScope(args, { allowed: SCOPES });
    assertScopeParamConflicts(args, info);
    if (action === "list" || action === "get" || action === "assignments") {
      if (info.scope !== "global") {
        throw methodNotAllowed(
          action + " 仅支持 scope=global：宿主没有该范围的 Skill " + action + " API",
        );
      }
    }
    if (action === "defaults" && info.scope !== "global" && info.scope !== "session") {
      throw methodNotAllowed("defaults 仅支持 scope=global 或 scope=session：宿主没有卡片范围的写作 Skill 设置 API");
    }
    if (action === "list") return await readList(ctx, args, info);
    if (action === "get") return await readGet(ctx, args, info);
    if (action === "defaults") return await readDefaults(ctx, args, info);
    return await readAssignments(ctx, args, info);
  } catch (error) {
    throw wrapHostError(error, "HOST_ERROR");
  }
}

async function handleWrite(ctx, rawArgs) {
  const args = isObject(rawArgs) ? rawArgs : {};
  try {
    assertNoSecretKeys(args);
    const action = args.action;
    if (typeof action !== "string" || !WRITE_ACTIONS.includes(action)) {
      throw methodNotAllowed("action must be one of: " + WRITE_ACTIONS.join(", "));
    }
    const info = parseScope(args, { allowed: SCOPES });
    assertScopeParamConflicts(args, info);
    if ((action === "edit" || action === "import" || action === "delete" || action === "assign") && info.scope !== "global") {
      throw methodNotAllowed(
        action + " 仅支持 scope=global：宿主没有 " + info.scope + " 范围的 Skill " + action + " API",
      );
    }
    if (action === "set-default" && info.scope === "card") {
      throw methodNotAllowed("set-default 不支持 scope=card：宿主没有卡片范围的写作 Skill 设置 API");
    }
    const needsConfirm = info.scope === "global" || action === "delete" || action === "import";
    if (needsConfirm) {
      requireConfirm(args, "Skill " + action + " with scope=" + info.scope + " is a confirmed write");
    }
    const expectedRevision = readExpectedRevision(args);
    if (action === "edit") return await writeEdit(ctx, args, info, expectedRevision);
    if (action === "assign") return await writeAssign(ctx, args, info, expectedRevision);
    if (action === "delete") return await writeDelete(ctx, args, info, expectedRevision);
    if (action === "set-default") return await writeSetDefault(ctx, args, info, expectedRevision);
    return await writeImport(ctx, args, info, expectedRevision);
  } catch (error) {
    throw wrapHostError(error, "HOST_ERROR");
  }
}

const READ_SCOPE_ENUM = ["global", "session"];
const COMMON_SCOPE_PROP = {
  scope: {
    type: "string",
    enum: SCOPES,
    description: "必填显式作用域：global / session / card（Skill 库无宿主卡片/会话 API 的动作会明确拒绝为 METHOD_NOT_ALLOWED）",
  },
  sessionId: { type: "string", description: "scope=session 时必填的非空会话 ID" },
  card: { type: "string", description: "scope=card 时必填的 cards/<name>.json 路径（该域多数动作不支持）" },
};

export const tools = (ctx) => [
  {
    name: "tavern_skill_read",
    description:
      "读取酒馆 Skill 库（只读）：支持 action=list 列出全局 Skill 摘要（宿主 listSkills），action=get 读取单个 Skill 内容与参考文件清单（宿主 getSkill，支持大文本分页与 referencePath），action=defaults 读取写作默认启用设置（global=getDefaultWritingSkills，session=getConversationWritingSkills），action=assignments 读取全局角色分配（从 listSkills 摘要派生）。每个动作必须显式传 scope；宿主不提供卡片/会话范围的库查询时必须 METHOD_NOT_ALLOWED；宿主不返回 revision 时使用 stateRevision 本地计算并标记 revisionTracked:false；响应控制在 30720 字节内，超限时截断/分页并给出 warnings。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: READ_ACTIONS, description: "读取动作" },
        ...COMMON_SCOPE_PROP,
        name: { type: "string", description: "Skill 名称（action=get 必填）" },
        referencePath: { type: "string", description: "action=get 可选：读取指定 references/*.md 参考文件内容" },
        offset: { type: "integer", minimum: 0, description: "分页偏移（list/assignments/defaults 为条目偏移，get 为字符偏移）" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "列表分页条目数（1-100）" },
        maxChars: { type: "integer", minimum: 1, maximum: 100000, description: "get 单页最大字符数（默认 12000）" },
      },
      required: ["action", "scope"],
    },
    handler: async (rawArgs) => await handleRead(ctx, rawArgs),
  },
  {
    name: "tavern_skill_write",
    description:
      "写入酒馆 Skill 库（高风险写操作）：action=edit 编辑已有 Skill 内容/参考文件（editSkill）；action=import 导入 SKILL.md 文本或 zip base64（importSkill，冲突需 overwrite:true）；action=delete 删除 Skill（deleteSkill）；action=assign 设置卡片/前台/后台角色分配（assignSkill）；action=set-default 切换写作默认启用（global=setDefaultWritingSkill，session=setConversationWritingSkill）。所有写动作必须显式传 scope 和 expectedRevision（仅新建/import 目标不存在时用 null）；scope=global 以及 delete/import 必须 confirm:true；所有写前保存资源快照、失败回滚清除快照、写后回读校验并如实返回 verified/changed/revisionTracked:false/warnings/undoSupported:false；宿主不支持的动作或作用域返回 METHOD_NOT_ALLOWED，不接受任何密钥字段。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: WRITE_ACTIONS, description: "写入动作" },
        ...COMMON_SCOPE_PROP,
        confirm: { type: "boolean", description: "scope=global 写操作以及 delete/import 必须为 true" },
        expectedRevision: {
          type: ["string", "null"],
          description: "必填：reads 返回的 sha256 revision（严格相等），仅 import 新建时可用 null",
        },
        name: { type: "string", description: "Skill 名称（edit/assign/delete/set-default 必填；import 可选目标名）" },
        content: { type: "string", description: "edit 必填：完整 SKILL.md 文本（≤100000 字符）" },
        references: {
          type: "array",
          items: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
          description: "edit 可选：references/*.md 参考文件数组（≤30）",
        },
        agents: {
          type: "array",
          items: { type: "string", enum: ROLES },
          description: "assign 必填：角色列表（card/foreground/background）",
        },
        enabled: { type: "boolean", description: "set-default 必填：是否启用该写作 Skill" },
        text: { type: "string", description: "import 二选一：SKILL.md 文本内容（含 frontmatter）" },
        fileB64: { type: "string", description: "import 二选一：zip 文件 base64（仅提取 .md）" },
        overwrite: { type: "boolean", description: "import 可选：目标已存在时是否覆盖（默认 false）" },
      },
      required: ["action", "scope", "expectedRevision"],
    },
    handler: async (rawArgs) => await handleWrite(ctx, rawArgs),
  },
];
