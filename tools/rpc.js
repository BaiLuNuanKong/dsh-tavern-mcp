import { HostError } from "../lib/host.js";
import { BUDGET, toolResult } from "../lib/budget.js";

const RESP_BUDGET = BUDGET - 2048;
const fits = (obj) => Buffer.byteLength(JSON.stringify(obj), "utf8") <= RESP_BUDGET;

// Explicit allowlist — default deny. Read-only methods only: write paths must
// go through the guarded dedicated tools (expectedRevision, confirm, snapshot,
// character_book shrink guard). play writes, settings writes, delete*,
// transfer*, plugins* and maintenance updates are never allowed here.
const ALLOW = new Set([
  "listCards", "getCard", "listWorldBooks", "getWorldBook", "listPresets", "getPreset",
  "listSessions", "getSession", "getStoryTranscript", "exportSessionDiagnostics",
  "getLatestRequestContext", "getWorldBookRecallLog",
]);

export function tools(ctx) {
  return [
    {
      name: "tavern_rpc",
      description: "只读逃生口：转发白名单内的只读宿主 RPC 方法；默认拒绝未知方法、所有写方法与破坏性方法（写操作请用 tavern_update_* / tavern_replace_card / tavern_undo_card）。超 32KB 会裁剪并提示改用专用分页工具。",
      inputSchema: {
        type: "object",
        properties: {
          method: { type: "string", description: `允许的只读方法：${[...ALLOW].join(", ")}` },
          args: { type: "object", default: {} },
        },
        required: ["method"],
      },
      async handler(args) {
        const method = args.method;
        if (typeof method !== "string" || !ALLOW.has(method)) {
          throw new HostError(`method not allowed: ${method}. 可用工具见 tools/list。`, { errorCode: "METHOD_NOT_ALLOWED" });
        }
        const res = await ctx.host.rpc(method, args.args ?? {});
        if (fits(res)) return toolResult(res);
        const scalars = {};
        for (const [k, v] of Object.entries(res)) {
          if (v === null || typeof v !== "object") scalars[k] = v;
        }
        return toolResult({ ...scalars, ok: res.ok, truncated: true, hint: "用专用分页工具（tavern_read_card / tavern_search_card / tavern_transcript）分页读取" });
      },
    },
  ];
}