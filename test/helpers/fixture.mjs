import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { createCardFile } from "../../lib/cardfile.js";
import { createSnapshots } from "../../lib/snapshots.js";
import { createResourceSnapshots } from "../../lib/resource-snapshots.js";

// The 26 tools present before the 2026-12-18 expansion takeover. Later tasks may
// append tools but must keep every one of these names and contracts.
export const BASELINE_TOOL_NAMES = [
  "tavern_status",
  "tavern_list_cards",
  "tavern_card_outline",
  "tavern_read_card",
  "tavern_search_card",
  "tavern_update_card",
  "tavern_replace_card",
  "tavern_list_snapshots",
  "tavern_undo_card",
  "tavern_validate_card",
  "tavern_export_card",
  "tavern_diff_card",
  "tavern_diff_card_payload",
  "tavern_list_worldbooks",
  "tavern_get_worldbook",
  "tavern_update_worldbook",
  "tavern_list_presets",
  "tavern_get_preset",
  "tavern_update_preset_entry",
  "tavern_move_preset_entry",
  "tavern_list_sessions",
  "tavern_transcript",
  "tavern_session_diagnostics",
  "tavern_request_context",
  "tavern_recall_log",
  "tavern_rpc",
];

const tempRoots = [];

export function cleanupTempDirs() {
  for (const dir of tempRoots.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

export function tempDir(prefix = "dsh-tavern-mcp-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

export function listFilesRecursive(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  const walk = (current, rel) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const childRel = rel ? join(rel, entry.name) : entry.name;
      const childAbs = join(current, entry.name);
      if (entry.isDirectory()) walk(childAbs, childRel);
      else out.push(childRel.split("\\").join("/"));
    }
  };
  walk(dir, "");
  return out.sort();
}

export function assertInsideDir(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("path is outside expected directory: " + child + " (parent " + parent + ")");
  }
  return true;
}

const clone = (value) => {
  if (value === undefined) return undefined;
  return typeof structuredClone === "function" ? structuredClone(value) : JSON.parse(JSON.stringify(value));
};

// Temporary fixture shared by guards tests and domain tests added by later tasks.
// Everything is written under an OS temp directory; Tavern's real data/resources
// directories are never touched.
export function createFixture(options = {}) {
  const root = options.root ?? tempDir(options.prefix ?? "dsh-tavern-mcp-fixture-");
  const dataDir = join(root, "profile-data", "tavern");
  const resourcesDir = join(dataDir, "data", "resources");
  const stateDir = options.stateDir ?? join(root, "state");
  mkdirSync(join(resourcesDir, "cards"), { recursive: true });
  mkdirSync(join(dataDir, "data"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const revFile = join(dataDir, "data", "card-projection-revisions.json");
  const writeRevisions = (cards) => writeFileSync(revFile, JSON.stringify({ version: 1, cards }));
  const initialRevisions = options.revisions ?? {};
  writeRevisions(initialRevisions);

  for (const [rel, content] of Object.entries(options.cards ?? {})) {
    const file = join(resourcesDir, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content), "utf8");
  }

  const cardFile = createCardFile(dataDir);
  const snapshots = createSnapshots(stateDir, { keep: options.keep ?? 10 });
  const resourceSnapshots = createResourceSnapshots(stateDir, {
    keep: options.resourceKeep ?? 10,
    maxBytes: options.resourceMaxBytes ?? 4 * 1024 * 1024,
  });

  const calls = [];
  const getCalls = [];
  let rpcImpl = options.rpc ?? (async (method) => { throw new Error("unexpected host rpc: " + method); });
  let getImpl = options.get ?? (async (path) => { throw new Error("unexpected host get: " + path); });

  const host = {
    base: "http://127.0.0.1:1",
    home: root,
    async rpc(method, args = {}) {
      calls.push({ method, args: clone(args) });
      return await rpcImpl(method, args);
    },
    async get(path) {
      getCalls.push({ path });
      return await getImpl(path);
    },
  };

  const ctx = { host, dataDir, home: root, stateDir, cardFile, snapshots, resourceSnapshots };

  const fixture = {
    root, dataDir, resourcesDir, stateDir, revFile,
    cardFile, snapshots, resourceSnapshots, host, ctx, calls, getCalls,
    setRpc(fn) { rpcImpl = fn; },
    setGet(fn) { getImpl = fn; },
    resetCalls() { calls.length = 0; getCalls.length = 0; },
    hostCallCount() { return calls.length + getCalls.length; },
    writeResource(rel, content) {
      const file = join(resourcesDir, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content), "utf8");
      return file;
    },
    readResource(rel) {
      return readFileSync(join(resourcesDir, rel), "utf8");
    },
    resourcePath(rel) { return join(resourcesDir, rel); },
    readRevisions() { return JSON.parse(readFileSync(revFile, "utf8")).cards ?? {}; },
    setRevision(card, revision) {
      const cards = fixture.readRevisions();
      cards[card] = revision;
      writeRevisions(cards);
      return revision;
    },
    bumpRevision(card) {
      const cards = fixture.readRevisions();
      const next = typeof cards[card] === "number" ? cards[card] + 1 : 1;
      cards[card] = next;
      writeRevisions(cards);
      return next;
    },
    resourceSnapshotFiles() {
      return listFilesRecursive(join(stateDir, "resource-snapshots"));
    },
    resourceSnapshotEnvelope(file) {
      return JSON.parse(readFileSync(join(stateDir, "resource-snapshots", file), "utf8"));
    },
    resourceSnapshotStat(file) {
      return statSync(join(stateDir, "resource-snapshots", file));
    },
  };
  return fixture;
}
