import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { tools as clueTools, domain } from "../tools/clues.js";
import { createFixture, cleanupTempDirs } from "./helpers/fixture.mjs";

after(() => cleanupTempDirs());

const RESP_BUDGET = 30720;
const byName = (tools, name) => tools.find((t) => t.name === name);
const byteLen = (v) => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v), "utf8");
const READ_METHODS = ["listClues", "getClue"];
const WRITE_METHODS = ["addClue", "updateClue", "deleteClue"];

async function callOk(tool, args) {
  const res = await tool.handler(args);
  assert.ok(res?.content?.[0]?.text, "toolResult envelope");
  assert.ok(!res.isError, "unexpected tool error: " + res.content[0].text);
  assert.ok(byteLen(res.content[0].text) <= RESP_BUDGET, "response exceeds 30720 bytes: " + byteLen(res.content[0].text));
  return JSON.parse(res.content[0].text);
}

async function callErr(tool, args) {
  try {
    const res = await tool.handler(args);
    if (res?.isError) return JSON.parse(res.content[0].text);
    assert.fail("expected error, got " + JSON.stringify(res));
  } catch (e) {
    return { message: String(e?.message ?? e), errorCode: e?.errorCode ?? "ERROR" };
  }
}

function makeClueFixture({ capabilities = ["clue.read", "clue.write"] } = {}) {
  const fx = createFixture();
  fx.host.capabilities = new Set(capabilities);
  const store = new Map();
  const keyFor = (args) => args.scope === "session"
    ? "session:" + args.sessionId
    : "card:" + (args.path || args.card || "");
  const seed = (key, clues) => store.set(key, { rev: 1, clues: clues.map((c) => ({ ...c })) });
  seed("session:s1", [
    { id: "c1", title: "线索一", content: "第一段内容", type: "item" },
    { id: "c2", title: "线索二", content: "含 token=abc123 的内容", type: "npc" },
    { id: "c3", title: "线索三", content: "第三段内容", type: "item" },
  ]);
  seed("card:cards/demo.json", [
    { id: "k1", title: "卡片线索", content: "卡片内容", type: "place" },
  ]);
  const entry = (args) => {
    const key = keyFor(args);
    const state = store.get(key);
    if (!state) throw new Error("clue store not found: " + key);
    return state;
  };
  const ensureRev = (state, args) => {
    if (args.expectedRevision !== state.rev) throw new Error("revision conflict: stale expectedRevision");
  };
  fx.setRpc(async (method, args) => {
    const state = entry(args);
    if (method === "listClues") {
      return { clues: state.clues.map(({ content, ...rest }) => ({ ...rest, contentPreview: String(content ?? "").slice(0, 40) })), revision: state.rev };
    }
    if (method === "getClue") {
      if (args.query !== undefined) {
        const q = String(args.query).toLowerCase();
        return { clues: state.clues.filter((c) => c.id === args.clueId || JSON.stringify(c).toLowerCase().includes(q)), revision: state.rev };
      }
      const clue = state.clues.find((c) => c.id === args.clueId);
      if (!clue) throw new Error("clue not found");
      return { clue, revision: state.rev };
    }
    if (method === "addClue") {
      ensureRev(state, args);
      if (!args.clue || typeof args.clue !== "object") throw new Error("clue required");
      const id = args.clue.id || "c" + (state.clues.length + 1) + "-" + Date.now();
      state.clues.push({ ...args.clue, id });
      state.rev++;
      return { clueId: id, revision: state.rev };
    }
    if (method === "updateClue") {
      ensureRev(state, args);
      const clue = state.clues.find((c) => c.id === args.clueId);
      if (!clue) throw new Error("clue not found");
      Object.assign(clue, args.clue || {});
      state.rev++;
      return { revision: state.rev };
    }
    if (method === "deleteClue") {
      ensureRev(state, args);
      const idx = state.clues.findIndex((c) => c.id === args.clueId);
      if (idx < 0) throw new Error("clue not found");
      state.clues.splice(idx, 1);
      state.rev++;
      return { revision: state.rev };
    }
    throw new Error("unexpected host rpc: " + method);
  });
  return { fx, store };
}

describe("tavern_clue_read", () => {
  test("registration and schemas are capability-gated for read and write tools", () => {
    assert.equal(domain, "clues");
    const docs = clueTools({});
    assert.equal(byName(docs, "tavern_clue_read"), undefined);
    assert.equal(byName(docs, "tavern_clue_write"), undefined);

    const { fx: readFx } = makeClueFixture({ capabilities: ["clue.read"] });
    const readTool = byName(clueTools(readFx.ctx), "tavern_clue_read");
    assert.ok(readTool);
    assert.equal(byName(clueTools(readFx.ctx), "tavern_clue_write"), undefined);
    const readSchema = JSON.stringify(readTool.inputSchema);
    assert.ok(readSchema.includes('"list"') && readSchema.includes('"get"'));
    assert.ok(readSchema.includes('"session"') && readSchema.includes('"card"'));

    const { fx } = makeClueFixture({ capabilities: [] });
    assert.equal(byName(clueTools(fx.ctx), "tavern_clue_read"), undefined);
    assert.equal(byName(clueTools(fx.ctx), "tavern_clue_write"), undefined);

    const { fx: fx2 } = makeClueFixture();
    assert.ok(byName(clueTools(fx2.ctx), "tavern_clue_read"));
    const wt = byName(clueTools(fx2.ctx), "tavern_clue_write");
    assert.ok(wt);
    const ws = JSON.stringify(wt.inputSchema);
    for (const a of ["add", "update", "delete"]) assert.ok(ws.includes('"' + a + '"'));
    assert.ok(!/gameplay|turn|playTurn/i.test(ws));
  });

  test("invalid scope and missing identifiers rejected with zero host calls", async () => {
    const { fx } = makeClueFixture();
    const readTool = byName(clueTools(fx.ctx), "tavern_clue_read");
    for (const bad of [
      { action: "list" },
      { action: "list", scope: "global" },
      { action: "list", scope: "session" },
      { action: "list", scope: "session", sessionId: "" },
      { action: "list", scope: "card" },
      { action: "list", scope: "card", card: "../evil.json" },
      { action: "list", scope: "card", card: "cards/sub/x.json" },
      { action: "get", scope: "session", sessionId: "s1" },
      { action: "unknown", scope: "session", sessionId: "s1" },
    ]) {
      const err = await callErr(readTool, bad);
      assert.equal(err.errorCode, "METHOD_NOT_ALLOWED", JSON.stringify(bad));
    }
    assert.equal(fx.hostCallCount(), 0);
  });

  test("list/get for session and card scopes, pagination, redaction", async () => {
    const { fx, store } = makeClueFixture();
    const tool = byName(clueTools(fx.ctx), "tavern_clue_read");

    const l1 = await callOk(tool, { action: "list", scope: "session", sessionId: "s1", offset: 0, limit: 2 });
    assert.equal(l1.ok, true);
    assert.equal(l1.scope, "session");
    assert.equal(l1.total, 3);
    assert.equal(l1.clues.length, 2);
    assert.equal(l1.nextOffset, 2);
    assert.equal(l1.revision, 1);
    assert.equal(l1.revisionTracked, true);
    const l2 = await callOk(tool, { action: "list", scope: "session", sessionId: "s1", offset: 2, limit: 2 });
    assert.equal(l2.clues.length, 1);
    assert.equal(l2.nextOffset, null);

    const gc = await callOk(tool, { action: "list", scope: "card", card: "cards/demo.json" });
    assert.equal(gc.total, 1);
    assert.equal(gc.clues[0].id, "k1");

    const g1 = await callOk(tool, { action: "get", scope: "session", sessionId: "s1", clueId: "c1" });
    assert.equal(g1.clue.id, "c1");
    assert.equal(g1.clue.content, "第一段内容");
    assert.equal(g1.revision, 1);

    const g2 = await callOk(tool, { action: "get", scope: "session", sessionId: "s1", clueId: "c2" });
    assert.ok(!JSON.stringify(g2).includes("abc123"));
    assert.ok(JSON.stringify(g2).includes("[redacted]"));

    // large store pagination under budget
    const huge = [];
    for (let i = 0; i < 150; i++) huge.push({ id: "h" + i, title: "线索" + i, content: "内容".repeat(300), type: "item" });
    store.set("session:big", { rev: 7, clues: huge });
    fx.setRpc(async (method, args) => {
      if (method === "listClues") return { clues: store.get("session:big").clues.map(({ content, ...r }) => ({ ...r, contentPreview: content.slice(0, 200) })), revision: 7 };
      throw new Error("unexpected " + method);
    });
    const page = await callOk(tool, { action: "list", scope: "session", sessionId: "big", limit: 20 });
    assert.equal(page.total, 150);
    assert.ok(page.clues.length > 0 && page.clues.length <= 20);
    assert.ok(byteLen(JSON.stringify(page)) <= RESP_BUDGET);
  });

  test("read tool is absent without clue.read; withdrawn capability still rejected at runtime", async () => {
    const { fx } = makeClueFixture({ capabilities: [] });
    assert.equal(byName(clueTools(fx.ctx), "tavern_clue_read"), undefined);
    assert.equal(byName(clueTools(fx.ctx), "tavern_clue_write"), undefined);

    const { fx: fx2 } = makeClueFixture();
    const tool = byName(clueTools(fx2.ctx), "tavern_clue_read");
    fx2.host.capabilities = new Set();
    const err = await callErr(tool, { action: "list", scope: "session", sessionId: "s1" });
    assert.equal(err.errorCode, "METHOD_NOT_ALLOWED");
    assert.match(err.message, /RPC|宿主/);
    assert.equal(fx2.hostCallCount(), 0);
  });

  test("redaction failure fails closed and never emits original secret", async () => {
    const { fx } = makeClueFixture();
    let reads = 0;
    const hostile = { id: "h1", title: "异常线索" };
    Object.defineProperty(hostile, "content", {
      enumerable: true,
      get() {
        reads++;
        if (reads === 1) throw new Error("redaction getter failure");
        return "token=leakme-secret";
      },
    });
    fx.setRpc(async (method) => {
      if (method === "listClues") return { clues: [hostile], revision: 1 };
      throw new Error("unexpected host rpc: " + method);
    });
    const tool = byName(clueTools(fx.ctx), "tavern_clue_read");
    const out = await callOk(tool, { action: "list", scope: "session", sessionId: "s1" });
    assert.ok(!JSON.stringify(out).includes("leakme-secret"));
    assert.ok(JSON.stringify(out).includes("[redacted]"));
  });
});

describe("tavern_clue_write (capability gated)", () => {
  test("add/update/delete validation before RPC or snapshot", async () => {
    const { fx } = makeClueFixture();
    const tool = byName(clueTools(fx.ctx), "tavern_clue_write");
    const cases = [
      [{ action: "delete", scope: "session", sessionId: "s1", clueId: "c1", expectedRevision: 1 }, "METHOD_NOT_ALLOWED"],
      [{ action: "delete", scope: "session", sessionId: "s1", clueId: "c1", expectedRevision: 1, confirm: false }, "METHOD_NOT_ALLOWED"],
      [{ action: "add", scope: "session", title: "x", clue: { id: "c9", title: "x" }, expectedRevision: 1 }, "METHOD_NOT_ALLOWED"],
      [{ action: "add", scope: "session", sessionId: "s1", clue: { id: "c9", title: "x" } }, "METHOD_NOT_ALLOWED"],
      [{ action: "add", scope: "session", sessionId: "s1", clue: { id: "c9", title: "x", apiKey: "dummy-value" }, expectedRevision: 1 }, "METHOD_NOT_ALLOWED"],
      [{ action: "add", scope: "card", card: "../bad.json", clue: { id: "c9", title: "x" }, expectedRevision: 1 }, "METHOD_NOT_ALLOWED"],
      [{ action: "add", scope: "card", card: "cards/demo.json", clue: { title: "缺少id" }, expectedRevision: 1 }, "INVALID_ARGUMENT"],
      [{ action: "add", scope: "session", sessionId: "s1", clue: { id: "c9", meta: { triggerTurn: true } }, expectedRevision: 1 }, "METHOD_NOT_ALLOWED"],
      [{ action: "add", scope: "session", sessionId: "s1", clue: { id: "c9", meta: { nested: { generate: "x" } } }, expectedRevision: 1 }, "METHOD_NOT_ALLOWED"],
      [{ action: "set-turn", scope: "session", sessionId: "s1", expectedRevision: 1, confirm: true }, "METHOD_NOT_ALLOWED"],
    ];
    for (const [args, code] of cases) {
      const err = await callErr(tool, args);
      assert.equal(err.errorCode, code, JSON.stringify(args));
    }
    assert.equal(fx.hostCallCount(), 0);
    assert.equal(fx.resourceSnapshotFiles().length, 0);
  });

  test("wrong revision rejected with zero write calls and zero snapshots", async () => {
    const { fx } = makeClueFixture();
    const tool = byName(clueTools(fx.ctx), "tavern_clue_write");
    const err = await callErr(tool, {
      action: "update", scope: "session", sessionId: "s1", clueId: "c1", clue: { title: "新" }, expectedRevision: 999,
    });
    assert.equal(err.errorCode, "REVISION_CONFLICT");
    assert.ok(!fx.calls.some((c) => WRITE_METHODS.includes(c.method)));
    assert.equal(fx.resourceSnapshotFiles().length, 0);
  });

  test("add/update/delete with snapshot and post-write verification", async () => {
    const { fx, store } = makeClueFixture();
    const tool = byName(clueTools(fx.ctx), "tavern_clue_write");
    const added = await callOk(tool, {
      action: "add", scope: "session", sessionId: "s1", clue: { id: "c4", title: "新线索", content: "新内容", type: "item" }, expectedRevision: 1,
    });
    assert.equal(added.ok, true);
    assert.equal(added.verified, true);
    assert.equal(added.changed, true);
    assert.equal(added.revisionBefore, 1);
    assert.equal(added.revisionAfter, 2);
    assert.equal(added.revisionTracked, true);
    assert.equal(added.undoSupported, false);
    assert.equal(typeof added.snapshot, "string");
    assert.equal(added.clueId, "c4");
    assert.ok(store.get("session:s1").clues.some((c) => c.id === "c4"));

    const updated = await callOk(tool, {
      action: "update", scope: "session", sessionId: "s1", clueId: "c4", clue: { title: "改后线索", content: "改后内容" }, expectedRevision: 2,
    });
    assert.equal(updated.verified, true);
    assert.equal(updated.changed, true);
    assert.equal(updated.revisionBefore, 2);
    assert.equal(updated.revisionAfter, 3);
    assert.equal(store.get("session:s1").clues.find((c) => c.id === "c4").title, "改后线索");
    assert.equal(store.get("session:s1").clues.find((c) => c.id === "c4").content, "改后内容");

    const deleted = await callOk(tool, {
      action: "delete", scope: "session", sessionId: "s1", clueId: "c4", expectedRevision: 3, confirm: true,
    });
    assert.equal(deleted.verified, true);
    assert.equal(deleted.changed, true);
    assert.equal(deleted.revisionBefore, 3);
    assert.equal(deleted.revisionAfter, 4);
    assert.equal(store.get("session:s1").clues.some((c) => c.id === "c4"), false);
    assert.equal(fx.resourceSnapshotFiles().length, 3);

    // card scope works too
    const cardAdd = await callOk(tool, {
      action: "add", scope: "card", card: "cards/demo.json", clue: { id: "k2", title: "卡片二", content: "x", type: "item" }, expectedRevision: 1,
    });
    assert.equal(cardAdd.verified, true);
    assert.equal(store.get("card:cards/demo.json").clues.length, 2);

    for (const c of fx.calls) {
      assert.ok(READ_METHODS.includes(c.method) || WRITE_METHODS.includes(c.method), c.method);
      assert.ok(!/turn|gameplay|generate/i.test(c.method));
    }
  });

  test("RPC failure removes snapshot; unverified write retains snapshot with warning", async () => {
    const { fx, store } = makeClueFixture();
    const tool = byName(clueTools(fx.ctx), "tavern_clue_write");
    fx.setRpc(async (method) => {
      if (method === "listClues") return { clues: [{ id: "c1", title: "线索一" }], revision: 1 };
      if (method === "getClue") return { clue: { id: "c1", title: "线索一", content: "x" }, revision: 1 };
      throw new Error("host write failed token=dummy-fixture-value");
    });
    const err = await callErr(tool, {
      action: "update", scope: "session", sessionId: "s1", clueId: "c1", clue: { title: "新" }, expectedRevision: 1,
    });
    assert.equal(err.errorCode, "HOST_ERROR");
    assert.ok(!err.message.includes("dummy-fixture-value"));
    assert.equal(fx.resourceSnapshotFiles().length, 0);

    fx.setRpc(async (method) => {
      if (method === "listClues") return { clues: [{ id: "c1", title: "线索一" }], revision: 1 };
      if (method === "getClue") return { clue: { id: "c1", title: "线索一", content: "x" }, revision: 1 };
      if (method === "updateClue") return { revision: 2 }; // claims success but doesn't mutate
      throw new Error("unexpected " + method);
    });
    const res = await callOk(tool, {
      action: "update", scope: "session", sessionId: "s1", clueId: "c1", clue: { title: "新" }, expectedRevision: 1,
    });
    assert.equal(res.verified, false);
    assert.ok(res.warnings.some((w) => /校验|验证|保留|不一致/.test(w)));
    assert.equal(fx.resourceSnapshotFiles().length, 1);
  });

  test("runtime capability absent rejects with zero calls", async () => {
    const { fx } = makeClueFixture();
    const tool = byName(clueTools(fx.ctx), "tavern_clue_write");
    fx.host.capabilities = new Set(["clue.read"]);
    const err = await callErr(tool, {
      action: "delete", scope: "session", sessionId: "s1", clueId: "c1", expectedRevision: 1, confirm: true,
    });
    assert.equal(err.errorCode, "METHOD_NOT_ALLOWED");
    assert.equal(fx.hostCallCount(), 0);
  });

  test("duplicate add id is rejected before snapshot or write", async () => {
    const { fx, store } = makeClueFixture();
    const tool = byName(clueTools(fx.ctx), "tavern_clue_write");
    const err = await callErr(tool, {
      action: "add", scope: "session", sessionId: "s1", clue: { id: "c1", title: "重复线索" }, expectedRevision: 1,
    });
    assert.equal(err.errorCode, "REVISION_CONFLICT");
    assert.match(err.message, /c1/);
    assert.equal(store.get("session:s1").clues.filter((c) => c.id === "c1").length, 1);
    assert.equal(fx.resourceSnapshotFiles().length, 0);
    assert.ok(fx.calls.length > 0 && fx.calls.every((c) => READ_METHODS.includes(c.method)));
  });

  test("ignored content update is not reported verified or changed", async () => {
    const { fx } = makeClueFixture();
    const tool = byName(clueTools(fx.ctx), "tavern_clue_write");
    fx.setRpc(async (method) => {
      if (method === "listClues") return { clues: [{ id: "c1", title: "线索一" }], revision: 1 };
      if (method === "getClue") return { clue: { id: "c1", title: "线索一", content: "第一段内容", type: "item" }, revision: 1 };
      if (method === "updateClue") return { ok: true, revision: 1 };
      throw new Error("unexpected host rpc: " + method);
    });
    const res = await callOk(tool, {
      action: "update", scope: "session", sessionId: "s1", clueId: "c1", clue: { content: "新内容" }, expectedRevision: 1,
    });
    assert.equal(res.verified, false);
    assert.equal(res.changed, false);
    assert.equal(fx.resourceSnapshotFiles().length, 1);
    assert.ok(res.warnings.some((w) => /校验|验证|保留|不一致/.test(w)));
  });

  test("missing expected field in readback is unverified with explicit warning", async () => {
    const { fx } = makeClueFixture();
    const tool = byName(clueTools(fx.ctx), "tavern_clue_write");
    fx.setRpc(async (method) => {
      if (method === "listClues") return { clues: [{ id: "c1", title: "线索一" }], revision: 1 };
      if (method === "getClue") return { clue: { id: "c1", title: "线索一" }, revision: 2 };
      if (method === "updateClue") return { revision: 2 };
      throw new Error("unexpected host rpc: " + method);
    });
    const res = await callOk(tool, {
      action: "update", scope: "session", sessionId: "s1", clueId: "c1", clue: { content: "新内容" }, expectedRevision: 1,
    });
    assert.equal(res.verified, false);
    assert.equal(res.changed, false);
    assert.equal(fx.resourceSnapshotFiles().length, 1);
    assert.ok(res.warnings.some((w) => /content|字段/.test(w)));
  });

  test("readback compares semantic expected fields and accepts items rows plus host-normalized extra fields", async () => {
    const { fx } = makeClueFixture();
    const tool = byName(clueTools(fx.ctx), "tavern_clue_write");
    let listCalls = 0;
    fx.setRpc(async (method) => {
      if (method === "listClues") {
        listCalls++;
        return { items: [{ id: "c1", title: "线索一", contentPreview: "脱敏摘要" }], revision: listCalls === 1 ? 1 : 2 };
      }
      if (method === "getClue") {
        return { clue: { id: "c1", title: "线索一", content: "新内容", hostExtra: "ignored", meta: { b: { d: 3, c: 2 }, a: 1 } }, revision: 2 };
      }
      if (method === "updateClue") return { revision: 2 };
      throw new Error("unexpected host rpc: " + method);
    });
    const res = await callOk(tool, {
      action: "update", scope: "session", sessionId: "s1", clueId: "c1",
      clue: { content: "新内容", meta: { a: 1, b: { c: 2, d: 3 } } }, expectedRevision: 1,
    });
    assert.equal(res.verified, true);
    assert.equal(res.changed, true);
    assert.equal(res.revisionTracked, true);
    assert.equal(res.revisionAfter, 2);
  });

  test("revisionTracked reflects missing post-write host revision", async () => {
    const { fx } = makeClueFixture();
    const tool = byName(clueTools(fx.ctx), "tavern_clue_write");
    let listCalls = 0;
    let added = false;
    fx.setRpc(async (method) => {
      if (method === "listClues") {
        listCalls++;
        const rows = added ? [{ id: "c9", title: "新线索", content: "新内容" }] : [];
        return listCalls === 1 ? { clues: rows, revision: 1 } : { clues: rows };
      }
      if (method === "addClue") {
        added = true;
        return { clueId: "c9" };
      }
      if (method === "getClue") return { clue: { id: "c9", title: "新线索", content: "新内容" } };
      throw new Error("unexpected host rpc: " + method);
    });
    const res = await callOk(tool, {
      action: "add", scope: "session", sessionId: "s1", clue: { id: "c9", title: "新线索", content: "新内容" }, expectedRevision: 1,
    });
    assert.equal(res.verified, true);
    assert.equal(res.revisionAfter, null);
    assert.equal(res.revisionTracked, false);
  });
});
