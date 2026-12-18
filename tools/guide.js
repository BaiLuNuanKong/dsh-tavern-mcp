import { HostError } from "../lib/host.js";
import {
  parseScope,
  requireConfirm,
  assertRevision,
  stateRevision,
  redactSecrets,
  isSecretKey,
  invalidArgument,
} from "../lib/guards.js";
import { BUDGET, toolResult } from "../lib/budget.js";

export const domain = "guide";

const RESP_BUDGET = BUDGET - 2048;
const READ_ACTIONS = ["list", "get"];
const WRITE_ACTIONS = ["save", "delete", "load-session", "add-session", "remove-session"];
const SCOPES = ["global", "session"];
const ACTION_SCOPES = {
  save: ["global", "session"],
  delete: ["global"],
  "load-session": ["session"],
  "add-session": ["session"],
  "remove-session": ["session"],
};
const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 20;
const MAX_NAME_CHARS = 80;
const MAX_GUIDE_CHARS = 2000;
const MAX_GUIDES = 20;
const REVISION_RE = /^sha256:[0-9a-f]{64}$/;
const DOMAIN = "guide";

const REVISION_WARNING =
  "宿主 Guide RPC 不支持原生 revision 乐观锁；expectedRevision 由本工具按写前读取状态计算校验，宿主侧并发修改只能在写后重读时发现。";
const TRUNCATION_WARNING =
  "响应超出 30720 字节预算，已截断部分条目或文本；请使用 offset/nextOffset 分页，或缩小 limit 后重新读取。";

const methodNotAllowed = (message) => new HostError(message, { errorCode: "METHOD_NOT_ALLOWED" });
const notFound = (message) => new HostError(message, { errorCode: "NOT_FOUND" });
const limitExceeded = (message) => new HostError(message, { errorCode: "LIMIT_EXCEEDED" });

function asArgs(rawArgs) {
  return rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function addWarning(warnings, message) {
  if (typeof message !== "string" || message.length === 0) return;
  if (!warnings.includes(message)) warnings.push(message);
}

function redactedText(value) {
  return String(redactSecrets(String(value ?? "")));
}

function wrapHostError(error, fallbackCode = "HOST_ERROR") {
  const rawMessage = String(error?.message ?? error ?? "");
  const message = redactedText(rawMessage);
  if (/方案已被修改|已变化|已删除或变化|刷新后重试/.test(rawMessage)) {
    return new HostError(message, { errorCode: "REVISION_CONFLICT", httpStatus: error?.httpStatus });
  }
  if (/已达上限/.test(rawMessage)) {
    return new HostError(message, { errorCode: "LIMIT_EXCEEDED", httpStatus: error?.httpStatus });
  }
  if (/不存在/.test(rawMessage)) {
    return new HostError(message, { errorCode: "NOT_FOUND", httpStatus: error?.httpStatus });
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
  if (!Object.hasOwn(args, "expectedRevision") || args.expectedRevision === undefined || args.expectedRevision === null || args.expectedRevision === "") {
    throw methodNotAllowed("expectedRevision is required for guide writes; read the current revision first");
  }
  const revision = args.expectedRevision;
  if (typeof revision !== "string" || !REVISION_RE.test(revision)) {
    throw invalidArgument("expectedRevision must be a sha256 revision returned by tavern_guide_read");
  }
  return revision;
}

function parseOffset(value) {
  if (value === undefined) return 0;
  if (!Number.isInteger(value) || value < 0) {
    throw invalidArgument("offset must be a non-negative integer");
  }
  return value;
}

function parseLimit(value) {
  if (value === undefined) return DEFAULT_LIMIT;
  if (!Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
    throw invalidArgument("limit must be an integer between 1 and " + MAX_LIMIT);
  }
  return value;
}

function requireId(value, label = "id") {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalidArgument(label + " must be a non-empty string");
  }
  return value.trim();
}

function requireName(value) {
  if (typeof value !== "string") throw invalidArgument("name must be a string");
  const name = value.trim();
  if (name.length < 1 || name.length > MAX_NAME_CHARS) {
    throw invalidArgument("name must be 1-" + MAX_NAME_CHARS + " characters after trimming");
  }
  return name;
}

function requireGuideTexts(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_GUIDES) {
    throw invalidArgument("guides must be an array containing 1-" + MAX_GUIDES + " non-empty strings");
  }
  return value.map((entry, index) => {
    if (typeof entry !== "string") throw invalidArgument("guides[" + index + "] must be a string");
    const text = entry.trim();
    if (text.length === 0) throw invalidArgument("guides[" + index + "] must not be empty");
    if (text.length > MAX_GUIDE_CHARS) {
      throw invalidArgument("guides[" + index + "] exceeds " + MAX_GUIDE_CHARS + " characters");
    }
    return text;
  });
}

function requireGuideText(value) {
  if (typeof value !== "string") throw invalidArgument("text must be a string");
  const text = value.trim();
  if (text.length === 0) throw invalidArgument("text must not be empty");
  if (text.length > MAX_GUIDE_CHARS) throw invalidArgument("text exceeds " + MAX_GUIDE_CHARS + " characters");
  return text;
}

function libraryItemView(item) {
  const guides = Array.isArray(item?.guides)
    ? item.guides.map((entry) => (typeof entry === "string" ? entry : typeof entry?.text === "string" ? entry.text : String(entry ?? "")))
    : [];
  const view = {
    id: String(item?.id ?? ""),
    name: String(item?.name ?? ""),
    guides,
    guideCount: guides.length,
    createdAt: item?.createdAt ?? null,
    revision: stateRevision(item ?? null),
    guidesTruncated: false,
  };
  if (item?.updatedAt !== undefined) view.updatedAt = item.updatedAt;
  return view;
}

function sessionGuideView(guide) {
  return {
    id: guide?.id ?? null,
    text: typeof guide?.text === "string" ? guide.text : String(guide?.text ?? ""),
    createdAt: guide?.createdAt ?? null,
  };
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function sliceCodeUnitsSafe(value, end) {
  const cut = Math.max(0, Math.min(end, value.length));
  if (cut > 0 && cut < value.length && isHighSurrogate(value.charCodeAt(cut - 1)) && isLowSurrogate(value.charCodeAt(cut))) {
    return value.slice(0, cut - 1);
  }
  return value.slice(0, cut);
}

function shrinkTextFields(payload, collect, mark) {
  let guard = 0;
  while (jsonBytes(payload) > RESP_BUDGET && guard < 2000) {
    guard++;
    let best = null;
    for (const entry of collect()) {
      const value = entry.get();
      if (typeof value === "string" && value.length > 4 && (!best || value.length > best.value.length)) {
        best = { set: entry.set, value };
      }
    }
    if (!best) break;
    const nextLength = Math.max(4, Math.floor(best.value.length * 0.6));
    best.set(sliceCodeUnitsSafe(best.value, nextLength));
    mark();
  }
}

async function readLibrary(ctx) {
  const result = await ctx.host.rpc("listGuideLibrary", {});
  return Array.isArray(result?.items) ? result.items : [];
}

async function readSessionGuides(ctx, sessionId) {
  const result = await ctx.host.rpc("getSession", { sessionId });
  if (!result || !result.view || typeof result.view !== "object") {
    const reason = typeof result?.emptyReason === "string" && result.emptyReason.length > 0 ? "：" + result.emptyReason : "";
    throw notFound("会话不存在或当前没有可读取的游玩会话" + reason);
  }
  const viewSessionId = result.view.sessionId;
  if (typeof viewSessionId === "string" && viewSessionId.length > 0 && viewSessionId !== sessionId) {
    throw new HostError("会话已变化，请刷新后重试", { errorCode: "REVISION_CONFLICT" });
  }
  return Array.isArray(result.view.guides) ? result.view.guides : [];
}

function saveSnapshot(ctx, selector, payload, revisionBefore) {
  return ctx.resourceSnapshots.save({
    domain: DOMAIN,
    target: selector.target,
    scope: selector.scope,
    revisionBefore,
    payload,
  });
}

function removeSnapshotQuietly(ctx, selector, stamp) {
  try {
    ctx.resourceSnapshots.remove({ domain: DOMAIN, target: selector.target, scope: selector.scope }, stamp);
  } catch {
    /* best effort cleanup after a failed write */
  }
}

function buildReceipt({ action, scope, sessionId, beforeRevision, afterRevision, snapshot, result, verified, warnings, truncated }) {
  return {
    ok: true,
    action,
    scope,
    ...(scope === "session" ? { sessionId } : {}),
    verified: verified === true,
    warnings,
    undoSupported: false,
    revisionTracked: false,
    beforeRevision: beforeRevision ?? null,
    afterRevision: afterRevision ?? null,
    snapshot: {
      stamp: snapshot.stamp,
      domain: DOMAIN,
      target: snapshot.target,
      scope: snapshot.scope,
      revisionBefore: snapshot.revisionBefore,
    },
    result,
    truncated: truncated === true,
  };
}

function trimWriteReceipt(receipt) {
  const collect = () => {
    const entries = [];
    const result = receipt.result && typeof receipt.result === "object" ? receipt.result : null;
    if (!result) return entries;
    const item = result.item;
    if (item && Array.isArray(item.guides)) {
      for (let i = 0; i < item.guides.length; i++) {
        entries.push({
          get: () => item.guides[i],
          set: (value) => { item.guides[i] = value; },
        });
      }
    }
    if (Array.isArray(result.guides)) {
      for (const guide of result.guides) {
        if (guide && typeof guide === "object" && typeof guide.text === "string") {
          entries.push({
            get: () => guide.text,
            set: (value) => { guide.text = value; },
          });
        }
      }
    }
    return entries;
  };
  shrinkTextFields(receipt, collect, () => {
    receipt.truncated = true;
    if (receipt.result?.item) receipt.result.item.guidesTruncated = true;
    if (receipt.result && typeof receipt.result === "object") receipt.result.guidesTruncated = true;
    addWarning(receipt.warnings, TRUNCATION_WARNING);
  });
  if (jsonBytes(receipt) > RESP_BUDGET) {
    receipt.result = { truncated: true, summary: "写入结果过大已截断；请重新读取当前状态确认结果。" };
    receipt.truncated = true;
    addWarning(receipt.warnings, TRUNCATION_WARNING);
  }
  return receipt;
}

// ---------------------------------------------------------------------------
// Read handlers
// ---------------------------------------------------------------------------

async function readGlobalList(ctx, { offset, limit }) {
  const items = await readLibrary(ctx);
  const rawSlice = items.slice(offset, offset + limit);
  const payload = {
    ok: true,
    action: "list",
    scope: "global",
    revision: stateRevision(items),
    revisionTracked: false,
    total: items.length,
    offset,
    limit,
    count: rawSlice.length,
    items: rawSlice.map(libraryItemView),
    nextOffset: null,
    truncated: false,
    warnings: [],
  };
  const recalcNext = () => {
    payload.count = payload.items.length;
    payload.nextOffset = offset + payload.items.length < items.length ? offset + payload.items.length : null;
  };
  recalcNext();
  while (jsonBytes(payload) > RESP_BUDGET && payload.items.length > 1) {
    payload.items.pop();
    payload.truncated = true;
    addWarning(payload.warnings, TRUNCATION_WARNING);
    recalcNext();
  }
  if (jsonBytes(payload) > RESP_BUDGET) {
    shrinkTextFields(
      payload,
      () => payload.items.flatMap((item) => item.guides.map((_, i) => ({
        get: () => item.guides[i],
        set: (value) => { item.guides[i] = value; },
      }))),
      () => {
        for (const item of payload.items) item.guidesTruncated = true;
        payload.truncated = true;
        addWarning(payload.warnings, TRUNCATION_WARNING);
      },
    );
  }
  recalcNext();
  return payload;
}

async function readGlobalGet(ctx, id) {
  const items = await readLibrary(ctx);
  const raw = items.find((item) => item?.id === id);
  if (!raw) throw notFound("Guide 方案不存在: " + id);
  const payload = {
    ok: true,
    action: "get",
    scope: "global",
    revision: stateRevision(items),
    revisionTracked: false,
    item: libraryItemView(raw),
    truncated: false,
    warnings: [],
  };
  if (jsonBytes(payload) > RESP_BUDGET) {
    shrinkTextFields(
      payload,
      () => [
        { get: () => payload.item.name, set: (value) => { payload.item.name = value; } },
        ...payload.item.guides.map((_, i) => ({
          get: () => payload.item.guides[i],
          set: (value) => { payload.item.guides[i] = value; },
        })),
      ],
      () => {
        payload.item.guidesTruncated = true;
        payload.truncated = true;
        addWarning(payload.warnings, TRUNCATION_WARNING);
      },
    );
  }
  return payload;
}

async function readSessionList(ctx, sessionId, { offset, limit }) {
  const guides = await readSessionGuides(ctx, sessionId);
  const rawSlice = guides.slice(offset, offset + limit);
  const payload = {
    ok: true,
    action: "list",
    scope: "session",
    sessionId,
    revision: stateRevision(guides),
    revisionTracked: false,
    total: guides.length,
    offset,
    limit,
    count: rawSlice.length,
    guides: rawSlice.map(sessionGuideView),
    nextOffset: null,
    truncated: false,
    warnings: [],
  };
  const recalcNext = () => {
    payload.count = payload.guides.length;
    payload.nextOffset = offset + payload.guides.length < guides.length ? offset + payload.guides.length : null;
  };
  recalcNext();
  while (jsonBytes(payload) > RESP_BUDGET && payload.guides.length > 1) {
    payload.guides.pop();
    payload.truncated = true;
    addWarning(payload.warnings, TRUNCATION_WARNING);
    recalcNext();
  }
  if (jsonBytes(payload) > RESP_BUDGET) {
    shrinkTextFields(
      payload,
      () => payload.guides.map((guide) => ({
        get: () => guide.text,
        set: (value) => { guide.text = value; },
      })),
      () => {
        payload.truncated = true;
        addWarning(payload.warnings, TRUNCATION_WARNING);
      },
    );
  }
  recalcNext();
  return payload;
}

async function readSessionGet(ctx, sessionId, { id, index }) {
  const guides = await readSessionGuides(ctx, sessionId);
  let position;
  if (id !== undefined) {
    position = guides.findIndex((guide) => guide?.id === id);
    if (position < 0) throw notFound("本局 Guide 不存在: " + id);
  } else {
    position = index;
    if (position < 0 || position >= guides.length) {
      throw notFound("Guide 序号无效: " + index);
    }
  }
  const payload = {
    ok: true,
    action: "get",
    scope: "session",
    sessionId,
    revision: stateRevision(guides),
    revisionTracked: false,
    total: guides.length,
    index: position,
    guide: sessionGuideView(guides[position]),
    truncated: false,
    warnings: [],
  };
  if (jsonBytes(payload) > RESP_BUDGET) {
    shrinkTextFields(
      payload,
      () => [{ get: () => payload.guide.text, set: (value) => { payload.guide.text = value; } }],
      () => {
        payload.guide.truncated = true;
        payload.truncated = true;
        addWarning(payload.warnings, TRUNCATION_WARNING);
      },
    );
  }
  return payload;
}

// ---------------------------------------------------------------------------
// Write handlers
// ---------------------------------------------------------------------------

async function writeSaveGlobal(ctx, args, expectedRevision) {
  const id = requireId(args.id);
  const hasName = args.name !== undefined;
  const hasGuides = args.guides !== undefined;
  if (!hasName && !hasGuides) {
    throw invalidArgument("save scope=global requires name and/or guides to update");
  }
  const name = hasName ? requireName(args.name) : undefined;
  const guides = hasGuides ? requireGuideTexts(args.guides) : undefined;
  requireConfirm(args, "scope=global save modifies the shared Guide library");

  const beforeItems = await readLibrary(ctx);
  const beforeRevision = stateRevision(beforeItems);
  assertRevision(beforeRevision, expectedRevision, { label: "guide global" });
  const target = beforeItems.find((item) => item?.id === id);
  if (!target) throw notFound("Guide 方案不存在: " + id);

  const selector = { target: "library", scope: "global" };
  const revisionBefore = stateRevision(beforeItems);
  const stamp = saveSnapshot(ctx, selector, { items: beforeItems }, revisionBefore);
  const input = { id, expected: target };
  if (hasName) input.name = name;
  if (hasGuides) input.guides = guides;

  let writeResult;
  try {
    writeResult = await ctx.host.rpc("updateGuideLibrary", input);
  } catch (error) {
    removeSnapshotQuietly(ctx, selector, stamp);
    throw wrapHostError(error);
  }

  const warnings = [REVISION_WARNING];
  let verified = false;
  let afterRevision = null;
  let returned = writeResult?.item ?? null;
  let reReadItem = null;
  try {
    const postItems = await readLibrary(ctx);
    afterRevision = stateRevision(postItems);
    reReadItem = postItems.find((item) => item?.id === id) ?? null;
    verified = Boolean(reReadItem) && Boolean(returned) && JSON.stringify(reReadItem) === JSON.stringify(returned);
    if (!verified) addWarning(warnings, "写后重读校验失败：指导库内容与写入返回不一致，写前快照已保留。");
  } catch (error) {
    addWarning(warnings, "写后重读校验失败：" + redactedText(error?.message ?? error) + "；写前快照已保留。");
  }
  const item = reReadItem ?? returned;
  const result = item ? { item } : {};
  return trimWriteReceipt(buildReceipt({
    action: "save",
    scope: "global",
    beforeRevision,
    afterRevision,
    snapshot: { stamp, target: selector.target, scope: selector.scope, revisionBefore },
    result,
    verified,
    warnings,
  }));
}

async function writeSaveSession(ctx, args, sessionId, expectedRevision) {
  const name = requireName(args.name);
  requireConfirm(args, "saving session guides creates a new item in the shared global Guide library");

  const beforeGuides = await readSessionGuides(ctx, sessionId);
  const beforeRevision = stateRevision(beforeGuides);
  assertRevision(beforeRevision, expectedRevision, { label: "guide session" });
  if (beforeGuides.length === 0) {
    throw invalidArgument("当前会话没有可保存的 Guide 指导（需要 1-20 条）");
  }
  if (beforeGuides.length > MAX_GUIDES) {
    throw invalidArgument("当前会话 Guide 超过 " + MAX_GUIDES + " 条上限，无法保存到指导库");
  }
  for (let i = 0; i < beforeGuides.length; i++) {
    const text = typeof beforeGuides[i]?.text === "string" ? beforeGuides[i].text.trim() : "";
    if (text.length === 0) throw invalidArgument("会话第 " + (i + 1) + " 条 Guide 内容为空，无法保存");
    if (text.length > MAX_GUIDE_CHARS) throw invalidArgument("会话第 " + (i + 1) + " 条 Guide 超过 " + MAX_GUIDE_CHARS + " 字，无法保存");
  }

  const beforeItems = await readLibrary(ctx);
  const selector = { target: "library", scope: "global" };
  const revisionBefore = stateRevision(beforeItems);
  const stamp = saveSnapshot(ctx, selector, { items: beforeItems }, revisionBefore);

  let writeResult;
  try {
    writeResult = await ctx.host.rpc("saveGuideLibrary", { sessionId, name });
  } catch (error) {
    removeSnapshotQuietly(ctx, selector, stamp);
    throw wrapHostError(error);
  }

  const warnings = [REVISION_WARNING];
  let verified = false;
  let afterRevision = null;
  const returned = writeResult?.item ?? null;
  let reReadItem = null;
  try {
    const postItems = await readLibrary(ctx);
    afterRevision = stateRevision(postItems);
    reReadItem = returned?.id ? postItems.find((item) => item?.id === returned.id) ?? null : null;
    verified = Boolean(reReadItem) && Boolean(returned) && JSON.stringify(reReadItem) === JSON.stringify(returned);
    if (!verified) addWarning(warnings, "写后重读校验失败：全局指导库未找到与写入返回一致的新方案，写前快照已保留。");
  } catch (error) {
    addWarning(warnings, "写后重读校验失败：" + redactedText(error?.message ?? error) + "；写前快照已保留。");
  }
  const item = reReadItem ?? returned;
  const result = item ? { item } : {};
  return trimWriteReceipt(buildReceipt({
    action: "save",
    scope: "session",
    sessionId,
    beforeRevision,
    afterRevision,
    snapshot: { stamp, target: selector.target, scope: selector.scope, revisionBefore },
    result,
    verified,
    warnings,
  }));
}

async function writeDeleteGlobal(ctx, args, expectedRevision) {
  const id = requireId(args.id);
  requireConfirm(args, "scope=global delete removes a Guide library item");

  const beforeItems = await readLibrary(ctx);
  const beforeRevision = stateRevision(beforeItems);
  assertRevision(beforeRevision, expectedRevision, { label: "guide global" });
  const target = beforeItems.find((item) => item?.id === id);
  if (!target) throw notFound("Guide 方案不存在: " + id);

  const selector = { target: "library", scope: "global" };
  const revisionBefore = stateRevision(beforeItems);
  const stamp = saveSnapshot(ctx, selector, { items: beforeItems }, revisionBefore);

  try {
    await ctx.host.rpc("deleteGuideLibrary", { id, expected: target });
  } catch (error) {
    removeSnapshotQuietly(ctx, selector, stamp);
    throw wrapHostError(error);
  }

  const warnings = [REVISION_WARNING];
  let verified = false;
  let afterRevision = null;
  try {
    const postItems = await readLibrary(ctx);
    afterRevision = stateRevision(postItems);
    verified = !postItems.some((item) => item?.id === id);
    if (!verified) addWarning(warnings, "写后重读校验失败：已删除的方案仍存在于指导库中，写前快照已保留。");
  } catch (error) {
    addWarning(warnings, "写后重读校验失败：" + redactedText(error?.message ?? error) + "；写前快照已保留。");
  }
  return buildReceipt({
    action: "delete",
    scope: "global",
    beforeRevision,
    afterRevision,
    snapshot: { stamp, target: selector.target, scope: selector.scope, revisionBefore },
    result: { id, deleted: true },
    verified,
    warnings,
  });
}

async function writeLoadSession(ctx, args, sessionId, expectedRevision) {
  const id = requireId(args.id);
  requireConfirm(args, "load-session applies a Guide library item to the current session, changing its guides");

  const beforeGuides = await readSessionGuides(ctx, sessionId);
  const beforeRevision = stateRevision(beforeGuides);
  assertRevision(beforeRevision, expectedRevision, { label: "guide session" });
  const libraryItems = await readLibrary(ctx);
  const source = libraryItems.find((item) => item?.id === id);
  if (!source) throw notFound("指导方案不存在: " + id);
  const incomingTexts = Array.isArray(source.guides)
    ? source.guides.map((entry) => (typeof entry === "string" ? entry : String(entry?.text ?? "")))
    : [];

  const selector = { target: "session:" + sessionId, scope: "session" };
  const revisionBefore = stateRevision(beforeGuides);
  const stamp = saveSnapshot(ctx, selector, { sessionId, guides: beforeGuides }, revisionBefore);

  let writeResult;
  try {
    writeResult = await ctx.host.rpc("loadGuideLibrary", { sessionId, id });
  } catch (error) {
    removeSnapshotQuietly(ctx, selector, stamp);
    throw wrapHostError(error);
  }

  const warnings = [REVISION_WARNING];
  let verified = false;
  let afterRevision = null;
  const returned = writeResult?.guides;
  let postGuides = null;
  try {
    postGuides = await readSessionGuides(ctx, sessionId);
    afterRevision = stateRevision(postGuides);
    const consistent = Array.isArray(returned) && stateRevision(postGuides) === stateRevision(returned);
    const containsAll = incomingTexts.every((text) => postGuides.some((guide) => guide?.text === text));
    const grewOrMatched = postGuides.length >= beforeGuides.length && postGuides.length <= MAX_GUIDES;
    verified = consistent && containsAll && grewOrMatched;
    if (!verified) addWarning(warnings, "写后重读校验失败：会话 Guide 与载入结果不一致，写前快照已保留。");
  } catch (error) {
    addWarning(warnings, "写后重读校验失败：" + redactedText(error?.message ?? error) + "；写前快照已保留。");
  }
  const guides = postGuides ?? (Array.isArray(returned) ? returned : []);
  return trimWriteReceipt(buildReceipt({
    action: "load-session",
    scope: "session",
    sessionId,
    beforeRevision,
    afterRevision,
    snapshot: { stamp, target: selector.target, scope: selector.scope, revisionBefore },
    result: { guides, guideCount: guides.length },
    verified,
    warnings,
  }));
}

async function writeAddSession(ctx, args, sessionId, expectedRevision) {
  const text = requireGuideText(args.text);

  const beforeGuides = await readSessionGuides(ctx, sessionId);
  const beforeRevision = stateRevision(beforeGuides);
  assertRevision(beforeRevision, expectedRevision, { label: "guide session" });
  if (beforeGuides.length >= MAX_GUIDES) {
    throw limitExceeded("Guide 数量已达上限（" + MAX_GUIDES + " 条），无法继续添加");
  }

  const selector = { target: "session:" + sessionId, scope: "session" };
  const revisionBefore = stateRevision(beforeGuides);
  const stamp = saveSnapshot(ctx, selector, { sessionId, guides: beforeGuides }, revisionBefore);

  let writeResult;
  try {
    writeResult = await ctx.host.rpc("addGuide", { sessionId, text });
  } catch (error) {
    removeSnapshotQuietly(ctx, selector, stamp);
    throw wrapHostError(error);
  }

  const warnings = [REVISION_WARNING];
  let verified = false;
  let afterRevision = null;
  const returned = writeResult?.guides;
  let postGuides = null;
  try {
    postGuides = await readSessionGuides(ctx, sessionId);
    afterRevision = stateRevision(postGuides);
    verified = Array.isArray(returned)
      && stateRevision(postGuides) === stateRevision(returned)
      && postGuides.length === beforeGuides.length + 1
      && postGuides[postGuides.length - 1]?.text === text;
    if (!verified) addWarning(warnings, "写后重读校验失败：会话 Guide 与添加结果不一致，写前快照已保留。");
  } catch (error) {
    addWarning(warnings, "写后重读校验失败：" + redactedText(error?.message ?? error) + "；写前快照已保留。");
  }
  const guides = postGuides ?? (Array.isArray(returned) ? returned : []);
  return trimWriteReceipt(buildReceipt({
    action: "add-session",
    scope: "session",
    sessionId,
    beforeRevision,
    afterRevision,
    snapshot: { stamp, target: selector.target, scope: selector.scope, revisionBefore },
    result: { guides, guideCount: guides.length },
    verified,
    warnings,
  }));
}

async function writeRemoveSession(ctx, args, sessionId, expectedRevision) {
  let id;
  let index;
  if (args.id !== undefined) {
    id = requireId(args.id);
  }
  if (args.index !== undefined) {
    if (!Number.isInteger(args.index) || args.index < 0) {
      throw invalidArgument("index must be a non-negative integer");
    }
    index = args.index;
  }
  if (id === undefined && index === undefined) {
    throw invalidArgument("remove-session requires id or non-negative integer index");
  }
  requireConfirm(args, "remove-session deletes a guide from the current session");

  const beforeGuides = await readSessionGuides(ctx, sessionId);
  const beforeRevision = stateRevision(beforeGuides);
  assertRevision(beforeRevision, expectedRevision, { label: "guide session" });
  let position;
  if (id !== undefined) {
    position = beforeGuides.findIndex((guide) => guide?.id === id);
    if (position < 0) throw notFound("本局 Guide 不存在或已删除: " + id);
  } else {
    if (index >= beforeGuides.length) throw notFound("Guide 序号超出范围: " + index);
    position = index;
  }
  const target = beforeGuides[position];
  const targetId = typeof target?.id === "string" && target.id.length > 0 ? target.id : null;

  const selector = { target: "session:" + sessionId, scope: "session" };
  const revisionBefore = stateRevision(beforeGuides);
  const stamp = saveSnapshot(ctx, selector, { sessionId, guides: beforeGuides }, revisionBefore);
  const selection = targetId ? { id: targetId } : { index: position, expected: target };

  let writeResult;
  try {
    writeResult = await ctx.host.rpc("deleteGuide", { sessionId, ...selection });
  } catch (error) {
    removeSnapshotQuietly(ctx, selector, stamp);
    throw wrapHostError(error);
  }

  const warnings = [REVISION_WARNING];
  let verified = false;
  let afterRevision = null;
  const returned = writeResult?.guides;
  let postGuides = null;
  try {
    postGuides = await readSessionGuides(ctx, sessionId);
    afterRevision = stateRevision(postGuides);
    const expectedRemaining = [...beforeGuides.slice(0, position), ...beforeGuides.slice(position + 1)];
    const unchangedOthers = stateRevision(postGuides) === stateRevision(expectedRemaining);
    const consistent = Array.isArray(returned) && stateRevision(postGuides) === stateRevision(returned);
    const removed = targetId === null ? postGuides.length === beforeGuides.length - 1 : !postGuides.some((guide) => guide?.id === targetId);
    verified = unchangedOthers && consistent && removed;
    if (!verified) addWarning(warnings, "写后重读校验失败：会话 Guide 与删除结果不一致，写前快照已保留。");
  } catch (error) {
    addWarning(warnings, "写后重读校验失败：" + redactedText(error?.message ?? error) + "；写前快照已保留。");
  }
  const guides = postGuides ?? (Array.isArray(returned) ? returned : []);
  return trimWriteReceipt(buildReceipt({
    action: "remove-session",
    scope: "session",
    sessionId,
    beforeRevision,
    afterRevision,
    snapshot: { stamp, target: selector.target, scope: selector.scope, revisionBefore },
    result: { guides, guideCount: guides.length, removed: { id: targetId, index: position } },
    verified,
    warnings,
  }));
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

export const tools = (ctx) => [
  {
    name: "tavern_guide_read",
    description:
      "读取 Tavern Guide 指导方案库或当前会话的本局指导（宿主只读 RPC）。动作：list 读取指导方案列表或本局指导列表，按 offset/limit 分页并受 30720 字节响应预算约束，条目/文本截断会标记 truncated、guidesTruncated 与 warnings；get 读取指定方案或本局指定指导（scope=global 用 id；scope=session 用 id 或 index）。必须显式传 scope（global 或 session；session 还需 sessionId）。返回的 revision 由服务端基于读取状态计算（宿主 Guide RPC 不提供原生 revision），用于写操作 expectedRevision；敏感字段与凭据型文本会脱敏。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: READ_ACTIONS, description: "list：分页读取列表；get：读取单个方案或本局指导。" },
        scope: { type: "string", enum: SCOPES, description: "必填。global 读全局指导方案库；session 读当前会话本局指导，需同时提供 sessionId。" },
        sessionId: { type: "string", description: "scope=session 时必填的会话 id；scope=global 时不得提供。" },
        id: { type: "string", description: "get 时定位：scope=global 为方案 id；scope=session 为本局指导 id（与 index 二选一）。" },
        index: { type: "integer", minimum: 0, description: "get scope=session 可选：按本局指导序号（从 0 开始）定位。" },
        offset: { type: "integer", minimum: 0, description: "list 的条目起始偏移，默认 0。" },
        limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT, description: "list 每页条目数，默认 20，最多 100；仍受 30720 字节响应预算约束。" },
      },
      required: ["action", "scope"],
    },
    async handler(rawArgs) {
      const args = asArgs(rawArgs);
      assertNoSecretKeys(args);
      if (!READ_ACTIONS.includes(args.action)) {
        throw invalidArgument("不支持的 tavern_guide_read 动作；可用: " + READ_ACTIONS.join(", "));
      }
      const { scope, sessionId } = parseScope(args, { allowed: SCOPES });
      const offset = parseOffset(args.offset);
      const limit = parseLimit(args.limit);

      let wantsId;
      let wantsIndex;
      if (args.action === "get") {
        if (scope === "global") {
          wantsId = requireId(args.id);
        } else {
          const hasIdArg = args.id !== undefined;
          const hasIndexArg = args.index !== undefined;
          if (!hasIdArg && !hasIndexArg) {
            throw invalidArgument("get scope=session requires id or non-negative integer index");
          }
          if (hasIdArg) wantsId = requireId(args.id);
          if (hasIndexArg) {
            if (!Number.isInteger(args.index) || args.index < 0) {
              throw invalidArgument("index must be a non-negative integer");
            }
            wantsIndex = args.index;
          }
        }
      }

      let payload;
      try {
        if (args.action === "list") {
          payload = scope === "global"
            ? await readGlobalList(ctx, { offset, limit })
            : await readSessionList(ctx, sessionId, { offset, limit });
        } else {
          payload = scope === "global"
            ? await readGlobalGet(ctx, wantsId)
            : await readSessionGet(ctx, sessionId, { id: wantsId, index: wantsIndex });
        }
      } catch (error) {
        throw error instanceof HostError ? error : wrapHostError(error);
      }
      return toolResult(redactSecrets(payload));
    },
  },
  {
    name: "tavern_guide_write",
    description:
      "写入 Tavern Guide 指导方案库或当前会话本局指导（仅经宿主 RPC，不直接写盘）。动作：save（scope=global 修改现有方案名称/内容；scope=session 把本局指导另存为全局新方案）、delete（scope=global 删除方案）、load-session（把全局方案载入当前会话，合并去重）、add-session（向当前会话追加一条指导）、remove-session（从当前会话删除一条指导，按 id 或 index）。必须显式传 scope（global 或 session；session 还需 sessionId），并传 expectedRevision（来自 tavern_guide_read 的 revision；宿主无原生 revision，写前校验）。save、delete、load-session、remove-session 需 confirm:true；add-session 为非破坏性追加。写入前保存写前快照（失败自动清理，写后重读校验失败则保留），写后重读校验并如实返回 verified/warnings；宿主无自动回滚 RPC（undoSupported:false）。响应受 30720 字节预算约束。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: WRITE_ACTIONS, description: "save：保存/更新；delete：删除全局方案；load-session：载入到会话；add-session：追加本局指导；remove-session：删除本局指导。" },
        scope: { type: "string", enum: SCOPES, description: "必填。global 写全局方案库（save/delete）；session 写当前会话（save/load-session/add-session/remove-session，需 sessionId）。" },
        sessionId: { type: "string", description: "scope=session 时必填的会话 id；scope=global 时不得提供。" },
        id: { type: "string", description: "save/delete scope=global 必填：方案 id；load-session 必填：要载入的全局方案 id；remove-session：要删除的本局指导 id（与 index 二选一）。" },
        index: { type: "integer", minimum: 0, description: "remove-session 可选：要删除的本局指导序号（从 0 开始，与 id 二选一）。" },
        name: { type: "string", description: "save 的方案名称（1-80 字）：scope=global 可选；scope=session 必填。" },
        guides: { type: "array", items: { type: "string" }, description: "save scope=global 可选：完整替换方案内容，1-20 条非空文本，每条最多 2000 字。" },
        text: { type: "string", description: "add-session 必填：追加的指导文本，非空且最多 2000 字。" },
        expectedRevision: { type: "string", description: "必填：tavern_guide_read 返回的 revision（sha256:...）；写前校验，不匹配返回 REVISION_CONFLICT 且不建快照、不写入。" },
        confirm: { type: "boolean", description: "save、delete、load-session、remove-session 必须为 true 才执行；add-session 不需要。" },
      },
      required: ["action", "scope", "expectedRevision"],
    },
    async handler(rawArgs) {
      const args = asArgs(rawArgs);
      assertNoSecretKeys(args);
      if (!WRITE_ACTIONS.includes(args.action)) {
        throw invalidArgument("不支持的 tavern_guide_write 动作；可用: " + WRITE_ACTIONS.join(", "));
      }
      const { scope, sessionId } = parseScope(args, { allowed: SCOPES });
      const allowedScopes = ACTION_SCOPES[args.action];
      if (!allowedScopes.includes(scope)) {
        throw methodNotAllowed(
          "tavern_guide_write 动作 " + args.action + " 仅支持 scope=" + allowedScopes.join("/") + "，不支持 scope=" + scope,
        );
      }
      const expectedRevision = requireExpectedRevision(args);
      let receipt;
      try {
        switch (args.action) {
          case "save":
            receipt = scope === "global"
              ? await writeSaveGlobal(ctx, args, expectedRevision)
              : await writeSaveSession(ctx, args, sessionId, expectedRevision);
            break;
          case "delete":
            receipt = await writeDeleteGlobal(ctx, args, expectedRevision);
            break;
          case "load-session":
            receipt = await writeLoadSession(ctx, args, sessionId, expectedRevision);
            break;
          case "add-session":
            receipt = await writeAddSession(ctx, args, sessionId, expectedRevision);
            break;
          case "remove-session":
            receipt = await writeRemoveSession(ctx, args, sessionId, expectedRevision);
            break;
          default:
            throw invalidArgument("不支持的 tavern_guide_write 动作: " + String(args.action));
        }
      } catch (error) {
        if (error instanceof HostError) throw error;
        throw wrapHostError(error);
      }
      return toolResult(redactSecrets(receipt));
    },
  },
];
