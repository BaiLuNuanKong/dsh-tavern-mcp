import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { tools as sidechatTools, domain } from "../tools/sidechat.js";
import { createFixture, cleanupTempDirs } from "./helpers/fixture.mjs";

after(() => cleanupTempDirs());

const RESP_BUDGET = 30720;
const byName = (tools, name) => tools.find((t) => t.name === name);
const byteLen = (v) => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v), "utf8");
const READ_METHODS = ["listSidechatThreads", "getSidechatThread", "searchSidechat"];
const WRITE_METHODS = ["createSidechatThread", "renameSidechatThread", "deleteSidechatThread"];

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

function makeSidechatFixture({ capabilities = ["sidechat.read", "sidechat.write"] } = {}) {
  const fx = createFixture();
  fx.host.capabilities = new Set(capabilities);
  const state = {
    rev: 1,
    threads: [
      { id: "t1", title: "旧线程", updatedAt: 1, messages: [
        { id: "m1", role: "user", content: "第一句话" },
        { id: "m2", role: "assistant", content: "回答 token=abc123" },
      ] },
      { id: "t2", title: "第二线程", updatedAt: 2, messages: [] },
    ],
    nextId: 3,
  };
  const ensureRev = (args) => {
    if (args.expectedRevision !== state.rev) throw new Error("revision conflict: stale expectedRevision");
  };
  fx.setRpc(async (method, args) => {
    if (method === "listSidechatThreads") {
      return { threads: state.threads.map(({ messages, ...rest }) => ({ ...rest, messageCount: messages.length })), revision: state.rev };
    }
    if (method === "getSidechatThread") {
      const thread = state.threads.find((x) => x.id === args.threadId);
      if (!thread) throw new Error("thread not found");
      return { thread: { id: thread.id, title: thread.title, updatedAt: thread.updatedAt }, messages: thread.messages, revision: state.rev };
    }
    if (method === "searchSidechat") {
      const q = String(args.query).toLowerCase();
      const hits = [];
      for (const t of state.threads) {
        for (const m of t.messages) {
          if (String(m.content).toLowerCase().includes(q) || t.title.toLowerCase().includes(q)) {
            hits.push({ threadId: t.id, threadTitle: t.title, messageId: m.id, role: m.role, content: m.content });
          }
        }
      }
      return { hits, revision: state.rev };
    }
    if (method === "createSidechatThread") {
      ensureRev(args);
      const id = "t" + state.nextId++;
      state.threads.push({ id, title: args.title, updatedAt: Date.now(), messages: [] });
      state.rev++;
      return { threadId: id, revision: state.rev };
    }
    if (method === "renameSidechatThread") {
      ensureRev(args);
      const thread = state.threads.find((x) => x.id === args.threadId);
      if (!thread) throw new Error("thread not found");
      thread.title = args.title;
      state.rev++;
      return { revision: state.rev };
    }
    if (method === "deleteSidechatThread") {
      ensureRev(args);
      const idx = state.threads.findIndex((x) => x.id === args.threadId);
      if (idx < 0) throw new Error("thread not found");
      state.threads.splice(idx, 1);
      state.rev++;
      return { revision: state.rev };
    }
    throw new Error("unexpected host rpc: " + method);
  });
  return { fx, state };
}

describe("tavern_sidechat_read", () => {
  test("registration is capability-gated for read and write tools", () => {
    assert.equal(domain, "sidechat");
    const docs = sidechatTools({});
    assert.equal(byName(docs, "tavern_sidechat_read"), undefined);
    assert.equal(byName(docs, "tavern_sidechat_write"), undefined);

    const { fx: readFx } = makeSidechatFixture({ capabilities: ["sidechat.read"] });
    const readTool = byName(sidechatTools(readFx.ctx), "tavern_sidechat_read");
    assert.ok(readTool);
    assert.equal(byName(sidechatTools(readFx.ctx), "tavern_sidechat_write"), undefined);
    const schema = JSON.stringify(readTool.inputSchema);
    for (const a of ["list", "get", "search"]) assert.ok(schema.includes('"' + a + '"'), a);

    const { fx } = makeSidechatFixture({ capabilities: [] });
    assert.equal(byName(sidechatTools(fx.ctx), "tavern_sidechat_read"), undefined);
    assert.equal(byName(sidechatTools(fx.ctx), "tavern_sidechat_write"), undefined);

    const { fx: fx2 } = makeSidechatFixture();
    assert.ok(byName(sidechatTools(fx2.ctx), "tavern_sidechat_read"));
    const writeTool = byName(sidechatTools(fx2.ctx), "tavern_sidechat_write");
    assert.ok(writeTool);
    const writeSchema = JSON.stringify(writeTool.inputSchema);
    for (const a of ["create-thread", "rename-thread", "delete-thread"]) assert.ok(writeSchema.includes('"' + a + '"'), a);
    assert.ok(!/send-message|generate|sendMessage/i.test(writeSchema));
  });

  test("invalid scope/sessionId rejected with zero host calls", async () => {
    const { fx } = makeSidechatFixture();
    const tool = byName(sidechatTools(fx.ctx), "tavern_sidechat_read");
    for (const bad of [
      { action: "list" },
      { action: "list", scope: "global" },
      { action: "list", scope: "card", card: "cards/demo.json" },
      { action: "list", scope: "session" },
      { action: "list", scope: "session", sessionId: "   " },
      { action: "send", scope: "session", sessionId: "s1" },
    ]) {
      const err = await callErr(tool, bad);
      assert.equal(err.errorCode, "METHOD_NOT_ALLOWED", JSON.stringify(bad));
    }
    assert.equal(fx.hostCallCount(), 0);
  });

  test("read tool is not registered without sidechat.read; withdrawn capability still rejected at runtime", async () => {
    const { fx } = makeSidechatFixture({ capabilities: [] });
    assert.equal(byName(sidechatTools(fx.ctx), "tavern_sidechat_read"), undefined);
    assert.equal(byName(sidechatTools(fx.ctx), "tavern_sidechat_write"), undefined);

    const { fx: fx2 } = makeSidechatFixture();
    const tool = byName(sidechatTools(fx2.ctx), "tavern_sidechat_read");
    fx2.host.capabilities = new Set();
    const err = await callErr(tool, { action: "list", scope: "session", sessionId: "s1" });
    assert.equal(err.errorCode, "METHOD_NOT_ALLOWED");
    assert.match(err.message, /RPC|宿主/);
    assert.equal(fx2.hostCallCount(), 0);
  });

  test("oversized single thread does not return an empty page with same offset", async () => {
    const { fx } = makeSidechatFixture();
    const hugeThread = {
      id: "big",
      title: "超大线程",
      updatedAt: 1,
      messages: Array.from({ length: 40 }, (_, i) => ({ id: "hm" + i, role: "user", content: "内容" + i + "-" + "x".repeat(1000) })),
    };
    fx.setRpc(async (method) => {
      if (method === "listSidechatThreads") return { threads: [hugeThread], revision: 1 };
      throw new Error("unexpected host rpc: " + method);
    });
    const tool = byName(sidechatTools(fx.ctx), "tavern_sidechat_read");
    const err = await callErr(tool, { action: "list", scope: "session", sessionId: "s1", offset: 0, limit: 20 });
    assert.equal(err.errorCode, "INVALID_ARGUMENT");
    assert.match(err.message, /budget|预算/i);
  });

  test("redaction failure fails closed and never emits original secret", async () => {
    const { fx } = makeSidechatFixture();
    let reads = 0;
    const hostile = { id: "hostile", title: "异常对象" };
    Object.defineProperty(hostile, "content", {
      enumerable: true,
      get() {
        reads++;
        if (reads === 1) throw new Error("redaction getter failure");
        return "token=leakme-secret";
      },
    });
    fx.setRpc(async (method) => {
      if (method === "listSidechatThreads") return { threads: [hostile], revision: 1 };
      throw new Error("unexpected host rpc: " + method);
    });
    const tool = byName(sidechatTools(fx.ctx), "tavern_sidechat_read");
    const out = await callOk(tool, { action: "list", scope: "session", sessionId: "s1" });
    assert.ok(!JSON.stringify(out).includes("leakme-secret"));
    assert.ok(JSON.stringify(out).includes("[redacted]"));
  });

  test("list pagination, large get messages pagination under budget, redaction, search", async () => {
    const { fx } = makeSidechatFixture();
    const tool = byName(sidechatTools(fx.ctx), "tavern_sidechat_read");

    const list = await callOk(tool, { action: "list", scope: "session", sessionId: "s1", offset: 0, limit: 1 });
    assert.equal(list.ok, true);
    assert.equal(list.scope, "session");
    assert.equal(list.threads.length, 1);
    assert.equal(list.total, 2);
    assert.equal(list.nextOffset, 1);
    assert.equal(list.truncated, true);
    assert.equal(list.revision, 1);
    assert.equal(list.revisionTracked, true);

    const list2 = await callOk(tool, { action: "list", scope: "session", sessionId: "s1", offset: 1, limit: 1 });
    assert.equal(list2.threads[0].id, "t2");
    assert.equal(list2.nextOffset, null);

    // large thread messages
    const bigMessages = [];
    for (let i = 0; i < 120; i++) bigMessages.push({ id: "b" + i, role: i % 2 ? "assistant" : "user", content: "内容" + i + "-" + "x".repeat(900) });
    const { fx: fxBig } = makeSidechatFixture({ capabilities: ["sidechat.read"] });
    fxBig.setRpc(async (method, args) => {
      if (method === "getSidechatThread") return { thread: { id: "big", title: "大线程" }, messages: bigMessages, revision: "host-rev-9" };
      if (method === "listSidechatThreads") return { threads: Array.from({ length: 45 }, (_, i) => ({ id: "th" + i, title: "线程" + i, messageCount: i })), revision: 4 };
      throw new Error("unexpected host rpc: " + method);
    });
    const bigTool = byName(sidechatTools(fxBig.ctx), "tavern_sidechat_read");
    const g1 = await callOk(bigTool, { action: "get", scope: "session", sessionId: "s1", threadId: "big", offset: 0, limit: 5 });
    assert.equal(g1.revision, "host-rev-9");
    assert.equal(g1.revisionTracked, true);
    assert.ok(g1.messages.length >= 1 && g1.messages.length <= 5);
    assert.ok(byteLen(JSON.stringify(g1)) <= RESP_BUDGET);
    assert.equal(g1.total, 120);
    assert.equal(g1.truncated, true);
    let off = g1.nextOffset;
    let seen = g1.messages.length;
    let guard = 0;
    while (off !== null && guard < 200) {
      const g = await callOk(bigTool, { action: "get", scope: "session", sessionId: "s1", threadId: "big", offset: off, limit: 5 });
      seen += g.messages.length;
      off = g.nextOffset;
      guard++;
    }
    assert.equal(seen, 120);

    const threadsPage = await callOk(bigTool, { action: "list", scope: "session", sessionId: "s1", offset: 0, limit: 20 });
    assert.equal(threadsPage.total, 45);
    assert.equal(threadsPage.threads.length, 20);
    assert.equal(threadsPage.nextOffset, 20);

    // redaction in host messages
    const got = await callOk(tool, { action: "get", scope: "session", sessionId: "s1", threadId: "t1" });
    assert.ok(got.messages.some((m) => m.id === "m1"));
    assert.ok(!JSON.stringify(got).includes("abc123"));
    assert.ok(JSON.stringify(got).includes("[redacted]"));

    const search = await callOk(tool, { action: "search", scope: "session", sessionId: "s1", query: "第一" });
    assert.equal(search.total, 1);
    assert.equal(search.hits[0].messageId, "m1");
    const badSearch = await callErr(tool, { action: "search", scope: "session", sessionId: "s1", query: "  " });
    assert.equal(badSearch.errorCode, "INVALID_ARGUMENT");
  });
});

describe("tavern_sidechat_write (capability gated)", () => {
  test("validation rejects missing sessionId/confirm/expectedRevision/secrets before RPC or snapshot", async () => {
    const { fx, state } = makeSidechatFixture();
    const tool = byName(sidechatTools(fx.ctx), "tavern_sidechat_write");
    const cases = [
      [{ action: "delete-thread", scope: "session", sessionId: "s1", threadId: "t1", expectedRevision: state.rev }, "METHOD_NOT_ALLOWED"],
      [{ action: "delete-thread", scope: "session", sessionId: "s1", threadId: "t1", expectedRevision: state.rev, confirm: false }, "METHOD_NOT_ALLOWED"],
      [{ action: "create-thread", scope: "session", sessionId: "s1", title: "新", expectedRevision: state.rev, confirm: true, token: "x" }, "METHOD_NOT_ALLOWED"],
      [{ action: "create-thread", scope: "session", title: "新", expectedRevision: state.rev }, "METHOD_NOT_ALLOWED"],
      [{ action: "create-thread", scope: "global", sessionId: "s1", title: "新", expectedRevision: state.rev }, "METHOD_NOT_ALLOWED"],
      [{ action: "create-thread", scope: "session", sessionId: "s1", title: "新" }, "METHOD_NOT_ALLOWED"],
      [{ action: "create-thread", scope: "session", sessionId: "s1", title: "", expectedRevision: state.rev }, "INVALID_ARGUMENT"],
      [{ action: "send-message", scope: "session", sessionId: "s1", expectedRevision: state.rev }, "METHOD_NOT_ALLOWED"],
    ];
    for (const [args, code] of cases) {
      const err = await callErr(tool, args);
      assert.equal(err.errorCode, code, JSON.stringify(args));
    }
    assert.equal(fx.hostCallCount(), 0);
    assert.equal(fx.resourceSnapshotFiles().length, 0);
  });

  test("wrong revision rejects with zero write calls and zero snapshot", async () => {
    const { fx } = makeSidechatFixture();
    const tool = byName(sidechatTools(fx.ctx), "tavern_sidechat_write");
    const err = await callErr(tool, {
      action: "create-thread", scope: "session", sessionId: "s1", title: "过期", expectedRevision: 999,
    });
    assert.equal(err.errorCode, "REVISION_CONFLICT");
    assert.ok(!fx.calls.some((c) => WRITE_METHODS.includes(c.method) || !READ_METHODS.includes(c.method)));
    assert.equal(fx.resourceSnapshotFiles().length, 0);
  });

  test("create/rename/delete with snapshot, whitelist RPC and post-write verification", async () => {
    const { fx, state } = makeSidechatFixture();
    const tool = byName(sidechatTools(fx.ctx), "tavern_sidechat_write");
    const created = await callOk(tool, {
      action: "create-thread", scope: "session", sessionId: "s1", title: "新线程", expectedRevision: 1,
    });
    assert.equal(created.ok, true);
    assert.equal(created.verified, true);
    assert.equal(created.changed, true);
    assert.equal(created.revisionBefore, 1);
    assert.equal(created.revisionAfter, 2);
    assert.equal(created.revisionTracked, true);
    assert.equal(created.undoSupported, false);
    assert.equal(typeof created.snapshot, "string");
    assert.equal(state.threads.length, 3);
    assert.equal(fx.resourceSnapshotFiles().length, 1);
    assert.ok(fx.calls.some((c) => c.method === "createSidechatThread"));

    const renamed = await callOk(tool, {
      action: "rename-thread", scope: "session", sessionId: "s1", threadId: "t1", title: "改名后的线程", expectedRevision: 2,
    });
    assert.equal(renamed.verified, true);
    assert.equal(renamed.changed, true);
    assert.equal(renamed.revisionBefore, 2);
    assert.equal(renamed.revisionAfter, 3);
    assert.equal(state.threads.find((t) => t.id === "t1").title, "改名后的线程");
    assert.equal(fx.resourceSnapshotFiles().length, 2);

    const deleted = await callOk(tool, {
      action: "delete-thread", scope: "session", sessionId: "s1", threadId: "t2", expectedRevision: 3, confirm: true,
    });
    assert.equal(deleted.verified, true);
    assert.equal(deleted.changed, true);
    assert.equal(deleted.revisionBefore, 3);
    assert.equal(deleted.revisionAfter, 4);
    assert.equal(state.threads.some((t) => t.id === "t2"), false);
    assert.equal(fx.resourceSnapshotFiles().length, 3);
    assert.equal(fx.calls.find((c) => c.method === "deleteSidechatThread").args.confirm, true);

    for (const c of fx.calls) {
      assert.ok(READ_METHODS.includes(c.method) || WRITE_METHODS.includes(c.method), c.method);
      assert.ok(!/send|generate|turn/i.test(c.method));
    }
  });

  test("RPC failure removes snapshot; unverified write keeps snapshot and warns", async () => {
    const { fx } = makeSidechatFixture();
    const tool = byName(sidechatTools(fx.ctx), "tavern_sidechat_write");
    fx.setRpc(async (method) => {
      if (method === "listSidechatThreads") return { threads: [{ id: "t1", title: "旧" }], revision: 1 };
      throw new Error("host write failed cookie=xyz");
    });
    const err = await callErr(tool, {
      action: "rename-thread", scope: "session", sessionId: "s1", threadId: "t1", title: "新", expectedRevision: 1,
    });
    assert.equal(err.errorCode, "HOST_ERROR");
    assert.ok(!err.message.includes("xyz"));
    assert.equal(fx.resourceSnapshotFiles().length, 0);

    let rev = 1;
    fx.setRpc(async (method) => {
      if (method === "listSidechatThreads") return { threads: [{ id: "t1", title: "旧" }], revision: rev };
      if (method === "renameSidechatThread") { rev = 2; return { revision: 2 }; } // host claims success but state unchanged
      throw new Error("unexpected " + method);
    });
    const res = await callOk(tool, {
      action: "rename-thread", scope: "session", sessionId: "s1", threadId: "t1", title: "新", expectedRevision: 1,
    });
    assert.equal(res.verified, false);
    assert.ok(res.warnings.some((w) => /校验|验证|保留|不一致/.test(w)));
    assert.equal(fx.resourceSnapshotFiles().length, 1);
  });

  test("runtime capability absent rejects with zero calls", async () => {
    const { fx } = makeSidechatFixture();
    const tool = byName(sidechatTools(fx.ctx), "tavern_sidechat_write");
    fx.host.capabilities = new Set(["sidechat.read"]);
    const err = await callErr(tool, {
      action: "create-thread", scope: "session", sessionId: "s1", title: "x", expectedRevision: 1,
    });
    assert.equal(err.errorCode, "METHOD_NOT_ALLOWED");
    assert.equal(fx.hostCallCount(), 0);
  });

  test("revisionTracked reflects missing post-write host revision", async () => {
    const { fx } = makeSidechatFixture();
    let listCalls = 0;
    let createdTitle = "";
    fx.setRpc(async (method, args) => {
      if (method === "listSidechatThreads") {
        listCalls++;
        const threads = createdTitle ? [{ id: "t9", title: createdTitle }] : [];
        return listCalls === 1 ? { threads, revision: 1 } : { threads };
      }
      if (method === "createSidechatThread") {
        createdTitle = args.title;
        return { threadId: "t9" };
      }
      throw new Error("unexpected host rpc: " + method);
    });
    const tool = byName(sidechatTools(fx.ctx), "tavern_sidechat_write");
    const res = await callOk(tool, {
      action: "create-thread", scope: "session", sessionId: "s1", title: "新线程", expectedRevision: 1,
    });
    assert.equal(res.verified, true);
    assert.equal(res.revisionAfter, null);
    assert.equal(res.revisionTracked, false);
  });
});
