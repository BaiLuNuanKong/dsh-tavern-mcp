import { toolResult } from "../lib/budget.js";

export function tools(host) {
  return [
    {
      name: "tavern_status",
      description: "酒馆宿主运行状态：pid/port、版本、runtimeGeneration、认证状态",
      inputSchema: { type: "object", properties: {} },
      async handler() {
        let running = false;
        let auth = "ok";
        let gen;
        try {
          gen = await host.get("/api/dsh-tavern/runtime-generation");
          running = true;
        } catch (e) {
          auth = e.errorCode ?? "ERROR";
          gen = { error: e.message, errorCode: e.errorCode };
        }
        let version = null;
        if (running) {
          try {
            version = await host.get("/version");
          } catch (e) {
            version = { error: e.message };
          }
        }
        return toolResult({ ok: true, running, base: host.base, version, runtimeGeneration: gen, auth });
      },
    },
  ];
}
