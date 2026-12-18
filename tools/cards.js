import { mkdirSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { HostError } from "../lib/host.js";
import { BUDGET, clipText, toolResult } from "../lib/budget.js";
import { metaSummary, summarizeShell, validateShell, applyExpectedUpdate, rawFromPayload, diffRawCards } from "../lib/cardops.js";

const RESP_BUDGET = BUDGET - 2048;
const fits = (obj) => Buffer.byteLength(JSON.stringify(obj), "utf8") <= RESP_BUDGET;
const cardOf = (args) => args.card ?? args.path;
const intInRange = (v, def, min, max) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : def;
};

function toImportPayload(payload) {
  if (payload && typeof payload === "object" && ["text", "png", "charx"].includes(payload.kind)) return payload;
  if (payload && typeof payload === "object" && payload.kind === "dsh-tavern-character-workspace" && payload.raw) {
    return { kind: "text", name: (payload.raw.name ?? "card") + ".json", text: JSON.stringify(payload.raw) };
  }
  const name = typeof payload?.name === "string" ? payload.name : "card";
  return { kind: "text", name: name + ".json", text: JSON.stringify(payload) };
}

function assertRevision(ctx, card, expectedRevision) {
  const current = ctx.cardFile.revision(card);
  if (current === null) {
    if (expectedRevision !== null) {
      throw new HostError(
        "revision is untracked (revision:null); pass expectedRevision:null explicitly (got " + JSON.stringify(expectedRevision) + ")",
        { errorCode: "REVISION_CONFLICT" },
      );
    }
    return;
  }
  if (expectedRevision === null || expectedRevision !== current) {
    throw new HostError("revision mismatch: expected " + JSON.stringify(expectedRevision) + ", current " + current, { errorCode: "REVISION_CONFLICT" });
  }
}

function guardCharacterBook(ctx, card, patch, allowBookShrink) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch) || !Object.hasOwn(patch, "character_book")) return;
  const next = patch.character_book;
  if (next !== null && (typeof next !== "object" || Array.isArray(next) || !Array.isArray(next.entries))) {
    throw new HostError(
      "patch.character_book must be null or a whole character_book object with an entries array (not {operations:[...]}; worldBookOperations is not accepted by the host here)",
      { errorCode: "METHOD_NOT_ALLOWED" },
    );
  }
  const shell = ctx.cardFile.readShell(card);
  const { root } = ctx.cardFile.contentRoot(shell);
  const oldCount = Array.isArray(root.character_book?.entries) ? root.character_book.entries.length : 0;
  const newCount = next === null ? 0 : next.entries.length;
  if (newCount < oldCount && allowBookShrink !== true) {
    throw new HostError(
      "patch.character_book would shrink entries " + oldCount + " -> " + newCount + "; pass allowBookShrink:true to confirm whole-book replacement",
      { errorCode: "METHOD_NOT_ALLOWED" },
    );
  }
}

const TEXT_FIELDS = [
  "name", "description", "personality", "scenario", "first_mes",
  "mes_example", "system_prompt", "post_history_instructions", "creator_notes",
];
const SKIP_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function validationReceipt(shell) {
  const v = validateShell(shell);
  return {
    valid: v.valid,
    errorCount: v.errorCount,
    warningCount: v.warningCount,
    issuesTotal: v.issuesTotal,
    truncated: v.issuesTotal > 8,
    issues: v.issues.slice(0, 8),
  };
}

function afterState(ctx, card) {
  const text = ctx.cardFile.readText(card);
  let shell = null;
  try { shell = JSON.parse(text); } catch { shell = null; }
  return { text, bytes: Buffer.byteLength(text, "utf8"), shell };
}

export function tools(ctx) {
  function requireCard(args) {
    const card = cardOf(args);
    if (typeof card !== "string" || !card) throw new HostError("card required", { errorCode: "METHOD_NOT_ALLOWED" });
    ctx.cardFile.resolvePath(card);
    return card;
  }
  function requireExpectedRevision(args) {
    if (args.expectedRevision === undefined) {
      throw new HostError("expectedRevision is required; use the integer revision shown by reads, or null when revisionTracked is false", { errorCode: "METHOD_NOT_ALLOWED" });
    }
    return args.expectedRevision;
  }
  function revFields(card) {
    const revision = ctx.cardFile.revision(card);
    return { revision, revisionTracked: revision !== null };
  }

  return [
    {
      name: "tavern_list_cards",
      description: "列出酒馆卡片目录（path/name/revision/revisionTracked），按 offset/limit 分页，单页不超 32KB。revision 为 null 表示该卡未被 revision 跟踪；写卡须传 expectedRevision:null。",
      inputSchema: {
        type: "object",
        properties: { offset: { type: "integer", minimum: 0, default: 0 }, limit: { type: "integer", minimum: 1, default: 50 } },
      },
      async handler(args) {
        const offset = intInRange(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
        let limit = intInRange(args.limit, 50, 1, 500);
        const body = await ctx.host.rpc("listCards");
        const cards = Array.isArray(body.cards) ? body.cards.filter((c) => c && typeof c.path === "string") : [];
        const slim = (c) => {
          const revision = ctx.cardFile.revision(c.path);
          return { path: c.path, name: c.name, revision, revisionTracked: revision !== null };
        };
        let page = cards.slice(offset, offset + limit).map(slim);
        const make = (p) => {
          const nextOffset = offset + p.length < cards.length ? offset + p.length : undefined;
          return { ok: true, cards: p, total: cards.length, ...(nextOffset !== undefined ? { nextOffset } : {}) };
        };
        while (page.length > 1 && !fits(make(page))) {
          limit = Math.max(1, Math.floor(limit / 2));
          page = cards.slice(offset, offset + limit).map(slim);
        }
        return toolResult(make(page));
      },
    },
    {
      name: "tavern_card_outline",
      description: "卡片字段目录：9 个文本字段字符数、alternate_greetings、character_book 条目、extensions 键、meta 摘要与当前修订号/revisionTracked；不返回正文。指针基准随卡布局：chara_card_v2/v3 为 /raw/data/...，旧式为 /raw/...。大卡按 32KB 预算分页，返回 totalFields 与 nextOffset。",
      inputSchema: {
        type: "object",
        properties: {
          card: { type: "string", description: "宿主卡路径，如 cards/角色.json" },
          offset: { type: "integer", minimum: 0, description: "字段起始偏移，默认 0" },
          limit: { type: "integer", minimum: 1, maximum: 1000, default: 500, description: "最多返回字段数（1–1000），字节预算优先" },
        },
        required: ["card"],
      },
      async handler(args) {
        const card = requireCard(args);
        const shell = ctx.cardFile.readShell(card);
        const { root: raw, prefix } = ctx.cardFile.contentRoot(shell);
        const all = TEXT_FIELDS.map((f) => ({ pointer: prefix + "/" + f, chars: typeof raw[f] === "string" ? raw[f].length : 0 }));
        if (Array.isArray(raw.alternate_greetings)) {
          raw.alternate_greetings.forEach((v, i) => all.push({ pointer: prefix + "/alternate_greetings/" + i, chars: typeof v === "string" ? v.length : 0 }));
        }
        if (Array.isArray(raw.character_book?.entries)) {
          raw.character_book.entries.forEach((e, i) => {
            const chars = e && typeof e === "object"
              ? Object.values(e).reduce((n, v) => n + (typeof v === "string" ? v.length : 0), 0)
              : 0;
            all.push({ pointer: prefix + "/character_book/entries/" + i, chars });
          });
        }
        const offset = intInRange(args.offset, 0, 0, 1e9);
        const limit = intInRange(args.limit, 500, 1, 1000);
        const revision = ctx.cardFile.revision(card);
        const base = {
          ok: true, card, fields: [], totalFields: all.length, offset,
          worldBookEntries: Array.isArray(raw.character_book?.entries) ? raw.character_book.entries.length : 0,
          extensionKeys: raw.extensions && typeof raw.extensions === "object" ? Object.keys(raw.extensions) : [],
          revision, revisionTracked: revision !== null,
          meta: metaSummary(shell),
        };
        let bytes = Buffer.byteLength(JSON.stringify(base), "utf8") + 32;
        const page = [];
        for (let i = offset; i < all.length && page.length < limit; i++) {
          const item = all[i];
          const add = Buffer.byteLength(JSON.stringify(item), "utf8") + (page.length ? 1 : 0);
          if (bytes + add > RESP_BUDGET) break;
          page.push(item);
          bytes += add;
        }
        const nextOffset = offset + page.length < all.length ? offset + page.length : undefined;
        const result = nextOffset !== undefined ? { ...base, fields: page, nextOffset } : { ...base, fields: page };
        return toolResult(result);
      },
    },
    {
      name: "tavern_read_card",
      description: "按字段/JSON Pointer 分页读取卡内容；limit 默认 6000、上限 12000 字符，按字节预算二次收缩。默认 pointer 随卡布局：chara_card_v2/v3 为 /raw/data/description，旧式为 /raw/description。回执含 revision 与 revisionTracked。",
      inputSchema: {
        type: "object",
        properties: {
          card: { type: "string" },
          pointer: { type: "string", description: "JSON Pointer；v2/v3 卡内容在 /raw/data/..." },
          offset: { type: "integer", minimum: 0, default: 0 },
          limit: { type: "integer", minimum: 1, maximum: 12000, default: 6000 },
        },
        required: ["card"],
      },
      async handler(args) {
        const card = requireCard(args);
        const shell = ctx.cardFile.readShell(card);
        const prefix = ctx.cardFile.contentRoot(shell).prefix;
        const pointer = args.pointer ?? prefix + "/description";
        const offset = intInRange(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
        const limit = intInRange(args.limit, 6000, 1, 12000);
        const val = ctx.cardFile.project(shell, pointer);
        if (val === undefined) throw new HostError("pointer not found: " + pointer, { errorCode: "METHOD_NOT_ALLOWED" });
        const text = typeof val === "string" ? val : String(val);
        const c = clipText(text, offset, limit);
        return toolResult({ ok: true, card, pointer, text: c.text, from: c.from, to: c.to, totalChars: c.totalChars, done: c.done, ...revFields(card) });
      },
    },
    {
      name: "tavern_search_card",
      description: "在卡 JSON 的字符串叶子中搜索，返回 pointer 与命中前后片段（默认上限 20 条），超预算截断。回执含 revision 与 revisionTracked。",
      inputSchema: {
        type: "object",
        properties: {
          card: { type: "string" },
          query: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 20, default: 20 },
        },
        required: ["card", "query"],
      },
      async handler(args) {
        const card = requireCard(args);
        if (typeof args.query !== "string" || args.query.length === 0) throw new HostError("query required", { errorCode: "METHOD_NOT_ALLOWED" });
        const limit = intInRange(args.limit, 20, 1, 20);
        const shell = ctx.cardFile.readShell(card);
        const hits = [];
        const esc = (s) => s.replace(/~/g, "~0").replace(/\//g, "~1");
        const walk = (v, path) => {
          if (hits.length >= limit) return;
          if (typeof v === "string") {
            const idx = v.indexOf(args.query);
            if (idx >= 0) {
              const from = Math.max(0, idx - 40);
              const to = Math.min(v.length, idx + args.query.length + 40);
              hits.push({ pointer: path, snippet: v.slice(from, to) });
            }
          } else if (Array.isArray(v)) {
            v.forEach((x, i) => walk(x, path + "/" + i));
          } else if (v && typeof v === "object") {
            for (const [k, x] of Object.entries(v)) {
              if (SKIP_KEYS.has(k)) continue;
              walk(x, path + "/" + esc(k));
            }
          }
        };
        walk(shell, "");
        const total = hits.length;
        while (hits.length > 0 && !fits({ ok: true, card, query: args.query, hits, total, revision: ctx.cardFile.revision(card) })) hits.pop();
        return toolResult({
          ok: true, card, query: args.query, hits, total,
          ...(hits.length < total ? { nextEntry: hits.length, truncated: true } : {}),
          ...revFields(card),
        });
      },
    },
    {
      name: "tavern_update_card",
      description: "更新卡片字段；必须带 expectedRevision（整数；未被修订跟踪的卡 revision:null 时只能传 null）。先读后改、本地与宿主双重校验，写前自动快照，失败时回滚快照。返回写后回执：bytesBefore/After、rawEqual（与预期 raw 的深度比对）、metaReset、metaBefore/After、summaryBefore/After、validation 与 warnings。patch/rawOperations 指针以卡根为基准（rawOperations 用 /data/...）。注意 patch.character_book 是整本替换（需完整 entries 数组）；误传 {operations:[…]} 会被拒绝；条目数下降须显式 allowBookShrink:true。返回的 snapshot 可传给 tavern_undo_card 的 stamp 作精确还原点。",
      inputSchema: {
        type: "object",
        properties: {
          card: { type: "string" },
          expectedRevision: { type: ["integer", "null"], description: "必须等于当前 revision；无修订跟踪时只能为 null" },
          patch: { type: "object", description: "要写入内容根的字段（v2/v3 即 raw.data 下的字段）" },
          rawOperations: { type: "array", items: { type: "object" } },
          allowBookShrink: { type: "boolean" },
        },
        required: ["card", "expectedRevision"],
      },
      async handler(args) {
        const card = requireCard(args);
        const expectedRevision = requireExpectedRevision(args);
        if (args.patch === undefined && args.rawOperations === undefined) {
          throw new HostError("patch or rawOperations required", { errorCode: "METHOD_NOT_ALLOWED" });
        }
        const revisionBefore = ctx.cardFile.revision(card);
        assertRevision(ctx, card, expectedRevision);
        guardCharacterBook(ctx, card, args.patch, args.allowBookShrink);
        const beforeText = ctx.cardFile.readText(card);
        const beforeShell = ctx.cardFile.readShell(card);
        const bytesBefore = Buffer.byteLength(beforeText, "utf8");
        const stamp = ctx.snapshots.save(card, beforeText);
        // Host cardRevision() is Math.max(0, Number(state.cards[path]) || 0), so an
        // untracked card is 0 on the host side and rejects null. Translate our public
        // expectedRevision:null contract to the host's 0 baseline after local validation.
        const hostExpectedRevision = revisionBefore === null && expectedRevision === null ? 0 : expectedRevision;
        const payload = { path: card, expectedRevision: hostExpectedRevision };
        if (args.patch !== undefined) payload.patch = args.patch;
        if (args.rawOperations !== undefined) payload.rawOperations = args.rawOperations;
        let res;
        try {
          res = await ctx.host.rpc("updateCard", payload);
        } catch (e) {
          ctx.snapshots.remove(card, stamp);
          throw e;
        }
        const after = afterState(ctx, card);
        const exp = applyExpectedUpdate(beforeShell.raw, args.patch, args.rawOperations);
        const rawEqual = exp.known && after.shell ? isDeepStrictEqual(exp.raw, after.shell.raw) : null;
        const beforeMeta = beforeShell.meta ?? null;
        const afterMeta = after.shell ? (after.shell.meta ?? null) : null;
        const metaReset = after.shell ? !isDeepStrictEqual(beforeMeta, afterMeta) : null;
        const rev = revFields(card);
        const warnings = [];
        if (revisionBefore === null) warnings.push("card had no tracked projection revision before write (expectedRevision:null validated locally; host baseline 0 sent)" + (rev.revisionTracked ? "; host now tracks revision " + rev.revision : ""));
        else if (!rev.revisionTracked) warnings.push("revision is untracked after write (revision:null); future writes must pass expectedRevision:null");
        if (metaReset) warnings.push("host changed or rebuilt card meta during write (metaReset:true)");
        if (rawEqual === false) warnings.push("raw content differs from the expected post-write raw (rawEqual:false): host normalized or modified more than requested; inspect diff");
        if (after.shell && !validateShell(after.shell).valid) warnings.push("post-write validation reports errors; run tavern_validate_card");
        return toolResult({
          ok: true, snapshot: stamp, changed: res?.changed ?? null, card,
          ...rev, bytesBefore, bytesAfter: after.bytes, rawEqual, metaReset,
          metaBefore: metaSummary(beforeShell), metaAfter: after.shell ? metaSummary(after.shell) : null,
          summaryBefore: summarizeShell(beforeShell), summaryAfter: after.shell ? summarizeShell(after.shell) : null,
          validation: after.shell ? validationReceipt(after.shell) : { valid: false, errorCount: 1, warningCount: 0, issuesTotal: 1, truncated: false, issues: [{ severity: "error", code: "BAD_SHELL", path: "/raw", message: "written card is not valid JSON" }] },
          warnings,
        });
      },
    },
    {
      name: "tavern_replace_card",
      description: "整卡替换（经宿主 importCard replacePath，宿主会重建 meta：revisionHistory 清空、importedAt 重置）；必须 confirm:true 且带 expectedRevision（整型，未跟踪卡为 null），写前自动快照，失败时回滚快照。返回 bytesBefore/After、rawEqual、metaReset、metaBefore/After、summaryBefore/After、validation 与 warnings。仅用于快照恢复/整卡重写。",
      inputSchema: {
        type: "object",
        properties: {
          card: { type: "string" },
          payload: { description: "完整卡对象（原始 ST 卡或工作区外壳）" },
          confirm: { type: "boolean" },
          expectedRevision: { type: ["integer", "null"] },
        },
        required: ["card", "payload", "confirm", "expectedRevision"],
      },
      async handler(args) {
        const card = requireCard(args);
        requireExpectedRevision(args);
        if (args.confirm !== true) throw new HostError("confirm:true required", { errorCode: "METHOD_NOT_ALLOWED" });
        if (args.payload === undefined || args.payload === null) throw new HostError("payload required", { errorCode: "METHOD_NOT_ALLOWED" });
        assertRevision(ctx, card, args.expectedRevision);
        const beforeText = ctx.cardFile.readText(card);
        const beforeShell = ctx.cardFile.readShell(card);
        const bytesBefore = Buffer.byteLength(beforeText, "utf8");
        const stamp = ctx.snapshots.save(card, beforeText);
        let res;
        try {
          res = await ctx.host.rpc("importCard", { payload: toImportPayload(args.payload), replacePath: card });
        } catch (e) {
          ctx.snapshots.remove(card, stamp);
          throw e;
        }
        const after = afterState(ctx, card);
        const exp = rawFromPayload(args.payload);
        const rawEqual = exp.known && after.shell ? isDeepStrictEqual(exp.raw, after.shell.raw) : null;
        const beforeMeta = beforeShell.meta ?? null;
        const afterMeta = after.shell ? (after.shell.meta ?? null) : null;
        const metaReset = after.shell ? !isDeepStrictEqual(beforeMeta, afterMeta) : null;
        const rev = revFields(card);
        const warnings = [];
        if (metaReset) warnings.push("host rebuilt card meta during importCard replacePath (metaReset:true): revisionHistory/importedAt/updatedAt may be reset");
        if (!rev.revisionTracked) warnings.push("revision is untracked (revision:null); future writes must pass expectedRevision:null");
        if (rawEqual === false) warnings.push("raw content differs from payload raw (rawEqual:false)");
        if (after.shell && !validateShell(after.shell).valid) warnings.push("post-write validation reports errors; run tavern_validate_card");
        return toolResult({
          ok: true, snapshot: stamp, card: res?.card?.path ?? card,
          ...rev, bytesBefore, bytesAfter: after.bytes, rawEqual, metaReset,
          metaBefore: metaSummary(beforeShell), metaAfter: after.shell ? metaSummary(after.shell) : null,
          summaryBefore: summarizeShell(beforeShell), summaryAfter: after.shell ? summarizeShell(after.shell) : null,
          validation: after.shell ? validationReceipt(after.shell) : { valid: false, errorCount: 1, warningCount: 0, issuesTotal: 1, truncated: false, issues: [{ severity: "error", code: "BAD_SHELL", path: "/raw", message: "written card is not valid JSON" }] },
          warnings,
        });
      },
    },
    {
      name: "tavern_list_snapshots",
      description: "列出某张卡的本地写前快照（stamp、字节数，不返回卡正文），并给出 keep 上限、count 与 totalBytes；stamp 可传给 tavern_undo_card 作精确还原点。仅 MCP 写入会产生本地快照，直接改盘不在保护范围内。也可用 resource:{domain,target} 列出领域快照的元数据（不返回 payload 正文）。",
      inputSchema: {
        type: "object",
        properties: {
          card: { type: "string" },
          resource: {
            type: "object",
            properties: {
              domain: { type: "string" },
              target: { type: "string" },
              scope: { type: "string" },
            },
            required: ["domain", "target"],
          },
        },
        anyOf: [{ required: ["card"] }, { required: ["resource"] }],
      },
      async handler(args) {
        if (args.resource !== undefined && args.resource !== null) {
          const r = args.resource;
          if (typeof r !== "object" || Array.isArray(r) || typeof r.domain !== "string" || !r.domain.trim() || typeof r.target !== "string" || !r.target.trim()) {
            throw new HostError("resource requires non-empty domain and target", { errorCode: "METHOD_NOT_ALLOWED" });
          }
          const selector = { domain: r.domain, target: r.target };
          if (r.scope !== undefined && r.scope !== null) {
            if (typeof r.scope !== "string" || !r.scope.trim()) {
              throw new HostError("resource scope must be a non-empty string", { errorCode: "METHOD_NOT_ALLOWED" });
            }
            selector.scope = r.scope;
          }
          if (!ctx.resourceSnapshots) throw new HostError("resource snapshots are not configured", { errorCode: "CONFIG_ERROR" });
          const snapshots = ctx.resourceSnapshots.list(selector);
          return toolResult({
            ok: true, resource: selector, snapshots,
            keep: ctx.resourceSnapshots.keep, count: snapshots.length,
            totalBytes: snapshots.reduce((n, s) => n + (s.bytes ?? 0), 0),
          });
        }
        const card = requireCard(args);
        const snapshots = ctx.snapshots.list(card);
        return toolResult({
          ok: true, card, snapshots,
          keep: ctx.snapshots.keep, count: snapshots.length,
          totalBytes: snapshots.reduce((n, s) => n + (s.bytes ?? 0), 0),
        });
      },
    },
    {
      name: "tavern_undo_card",
      description: "取自有快照经宿主 replacePath 通道恢复卡片；必须 confirm:true，可带 expectedRevision 防并发覆盖（未跟踪卡用 null）。默认最近一份，可用 stamp 指定更早的快照（update/replace 返回的 snapshot 字段）。返回 byteEqual/rawEqual/metaReset、metaBefore/After、summaryBefore/After、validation 与 warnings。已知限制：宿主重建 meta（revisionHistory 清空、importedAt 重置），仅内容级还原；metaReset 标明 meta 变更。",
      inputSchema: {
        type: "object",
        properties: {
          card: { type: "string" },
          stamp: { type: "string" },
          confirm: { type: "boolean" },
          expectedRevision: { type: ["integer", "null"], description: "可选；给出时先本地校验当前 revision" },
        },
        required: ["card", "confirm"],
      },
      async handler(args) {
        const card = requireCard(args);
        if (args.confirm !== true) throw new HostError("confirm:true required", { errorCode: "METHOD_NOT_ALLOWED" });
        if (args.expectedRevision !== undefined) assertRevision(ctx, card, args.expectedRevision);
        const snap = args.stamp ? ctx.snapshots.get(card, args.stamp) : ctx.snapshots.latest(card);
        if (!snap) return toolResult({ ok: false, error: args.stamp ? "snapshot not found: " + args.stamp : "no snapshot" });
        const beforeText = ctx.cardFile.readText(card);
        const beforeShell = ctx.cardFile.readShell(card);
        const bytesBefore = Buffer.byteLength(beforeText, "utf8");
        let snapShell = null;
        try { snapShell = JSON.parse(snap.text); } catch { snapShell = null; }
        await ctx.host.rpc("importCard", { payload: toImportPayload(snapShell), replacePath: card });
        const after = afterState(ctx, card);
        const byteEqual = after.text === snap.text;
        const rawEqual = snapShell && after.shell ? isDeepStrictEqual(snapShell.raw, after.shell.raw) : null;
        const beforeMeta = beforeShell.meta ?? null;
        const afterMeta = after.shell ? (after.shell.meta ?? null) : null;
        const metaReset = after.shell ? !isDeepStrictEqual(beforeMeta, afterMeta) : null;
        const rev = revFields(card);
        const warnings = [];
        if (metaReset) warnings.push("host rebuilt card meta during undo importCard (metaReset:true): revisionHistory/importedAt/updatedAt may be reset; content-level restore only");
        if (byteEqual === false) warnings.push("restored file is not byte-identical to the snapshot (byteEqual:false)");
        if (rawEqual === false) warnings.push("restored raw differs from snapshot raw (rawEqual:false)");
        if (after.shell && !validateShell(after.shell).valid) warnings.push("restored card validation reports errors; run tavern_validate_card");
        return toolResult({
          ok: true, snapshot: snap.stamp, restoredFrom: snap.stamp, card,
          ...rev, byteEqual, rawEqual, metaReset,
          bytesBefore, bytesAfter: after.bytes,
          metaBefore: metaSummary(beforeShell), metaAfter: after.shell ? metaSummary(after.shell) : null,
          summaryBefore: summarizeShell(beforeShell), summaryAfter: after.shell ? summarizeShell(after.shell) : null,
          validation: after.shell ? validationReceipt(after.shell) : { valid: false, errorCount: 1, warningCount: 0, issuesTotal: 1, truncated: false, issues: [{ severity: "error", code: "BAD_SHELL", path: "/raw", message: "restored card is not valid JSON" }] },
          warnings,
        });
      },
    },
    {
      name: "tavern_validate_card",
      description: "只读校验卡片结构与常见内容损坏（v2/v3 内容根、危险键、世界书条目 id/keys/content、character_book 误放于顶层、regex_scripts 与 tavern_helper 形状），返回 valid/errorCount/warningCount/issues/summary。不调用宿主 RPC、不写文件。",
      inputSchema: {
        type: "object",
        properties: { card: { type: "string" } },
        required: ["card"],
      },
      async handler(args) {
        const card = requireCard(args);
        const shell = ctx.cardFile.readShell(card);
        const v = validateShell(shell);
        return toolResult({
          ok: true, card, valid: v.valid, errorCount: v.errorCount, warningCount: v.warningCount,
          issuesTotal: v.issuesTotal, truncated: v.issues.length < v.issuesTotal || v.truncated,
          issues: v.issues, summary: summarizeShell(shell), ...revFields(card),
        });
      },
    },
    {
      name: "tavern_export_card",
      description: "只读导出卡片副本到本地 MCP stateDir 下的 exports/ 目录（不写酒馆数据目录、不调用宿主 RPC）。format: raw（默认，仅卡片 raw 内容）或 shell（工作区外壳）。返回绝对路径、bytes、sha256、revision/revisionTracked。",
      inputSchema: {
        type: "object",
        properties: {
          card: { type: "string" },
          format: { type: "string", enum: ["raw", "shell"], default: "raw" },
        },
        required: ["card"],
      },
      async handler(args) {
        const card = requireCard(args);
        const format = args.format ?? "raw";
        if (format !== "raw" && format !== "shell") throw new HostError("format must be raw or shell", { errorCode: "METHOD_NOT_ALLOWED" });
        if (typeof ctx.stateDir !== "string" || !ctx.stateDir) throw new HostError("stateDir is not configured", { errorCode: "CONFIG_ERROR" });
        const shell = ctx.cardFile.readShell(card);
        const text = format === "raw" ? JSON.stringify(shell.raw) : ctx.cardFile.readText(card);
        const bytes = Buffer.from(text, "utf8");
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const dir = join(ctx.stateDir, "exports");
        mkdirSync(dir, { recursive: true });
        const base = basename(card).replace(/\.json$/i, "").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_") || "card";
        const path = join(dir, base + "." + sha256.slice(0, 12) + "." + format + ".json");
        writeFileSync(path, bytes);
        return toolResult({ ok: true, card, format, path, bytes: bytes.length, sha256, ...revFields(card) });
      },
    },
    {
      name: "tavern_diff_card",
      description: "只读比较当前卡与本地旧快照（默认最近一份，可用 stamp 指定）；对照字段、世界书条目（按 id 或索引匹配）、extensions 键、regex_scripts 与 tavern_helper 的变化，摘要超 32KB 预算会截断明细但保留计数。无快照返回 ok:false。不调用宿主 RPC。",
      inputSchema: {
        type: "object",
        properties: {
          card: { type: "string" },
          stamp: { type: "string" },
        },
        required: ["card"],
      },
      async handler(args) {
        const card = requireCard(args);
        const snap = args.stamp ? ctx.snapshots.get(card, args.stamp) : ctx.snapshots.latest(card);
        if (!snap) return toolResult({ ok: false, error: args.stamp ? "snapshot not found: " + args.stamp : "no snapshot" });
        let oldShell;
        try { oldShell = JSON.parse(snap.text); } catch { oldShell = null; }
        if (!oldShell || typeof oldShell !== "object") return toolResult({ ok: false, error: "snapshot is not valid JSON: " + snap.stamp });
        const current = ctx.cardFile.readShell(card);
        const diff = diffRawCards(oldShell.raw, current.raw);
        return toolResult({ ok: true, card, snapshotStamp: snap.stamp, ...revFields(card), ...diff });
      },
    },
    {
      name: "tavern_diff_card_payload",
      description: "只读比较当前卡与候选 payload（原始 ST 卡对象、工作区外壳或 {kind:\"text\",text} JSON），预览写入前变化：字段、世界书条目（按 id 或索引匹配）、extensions 键、regex_scripts、tavern_helper 与计数。png/charx 不能静态比较（METHOD_NOT_ALLOWED）。超 32KB 预算截断明细保留计数。不调用宿主 RPC。",
      inputSchema: {
        type: "object",
        properties: {
          card: { type: "string" },
          payload: { description: "候选卡对象（原始 ST 卡、工作区外壳或 {kind:\"text\", text}）" },
        },
        required: ["card", "payload"],
      },
      async handler(args) {
        const card = requireCard(args);
        if (args.payload === undefined || args.payload === null) throw new HostError("payload required", { errorCode: "METHOD_NOT_ALLOWED" });
        const exp = rawFromPayload(args.payload);
        if (!exp.known) throw new HostError("payload must be a raw card object, workspace shell, or {kind:\"text\",text}; png/charx payloads cannot be diffed statically", { errorCode: "METHOD_NOT_ALLOWED" });
        const current = ctx.cardFile.readShell(card);
        const diff = diffRawCards(current.raw, exp.raw);
        return toolResult({ ok: true, card, ...revFields(card), ...diff });
      },
    },
  ];
}
