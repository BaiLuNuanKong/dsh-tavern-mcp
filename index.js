#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { join } from "node:path";
import { homedir } from "node:os";
import { createHost, HostError } from "./lib/host.js";
import { createCardFile } from "./lib/cardfile.js";
import { createSnapshots } from "./lib/snapshots.js";
import { createResourceSnapshots } from "./lib/resource-snapshots.js";
import { toolError } from "./lib/budget.js";
import { createTools } from "./tools/registry.js";

let host;
try {
  host = createHost();
} catch (e) {
  console.error("dsh-tavern-mcp: " + e.message);
  process.exit(1);
}
const dataDir = join(host.home, "profile-data", "tavern");
function defaultStateDir() {
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "dsh-tavern-mcp", "state");
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "dsh-tavern-mcp");
}
const stateDir = process.env.DSH_TAVERN_MCP_STATE_DIR || defaultStateDir();
const ctx = {
  host, dataDir, home: host.home, stateDir,
  cardFile: createCardFile(dataDir),
  snapshots: createSnapshots(stateDir),
  resourceSnapshots: createResourceSnapshots(stateDir),
};

const all = createTools(ctx);
const server = new Server({ name: "dsh-tavern", version: "0.4.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: all.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const tool = all.find((t) => t.name === req.params.name);
  if (!tool) return toolError(new HostError("unknown tool: " + req.params.name, { errorCode: "METHOD_NOT_ALLOWED" }));
  try {
    return await tool.handler(req.params.arguments ?? {});
  } catch (e) {
    return toolError(e);
  }
});
await server.connect(new StdioServerTransport());
