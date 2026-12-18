import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { tools as resourceTools } from "../tools/resources.js";
import { tools as observeTools } from "../tools/observe.js";
import { createHost } from "../lib/host.js";
import { createCardFile } from "../lib/cardfile.js";
import { createSnapshots } from "../lib/snapshots.js";
import { join } from "node:path";
import { BUDGET } from "../lib/budget.js";

const RES_NAMES = ["tavern_list_worldbooks","tavern_get_worldbook","tavern_update_worldbook","tavern_list_presets","tavern_get_preset","tavern_update_preset_entry","tavern_move_preset_entry"];
const OBS_NAMES = ["tavern_list_sessions","tavern_transcript","tavern_session_diagnostics","tavern_request_context","tavern_recall_log"];

function fixtureCtx(fixtures = {}) {
  const calls = [];
  const rpc = async (method, args) => {
    calls.push([method, args]);
    const f = fixtures[method];
    if (typeof f === "function") return f(args);
    if (f !== undefined) return f;
    throw new Error("unexpected rpc call: " + method);
  };
  return { calls, ctx: { host: { rpc, get: async () => ({}), base: "http://127.0.0.1:1", home: "C:/FixtureData/home" },
    cardfile: { revision: async () => 1, read: async () => ({}), fields: async () => [], readField: async () => ({}), search: async () => [] },
    snapshots: { save: async () => {}, list: async () => [], read: async () => "" }, dataDir: "C:/FixtureData/home" } };
}
const byName = (tools, name) => tools.find(t => t.name === name);
const bytes = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");
// handlers return the MCP toolResult envelope {content:[{type:"text",text}]} (index.js/cards.js contract)
const run = async (t, args) => {
  const res = await t.handler(args);
  assert.ok(res?.content?.[0]?.text, "toolResult envelope");
  assert.ok(!res.isError, "unexpected tool error: " + res.content[0].text);
  return JSON.parse(res.content[0].text);
};

describe("Task 7 unit: tool surface", () => {
  test("resources exports 7 tools with exact names", () => {
    const { ctx } = fixtureCtx();
    assert.deepEqual(resourceTools(ctx).map(t => t.name).sort(), [...RES_NAMES].sort());
  });
  test("observe exports 5 tools with exact names", () => {
    const { ctx } = fixtureCtx();
    assert.deepEqual(observeTools(ctx).map(t => t.name).sort(), [...OBS_NAMES].sort());
  });
});

describe("Task 7 unit: write validation must reject BEFORE any host call", () => {
  test("update_preset_entry rejects forbidden patch keys", async () => {
    const { ctx, calls } = fixtureCtx();
    const t = byName(resourceTools(ctx), "tavern_update_preset_entry");
    for (const key of ["id", "enabled", "phase", "regex"]) {
      await assert.rejects(() => t.handler({ path: "presets/x.json", entryKey: "1", patch: { [key]: 1 } }));
    }
    assert.equal(calls.length, 0);
  });
  test("move_preset_entry requires revision", async () => {
    const { ctx, calls } = fixtureCtx();
    const t = byName(resourceTools(ctx), "tavern_move_preset_entry");
    await assert.rejects(() => t.handler({ path: "presets/x.json", entryKey: "1", phase: "front", beforeEntryKey: "" }));
    assert.equal(calls.length, 0);
  });
  test("update_worldbook requires update object and snapshots before write", async () => {
    const saved = [];
    const { ctx, calls } = fixtureCtx({
      getWorldBook: { source: { kind: "standalone", path: "worldbooks/w.json" }, view: { entries: [] }, revision: 111 },
      updateWorldBook: { source: { kind: "standalone", path: "worldbooks/w.json" }, revision: 222, lean: true },
    });
    ctx.snapshots.save = async (key, text) => { saved.push([key, text]); };
    const t = byName(resourceTools(ctx), "tavern_update_worldbook");
    await assert.rejects(() => t.handler({ source: "worldbooks/w.json" }));
    assert.equal(calls.length, 0);
    const r = await run(t, { source: "worldbooks/w.json", update: { name: "n" } });
    assert.equal(saved.length, 1, "snapshot before write");
    assert.ok(calls.some(([m]) => m === "updateWorldBook"));
    assert.ok(r.revision === 222 || r.lean === true);
  });
});

describe("Task 7 unit: paging & budget projections", () => {
  const entries = Array.from({ length: 60 }, (_, i) => ({ uid: i, key: ["k" + i], content: "x".repeat(50), comment: "c" + i }));
  test("get_worldbook default entryLimit 10, max 50, nextEntry", async () => {
    const { ctx } = fixtureCtx({ getWorldBook: { source: "s", view: { entries }, revision: 1 } });
    const t = byName(resourceTools(ctx), "tavern_get_worldbook");
    const r = await run(t, { source: "worldbooks/w.json" });
    assert.equal(r.entries.length, 10);
    assert.equal(r.nextEntry, 10);
    const r2 = await run(t, { source: "worldbooks/w.json", entryLimit: 999 });
    assert.equal(r2.entries.length, 50);
    assert.ok(bytes(r2) <= BUDGET);
  });
  test("get_worldbook ifRevision unchanged passthrough", async () => {
    const { ctx } = fixtureCtx({ getWorldBook: (a) => a.ifRevision === 7 ? { unchanged: true, revision: 7 } : { source: "s", view: { entries }, revision: 7 } });
    const t = byName(resourceTools(ctx), "tavern_get_worldbook");
    const r = await run(t, { source: "worldbooks/w.json", ifRevision: 7 });
    assert.equal(r.unchanged, true);
  });
  test("list_sessions windows with nextOffset", async () => {
    const sessions = Array.from({ length: 100 }, (_, i) => ({ id: "chat-" + i, cardName: "卡" + i, mode: "card", updatedAt: i, preview: { userText: "u".repeat(200), replyText: "r".repeat(200) } }));
    const { ctx } = fixtureCtx({ listSessions: { sessions } });
    const t = byName(observeTools(ctx), "tavern_list_sessions");
    const r = await run(t, {});
    assert.ok(r.sessions.length <= 30);
    assert.equal(r.nextOffset, r.sessions.length);
    assert.ok(bytes(r) <= BUDGET);
  });
  test("get_preset huge preset stays within budget and pages entries", async () => {
    const preset = { path: "presets/big.json", revision: "sha", entries: Array.from({ length: 400 }, (_, i) => ({ id: i, name: "e" + i, role: "system", enabled: true, content: "y".repeat(3000) })) };
    const { ctx } = fixtureCtx({ getPreset: { preset } });
    const t = byName(resourceTools(ctx), "tavern_get_preset");
    const r = await run(t, { path: "presets/big.json" });
    assert.ok(bytes(r) <= BUDGET, "budget");
    assert.ok(r.nextEntry !== undefined || r.entryCount !== undefined, "paging marker");
  });
  test("transcript huge response trimmed with nextFrom", async () => {
    const storyTranscript = { messages: Array.from({ length: 120 }, (_, i) => ({ role: "assistant", text: "z".repeat(2000) })) };
    const { ctx } = fixtureCtx({ getStoryTranscript: { view: { big: "v".repeat(50000) }, storyTranscript, revision: 3 } });
    const t = byName(observeTools(ctx), "tavern_transcript");
    const r = await run(t, { sessionId: "session-x" });
    assert.ok(bytes(r) <= BUDGET);
    assert.ok(r.truncated === true && typeof r.nextFrom === "number");
  });
});

describe("Task 7 live: read-only smoke against running host", { skip: process.env.DSH_TAVERN_LIVE !== "1" }, () => {
  let ctx, live = false, tools;
  before(async () => {
    try {
      const host = createHost();
      await host.get("/version");
      const dataDir = join(host.home, "profile-data", "tavern");
      ctx = { host, cardFile: createCardFile(dataDir), snapshots: createSnapshots(join(import.meta.dirname, "..", ".state")), dataDir };
      tools = [...resourceTools(ctx), ...observeTools(ctx)];
      live = true;
    } catch { live = false; }
  });
  const call = async (name, args) => {
    assert.ok(live, "host must be running for live smoke");
    const t = byName(tools, name);
    const r = await run(t, args);
    assert.ok(bytes(r) <= BUDGET, name + " within budget");
    return r;
  };
  test("list_worldbooks + get_worldbook + ifRevision", async () => {
    const list = await call("tavern_list_worldbooks", {});
    const books = list.worldbooks ?? list.books ?? list;
    assert.ok(Array.isArray(books) && books.length > 0, "worldbooks exist");
    const src = books[0].source ?? books[0].path ?? books[0];
    const wb = await call("tavern_get_worldbook", { source: src });
    if (wb.revision !== undefined && wb.revision !== null) {
      const un = await call("tavern_get_worldbook", { source: src, ifRevision: wb.revision });
      assert.equal(un.unchanged, true);
    }
  });
  test("list_presets + get_preset", async () => {
    const list = await call("tavern_list_presets", {});
    const presets = list.presets ?? list;
    assert.ok(Array.isArray(presets) && presets.length > 0);
    const p = await call("tavern_get_preset", { path: presets[0].path });
    assert.ok(p);
  });
  test("list_sessions + transcript + diagnostics + request_context + recall_log", async () => {
    const ls = await call("tavern_list_sessions", {});
    assert.ok(Array.isArray(ls.sessions) && ls.sessions.length > 0);
    const sid = ls.sessions[0].sessionId ?? ls.sessions[0].id;
    const tr = await call("tavern_transcript", { sessionId: sid });
    assert.ok(tr);
    const dg = await call("tavern_session_diagnostics", { sessionId: sid });
    assert.ok(dg.filename || dg.text !== undefined);
    const rc = await call("tavern_request_context", { sessionId: sid });
    assert.ok(rc);
    const rl = await call("tavern_recall_log", { sessionId: sid });
    assert.ok(rl);
  });
});
