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

export const domain = "persona";

const RESP_BUDGET = BUDGET - 2048; // 30720 bytes, shared response contract
const READ_ACTIONS = ["list-player", "get-player", "list-card", "get-card"];
const WRITE_ACTIONS = ["save-player", "delete-player", "save-card", "delete-card"];
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const NAME_LIMIT = 80;
const PLAYER_DESCRIPTION_LIMIT = 16000;
const CARD_TEXT_LIMIT = 100000;

const REVISION_WARNING =
  "宿主 managePlayerPersona/manageCardPersona 不接收 revision；MCP 仅在写前本地比对 stateRevision（best-effort 乐观锁），请勿并发写入。";
const TRUNCATION_WARNING =
  "响应超过 30720 字节预算：已截断超长文本并分页返回部分条目；请按 nextOffset 继续读取，截断字段带有 Truncated/Length 标记。";
const SHARED_CARD_WARNING =
  "宿主 getCardPersonas/manageCardPersona 只有全局共享的 cardPersonas 库且不接收 cardPath；scope=card 的 card 路径仅用于 MCP 快照作用域，不隔离读写数据，不同 card 路径可能看到同一库且不共享快照。";

const methodNotAllowed = (message) => new HostError(message, { errorCode: "METHOD_NOT_ALLOWED" });
const invalidArgument = (message) => new HostError(message, { errorCode: "INVALID_ARGUMENT" });
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const asArgs = (args) => (isObject(args) ? args : {});
const byteLen = (value) => Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");

function dedupeWarnings(warnings) {
  return [...new Set(warnings.filter((w) => typeof w === "string" && w.length > 0))];
}

function wrapHostError(error) {
  const rawMessage = String(error?.message ?? error ?? "");
  const message = String(redactSecrets(rawMessage));
  if (error instanceof HostError) {
    if (message === error.message) return error;
    return new HostError(message, { errorCode: error.errorCode, httpStatus: error.httpStatus });
  }
  return new HostError(message, {
    errorCode: typeof error?.errorCode === "string" && error.errorCode ? error.errorCode : "HOST_ERROR",
    httpStatus: error?.httpStatus,
  });
}

function assertNoSecretKeys(value, seen = new WeakSet(), trail = "args") {
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoSecretKeys(entry, seen, trail + "[" + index + "]"));
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (isSecretKey(key)) {
      throw methodNotAllowed("secret or credential fields are not writable (field: " + key + "); remove it from " + trail);
    }
    assertNoSecretKeys(entry, seen, trail + "." + key);
  }
}

function requireWriteRevision(args) {
  if (!Object.hasOwn(args, "expectedRevision") || args.expectedRevision === undefined) {
    throw methodNotAllowed(
      "expectedRevision is required for persona writes; read the current revision first (pass expectedRevision:null to create a new entry)",
    );
  }
  const expected = args.expectedRevision;
  if (expected === null) return null;
  if (typeof expected !== "string" || expected.length === 0) {
    throw invalidArgument("expectedRevision must be null or a revision string from tavern_persona_read");
  }
  return expected;
}

function requireEntityId(args, action, label = "id") {
  if (typeof args.id !== "string" || args.id.trim().length === 0) {
    throw invalidArgument(label + " is required and must be a non-empty string for " + action);
  }
  return args.id;
}

function validatePlayerSave(args) {
  if (typeof args.name !== "string") {
    throw invalidArgument("name is required and must be a string for save-player");
  }
  if (args.name.trim().length === 0) {
    throw invalidArgument("name must be non-empty for save-player");
  }
  if (args.name.length > NAME_LIMIT) {
    throw invalidArgument("name must be at most " + NAME_LIMIT + " characters for save-player");
  }
  if (typeof args.description !== "string") {
    throw invalidArgument("description is required and must be a string for save-player");
  }
  if (args.description.length > PLAYER_DESCRIPTION_LIMIT) {
    throw invalidArgument("description must be at most " + PLAYER_DESCRIPTION_LIMIT + " characters for save-player");
  }
  if (args.id !== undefined && (typeof args.id !== "string" || args.id.trim().length === 0)) {
    throw invalidArgument("id must be a non-empty string when provided for save-player");
  }
}

function validateCardName(name) {
  if (typeof name !== "string") throw invalidArgument("name must be a string for save-card");
  if (name.trim().length === 0) throw invalidArgument("name must be non-empty for save-card");
  if (name.length > NAME_LIMIT) throw invalidArgument("name must be at most " + NAME_LIMIT + " characters for save-card");
}

function validateCardText(text) {
  if (typeof text !== "string") throw invalidArgument("text must be a string for save-card");
  if (text.length > CARD_TEXT_LIMIT) throw invalidArgument("text must be at most " + CARD_TEXT_LIMIT + " characters for save-card");
}

function validateCardSave(args) {
  const hasId = args.id !== undefined;
  if (hasId && (typeof args.id !== "string" || args.id.trim().length === 0)) {
    throw invalidArgument("id must be a non-empty string when provided for save-card");
  }
  if (hasId) {
    const hasName = args.name !== undefined;
    const hasText = args.text !== undefined;
    if (!hasName && !hasText) {
      throw invalidArgument("save-card with id requires name and/or text to update");
    }
    if (hasName) validateCardName(args.name);
    if (hasText) validateCardText(args.text);
    return;
  }
  if (args.name === undefined) {
    throw invalidArgument("name is required to create a new card persona with save-card");
  }
  validateCardName(args.name);
  if (args.text !== undefined) validateCardText(args.text);
}

function parsePaging(args) {
  let offset = 0;
  let limit = DEFAULT_LIMIT;
  if (args.offset !== undefined) {
    if (!Number.isInteger(args.offset) || args.offset < 0) {
      throw invalidArgument("offset must be a non-negative integer");
    }
    offset = args.offset;
  }
  if (args.limit !== undefined) {
    if (!Number.isInteger(args.limit) || args.limit < 1) {
      throw invalidArgument("limit must be a positive integer");
    }
    limit = Math.min(args.limit, MAX_LIMIT);
  }
  return { offset, limit };
}

function normalizePlayerLibrary(raw) {
  const value = isObject(raw) && isObject(raw.playerPersonas) ? raw.playerPersonas : raw;
  if (!isObject(value) || !Array.isArray(value.items)) {
    throw new HostError("host returned invalid playerPersonas payload", { errorCode: "HOST_ERROR" });
  }
  const items = value.items.filter(isObject).map((item) => ({
    id: String(item.id ?? ""),
    name: typeof item.name === "string" ? item.name : String(item.name ?? ""),
    description: typeof item.description === "string" ? item.description : "",
  }));
  const defaultId =
    value.defaultId === null || value.defaultId === undefined ? null : String(value.defaultId);
  const cardDefaults = {};
  if (isObject(value.cardDefaults)) {
    for (const [cardPath, personaId] of Object.entries(value.cardDefaults)) {
      if (personaId !== null && personaId !== undefined) cardDefaults[cardPath] = String(personaId);
    }
  }
  return { items, defaultId, cardDefaults };
}

function normalizeCardLibrary(raw) {
  const value = isObject(raw) && isObject(raw.cardPersonas) ? raw.cardPersonas : raw;
  if (!isObject(value) || !Array.isArray(value.items)) {
    throw new HostError("host returned invalid cardPersonas payload", { errorCode: "HOST_ERROR" });
  }
  const items = value.items.filter(isObject).map((item) => ({
    id: String(item.id ?? ""),
    name: typeof item.name === "string" ? item.name : String(item.name ?? ""),
    text: typeof item.text === "string" ? item.text : "",
  }));
  const activeId = value.activeId === null || value.activeId === undefined ? null : String(value.activeId);
  return { activeId, items };
}

async function rpcCall(ctx, method, args) {
  try {
    return args === undefined ? await ctx.host.rpc(method) : await ctx.host.rpc(method, args);
  } catch (error) {
    throw wrapHostError(error);
  }
}

async function getPlayerLibrary(ctx) {
  return normalizePlayerLibrary(await rpcCall(ctx, "getPlayerPersonas"));
}

async function getCardLibrary(ctx) {
  return normalizeCardLibrary(await rpcCall(ctx, "getCardPersonas"));
}

function snapshotSelector(kind, card) {
  if (kind === "players") return { domain: "persona", target: "players", scope: "global" };
  return { domain: "persona", target: "cards", scope: "card:" + card };
}

function removeSnapshotSilently(ctx, selector, stamp) {
  try {
    ctx.resourceSnapshots.remove(selector, stamp);
  } catch {
    // best effort cleanup: keep the original host error as the surfaced failure
  }
}

function conflictForMissing(label, expected) {
  return new HostError(
    label + ": target not found. revision mismatch: expected " + JSON.stringify(expected) + ", actual null",
    { errorCode: "REVISION_CONFLICT" },
  );
}

function summarizePlayers(library) {
  return { count: library.items.length, defaultId: library.defaultId };
}

function summarizeCards(library) {
  return { count: library.items.length, activeId: library.activeId };
}

function truncateStringBytes(text, maxBytes) {
  const source = String(text);
  if (Buffer.byteLength(source, "utf8") <= maxBytes) return { text: source, truncated: false };
  const chars = Array.from(source);
  const markerReserve = 64;
  const budget = Math.max(0, maxBytes - markerReserve);
  let used = 0;
  let kept = 0;
  let out = "";
  for (const ch of chars) {
    const bytes = Buffer.byteLength(ch, "utf8");
    if (used + bytes > budget) break;
    out += ch;
    used += bytes;
    kept += 1;
  }
  const removed = chars.length - kept;
  return { text: out + "…[已截断 " + removed + " 字符]", truncated: true };
}

function applyTextFieldCap(out, originals, textField, cap) {
  out.items = out.items.map((item, index) => {
    const original = originals[index];
    const res = truncateStringBytes(original, cap);
    const copy = { ...item, [textField]: res.text };
    if (res.truncated) {
      copy[textField + "Truncated"] = true;
      copy[textField + "Length"] = original.length;
    }
    return copy;
  });
}

function fitListResponse(out, textField) {
  if (byteLen(out) <= RESP_BUDGET) return out;
  out.truncated = true;
  out.warnings = dedupeWarnings([...(out.warnings || []), TRUNCATION_WARNING]);
  const originals = out.items.map((item) => String(item[textField] ?? ""));

  // Keep a useful text preview, then page away trailing entries for the budget.
  applyTextFieldCap(out, originals, textField, 1024);
  while (out.items.length > 1 && byteLen(out) > RESP_BUDGET) {
    out.items.pop();
  }
  if (byteLen(out) > RESP_BUDGET) {
    for (const cap of [512, 256, 128, 64, 32, 16, 0]) {
      applyTextFieldCap(out, originals.slice(0, out.items.length), textField, cap);
      if (byteLen(out) <= RESP_BUDGET) break;
    }
  }
  if (byteLen(out) > RESP_BUDGET && isObject(out.cardDefaults)) {
    out.cardDefaults = {};
    out.warnings = dedupeWarnings([...out.warnings, "cardDefaults 过大，已省略；请使用单条读取或宿主设置查看完整映射。"]);
  }
  if (byteLen(out) > RESP_BUDGET) {
    out.items = out.items.slice(0, 1).map((item) => {
      const copy = { ...item };
      for (const [key, value] of Object.entries(copy)) {
        if (typeof value === "string") copy[key] = truncateStringBytes(value, 512).text;
      }
      return copy;
    });
  }
  if (byteLen(out) > RESP_BUDGET) {
    out.items = [];
    out.cardDefaults = {};
    out.warnings = [TRUNCATION_WARNING];
  }
  const nextOffset = out.offset + out.items.length;
  if (nextOffset < out.total) {
    out.nextOffset = nextOffset;
    out.truncated = true;
  } else {
    out.nextOffset = null;
  }
  return out;
}

function fitSingleResponse(out, textField) {
  if (byteLen(out) <= RESP_BUDGET) return out;
  out.truncated = true;
  out.warnings = dedupeWarnings([...(out.warnings || []), TRUNCATION_WARNING]);
  const original = String(out.item[textField] ?? "");
  const originalLength = original.length;
  const flags = { [textField + "Truncated"]: true, [textField + "Length"]: originalLength };
  let available = RESP_BUDGET - byteLen({ ...out, item: { ...out.item, [textField]: "", ...flags } }) - 32;
  if (available < 0) available = 0;
  let res = truncateStringBytes(original, available);
  out.item = { ...out.item, [textField]: res.text, ...(res.truncated ? flags : {}) };
  for (let attempt = 0; attempt < 6 && byteLen(out) > RESP_BUDGET && available > 0; attempt += 1) {
    available = Math.max(0, available - (byteLen(out) - RESP_BUDGET) - 128);
    res = truncateStringBytes(original, available);
    out.item = { ...out.item, [textField]: res.text, ...(res.truncated ? flags : {}) };
  }
  if (byteLen(out) > RESP_BUDGET) {
    out.item = { ...out.item, [textField]: "" };
  }
  if (byteLen(out) > RESP_BUDGET) {
    for (const [key, value] of Object.entries(out.item)) {
      if (typeof value === "string") out.item[key] = truncateStringBytes(value, 512).text;
    }
  }
  if (byteLen(out) > RESP_BUDGET) out.warnings = [TRUNCATION_WARNING];
  return out;
}

async function handlePlayerList(ctx, args) {
  const library = await getPlayerLibrary(ctx);
  const revision = stateRevision(library);
  const { offset, limit } = parsePaging(args);
  const page = library.items.slice(offset, offset + limit);
  const next = offset + page.length < library.items.length ? offset + page.length : null;
  const out = {
    ok: true,
    action: "list-player",
    scope: "global",
    revision,
    revisionTracked: false,
    items: page.map((item) => ({ ...item })),
    total: library.items.length,
    offset,
    limit,
    truncated: next !== null,
    nextOffset: next,
    defaultId: library.defaultId,
    cardDefaults: { ...library.cardDefaults },
    warnings: [],
  };
  return toolResult(fitListResponse(redactSecrets(out), "description"));
}

async function handlePlayerGet(ctx, args) {
  const id = requireEntityId(args, "get-player", "id");
  const library = await getPlayerLibrary(ctx);
  const item = library.items.find((entry) => entry.id === id);
  if (!item) {
    throw new HostError(String(redactSecrets("player persona not found: " + id)), { errorCode: "NOT_FOUND" });
  }
  const out = {
    ok: true,
    action: "get-player",
    scope: "global",
    revision: stateRevision(library),
    revisionTracked: false,
    item: { ...item },
    truncated: false,
    warnings: [],
  };
  return toolResult(fitSingleResponse(redactSecrets(out), "description"));
}

async function handleCardList(ctx, args, scopeInfo) {
  const library = await getCardLibrary(ctx);
  const revision = stateRevision(library);
  const { offset, limit } = parsePaging(args);
  const page = library.items.slice(offset, offset + limit);
  const next = offset + page.length < library.items.length ? offset + page.length : null;
  const out = {
    ok: true,
    action: "list-card",
    scope: "card",
    card: scopeInfo.card,
    revision,
    revisionTracked: false,
    activeId: library.activeId,
    items: page.map((item) => ({ ...item })),
    total: library.items.length,
    offset,
    limit,
    truncated: next !== null,
    nextOffset: next,
    warnings: [SHARED_CARD_WARNING],
  };
  return toolResult(fitListResponse(redactSecrets(out), "text"));
}

async function handleCardGet(ctx, args, scopeInfo) {
  const id = requireEntityId(args, "get-card", "id");
  const library = await getCardLibrary(ctx);
  const item = library.items.find((entry) => entry.id === id);
  if (!item) {
    throw new HostError(String(redactSecrets("card persona not found: " + id)), { errorCode: "NOT_FOUND" });
  }
  const out = {
    ok: true,
    action: "get-card",
    scope: "card",
    card: scopeInfo.card,
    revision: stateRevision(library),
    revisionTracked: false,
    activeId: library.activeId,
    item: { ...item },
    truncated: false,
    warnings: [SHARED_CARD_WARNING],
  };
  return toolResult(fitSingleResponse(redactSecrets(out), "text"));
}

function verifyPlayerItem(item, expectedName, expectedDescription, prefix) {
  const problems = [];
  if (!item) {
    problems.push(prefix + "写后重读未找到目标玩家设定");
    return problems;
  }
  if (item.name !== expectedName) {
    problems.push(
      prefix + "写后验证名称不一致：期望 " + JSON.stringify(expectedName) + "，实际 " + JSON.stringify(item.name),
    );
  }
  if (item.description !== expectedDescription) {
    problems.push(
      prefix + "写后验证描述不一致：期望 " + expectedDescription.length + " 字符，实际 " + item.description.length + " 字符",
    );
  }
  return problems;
}

function isHostDeduplicatedCardName(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string") return false;
  if (!actual.startsWith(expected + " (") || !actual.endsWith(")")) return false;
  const suffix = actual.slice(expected.length + 2, -1);
  if (!/^[1-9]\d*$/.test(suffix)) return false;
  return Number(suffix) >= 2;
}

function verifyCardItem(item, expectedName, expectedText, prefix) {
  const problems = [];
  let nameNormalized = false;
  if (!item) {
    problems.push(prefix + "写后重读未找到目标卡片性格");
    return { problems, nameNormalized };
  }
  if (item.name !== expectedName) {
    if (isHostDeduplicatedCardName(item.name, expectedName)) {
      nameNormalized = true;
    } else {
      problems.push(
        prefix + "写后验证名称不一致：期望 " + JSON.stringify(expectedName) + "，实际 " + JSON.stringify(item.name),
      );
    }
  }
  if (item.text !== expectedText) {
    problems.push(
      prefix + "写后验证文本不一致：期望 " + expectedText.length + " 字符，实际 " + item.text.length + " 字符",
    );
  }
  return { problems, nameNormalized };
}

function buildWarnings(problems, extra = []) {
  const list = [REVISION_WARNING, ...extra];
  if (problems.length > 0) {
    for (const problem of problems) list.push(problem + "；写后验证未通过，已保留写前快照供人工恢复");
  }
  return dedupeWarnings(list);
}

async function handlePlayerSave(ctx, args, expected) {
  const hasId = args.id !== undefined;
  const library = await getPlayerLibrary(ctx);
  const revisionBefore = stateRevision(library);
  let target = null;
  if (hasId) {
    target = library.items.find((entry) => entry.id === args.id) || null;
    if (!target) throw conflictForMissing("player persona " + args.id, expected);
    assertRevision(revisionBefore, expected, { label: "player persona " + args.id });
  } else if (expected !== null) {
    assertRevision(revisionBefore, expected, { label: "player persona library" });
  }

  const selector = snapshotSelector("players");
  const stamp = ctx.resourceSnapshots.save({
    ...selector,
    revisionBefore,
    payload: library,
  });

  const rpcArgs = { action: "save", name: args.name, description: args.description };
  if (hasId) rpcArgs.id = args.id;
  try {
    await rpcCall(ctx, "managePlayerPersona", rpcArgs);
  } catch (error) {
    removeSnapshotSilently(ctx, selector, stamp);
    throw error;
  }

  const after = await getPlayerLibrary(ctx);
  const revisionAfter = stateRevision(after);
  const problems = [];
  let newId = null;
  let persistedItem = null;
  if (hasId) {
    persistedItem = after.items.find((entry) => entry.id === args.id) || null;
  } else {
    const beforeIds = new Set(library.items.map((entry) => entry.id));
    const added = after.items.filter((entry) => !beforeIds.has(entry.id));
    if (added.length === 1) newId = added[0].id;
    else if (added.length > 1) problems.push("写后重读发现多个新增玩家设定，无法唯一确定新建条目");
    else problems.push("写后重读未发现新建的玩家设定");
    if (newId) persistedItem = added[0];
  }
  problems.push(...verifyPlayerItem(persistedItem, args.name.trim(), args.description.trim(), ""));
  const verified = problems.length === 0;
  const receipt = {
    ok: true,
    action: "save-player",
    scope: "global",
    ...(hasId ? { id: args.id } : { id: newId, created: true }),
    snapshot: stamp,
    revisionBefore,
    revisionAfter,
    revisionTracked: false,
    changed: !isDeepStrictEqual(library, after),
    verified,
    rawEqual: verified,
    undoSupported: false,
    summaryBefore: summarizePlayers(library),
    summaryAfter: summarizePlayers(after),
    warnings: buildWarnings(problems),
  };
  return toolResult(redactSecrets(receipt));
}

async function handlePlayerDelete(ctx, args, expected) {
  const library = await getPlayerLibrary(ctx);
  const revisionBefore = stateRevision(library);
  const target = library.items.find((entry) => entry.id === args.id) || null;
  if (!target) throw conflictForMissing("player persona " + args.id, expected);
  assertRevision(revisionBefore, expected, { label: "player persona " + args.id });

  const selector = snapshotSelector("players");
  const stamp = ctx.resourceSnapshots.save({
    ...selector,
    revisionBefore,
    payload: library,
  });

  try {
    await rpcCall(ctx, "managePlayerPersona", { action: "delete", id: args.id });
  } catch (error) {
    removeSnapshotSilently(ctx, selector, stamp);
    throw error;
  }

  const after = await getPlayerLibrary(ctx);
  const revisionAfter = stateRevision(after);
  const stillThere = after.items.some((entry) => entry.id === args.id);
  const problems = stillThere ? ["写后重读目标玩家设定仍然存在"] : [];
  const verified = problems.length === 0;
  const receipt = {
    ok: true,
    action: "delete-player",
    scope: "global",
    id: args.id,
    snapshot: stamp,
    revisionBefore,
    revisionAfter,
    revisionTracked: false,
    changed: !isDeepStrictEqual(library, after),
    verified,
    rawEqual: verified,
    undoSupported: false,
    summaryBefore: summarizePlayers(library),
    summaryAfter: summarizePlayers(after),
    warnings: buildWarnings(problems),
  };
  return toolResult(redactSecrets(receipt));
}

function addedId(beforeIds, library) {
  const added = library.items.filter((entry) => !beforeIds.has(entry.id));
  return added.length === 1 ? added[0].id : null;
}

async function handleCardSave(ctx, args, scopeInfo, expected) {
  const hasId = args.id !== undefined;
  const library = await getCardLibrary(ctx);
  const revisionBefore = stateRevision(library);
  let target = null;
  if (hasId) {
    target = library.items.find((entry) => entry.id === args.id) || null;
    if (!target) throw conflictForMissing("card persona " + args.id, expected);
    assertRevision(revisionBefore, expected, { label: "card persona " + args.id });
  } else if (expected !== null) {
    assertRevision(revisionBefore, expected, { label: "card persona library" });
  }

  const selector = snapshotSelector("cards", scopeInfo.card);
  const stamp = ctx.resourceSnapshots.save({
    ...selector,
    revisionBefore,
    payload: library,
  });

  const beforeIds = new Set(library.items.map((entry) => entry.id));
  let newId = hasId ? args.id : null;
  let completedSteps = 0;
  try {
    if (hasId) {
      if (args.name !== undefined) {
        await rpcCall(ctx, "manageCardPersona", { action: "rename", id: args.id, name: args.name });
        completedSteps++;
      }
      if (args.text !== undefined) {
        await rpcCall(ctx, "manageCardPersona", { action: "save", id: args.id, text: args.text });
        completedSteps++;
      }
    } else {
      const created = await rpcCall(ctx, "manageCardPersona", { action: "create", name: args.name });
      completedSteps++;
      const createdLibrary = normalizeCardLibrary(created);
      if (createdLibrary.activeId && !beforeIds.has(createdLibrary.activeId)) {
        newId = createdLibrary.activeId;
      } else {
        newId = addedId(beforeIds, createdLibrary);
      }
      if (newId && args.text !== undefined && args.text.trim().length > 0) {
        await rpcCall(ctx, "manageCardPersona", { action: "save", id: newId, text: args.text });
        completedSteps++;
      }
    }
  } catch (error) {
    if (completedSteps === 0) {
      removeSnapshotSilently(ctx, selector, stamp);
      throw error;
    }
    const wrapped = wrapHostError(error);
    throw new HostError(
      "写前快照 " + stamp + " 已保留：部分写入已生效（已完成 " + completedSteps + " 步 RPC，后续步骤失败），请基于快照人工恢复或核对。原因：" + wrapped.message,
      { errorCode: wrapped.errorCode, httpStatus: wrapped.httpStatus },
    );
  }

  const after = await getCardLibrary(ctx);
  const revisionAfter = stateRevision(after);
  const problems = [];
  let persistedItem = null;
  if (hasId) {
    persistedItem = after.items.find((entry) => entry.id === args.id) || null;
  } else if (newId) {
    persistedItem = after.items.find((entry) => entry.id === newId) || null;
  } else {
    problems.push("写后重读无法确定新建的卡片性格 id");
  }
  const expectedName = args.name !== undefined ? args.name.trim() : target.name;
  const expectedText = args.text !== undefined ? args.text.trim() : (target ? target.text : "");
  let nameNormalized = false;
  if (!(problems.length > 0 && !persistedItem)) {
    const check = verifyCardItem(persistedItem, expectedName, expectedText, "");
    problems.push(...check.problems);
    nameNormalized = check.nameNormalized;
  }
  const nameWarnings = nameNormalized
    ? ["宿主因重名自动调整了卡片性格名称：期望 " + JSON.stringify(expectedName) + "，实际 " + JSON.stringify(persistedItem.name) + "（宿主唯一名称规则）；已按宿主去重名称验证通过"]
    : [];
  const verified = problems.length === 0;
  const receipt = {
    ok: true,
    action: "save-card",
    scope: "card",
    card: scopeInfo.card,
    ...(hasId ? { id: args.id } : { id: newId, created: true }),
    snapshot: stamp,
    revisionBefore,
    revisionAfter,
    revisionTracked: false,
    changed: !isDeepStrictEqual(library, after),
    verified,
    rawEqual: verified,
    undoSupported: false,
    summaryBefore: summarizeCards(library),
    summaryAfter: summarizeCards(after),
    warnings: buildWarnings(problems, [SHARED_CARD_WARNING, ...nameWarnings]),
  };
  return toolResult(redactSecrets(receipt));
}

async function handleCardDelete(ctx, args, scopeInfo, expected) {
  const library = await getCardLibrary(ctx);
  const revisionBefore = stateRevision(library);
  const target = library.items.find((entry) => entry.id === args.id) || null;
  if (!target) throw conflictForMissing("card persona " + args.id, expected);
  assertRevision(revisionBefore, expected, { label: "card persona " + args.id });

  const selector = snapshotSelector("cards", scopeInfo.card);
  const stamp = ctx.resourceSnapshots.save({
    ...selector,
    revisionBefore,
    payload: library,
  });

  try {
    await rpcCall(ctx, "manageCardPersona", { action: "delete", id: args.id });
  } catch (error) {
    removeSnapshotSilently(ctx, selector, stamp);
    throw error;
  }

  const after = await getCardLibrary(ctx);
  const revisionAfter = stateRevision(after);
  const stillThere = after.items.some((entry) => entry.id === args.id);
  const problems = stillThere ? ["写后重读目标卡片性格仍然存在"] : [];
  const verified = problems.length === 0;
  const receipt = {
    ok: true,
    action: "delete-card",
    scope: "card",
    card: scopeInfo.card,
    id: args.id,
    snapshot: stamp,
    revisionBefore,
    revisionAfter,
    revisionTracked: false,
    changed: !isDeepStrictEqual(library, after),
    verified,
    rawEqual: verified,
    undoSupported: false,
    summaryBefore: summarizeCards(library),
    summaryAfter: summarizeCards(after),
    warnings: buildWarnings(problems, [SHARED_CARD_WARNING]),
  };
  return toolResult(redactSecrets(receipt));
}

export function tools(ctx) {
  return [
    {
      name: "tavern_persona_read",
      description:
        "读取玩家设定（玩家扮演的人设，global）与卡片性格（宿主全局共享的 cardPersonas 角色性格库；scope=card 的 card 路径仅用于 MCP 快照作用域，不隔离读写数据，不同 card 路径可能看到同一库）。action=list-player/get-player 必须 scope=global；list-card/get-card 必须 scope=card 且 card 为合法 cards/<name>.json 路径。列表支持 offset/limit 分页；响应超过 30720 字节时截断超长文本并附带 *Truncated/*Length 标记与 nextOffset。revision 来自 stateRevision（sha256），宿主读接口不追踪版本，仅用于后续写前 best-effort 校验。",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: READ_ACTIONS,
            description: "list-player/get-player（scope=global）；list-card/get-card（scope=card）。",
          },
          scope: {
            type: "string",
            enum: ["global", "card"],
            description: "必填。玩家设定读取用 global；卡片性格读取用 card 且必须提供合法 card 路径；卡片性格数据在宿主内全局共享，card 路径不隔离数据。",
          },
          card: {
            type: "string",
            description: "scope=card 时必填，形如 cards/<name>.json；scope=global 时不得提供。宿主卡片性格读写不接收该路径，数据全局共享；此路径仅作为 MCP 快照作用域/审计标识，不隔离数据或共享快照。",
          },
          id: {
            type: "string",
            description: "get-player/get-card 必填：玩家设定或卡片性格条目 id。",
          },
          offset: {
            type: "integer",
            minimum: 0,
            description: "列表分页起始偏移，默认 0。",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: MAX_LIMIT,
            description: "列表每页条数，默认 20，最大 " + MAX_LIMIT + "；超预算时会进一步截断文本并缩减条目。",
          },
        },
        required: ["action", "scope"],
      },
      async handler(rawArgs) {
        const args = asArgs(rawArgs);
        if (!READ_ACTIONS.includes(args.action)) {
          throw methodNotAllowed("unsupported tavern_persona_read action; allowed: " + READ_ACTIONS.join(", "));
        }
        const action = args.action;
        const scopeInfo = parseScope(args, { allowed: ["global", "card"] });
        const needsGlobal = action === "list-player" || action === "get-player";
        if (needsGlobal && scopeInfo.scope !== "global") {
          throw methodNotAllowed(action + " requires scope=global");
        }
        if (!needsGlobal && scopeInfo.scope !== "card") {
          throw methodNotAllowed(action + " requires scope=card with a valid card path");
        }
        if (action === "list-player") return await handlePlayerList(ctx, args);
        if (action === "get-player") return await handlePlayerGet(ctx, args);
        if (action === "list-card") return await handleCardList(ctx, args, scopeInfo);
        return await handleCardGet(ctx, args, scopeInfo);
      },
    },
    {
      name: "tavern_persona_write",
      description:
        "保存/删除玩家设定与卡片性格。save-player/delete-player 必须 scope=global 且 confirm:true；save-card 必须 scope=card 与合法 cards/<name>.json 路径（更新已有条目无需 confirm，按 name/text 调用宿主 rename/save，例如新建条目仅发送 name）；delete-card 属于破坏性删除，必须 scope=card 且 confirm:true。卡片性格读写作用于宿主全局共享的 cardPersonas 库；card 路径仅用于 MCP 快照作用域，不隔离数据且不同 card 路径不共享快照。所有写操作必须携带 expectedRevision（来自 tavern_persona_read；仅新建条目用 null，目标已存在则 REVISION_CONFLICT）。宿主 managePlayerPersona/manageCardPersona 不接收 revision，因此按 stateRevision 做写前本地 best-effort 校验；写前在资源快照保存完整库，写后重读校验，校验失败保留快照并在 warnings 中说明；宿主写失败且零步写入生效时移除快照，若多步写入已有部分生效则保留快照并在错误中说明供人工恢复。persona 快照不自动回滚（undoSupported:false）。",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: WRITE_ACTIONS,
            description: "save-player/delete-player（scope=global）；save-card/delete-card（scope=card）。",
          },
          scope: {
            type: "string",
            enum: ["global", "card"],
            description: "必填。玩家设定写用 global；卡片性格写用 card 且必须提供合法 card 路径；卡片性格数据在宿主内全局共享，card 路径不隔离数据。",
          },
          card: {
            type: "string",
            description: "scope=card 时必填，形如 cards/<name>.json；scope=global 时不得提供。宿主卡片性格读写不接收该路径，数据全局共享；此路径仅作为 MCP 快照作用域，不隔离数据或共享快照。",
          },
          expectedRevision: {
            type: ["string", "null"],
            description: "必填：tavern_persona_read 返回的 stateRevision 字符串；仅新建条目（不带 id）时允许 null（目标已存在则冲突）。缺失在 RPC 前 METHOD_NOT_ALLOWED，过期返回 REVISION_CONFLICT 且零写入。",
          },
          confirm: {
            type: "boolean",
            description: "save-player/delete-player 与 delete-card 必须为 true；save-card 更新/新建不要求。",
          },
          id: {
            type: "string",
            description: "save-player/save-card 更新已有条目时必填；新建时省略。delete-player/delete-card 必填。",
          },
          name: {
            type: "string",
            description: "save-player 必填（1..80 字符）；save-card 新建必填，更新可选；宿主会 trim，重名时宿主可能追加 (2)。",
          },
          description: {
            type: "string",
            description: "save-player 必填（0..16000 字符），宿主会 trim。",
          },
          text: {
            type: "string",
            description: "save-card 可选（0..100000 字符）；新建时若为非空文本会先 create 再 save，更新时调用 save。",
          },
        },
        required: ["action", "scope", "expectedRevision"],
      },
      async handler(rawArgs) {
        const args = asArgs(rawArgs);
        if (!WRITE_ACTIONS.includes(args.action)) {
          throw methodNotAllowed("unsupported tavern_persona_write action; allowed: " + WRITE_ACTIONS.join(", "));
        }
        const action = args.action;
        const isPlayerAction = action === "save-player" || action === "delete-player";
        const scopeInfo = parseScope(args, { allowed: ["global", "card"] });
        if (isPlayerAction && scopeInfo.scope !== "global") {
          throw methodNotAllowed(action + " requires scope=global");
        }
        if (!isPlayerAction && scopeInfo.scope !== "card") {
          throw methodNotAllowed(action + " requires scope=card with a valid card path");
        }
        assertNoSecretKeys(args);

        if (action === "save-player") {
          validatePlayerSave(args);
          requireConfirm(args, "save-player (scope=global write)");
          const expected = requireWriteRevision(args);
          return await handlePlayerSave(ctx, args, expected);
        }
        if (action === "delete-player") {
          requireEntityId(args, "delete-player");
          requireConfirm(args, "delete-player (scope=global destructive write)");
          const expected = requireWriteRevision(args);
          return await handlePlayerDelete(ctx, args, expected);
        }
        if (action === "save-card") {
          validateCardSave(args);
          const expected = requireWriteRevision(args);
          return await handleCardSave(ctx, args, scopeInfo, expected);
        }
        requireEntityId(args, "delete-card");
        requireConfirm(args, "delete-card (destructive card persona write)");
        const expected = requireWriteRevision(args);
        return await handleCardDelete(ctx, args, scopeInfo, expected);
      },
    },
  ];
}
