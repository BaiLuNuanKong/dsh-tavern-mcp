import { HostError } from "../lib/host.js";
import { BUDGET, clipText, toolResult } from "../lib/budget.js";
import { fitBudget } from "./observe.js";

const RESP_BUDGET = BUDGET - 2048;
const fits = (obj) => Buffer.byteLength(JSON.stringify(obj), "utf8") <= RESP_BUDGET;
const intInRange = (v, def, min, max) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : def;
};
const requireStr = (args, key) => {
  if (typeof args[key] !== "string" || !args[key]) {
    throw new HostError(key + " required", { errorCode: "METHOD_NOT_ALLOWED" });
  }
  return args[key];
};
const requireSource = (args) => {
  const s = args.source;
  if (typeof s === "string" && s) return s;
  if (s && typeof s === "object" && (s.path || s.cardPath)) return s;
  throw new HostError("source required (worldbook path or {kind,path|cardPath})", { errorCode: "METHOD_NOT_ALLOWED" });
};
// Snapshot key per dispatch: standalone -> source.path, card -> source.cardPath.
const worldbookKey = (source) => {
  if (typeof source === "string") return "worldbook:" + source;
  if (source.kind === "card") return "card-worldbook:" + source.cardPath;
  return "worldbook:" + source.path;
};
const PRESET_PATCH_FORBIDDEN = ["id", "enabled", "phase", "regex"];
const MOVE_PHASES = ["front", "middle", "back"];

export function tools(ctx) {
  return [
    {
      name: "tavern_list_worldbooks",
      description: "列出世界书目录（source/name/revision/条目数），单页不超 32KB。",
      inputSchema: { type: "object", properties: {} },
      async handler() {
        const resp = await ctx.host.rpc("listWorldBooks", {});
        // Live shape: {standalone:[{kind,path,name,entryCount,updatedAt,...}], embedded:[{kind:'card',cardPath,...}]}
        const books = [...(Array.isArray(resp.standalone) ? resp.standalone : []), ...(Array.isArray(resp.embedded) ? resp.embedded : [])];
        const slim = books.map((b) => ({
          source: b.kind === "card" ? { kind: "card", cardPath: b.cardPath } : { kind: "standalone", path: b.path },
          name: b.name, kind: b.kind, entryCount: b.entryCount,
          revision: b.updatedAt, globalEnabled: b.globalEnabled,
        }));
        return toolResult(fitBudget({ worldbooks: slim, total: books.length }));
      },
    },
    {
      name: "tavern_get_worldbook",
      description: "读取世界书。source=路径或 {kind:'standalone',path}/{kind:'card',cardPath}；ifRevision 相同返回 unchanged:true；条目按 entryOffset/entryLimit 分页（默认 10，最大 50）。",
      inputSchema: {
        type: "object",
        properties: {
          source: { description: "世界书定位：路径字符串或 source 对象（必填）" },
          ifRevision: { description: "已知修订号（updatedAt 时间戳），相同则只回 unchanged" },
          entryOffset: { type: "integer", minimum: 0, description: "条目起点，默认 0" },
          entryLimit: { type: "integer", minimum: 1, maximum: 50, description: "条目窗口，默认 10，最大 50" },
        },
        required: ["source"],
      },
      async handler(args) {
        const source = requireSource(args);
        const a = { source };
        if (args.ifRevision !== undefined) a.ifRevision = args.ifRevision;
        const resp = await ctx.host.rpc("getWorldBook", a);
        if (resp.unchanged) return toolResult(resp);
        const view = resp.view ?? {};
        const entries = Array.isArray(view.entries) ? view.entries : [];
        const offset = intInRange(args.entryOffset, 0, 0, entries.length);
        const limit = intInRange(args.entryLimit, 10, 1, 50);
        const out = {
          source: resp.source, revision: resp.revision, globalEnabled: resp.globalEnabled,
          view: { ...view, entries: undefined },
          entryCount: entries.length, entries: entries.slice(offset, offset + limit),
        };
        if (offset + limit < entries.length) out.nextEntry = offset + limit;
        return toolResult(fitBudget(out));
      },
    },
    {
      name: "tavern_update_worldbook",
      description: "修改世界书（updateWorldBook，lean 响应）。update={name?,description?,scanDepth?,tokenBudget?,recursiveScanning?,channel?,operations?}；operations: add/update/delete，ref='entry:N'，≤20 条。写前自动全量快照到 .state。宿主无乐观锁参数，改前请先 get_worldbook 确认 revision。",
      inputSchema: {
        type: "object",
        properties: {
          source: { description: "世界书定位（必填）" },
          update: { type: "object", description: "修改请求对象（必填），透传宿主" },
        },
        required: ["source", "update"],
      },
      async handler(args) {
        const source = requireSource(args);
        if (!args.update || typeof args.update !== "object" || Array.isArray(args.update)) {
          throw new HostError("update object required", { errorCode: "METHOD_NOT_ALLOWED" });
        }
        const full = await ctx.host.rpc("getWorldBook", { source });
        await ctx.snapshots.save(worldbookKey(source), JSON.stringify(full));
        const resp = await ctx.host.rpc("updateWorldBook", { source, update: args.update, lean: true });
        return toolResult({ ok: true, ...resp });
      },
    },
    {
      name: "tavern_list_presets",
      description: "列出预设目录（path/name/revision/条目数），单页不超 32KB。",
      inputSchema: { type: "object", properties: {} },
      async handler() {
        const resp = await ctx.host.rpc("listPresets", {});
        const presets = Array.isArray(resp.presets) ? resp.presets : Array.isArray(resp) ? resp : [];
        const slim = presets.map((p) => ({ path: p.path, name: p.title ?? p.name, revision: p.revision, entryCount: p.promptCount ?? p.entryCount ?? p.entries?.length }));
        return toolResult(fitBudget({ presets: slim, total: presets.length }));
      },
    },
    {
      name: "tavern_get_preset",
      description: "读取预设。小预设全量返回；大预设返回条目摘要窗口（entryOffset/entryLimit，默认 20，最大 100），用 entryKey+offset/limit 读单条全文（clipText 分页）。revision 为预设文件 sha256，move_preset_entry 需要它。",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "预设路径（必填）" },
          entryOffset: { type: "integer", minimum: 0, description: "摘要窗口起点，默认 0" },
          entryLimit: { type: "integer", minimum: 1, maximum: 100, description: "摘要窗口条数，默认 20" },
          entryKey: { type: "string", description: "读单条全文时的条目 id" },
          offset: { type: "integer", minimum: 0, description: "单条 content 字符起点，默认 0" },
          limit: { type: "integer", minimum: 1, maximum: 12000, description: "单条 content 字符数，默认 6000" },
        },
        required: ["path"],
      },
      async handler(args) {
        const path = requireStr(args, "path");
        const resp = await ctx.host.rpc("getPreset", { path });
        const preset = resp.preset ?? resp;
        const entries = Array.isArray(preset.entries) ? preset.entries : [];
        if (args.entryKey !== undefined) {
          const e = entries.find((x) => String(x.id) === String(args.entryKey));
          if (!e) throw new HostError("entry not found: " + args.entryKey, { errorCode: "ENTRY_NOT_FOUND" });
          const content = typeof e.content === "string" ? e.content : JSON.stringify(e.content ?? "");
          return toolResult({
            path, revision: preset.revision, entryKey: String(e.id), name: e.name, role: e.role, enabled: e.enabled,
            ...clipText(content, intInRange(args.offset, 0, 0, Number.MAX_SAFE_INTEGER), intInRange(args.limit, 6000, 1, 12000)),
          });
        }
        if (fits({ preset })) return toolResult({ preset });
        const offset = intInRange(args.entryOffset, 0, 0, entries.length);
        const limit = intInRange(args.entryLimit, 20, 1, 100);
        const out = {
          path: preset.path ?? path, revision: preset.revision, entryCount: entries.length,
          entries: entries.slice(offset, offset + limit).map((e) => ({
            entryKey: String(e.id), name: e.name, role: e.role, enabled: e.enabled,
            contentChars: typeof e.content === "string" ? e.content.length : JSON.stringify(e.content ?? "").length,
          })),
          hint: "用 entryKey+offset/limit 读单条全文",
        };
        if (offset + limit < entries.length) out.nextEntry = offset + limit;
        return toolResult(fitBudget(out));
      },
    },
    {
      name: "tavern_update_preset_entry",
      description: "修改预设条目内容（updatePresetEntry）。patch 白名单：name/role/content（宿主另支持 enabled，本工具按任务书禁用；id/phase/regex 一律拒绝）。ifMatch=条目内容 sha256 可选乐观锁。写前自动全量快照。",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "预设路径（必填）" },
          entryKey: { type: "string", description: "条目 id（必填）" },
          patch: { type: "object", description: "修改字段（必填）：name/role/content" },
          ifMatch: { type: "string", description: "条目内容 sha256，可选乐观锁" },
        },
        required: ["path", "entryKey", "patch"],
      },
      async handler(args) {
        const path = requireStr(args, "path");
        const entryKey = requireStr(args, "entryKey");
        if (!args.patch || typeof args.patch !== "object" || Array.isArray(args.patch)) {
          throw new HostError("patch object required", { errorCode: "METHOD_NOT_ALLOWED" });
        }
        for (const key of Object.keys(args.patch)) {
          if (PRESET_PATCH_FORBIDDEN.includes(key)) {
            throw new HostError("patch key not allowed: " + key, { errorCode: "METHOD_NOT_ALLOWED" });
          }
        }
        const full = await ctx.host.rpc("getPreset", { path });
        await ctx.snapshots.save("preset:" + path, JSON.stringify(full));
        const a = { path, entryKey, patch: args.patch };
        if (args.ifMatch !== undefined) a.ifMatch = args.ifMatch;
        const resp = await ctx.host.rpc("updatePresetEntry", a);
        return toolResult({ ok: true, revision: resp.preset?.revision });
      },
    },
    {
      name: "tavern_move_preset_entry",
      description: "移动预设条目（movePresetEntry）。phase=front|middle|back；beforeEntryKey='' 表示段尾；revision 必填（get_preset 返回的 sha256）。写前自动全量快照。",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "预设路径（必填）" },
          entryKey: { type: "string", description: "条目 id（必填）" },
          phase: { type: "string", enum: MOVE_PHASES, description: "目标分段（必填）" },
          beforeEntryKey: { type: "string", description: "插到该条目之前；'' = 段尾，默认 ''" },
          revision: { type: "string", description: "预设文件 sha256（必填，来自 get_preset）" },
        },
        required: ["path", "entryKey", "phase", "revision"],
      },
      async handler(args) {
        const path = requireStr(args, "path");
        const entryKey = requireStr(args, "entryKey");
        if (typeof args.revision !== "string" || !args.revision) {
          throw new HostError("revision is required", { errorCode: "METHOD_NOT_ALLOWED" });
        }
        if (!MOVE_PHASES.includes(args.phase)) {
          throw new HostError("phase must be front|middle|back", { errorCode: "METHOD_NOT_ALLOWED" });
        }
        const beforeEntryKey = typeof args.beforeEntryKey === "string" ? args.beforeEntryKey : "";
        const full = await ctx.host.rpc("getPreset", { path });
        await ctx.snapshots.save("preset:" + path, JSON.stringify(full));
        const resp = await ctx.host.rpc("movePresetEntry", { path, entryKey, phase: args.phase, beforeEntryKey, revision: args.revision });
        return toolResult({ ok: true, revision: resp.preset?.revision });
      },
    },
  ];
}
