import { HostError } from "../lib/host.js";
import { BUDGET, clipText, toolResult } from "../lib/budget.js";

const RESP_BUDGET = BUDGET - 2048;
const fits = (obj, budget = RESP_BUDGET) => Buffer.byteLength(JSON.stringify(obj), "utf8") <= budget;
const jsonStringBytes = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");
function jsonCharBytes(cp) {
  if (cp === 0x22 || cp === 0x5c) return 2;
  if (cp < 0x20) return cp === 8 || cp === 9 || cp === 10 || cp === 12 || cp === 13 ? 2 : 6;
  if (cp < 0x80) return 1;
  if (cp < 0x800) return 2;
  if (cp >= 0xd800 && cp <= 0xdfff) return 6;
  if (cp < 0x10000) return 3;
  return 4;
}
function safeUtf16Slice(text, maxUnits) {
  if (text.length <= maxUnits) return text;
  let end = Math.max(0, maxUnits);
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}
const intInRange = (v, def, min, max) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : def;
};
const requireSession = (args) => {
  if (typeof args.sessionId !== "string" || !args.sessionId) {
    throw new HostError("sessionId required", { errorCode: "METHOD_NOT_ALLOWED" });
  }
  return args.sessionId;
};

// Generic budget guard for host responses whose shape we do not fully own:
// clip long string leaves, cap long arrays, then fall back to a paged preview.
export function fitBudget(obj, budget = RESP_BUDGET) {
  if (fits(obj, budget)) return obj;
  const shrink = (v) => {
    if (typeof v === "string") {
      if (v.length <= 1024) return v;
      const head = safeUtf16Slice(v, 1024);
      return head + `…[truncated ${v.length - head.length} chars]`;
    }
    if (Array.isArray(v)) {
      const a = v.slice(0, 50).map(shrink);
      if (v.length > 50) a.push({ truncatedArray: true, remaining: v.length - 50 });
      return a;
    }
    if (v && typeof v === "object") {
      const o = {};
      for (const [k, val] of Object.entries(v)) o[k] = shrink(val);
      return o;
    }
    return v;
  };
  const s = shrink(obj);
  if (fits(s, budget)) return s;
  const json = JSON.stringify(obj);
  if (json === undefined) return obj;
  const envelope = (preview, nextOffset) => ({ truncated: true, totalChars: json.length, preview, nextOffset });
  const emptyEnvelopeBytes = jsonStringBytes(envelope("", json.length));
  let capacity = budget - emptyEnvelopeBytes;
  let preview = "";
  let used = 0;
  let endOffset = 0;
  if (capacity > 0) {
    for (const ch of json) {
      const size = jsonCharBytes(ch.codePointAt(0));
      if (used + size > capacity) break;
      preview += ch;
      used += size;
      endOffset += ch.length;
    }
  }
  let out = envelope(preview, endOffset);
  // The nextOffset digit count can only shrink as the preview is trimmed, but verify the real encoded size anyway.
  while (!fits(out, budget) && preview.length > 0) {
    preview = safeUtf16Slice(preview, Math.max(0, preview.length - (preview.charCodeAt(preview.length - 1) >= 0xdc00 && preview.charCodeAt(preview.length - 1) <= 0xdfff && preview.charCodeAt(preview.length - 2) >= 0xd800 && preview.charCodeAt(preview.length - 2) <= 0xdbff ? 2 : 1)));
    endOffset = preview.length;
    out = envelope(preview, endOffset);
  }
  if (!fits(out, budget)) {
    const minimal = envelope("", 0);
    if (fits(minimal, budget)) return minimal;
    return { truncated: true };
  }
  return out;
}

export function tools(ctx) {
  return [
    {
      name: "tavern_list_sessions",
      description: "列出酒馆会话（id/卡名/模式/更新时间），offset/limit 分页，单页不超 32KB。",
      inputSchema: {
        type: "object",
        properties: {
          offset: { type: "integer", minimum: 0, description: "起始下标，默认 0" },
          limit: { type: "integer", minimum: 1, maximum: 100, description: "每页条数，默认 30，最大 100" },
        },
      },
      async handler(args) {
        const resp = await ctx.host.rpc("listSessions", {});
        const sessions = Array.isArray(resp.sessions) ? resp.sessions : [];
        const offset = intInRange(args.offset, 0, 0, sessions.length);
        const limit = intInRange(args.limit, 30, 1, 100);
        const page = sessions.slice(offset, offset + limit).map((s) => ({
          id: s.id, sessionId: s.sessionId, cardName: s.cardName, mode: s.mode,
          updatedAt: s.updatedAt, lastOpenedAt: s.lastOpenedAt, title: s.title,
        }));
        const out = { sessions: page, total: sessions.length };
        if (offset + limit < sessions.length) out.nextOffset = offset + limit;
        return toolResult(fitBudget(out));
      },
    },
    {
      name: "tavern_transcript",
      description: "读取会话剧情记录（getStoryTranscript）。from=historyFrom 起点；服务端窗口固定 120 条，超预算自动截断并给 nextFrom。",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "会话 id（必填）" },
          from: { type: "integer", minimum: 0, description: "historyFrom 起点，默认 0" },
          limit: { type: "integer", minimum: 1, maximum: 120, description: "最多返回消息数，默认 100" },
        },
        required: ["sessionId"],
      },
      async handler(args) {
        const sessionId = requireSession(args);
        const from = intInRange(args.from, 0, 0, Number.MAX_SAFE_INTEGER);
        const resp = await ctx.host.rpc("getStoryTranscript", { sessionId, historyFrom: from });
        if (resp.unchanged) return toolResult(resp);
        const st = resp.storyTranscript;
        const msgs = Array.isArray(st) ? st : Array.isArray(st?.messages) ? st.messages : Array.isArray(st?.rounds) ? st.rounds : null;
        const base = { revision: resp.revision, storySignature: resp.storySignature };
        if (!msgs) return toolResult(fitBudget({ ...base, storyTranscript: st }));
        const maxMsgs = intInRange(args.limit, 100, 1, 120);
        let kept = msgs.slice(0, maxMsgs);
        let out = { ...base, from, messageCount: msgs.length, messages: kept };
        while (!fits(out) && kept.length > 1) {
          kept = kept.slice(0, Math.max(1, Math.floor(kept.length / 2)));
          out = { ...base, from, messageCount: msgs.length, messages: kept };
        }
        if (!fits(out)) out = fitBudget({ ...base, from, messageCount: msgs.length, messages: kept.slice(0, 1) });
        if (kept.length < msgs.length) {
          out.truncated = true;
          out.nextFrom = from + kept.length;
        }
        return toolResult(out);
      },
    },
    {
      name: "tavern_session_diagnostics",
      description: "导出会话诊断报告（exportSessionDiagnostics）。text 为 JSON 字符串，offset/limit 分页读取。",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "会话 id（必填）" },
          offset: { type: "integer", minimum: 0, description: "text 字符起点，默认 0" },
          limit: { type: "integer", minimum: 1, maximum: 12000, description: "text 字符数，默认 6000" },
        },
        required: ["sessionId"],
      },
      async handler(args) {
        const sessionId = requireSession(args);
        const resp = await ctx.host.rpc("exportSessionDiagnostics", { sessionId });
        return toolResult({
          filename: resp.filename,
          ...clipText(String(resp.text ?? ""), intInRange(args.offset, 0, 0, Number.MAX_SAFE_INTEGER), intInRange(args.limit, 6000, 1, 12000)),
        });
      },
    },
    {
      name: "tavern_request_context",
      description: "读取会话最近一次模型请求上下文（getLatestRequestContext）。scope=foreground|background；超预算自动裁剪。",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "会话 id（必填）" },
          scope: { type: "string", enum: ["foreground", "background"], description: "请求范围，默认宿主决定" },
        },
        required: ["sessionId"],
      },
      async handler(args) {
        const sessionId = requireSession(args);
        const a = { sessionId };
        if (args.scope !== undefined) a.scope = args.scope;
        const resp = await ctx.host.rpc("getLatestRequestContext", a);
        return toolResult(fitBudget(resp));
      },
    },
    {
      name: "tavern_recall_log",
      description: "读取世界书召回日志（getWorldBookRecallLog）。limit 截断日志条数；超预算自动裁剪。",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "会话 id（可选，宿主按当前会话解析）" },
          turn: { type: "integer", minimum: 0, description: "指定楼层" },
          limit: { type: "integer", minimum: 1, maximum: 200, description: "最多日志条数，默认 50" },
        },
      },
      async handler(args) {
        const a = {};
        if (typeof args.sessionId === "string" && args.sessionId) a.sessionId = args.sessionId;
        if (args.turn !== undefined) a.turn = intInRange(args.turn, 0, 0, Number.MAX_SAFE_INTEGER);
        const resp = await ctx.host.rpc("getWorldBookRecallLog", a);
        const out = { ...resp };
        if (Array.isArray(out.log)) {
          const limit = intInRange(args.limit, 50, 1, 200);
          if (out.log.length > limit) {
            out.log = out.log.slice(0, limit);
            out.truncatedLog = true;
          }
        }
        return toolResult(fitBudget(out));
      },
    },
  ];
}
