import test, { after } from "node:test";
import assert from "node:assert/strict";
import * as guide from "../tools/guide.js";
import { HostError } from "../lib/host.js";
import { stateRevision } from "../lib/guards.js";
import { createFixture, cleanupTempDirs } from "./helpers/fixture.mjs";

after(cleanupTempDirs);

const RESP_LIMIT = 30720;
const WRITE_METHODS = new Set([
  "updateGuideLibrary",
  "deleteGuideLibrary",
  "saveGuideLibrary",
  "loadGuideLibrary",
  "addGuide",
  "deleteGuide",
]);

function byteLength(text) {
  return Buffer.byteLength(text, "utf8");
}

async function callOk(tool, args) {
  const res = await tool.handler(args);
  assert.ok(res && Array.isArray(res.content), "handler must return toolResult content array");
  assert.ok(!res.isError, "expected success result");
  const raw = res.content[0].text;
  assert.ok(byteLength(raw) <= RESP_LIMIT, "response exceeds " + RESP_LIMIT + " bytes: " + byteLength(raw));
  return JSON.parse(raw);
}

async function callErr(tool, args) {
  try {
    const res = await tool.handler(args);
    if (res && res.isError) {
      const text = res.content?.[0]?.text ?? "";
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* plain text */ }
      const err = new HostError(parsed?.error?.message ?? parsed?.message ?? text, { errorCode: parsed?.error?.code ?? "TOOL_ERROR" });
      err.rawText = text;
      return err;
    }
  } catch (err) {
    return err;
  }
  assert.fail("expected handler to reject");
}

function createGuideHost() {
  let seq = 0;
  const state = { library: [], sessions: new Map() };
  const calls = [];
  const failures = {};
  let corruptAfterWrite = null;

  function assertTexts(guides) {
    if (!Array.isArray(guides) || guides.length < 1 || guides.length > 20) throw new Error("方案须包含 1 至 20 条非空指导");
    return guides.map((g) => {
      const text = String(g ?? "").trim();
      if (!text) throw new Error("Guide 内容须为非空文字");
      if (text.length > 2000) throw new Error("每条 Guide 最多 2000 字");
      return text;
    });
  }

  function clone(value) {
    return structuredClone(value);
  }

  async function rpc(method, args) {
    calls.push({ method, args: clone(args) });
    if (failures[method]) {
      const msg = failures[method];
      delete failures[method];
      throw new Error(msg);
    }
    const session = () => {
      const s = state.sessions.get(args.sessionId);
      if (!s) throw new Error("请先打开游玩会话");
      return s;
    };
    let out;
    switch (method) {
      case "listGuideLibrary":
        out = { items: clone(state.library) };
        break;
      case "updateGuideLibrary": {
        const item = state.library.find((it) => it.id === args.id);
        if (!item) throw new Error("Guide 方案不存在，请刷新后重试");
        if (JSON.stringify(item) !== JSON.stringify(args.expected)) throw new Error("方案已被修改，请刷新后重试");
        if (Object.hasOwn(args, "name")) {
          const name = String(args.name ?? "").trim();
          if (name.length < 1 || name.length > 80) throw new Error("请输入 1 至 80 字的方案名称");
          item.name = name;
        }
        if (Object.hasOwn(args, "guides")) item.guides = assertTexts(args.guides);
        item.updatedAt = 5000 + seq++;
        out = { item: clone(item) };
        break;
      }
      case "deleteGuideLibrary": {
        const index = state.library.findIndex((it) => it.id === args.id);
        if (index < 0) throw new Error("Guide 方案不存在，请刷新后重试");
        const item = state.library[index];
        if (JSON.stringify(item) !== JSON.stringify(args.expected)) throw new Error("方案已被修改，请刷新后重试");
        state.library.splice(index, 1);
        out = { ok: true };
        break;
      }
      case "saveGuideLibrary": {
        const s = session();
        const name = String(args.name ?? "").trim();
        if (name.length < 1 || name.length > 80) throw new Error("请输入 1 至 80 字的方案名称");
        const texts = assertTexts(s.guides.map((g) => g.text));
        const item = { id: "lib-" + (++seq), name, guides: texts, createdAt: 100 + seq };
        state.library.push(item);
        out = { item: clone(item) };
        break;
      }
      case "loadGuideLibrary": {
        const s = session();
        const item = state.library.find((it) => it.id === args.id);
        if (!item) throw new Error("指导方案不存在，请刷新指导库");
        const existing = s.guides.map((g) => g.text);
        const next = [...s.guides];
        for (const text of item.guides) {
          if (existing.includes(text)) continue;
          next.push({ id: "sg-" + (++seq), text, createdAt: 900 + seq });
        }
        if (next.length > 20) throw new Error("Guide 数量已达上限（20 条），请先删除部分本局指导");
        s.guides = next;
        out = { guides: clone(s.guides) };
        break;
      }
      case "addGuide": {
        const s = session();
        const text = String(args.text ?? "").trim();
        if (!text) throw new Error("Guide 内容须为非空文字");
        if (text.length > 2000) throw new Error("每条 Guide 最多 2000 字");
        if (s.guides.length >= 20) throw new Error("Guide 数量已达上限（20 条），请先删除部分本局指导");
        s.guides.push({ id: "sg-" + (++seq), text, createdAt: 900 + seq });
        out = { guides: clone(s.guides) };
        break;
      }
      case "deleteGuide": {
        const s = session();
        let index = -1;
        if (typeof args.id === "string" && args.id) index = s.guides.findIndex((g) => g.id === args.id);
        else if (Number.isInteger(args.index)) index = args.index;
        if (index < 0 || index >= s.guides.length) throw new Error("Guide 序号无效，请刷新后重试");
        if (args.expected && JSON.stringify(s.guides[index]) !== JSON.stringify(args.expected)) throw new Error("Guide 已删除或变化，请刷新后重试");
        s.guides.splice(index, 1);
        out = { guides: clone(s.guides) };
        break;
      }
      case "getSession": {
        const s = state.sessions.get(args.sessionId);
        if (!s) throw new Error("会话不存在");
        out = { view: { sessionId: args.sessionId, guides: clone(s.guides) } };
        break;
      }
      default:
        throw new Error("unexpected host method: " + method);
    }
    if (corruptAfterWrite && WRITE_METHODS.has(method) && corruptAfterWrite(method, state)) {
      // Simulated concurrent change after the write: the re-read sees corrupted state.
      corruptAfterWrite = null;
    }
    return out;
  }

  return {
    state,
    calls,
    rpc,
    failNext(method, message) { failures[method] = message; },
    corruptNextWrite(fn) { corruptAfterWrite = fn; },
    writeCalls() { return calls.filter((c) => WRITE_METHODS.has(c.method)); },
  };
}

function setup(options = {}) {
  const fx = createFixture({ resourceKeep: options.resourceKeep ?? 10 });
  const host = createGuideHost();
  fx.setRpc((method, args) => host.rpc(method, args));
  const tools = guide.tools(fx.ctx);
  const read = tools.find((t) => t.name === "tavern_guide_read");
  const write = tools.find((t) => t.name === "tavern_guide_write");
  assert.ok(read, "tavern_guide_read must exist");
  assert.ok(write, "tavern_guide_write must exist");
  return { fx, host, read, write };
}

function jpegBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

test("module exports domain and tools factory without touching ctx at build time", () => {
  assert.equal(guide.domain, "guide");
  assert.equal(typeof guide.tools, "function");
  const built = guide.tools({});
  assert.ok(Array.isArray(built));
  assert.deepEqual(built.map((t) => t.name).sort(), ["tavern_guide_read", "tavern_guide_write"]);
  for (const tool of built) {
    assert.equal(tool.inputSchema.type, "object");
    assert.ok(tool.description.length > 0);
    assert.equal(typeof tool.handler, "function");
  }
});

test("read rejects unknown action, missing/foreign scope, secret keys with zero host calls", async () => {
  const { host, read } = setup();
  for (const args of [
    { action: "nope", scope: "global" },
    { action: "list" },
    { action: "list", scope: "card", card: "cards/a.json" },
    { action: "list", scope: "session" },
    { action: "list", scope: "session", sessionId: "   " },
    { action: "list", scope: "global", sessionId: "s1" },
    { action: "list", scope: "global", token: "abc" },
    { action: "list", scope: "global", offset: -1 },
    { action: "list", scope: "global", limit: 0 },
    { action: "list", scope: "global", limit: 101 },
  ]) {
    const err = await callErr(read, args);
    assert.ok(err instanceof HostError, "expected HostError for " + JSON.stringify(args));
    assert.ok(["METHOD_NOT_ALLOWED", "INVALID_ARGUMENT"].includes(err.errorCode), JSON.stringify(args) + " -> " + err.errorCode);
  }
  assert.equal(host.calls.length, 0);
});

test("global list paginates and truncates oversized library items within 30720 bytes", async () => {
  const { host, read } = setup();
  const bigText = "长".repeat(2000);
  for (let i = 0; i < 5; i++) {
    host.state.library.push({
      id: "lib-" + i,
      name: "方案" + i,
      guides: Array.from({ length: 20 }, () => bigText),
      createdAt: 10 + i,
    });
  }
  const seen = [];
  let offset = 0;
  let pages = 0;
  let truncatedSeen = false;
  while (offset !== null && pages < 20) {
    const page = await callOk(read, { action: "list", scope: "global", offset, limit: 10 });
    assert.equal(page.ok, true);
    assert.equal(page.action, "list");
    assert.equal(page.scope, "global");
    assert.equal(page.revisionTracked, false);
    assert.equal(page.total, 5);
    assert.equal(page.revision, stateRevision(host.state.library));
    assert.ok(page.items.length >= 1 && page.items.length <= 5, "at least one item per page");
    for (const item of page.items) {
      assert.ok(typeof item.id === "string");
      assert.equal(item.guideCount, 20);
      if (item.guidesTruncated === true) truncatedSeen = true;
    }
    seen.push(...page.items.map((it) => it.id));
    if (page.truncated) {
      truncatedSeen = true;
      assert.ok(page.warnings.length > 0, "truncation must produce warnings");
    }
    offset = page.nextOffset;
    pages++;
  }
  assert.equal(offset, null, "pagination must terminate");
  assert.deepEqual(seen, ["lib-0", "lib-1", "lib-2", "lib-3", "lib-4"]);
  assert.ok(truncatedSeen, "oversized item content must be flagged as truncated");
});

test("global list shrinking preserves UTF-16 surrogate pairs", async () => {
  const { host, read } = setup();
  const emojiText = "😀".repeat(1000);
  host.state.library.push({
    id: "lib-surrogate",
    name: "方案",
    guides: Array.from({ length: 20 }, () => emojiText),
    createdAt: 10,
  });
  function findUnpaired(value) {
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = value.charCodeAt(i + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
        i++;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        return true;
      }
    }
    return false;
  }
  function checkStrings(value) {
    if (typeof value === "string") return findUnpaired(value);
    if (Array.isArray(value)) return value.some(checkStrings);
    if (value && typeof value === "object") return Object.values(value).some(checkStrings);
    return false;
  }
  let offset = 0;
  let pages = 0;
  let sawTruncated = false;
  while (offset !== null && pages < 20) {
    const page = await callOk(read, { action: "list", scope: "global", offset, limit: 10 });
    assert.equal(checkStrings(page), false, "truncated page must not contain lone surrogates");
    if (page.truncated || page.items.some((item) => item.guidesTruncated === true)) sawTruncated = true;
    offset = page.nextOffset;
    pages++;
  }
  assert.equal(offset, null);
  assert.ok(sawTruncated, "oversized emoji content must be truncated");
});

test("global get returns an item and rejects missing/unknown ids before host calls", async () => {
  const { host, read } = setup();
  host.state.library.push({ id: "lib-a", name: "甲", guides: ["一", "二"], createdAt: 1 });
  const missing = await callErr(read, { action: "get", scope: "global" });
  assert.equal(missing.errorCode, "INVALID_ARGUMENT");
  assert.equal(host.calls.length, 0);
  const notFound = await callErr(read, { action: "get", scope: "global", id: "nope" });
  assert.equal(notFound.errorCode, "NOT_FOUND");
  const out = await callOk(read, { action: "get", scope: "global", id: "lib-a" });
  assert.equal(out.item.id, "lib-a");
  assert.deepEqual(out.item.guides, ["一", "二"]);
  assert.equal(out.revision, stateRevision(host.state.library));
});

test("session read passes sessionId to getSession and pages guides with revision", async () => {
  const { host, read } = setup();
  const guides = Array.from({ length: 25 }, (_, i) => ({ id: "g" + i, text: "指".repeat(1500) + i, createdAt: i + 1 }));
  host.state.sessions.set("sess-1", { guides });
  const seen = [];
  let offset = 0;
  let pages = 0;
  while (offset !== null && pages < 30) {
    const page = await callOk(read, { action: "list", scope: "session", sessionId: "sess-1", offset, limit: 20 });
    assert.equal(page.scope, "session");
    assert.equal(page.sessionId, "sess-1");
    assert.equal(page.total, 25);
    assert.equal(page.revision, stateRevision(guides));
    assert.equal(page.revisionTracked, false);
    assert.ok(page.guides.length >= 1);
    seen.push(...page.guides.map((g) => g.id));
    offset = page.nextOffset;
    pages++;
  }
  assert.equal(offset, null);
  assert.deepEqual(seen, guides.map((g) => g.id));
  const getCalls = host.calls.filter((c) => c.method === "getSession");
  assert.ok(getCalls.length > 0);
  assert.ok(getCalls.every((c) => c.args.sessionId === "sess-1"));
  const single = await callOk(read, { action: "get", scope: "session", sessionId: "sess-1", id: "g3" });
  assert.equal(single.guide.id, "g3");
  assert.equal(single.revision, stateRevision(guides));
  const byIndex = await callOk(read, { action: "get", scope: "session", sessionId: "sess-1", index: 2 });
  assert.equal(byIndex.guide.id, "g2");
  const badIndex = await callErr(read, { action: "get", scope: "session", sessionId: "sess-1", index: 99 });
  assert.equal(badIndex.errorCode, "NOT_FOUND");
});

test("responses and errors redact credential-like text", async () => {
  const { host, read, write } = setup();
  host.state.sessions.set("sess-1", { guides: [{ id: "g1", text: "Authorization: Bearer tok_abc123secret", createdAt: 1 }] });
  const page = await callOk(read, { action: "list", scope: "session", sessionId: "sess-1" });
  assert.ok(!JSON.stringify(page).includes("tok_abc123secret"));
  const rev = page.revision;
  host.state.library.push({ id: "lib-x", name: "x", guides: ["a"], createdAt: 1 });
  const before = await callOk(read, { action: "get", scope: "global", id: "lib-x" });
  host.failNext("updateGuideLibrary", "方案已被修改，请刷新后重试 password=supersecret cookie=session=xyz");
  const err = await callErr(write, {
    action: "save", scope: "global", id: "lib-x", name: "新名", expectedRevision: before.revision, confirm: true,
  });
  assert.equal(err.errorCode, "REVISION_CONFLICT");
  assert.ok(!String(err.message).includes("supersecret"));
  assert.ok(!String(err.message).includes("session=xyz"));
});

test("global save requires confirm and matching revision before any snapshot or write", async () => {
  const { fx, host, read, write } = setup();
  host.state.library.push({ id: "lib-1", name: "旧", guides: ["a", "b"], createdAt: 1 });
  const before = await callOk(read, { action: "get", scope: "global", id: "lib-1" });
  host.calls.length = 0;

  const noConfirm = await callErr(write, {
    action: "save", scope: "global", id: "lib-1", name: "新", expectedRevision: before.revision,
  });
  assert.equal(noConfirm.errorCode, "METHOD_NOT_ALLOWED");
  assert.equal(host.calls.length, 0);
  assert.equal(fx.resourceSnapshotFiles().length, 0);

  const noRev = await callErr(write, { action: "save", scope: "global", id: "lib-1", name: "新", confirm: true });
  assert.equal(noRev.errorCode, "METHOD_NOT_ALLOWED");
  assert.equal(host.calls.length, 0);
  assert.equal(fx.resourceSnapshotFiles().length, 0);

  host.state.library[0].guides.push("external");
  const stale = await callErr(write, {
    action: "save", scope: "global", id: "lib-1", name: "新", expectedRevision: before.revision, confirm: true,
  });
  assert.equal(stale.errorCode, "REVISION_CONFLICT");
  assert.equal(fx.resourceSnapshotFiles().length, 0);
  assert.equal(host.writeCalls().length, 0);
});

test("global save updates via host RPC, snapshots first, re-reads and verifies", async () => {
  const { fx, host, read, write } = setup();
  host.state.library.push(
    { id: "lib-1", name: "旧", guides: ["a", "b"], createdAt: 1 },
    { id: "lib-2", name: "另一", guides: ["c"], createdAt: 2 },
  );
  const before = await callOk(read, { action: "get", scope: "global", id: "lib-1" });
  const originalItem = structuredClone(host.state.library[0]);
  host.calls.length = 0;

  const badName = await callErr(write, {
    action: "save", scope: "global", id: "lib-1", name: "   ", expectedRevision: before.revision, confirm: true,
  });
  assert.equal(badName.errorCode, "INVALID_ARGUMENT");
  assert.equal(host.calls.length, 0);
  const noFields = await callErr(write, {
    action: "save", scope: "global", id: "lib-1", expectedRevision: before.revision, confirm: true,
  });
  assert.equal(noFields.errorCode, "INVALID_ARGUMENT");
  assert.equal(host.calls.length, 0);
  const tooMany = await callErr(write, {
    action: "save", scope: "global", id: "lib-1", guides: Array.from({ length: 21 }, () => "x"), expectedRevision: before.revision, confirm: true,
  });
  assert.equal(tooMany.errorCode, "INVALID_ARGUMENT");
  const tooLong = await callErr(write, {
    action: "save", scope: "global", id: "lib-1", guides: ["x".repeat(2001)], expectedRevision: before.revision, confirm: true,
  });
  assert.equal(tooLong.errorCode, "INVALID_ARGUMENT");
  assert.equal(host.calls.length, 0);

  const out = await callOk(write, {
    action: "save", scope: "global", id: "lib-1", name: "  新名  ", guides: ["  一  ", "二"],
    expectedRevision: before.revision, confirm: true,
  });
  const writes = host.writeCalls();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, "updateGuideLibrary");
  assert.deepEqual(writes[0].args, { id: "lib-1", expected: originalItem, name: "新名", guides: ["一", "二"] });
  assert.equal(out.ok, true);
  assert.equal(out.action, "save");
  assert.equal(out.scope, "global");
  assert.equal(out.verified, true);
  assert.equal(out.undoSupported, false);
  assert.equal(out.beforeRevision, before.revision);
  assert.equal(out.afterRevision, stateRevision(host.state.library));
  assert.equal(out.result.item.id, "lib-1");
  assert.equal(out.result.item.name, "新名");
  assert.deepEqual(out.result.item.guides, ["一", "二"]);
  assert.equal(out.snapshot.domain, "guide");
  assert.equal(out.snapshot.target, "library");
  assert.equal(out.snapshot.scope, "global");
  const files = fx.resourceSnapshotFiles();
  assert.equal(files.length, 1);
  const env = fx.resourceSnapshotEnvelope(files[0]);
  assert.equal(env.domain, "guide");
  assert.equal(env.target, "library");
  assert.equal(env.scope, "global");
  assert.equal(env.revisionBefore, before.revision);
  assert.equal(env.stamp, out.snapshot.stamp);
  assert.deepEqual(env.payload.items, [
    { id: "lib-1", name: "旧", guides: ["a", "b"], createdAt: 1 },
    { id: "lib-2", name: "另一", guides: ["c"], createdAt: 2 },
  ]);
});

test("global delete requires confirm, rejects stale revision and deletes via host RPC", async () => {
  const { fx, host, read, write } = setup();
  host.state.library.push({ id: "lib-1", name: "删", guides: ["a"], createdAt: 1 });
  const before = await callOk(read, { action: "get", scope: "global", id: "lib-1" });
  const item = structuredClone(host.state.library[0]);
  host.calls.length = 0;

  const noConfirm = await callErr(write, {
    action: "delete", scope: "global", id: "lib-1", expectedRevision: before.revision,
  });
  assert.equal(noConfirm.errorCode, "METHOD_NOT_ALLOWED");
  assert.equal(host.calls.length, 0);
  const stale = await callErr(write, {
    action: "delete", scope: "global", id: "lib-1", expectedRevision: "sha256:" + "0".repeat(64), confirm: true,
  });
  assert.equal(stale.errorCode, "REVISION_CONFLICT");
  assert.equal(fx.resourceSnapshotFiles().length, 0);
  assert.equal(host.writeCalls().length, 0);

  host.calls.length = 0;
  const out = await callOk(write, {
    action: "delete", scope: "global", id: "lib-1", expectedRevision: before.revision, confirm: true,
  });
  assert.equal(out.verified, true);
  assert.equal(out.result.id, "lib-1");
  assert.equal(host.state.library.length, 0);
  assert.deepEqual(host.writeCalls().map((c) => [c.method, c.args]), [["deleteGuideLibrary", { id: "lib-1", expected: item }]]);
  assert.equal(fx.resourceSnapshotFiles().length, 1);
  const unknown = await callErr(write, {
    action: "delete", scope: "global", id: "lib-1", expectedRevision: out.afterRevision, confirm: true,
  });
  assert.equal(unknown.errorCode, "NOT_FOUND");
  assert.equal(host.writeCalls().length, 1, "unknown id must be rejected before write");
});

test("session save requires confirm, passes sessionId and name, snapshots global library", async () => {
  const { fx, host, read, write } = setup();
  host.state.sessions.set("sess-7", {
    guides: [
      { id: "g1", text: "第一条", createdAt: 1 },
      { id: "g2", text: "第二条", createdAt: 2 },
    ],
  });
  const before = await callOk(read, { action: "list", scope: "session", sessionId: "sess-7" });
  host.calls.length = 0;

  const noConfirm = await callErr(write, {
    action: "save", scope: "session", sessionId: "sess-7", name: "我的方案", expectedRevision: before.revision,
  });
  assert.equal(noConfirm.errorCode, "METHOD_NOT_ALLOWED");
  assert.equal(host.calls.length, 0);
  const noSid = await callErr(write, {
    action: "save", scope: "session", name: "我的方案", expectedRevision: before.revision, confirm: true,
  });
  assert.equal(noSid.errorCode, "METHOD_NOT_ALLOWED");
  assert.equal(host.calls.length, 0);
  const stale = await callErr(write, {
    action: "save", scope: "session", sessionId: "sess-7", name: "我的方案",
    expectedRevision: "sha256:" + "1".repeat(64), confirm: true,
  });
  assert.equal(stale.errorCode, "REVISION_CONFLICT");
  assert.equal(fx.resourceSnapshotFiles().length, 0);
  assert.equal(host.writeCalls().length, 0);

  host.calls.length = 0;
  const out = await callOk(write, {
    action: "save", scope: "session", sessionId: "sess-7", name: "  我的方案  ",
    expectedRevision: before.revision, confirm: true,
  });
  assert.deepEqual(host.writeCalls().map((c) => [c.method, c.args]), [["saveGuideLibrary", { sessionId: "sess-7", name: "我的方案" }]]);
  assert.equal(out.verified, true);
  assert.equal(out.scope, "session");
  assert.equal(out.sessionId, "sess-7");
  assert.equal(out.result.item.name, "我的方案");
  assert.deepEqual(out.result.item.guides, ["第一条", "第二条"]);
  assert.equal(out.snapshot.target, "library");
  assert.equal(out.snapshot.scope, "global");
  const files = fx.resourceSnapshotFiles();
  assert.equal(files.length, 1);
  assert.equal(fx.resourceSnapshotEnvelope(files[0]).target, "library");
  assert.equal(host.state.library.length, 1);
});

test("load-session merges a library item into session guides with sessionId, snapshot and re-read", async () => {
  const { fx, host, read, write } = setup();
  host.state.library.push({ id: "lib-9", name: "库方案", guides: ["x", "y"], createdAt: 1 });
  host.state.sessions.set("sess-2", { guides: [{ id: "g1", text: "x", createdAt: 1 }] });
  const before = await callOk(read, { action: "list", scope: "session", sessionId: "sess-2" });
  host.calls.length = 0;

  const noConfirm = await callErr(write, {
    action: "load-session", scope: "session", sessionId: "sess-2", id: "lib-9", expectedRevision: before.revision,
  });
  assert.equal(noConfirm.errorCode, "METHOD_NOT_ALLOWED");
  assert.equal(host.calls.length, 0);
  const wrongScope = await callErr(write, {
    action: "load-session", scope: "global", id: "lib-9", expectedRevision: before.revision, confirm: true,
  });
  assert.equal(wrongScope.errorCode, "METHOD_NOT_ALLOWED");
  assert.equal(host.calls.length, 0);
  const missingId = await callErr(write, {
    action: "load-session", scope: "session", sessionId: "sess-2", expectedRevision: before.revision, confirm: true,
  });
  assert.equal(missingId.errorCode, "INVALID_ARGUMENT");
  assert.equal(host.calls.length, 0);

  const noSid = await callErr(write, { action: "load-session", scope: "session", id: "lib-9", expectedRevision: before.revision, confirm: true });
  assert.equal(noSid.errorCode, "METHOD_NOT_ALLOWED");
  assert.equal(host.calls.length, 0);

  const stale = await callErr(write, {
    action: "load-session", scope: "session", sessionId: "sess-2", id: "lib-9",
    expectedRevision: "sha256:" + "2".repeat(64), confirm: true,
  });
  assert.equal(stale.errorCode, "REVISION_CONFLICT");
  assert.equal(fx.resourceSnapshotFiles().length, 0);
  assert.equal(host.writeCalls().length, 0);

  host.calls.length = 0;
  const out = await callOk(write, {
    action: "load-session", scope: "session", sessionId: "sess-2", id: "lib-9",
    expectedRevision: before.revision, confirm: true,
  });
  assert.deepEqual(host.writeCalls().map((c) => [c.method, c.args]), [["loadGuideLibrary", { sessionId: "sess-2", id: "lib-9" }]]);
  assert.equal(out.verified, true);
  assert.equal(out.snapshot.target, "session:sess-2");
  assert.equal(out.snapshot.scope, "session");
  const files = fx.resourceSnapshotFiles();
  assert.equal(files.length, 1);
  const env = fx.resourceSnapshotEnvelope(files[0]);
  assert.equal(env.target, "session:sess-2");
  assert.equal(env.scope, "session");
  assert.deepEqual(env.payload.guides, [{ id: "g1", text: "x", createdAt: 1 }]);
  assert.deepEqual(out.result.guides.map((g) => g.text), ["x", "y"]);

  const unknown = await callErr(write, {
    action: "load-session", scope: "session", sessionId: "sess-2", id: "nope",
    expectedRevision: out.afterRevision, confirm: true,
  });
  assert.equal(unknown.errorCode, "NOT_FOUND");
  assert.equal(host.writeCalls().length, 1, "unknown library id must be rejected before write");
});

test("add-session trims text, passes sessionId, snapshots and verifies without requiring confirm", async () => {
  const { fx, host, read, write } = setup();
  host.state.sessions.set("sess-3", { guides: [{ id: "g1", text: "已有", createdAt: 1 }] });
  const before = await callOk(read, { action: "list", scope: "session", sessionId: "sess-3" });
  host.calls.length = 0;

  for (const bad of ["", "   ", "x".repeat(2001)]) {
    const err = await callErr(write, {
      action: "add-session", scope: "session", sessionId: "sess-3", text: bad, expectedRevision: before.revision,
    });
    assert.equal(err.errorCode, "INVALID_ARGUMENT");
  }
  const noSid = await callErr(write, { action: "add-session", scope: "session", text: "新", expectedRevision: before.revision });
  assert.equal(noSid.errorCode, "METHOD_NOT_ALLOWED");
  assert.equal(host.calls.length, 0);

  const stale = await callErr(write, {
    action: "add-session", scope: "session", sessionId: "sess-3", text: "新", expectedRevision: "sha256:" + "3".repeat(64),
  });
  assert.equal(stale.errorCode, "REVISION_CONFLICT");
  assert.equal(fx.resourceSnapshotFiles().length, 0);
  assert.equal(host.writeCalls().length, 0);

  const out = await callOk(write, {
    action: "add-session", scope: "session", sessionId: "sess-3", text: "  新指导  ", expectedRevision: before.revision,
  });
  assert.deepEqual(host.writeCalls().map((c) => [c.method, c.args]), [["addGuide", { sessionId: "sess-3", text: "新指导" }]]);
  assert.equal(out.verified, true);
  assert.equal(out.snapshot.target, "session:sess-3");
  assert.equal(out.snapshot.scope, "session");
  assert.deepEqual(out.result.guides.map((g) => g.text), ["已有", "新指导"]);
  assert.equal(fx.resourceSnapshotFiles().length, 1);
});

test("add-session rejects at the 20-guide limit before snapshot or write", async () => {
  const { fx, host, read, write } = setup();
  const guides = Array.from({ length: 20 }, (_, i) => ({ id: "g" + i, text: "条" + i, createdAt: i + 1 }));
  host.state.sessions.set("sess-limit", { guides });
  const before = await callOk(read, { action: "list", scope: "session", sessionId: "sess-limit", limit: 100 });
  host.calls.length = 0;
  const err = await callErr(write, {
    action: "add-session", scope: "session", sessionId: "sess-limit", text: "多一条", expectedRevision: before.revision,
  });
  assert.equal(err.errorCode, "LIMIT_EXCEEDED");
  assert.equal(fx.resourceSnapshotFiles().length, 0);
  assert.equal(host.writeCalls().length, 0);
});

test("remove-session requires confirm, resolves id or index, snapshots session and verifies", async () => {
  const { fx, host, read, write } = setup();
  host.state.sessions.set("sess-4", {
    guides: [
      { id: "g1", text: "一", createdAt: 1 },
      { id: "g2", text: "二", createdAt: 2 },
    ],
  });
  const before = await callOk(read, { action: "list", scope: "session", sessionId: "sess-4" });
  host.calls.length = 0;

  const noConfirm = await callErr(write, {
    action: "remove-session", scope: "session", sessionId: "sess-4", id: "g2", expectedRevision: before.revision,
  });
  assert.equal(noConfirm.errorCode, "METHOD_NOT_ALLOWED");
  assert.equal(host.calls.length, 0);
  const noSelector = await callErr(write, {
    action: "remove-session", scope: "session", sessionId: "sess-4", expectedRevision: before.revision, confirm: true,
  });
  assert.equal(noSelector.errorCode, "INVALID_ARGUMENT");
  assert.equal(host.calls.length, 0);
  const badIndex = await callErr(write, {
    action: "remove-session", scope: "session", sessionId: "sess-4", index: -1, expectedRevision: before.revision, confirm: true,
  });
  assert.equal(badIndex.errorCode, "INVALID_ARGUMENT");
  const stale = await callErr(write, {
    action: "remove-session", scope: "session", sessionId: "sess-4", id: "g2",
    expectedRevision: "sha256:" + "4".repeat(64), confirm: true,
  });
  assert.equal(stale.errorCode, "REVISION_CONFLICT");
  assert.equal(fx.resourceSnapshotFiles().length, 0);
  assert.equal(host.writeCalls().length, 0);

  const out = await callOk(write, {
    action: "remove-session", scope: "session", sessionId: "sess-4", index: 1, expectedRevision: before.revision, confirm: true,
  });
  assert.deepEqual(host.writeCalls().map((c) => [c.method, c.args]), [["deleteGuide", { sessionId: "sess-4", id: "g2" }]]);
  assert.equal(out.verified, true);
  assert.equal(out.snapshot.target, "session:sess-4");
  assert.deepEqual(out.result.guides.map((g) => g.id), ["g1"]);
  assert.equal(fx.resourceSnapshotFiles().length, 1);

  const outOfRange = await callErr(write, {
    action: "remove-session", scope: "session", sessionId: "sess-4", index: 5, expectedRevision: out.afterRevision, confirm: true,
  });
  assert.equal(outOfRange.errorCode, "NOT_FOUND");
  const unknownId = await callErr(write, {
    action: "remove-session", scope: "session", sessionId: "sess-4", id: "nope", expectedRevision: out.afterRevision, confirm: true,
  });
  assert.equal(unknownId.errorCode, "NOT_FOUND");
  assert.equal(host.writeCalls().length, 1);
});

test("failed host write removes the pre-write snapshot and maps stale errors to REVISION_CONFLICT", async () => {
  const { fx, host, read, write } = setup();
  host.state.library.push({ id: "lib-1", name: "旧", guides: ["a"], createdAt: 1 });
  const before = await callOk(read, { action: "get", scope: "global", id: "lib-1" });
  host.failNext("updateGuideLibrary", "方案已被修改，请刷新后重试");
  const err = await callErr(write, {
    action: "save", scope: "global", id: "lib-1", name: "新", expectedRevision: before.revision, confirm: true,
  });
  assert.equal(err.errorCode, "REVISION_CONFLICT");
  assert.equal(fx.resourceSnapshotFiles().length, 0, "failed write must remove snapshot");

  host.state.sessions.set("sess-5", { guides: [{ id: "g1", text: "一", createdAt: 1 }] });
  const s1 = await callOk(read, { action: "list", scope: "session", sessionId: "sess-5" });
  host.failNext("addGuide", "会话已变化，请刷新后重试");
  const err2 = await callErr(write, {
    action: "add-session", scope: "session", sessionId: "sess-5", text: "二", expectedRevision: s1.revision,
  });
  assert.equal(err2.errorCode, "REVISION_CONFLICT");
  assert.equal(fx.resourceSnapshotFiles().length, 0);

  const s2 = await callOk(read, { action: "list", scope: "session", sessionId: "sess-5" });
  host.failNext("deleteGuideLibrary", "Guide 方案不存在，请刷新后重试");
  const libRev = (await callOk(read, { action: "list", scope: "global" })).revision;
  host.state.library.push({ id: "lib-timeout", name: "x", guides: ["a"], createdAt: 1 });
  const timeoutErr = await callErr(write, {
    action: "delete", scope: "global", id: "lib-timeout", expectedRevision: libRev, confirm: true,
  });
  assert.equal(timeoutErr.errorCode, "REVISION_CONFLICT");
  assert.equal(fx.resourceSnapshotFiles().length, 0);
  assert.ok(s2.revision);
});

test("verification failure keeps snapshot, returns verified:false with honest warnings", async () => {
  const { fx, host, read, write } = setup();
  host.state.library.push({ id: "lib-1", name: "旧", guides: ["a"], createdAt: 1 });
  const before = await callOk(read, { action: "get", scope: "global", id: "lib-1" });
  host.corruptNextWrite((method, state) => {
    if (method !== "updateGuideLibrary") return false;
    state.library[0].name = "并发改名";
    return true;
  });
  const out = await callOk(write, {
    action: "save", scope: "global", id: "lib-1", name: "新", expectedRevision: before.revision, confirm: true,
  });
  assert.equal(out.ok, true);
  assert.equal(out.verified, false);
  assert.ok(Array.isArray(out.warnings) && out.warnings.length > 0);
  assert.equal(fx.resourceSnapshotFiles().length, 1, "snapshot must remain when verification fails");
});

test("snapshot retention keeps the newest configured snapshots per guide target", async () => {
  const { fx, host, read, write } = setup({ resourceKeep: 2 });
  host.state.library.push({ id: "lib-1", name: "v0", guides: ["a"], createdAt: 1 });
  for (let i = 1; i <= 3; i++) {
    const before = await callOk(read, { action: "get", scope: "global", id: "lib-1" });
    const out = await callOk(write, {
      action: "save", scope: "global", id: "lib-1", name: "v" + i, expectedRevision: before.revision, confirm: true,
    });
    assert.equal(out.verified, true);
  }
  const files = fx.resourceSnapshotFiles();
  assert.equal(files.length, 2, "retention keep=2 must trim older snapshots");
  for (const file of files) {
    const env = fx.resourceSnapshotEnvelope(file);
    assert.equal(env.domain, "guide");
    assert.equal(env.target, "library");
    assert.equal(env.scope, "global");
  }
});

test("oversized write results are trimmed to the response budget with truncation warnings", async () => {
  const { host, read, write } = setup();
  const bigText = "长".repeat(2000);
  const bigGuides = Array.from({ length: 20 }, () => bigText);
  host.state.library.push({ id: "lib-big", name: "大", guides: ["a"], createdAt: 1 });
  host.state.sessions.set("sess-big", {
    guides: bigGuides.map((text, i) => ({ id: "g" + i, text, createdAt: i + 1 })),
  });
  const rev = await callOk(read, { action: "get", scope: "global", id: "lib-big" });
  const saved = await callOk(write, {
    action: "save", scope: "global", id: "lib-big", guides: bigGuides, expectedRevision: rev.revision, confirm: true,
  });
  assert.equal(saved.verified, true);
  assert.ok(saved.truncated === true || saved.result?.item?.guidesTruncated === true || saved.result?.guidesTruncated === true);
  assert.ok(saved.warnings.length > 0);
  assert.equal(jpegBytes(saved) <= RESP_LIMIT, true);

  const srev = await callOk(read, { action: "list", scope: "session", sessionId: "sess-big", limit: 1 });
  const added = await callOk(write, {
    action: "save", scope: "session", sessionId: "sess-big", name: "大方案", expectedRevision: srev.revision, confirm: true,
  });
  assert.equal(added.verified, true);
  assert.ok(jpegBytes(added) <= RESP_LIMIT);
  assert.ok(added.truncated === true || added.result?.item?.guidesTruncated === true || added.result?.guidesTruncated === true);
  assert.ok(added.warnings.length > 0);

  host.state.sessions.set("sess-big-add", {
    guides: bigGuides.slice(0, 19).map((text, i) => ({ id: "a" + i, text, createdAt: i + 1 })),
  });
  const arev = await callOk(read, { action: "list", scope: "session", sessionId: "sess-big-add", limit: 1 });
  const addOut = await callOk(write, {
    action: "add-session", scope: "session", sessionId: "sess-big-add", text: bigText, expectedRevision: arev.revision,
  });
  assert.equal(addOut.verified, true);
  assert.equal(jpegBytes(addOut) <= RESP_LIMIT, true);
  assert.equal(addOut.truncated, true);
  assert.equal(addOut.result.guidesTruncated, true);
  assert.equal(addOut.result.guideCount, 20);
  assert.ok(addOut.warnings.length > 0);
});
