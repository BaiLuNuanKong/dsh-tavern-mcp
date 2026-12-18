import { readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { tools as statusTools } from "./status.js";
import { tools as cardTools } from "./cards.js";
import { tools as resourceTools } from "./resources.js";
import { tools as observeTools } from "./observe.js";
import { tools as rpcTools } from "./rpc.js";
import { tools as regexTools } from "./regex.js";

// Existing modules keep their explicit registration/order. New domain modules
// opt in to discovery by exporting both `domain` (group name) and `tools`
// (ctx => tool[]); this lets parallel tasks add files without editing registry.
const EXPLICIT = new Set(["registry.js", "status.js", "cards.js", "resources.js", "observe.js", "rpc.js", "regex.js"]);
const discovered = [];

if (typeof import.meta.dirname === "string") {
  const files = readdirSync(import.meta.dirname)
    .filter((name) => name.endsWith(".js") && !EXPLICIT.has(name))
    .sort();
  for (const file of files) {
    const mod = await import(pathToFileURL(join(import.meta.dirname, file)).href);
    if (typeof mod.domain === "string" && mod.domain.trim() && typeof mod.tools === "function") {
      discovered.push({ file, domain: mod.domain, factory: mod.tools });
    }
  }
}

export function toolGroups(ctx) {
  return [
    { group: "status", tools: statusTools(ctx.host) },
    { group: "cards", tools: cardTools(ctx) },
    { group: "resources", tools: resourceTools(ctx) },
    { group: "observe", tools: observeTools(ctx) },
    { group: "rpc", tools: rpcTools(ctx) },
    { group: "regex", tools: regexTools(ctx) },
    ...discovered.map(({ domain, factory }) => ({ group: domain, tools: factory(ctx) })),
  ];
}

export function createTools(ctx) {
  return toolGroups(ctx).flatMap((g) => g.tools);
}
