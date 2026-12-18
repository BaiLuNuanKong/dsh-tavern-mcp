import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFileSync, symlinkSync, existsSync } from "node:fs";
import { HostError } from "../lib/host.js";
import { stateRevision } from "../lib/guards.js";
import { domain, tools } from "../tools/script.js";
import { createFixture, cleanupTempDirs } from "./helpers/fixture.mjs";

after(() => cleanupTempDirs());

const RESP_BUDGET = 30720;
const byName = (list, name) => list.find((t) => t.name === name);
const byteLen = (value) => Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");

function toolsFor(fixture) {
  const list = tools(fixture.ctx);
  return { read: byName(list, "tavern_script_read"), write: byName(list, "tavern_script_write") };
}

async function callOk(tool, args) {
  const res = await tool.handler(args);
  assert.ok(res?.content?.[0]?.text, "expected toolResult envelope");
  assert.ok(!res.isError, "unexpected tool error: " + res.content[0].text);
  assert.ok(byteLen(res.content[0].text) <= RESP_BUDGET, "response exceeds 30720 bytes: " + byteLen(res.content[0].text));
  return JSON.parse(res.content[0].text);
}

async function callErr(tool, args) {
  try {
    const res = await tool.handler(args);
    assert.ok(res?.content?.[0]?.text, "expected toolResult envelope");
    const body = JSON.parse(res.content[0].text);
    assert.equal(body.ok, false, "expected error, got success: " + res.content[0].text);
    return body;
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err), errorCode: err?.errorCode ?? "UNKNOWN" };
  }
}

const projection = (s, fallbackPath) => ({
  path: typeof s?.path === "string" && s.path ? s.path : fallbackPath,
  title: typeof s?.title === "string" ? s.title : "",
  sourceChars: Number.isFinite(s?.sourceChars) ? s.sourceChars : 0,
  chunkCount: Number.isFinite(s?.chunkCount) ? s.chunkCount : null,
  chunkSize: Number.isFinite(s?.chunkSize) ? s.chunkSize : null,
  importedAt: typeof s?.importedAt === "string" ? s.importedAt : null,
});
const revOf = (s, fallbackPath) => stateRevision(projection(s, fallbackPath));

const scriptInfo = (path, text, extra = {}) => ({
  path,
  title: path.split("/").pop(),
  sourceChars: text.length,
  chunkSize: 500,
  chunkCount: Math.max(1, Math.ceil(text.length / 500)),
  importedAt: "2026-12-18T10:00:00.000Z",
  chunks: [{ text }],
  ...extra,
});

const PAYLOAD = { name: "新剧本.txt", text: "第一行\n第二行（脚本正文）" };

test("module exports domain, tool names, and tolerates tools({}) construction without touching ctx", () => {
  assert.equal(domain, "script");
  const names = tools({}).map((t) => t.name);
  assert.deepEqual(names, ["tavern_script_read", "tavern_script_write"]);
  for (const tool of tools({})) {
    assert.equal(typeof tool.handler, "function");
    assert.equal(tool.inputSchema.type, "object");
    assert.ok(tool.description.length > 10);
  }
});

test("script_read list: explicit scope/action validation happens before any host RPC", async () => {
  const fixture = createFixture();
  const { read } = toolsFor(fixture);
  for (const args of [
    { action: "list" },
    { action: "list", scope: "card", sessionId: "s1" },
    { action: "list", scope: "session" },
    { action: "nope", scope: "global" },
    { action: "list", scope: "global", sessionId: "s1" },
  ]) {
    const err = await callErr(read, args);
    assert.equal(err.errorCode, "METHOD_NOT_ALLOWED", JSON.stringify(args) + " => " + JSON.stringify(err));
  }
  assert.equal(fixture.hostCallCount(), 0);
  assert.deepEqual(fixture.resourceSnapshotFiles(), []);
});

test("script_read list: paginates resource library script items, drops non-script/preview fields, and shrinks to budget", async () => {
  const fixture = createFixture();
  const resources = [];
  for (let i = 0; i < 24; i++) {
    resources.push({
      path: "materials/剧本-" + String(i).padStart(2, "0") + ".txt",
      title: "剧本 " + i,
      sourceChars: 100 + i,
      chunkCount: 1,
      chapterCount: 1,
      previewPath: "C:/FixtureData/private/preview-" + i + ".txt",
      boundCards: ["cards/alice.json"],
    });
  }
  resources.push({ path: "materials/封面.png", title: "封面", sourceChars: 10, chunkCount: 1 });
  resources.push({ path: "cards/alice.json", title: "角色卡" });
  resources.push({ path: "presets/风格.json", title: "预设" });
  resources.push({ path: "worldbooks/世界.json", title: "世界书" });
  fixture.setRpc(async (method, args) => {
    if (method === "listResources") return { cards: [], resources };
    throw new Error("unexpected host rpc: " + method);
  });
  const { read } = toolsFor(fixture);
  const page1 = await callOk(read, { action: "list", scope: "global", offset: 0, limit: 10 });
  assert.equal(page1.ok, true);
  assert.equal(page1.action, "list");
  assert.equal(page1.scope, "global");
  assert.equal(page1.total, 24);
  assert.equal(page1.items.length, 10);
  assert.equal(page1.nextOffset, 10);
  assert.equal(page1.done, false);
  assert.equal(page1.truncated, true);
  assert.match(page1.revision, /^sha256:[0-9a-f]{64}$/);
  assert.equal(page1.revisionTracked, false);
  const serialized = JSON.stringify(page1);
  assert.ok(!serialized.includes("previewPath"));
  assert.ok(!serialized.includes("C:/FixtureData"));
  assert.ok(!serialized.includes("cards/"));
  assert.ok(!serialized.includes("presets/"));
  assert.ok(!serialized.includes("封面.png"));
  assert.deepEqual(Object.keys(page1.items[0]).sort(), ["chapterCount", "chunkCount", "path", "sourceChars", "title"]);
  const page3 = await callOk(read, { action: "list", scope: "global", offset: 20, limit: 10 });
  assert.equal(page3.items.length, 4);
  assert.equal(page3.nextOffset, null);
  assert.equal(page3.done, true);
  assert.equal(page3.truncated, false);
  assert.deepEqual(fixture.calls.map((c) => c.method), ["listResources", "listResources"]);
  assert.deepEqual(fixture.calls[0].args, {});

  const wide = [];
  for (let i = 0; i < 100; i++) {
    wide.push({
      path: "materials/长标题-" + String(i).padStart(3, "0") + "-" + "x".repeat(80) + ".txt",
      title: "很长的标题".repeat(30) + "-" + i,
      sourceChars: 12345,
      chunkCount: 25,
      chapterCount: 3,
    });
  }
  fixture.setRpc(async (method) => {
    if (method === "listResources") return { resources: wide };
    throw new Error("unexpected host rpc: " + method);
  });
  const sized = await callOk(read, { action: "list", scope: "global", offset: 0, limit: 100 });
  assert.ok(sized.items.length > 0 && sized.items.length < 100, "expected budget shrink, got " + sized.items.length);
  assert.equal(sized.nextOffset, sized.items.length);
  assert.equal(sized.truncated, true);
  assert.equal(sized.done, false);
  assert.ok(byteLen(JSON.stringify(sized)) <= RESP_BUDGET);
});

test("script_read list: session scope forwards sessionId and invalid paging args are rejected without host calls", async () => {
  const fixture = createFixture();
  fixture.setRpc(async (method, args) => {
    if (method === "listResources") return { resources: [{ path: "materials/a.txt", title: "a", sourceChars: 1, chunkCount: 1 }] };
    throw new Error("unexpected host rpc: " + method);
  });
  const { read } = toolsFor(fixture);
  for (const bad of [
    { action: "list", scope: "global", offset: -1 },
    { action: "list", scope: "global", offset: 1.5 },
    { action: "list", scope: "global", limit: 0 },
    { action: "list", scope: "global", limit: 101 },
    { action: "list", scope: "global", limit: "10" },
  ]) {
    const err = await callErr(read, bad);
    assert.equal(err.errorCode, "INVALID_ARGUMENT", JSON.stringify(bad));
  }
  assert.equal(fixture.hostCallCount(), 0);
  const res = await callOk(read, { action: "list", scope: "session", sessionId: "sess-list", limit: 5 });
  assert.equal(res.scope, "session");
  assert.equal(fixture.calls[0].args.sessionId, "sess-list");
});

test("script_read info: returns summary + deterministic stateRevision, supports card reference and missing script", async () => {
  const fixture = createFixture();
  const info = scriptInfo("materials/演示剧本.txt", "你好，世界");
  const cardBound = scriptInfo("scripts/alice/demo.txt", "卡片剧本", { title: "绑定剧本" });
  fixture.setRpc(async (method, args) => {
    if (method !== "getScriptInfo") throw new Error("unexpected host rpc: " + method);
    if (args.path === "materials/演示剧本.txt") return { script: info };
    if (args.path === "cards/alice.json" || args.path === "cards/bob.json") return { script: cardBound };
    return { script: null };
  });
  const { read } = toolsFor(fixture);
  const res = await callOk(read, { action: "info", scope: "global", path: "materials/演示剧本.txt" });
  assert.equal(res.ok, true);
  assert.equal(res.action, "info");
  assert.equal(res.found, true);
  assert.equal(res.path, "materials/演示剧本.txt");
  assert.deepEqual(res.script, projection(info, "materials/演示剧本.txt"));
  assert.equal(res.revision, revOf(info, "materials/演示剧本.txt"));
  assert.equal(res.revisionTracked, false);
  assert.ok(!JSON.stringify(res).includes("chunks"));
  assert.ok(Array.isArray(res.warnings));
  const again = await callOk(read, { action: "info", scope: "global", path: "materials/演示剧本.txt" });
  assert.equal(again.revision, res.revision);

  const byCard = await callOk(read, { action: "info", scope: "global", cardPath: "cards/alice.json" });
  assert.equal(byCard.path, "cards/alice.json");
  assert.equal(byCard.script.path, "scripts/alice/demo.txt");
  assert.equal(byCard.found, true);
  const byPath = await callOk(read, { action: "info", scope: "global", path: "cards/bob.json" });
  assert.equal(byPath.revision, byCard.revision);

  const missing = await callOk(read, { action: "info", scope: "global", path: "materials/none.txt" });
  assert.equal(missing.found, false);
  assert.equal(missing.script, null);
  assert.equal(missing.revision, null);

  fixture.resetCalls();
  for (const bad of [
    { action: "info", scope: "global" },
    { action: "info", scope: "global", path: "materials/../secret.txt" },
    { action: "info", scope: "global", path: "/materials/a.txt" },
    { action: "info", scope: "global", path: "materials/a/../b.txt" },
    { action: "info", scope: "global", path: "presets/a.json" },
    { action: "info", scope: "global", path: "cards/../alice.json" },
    { action: "info", scope: "global", cardPath: "cards/sub/alice.json" },
    { action: "info", scope: "global", path: "materials/a.txt", cardPath: "cards/alice.json" },
  ]) {
    const err = await callErr(read, bad);
    assert.equal(err.errorCode, "INVALID_ARGUMENT", JSON.stringify(bad) + " => " + JSON.stringify(err));
  }
  assert.equal(fixture.hostCallCount(), 0);
});

test("script_read source (host RPC): offset/limit pagination, end-of-text, invalid args, and 30720 byte budget shrink", async () => {
  const fixture = createFixture();
  const big = "甲乙丙丁戊己庚辛壬癸-".repeat(2000);
  fixture.setRpc(async (method, args) => {
    if (method === "getResource") {
      assert.equal(args.path, "materials/大剧本.txt");
      return { path: args.path, text: big };
    }
    throw new Error("unexpected host rpc: " + method);
  });
  const { read } = toolsFor(fixture);
  const first = await callOk(read, { action: "source", scope: "global", path: "materials/大剧本.txt", offset: 0, limit: 50 });
  assert.equal(first.ok, true);
  assert.equal(first.action, "source");
  assert.equal(first.path, "materials/大剧本.txt");
  assert.equal(first.sourceOrigin, "host-rpc");
  assert.equal(first.sourceChars, big.length);
  assert.equal(first.text, big.slice(0, 50));
  assert.equal(first.offset, 0);
  assert.equal(first.nextOffset, 50);
  assert.equal(first.done, false);
  assert.equal(first.truncated, true);
  assert.match(first.revision, /^sha256:[0-9a-f]{64}$/);
  assert.equal(first.revisionTracked, false);
  assert.equal(fixture.calls[0].method, "getResource");
  assert.deepEqual(Object.keys(fixture.calls[0].args), ["path"]);

  const tail = await callOk(read, { action: "source", scope: "global", path: "materials/大剧本.txt", offset: big.length - 7, limit: 50 });
  assert.equal(tail.text, big.slice(-7));
  assert.equal(tail.done, true);
  assert.equal(tail.nextOffset, null);
  assert.equal(tail.truncated, false);
  const beyond = await callOk(read, { action: "source", scope: "global", path: "materials/大剧本.txt", offset: big.length + 10, limit: 50 });
  assert.equal(beyond.text, "");
  assert.equal(beyond.done, true);
  assert.equal(beyond.nextOffset, null);

  let cursor = 0;
  let rebuilt = "";
  let pages = 0;
  while (cursor !== null) {
    const page = await callOk(read, { action: "source", scope: "global", path: "materials/大剧本.txt", offset: cursor, limit: 12000 });
    assert.equal(page.offset, cursor);
    assert.ok(page.text.length > 0);
    assert.ok(byteLen(JSON.stringify(page)) <= RESP_BUDGET);
    rebuilt += page.text;
    cursor = page.nextOffset;
    pages++;
    assert.ok(pages < 20, "pagination did not converge");
  }
  assert.equal(rebuilt, big);
  assert.ok(pages >= 3, "expected byte-budget shrink across multiple pages, got " + pages);

  fixture.resetCalls();
  for (const bad of [
    { action: "source", scope: "global" },
    { action: "source", scope: "global", path: "materials/../secret.txt" },
    { action: "source", scope: "global", path: "../secret.txt" },
    { action: "source", scope: "global", path: "/materials/大剧本.txt" },
    { action: "source", scope: "global", path: "materials/大剧本.txt", offset: -1 },
    { action: "source", scope: "global", path: "materials/大剧本.txt", offset: 1.2 },
    { action: "source", scope: "global", path: "materials/大剧本.txt", limit: 0 },
    { action: "source", scope: "global", path: "materials/大剧本.txt", limit: 12001 },
  ]) {
    const err = await callErr(read, bad);
    assert.equal(err.errorCode, "INVALID_ARGUMENT", JSON.stringify(bad) + " => " + JSON.stringify(err));
  }
  assert.equal(fixture.hostCallCount(), 0);

  const sessFixture = createFixture();
  sessFixture.setRpc(async (method, args) => {
    if (method === "getResource") return { path: args.path, text: "会话文本" };
    throw new Error("unexpected host rpc: " + method);
  });
  const sessRead = toolsFor(sessFixture).read;
  const sessRes = await callOk(sessRead, { action: "source", scope: "session", sessionId: "sess-source", path: "materials/a.txt" });
  assert.equal(sessRes.scope, "session");
  assert.equal(sessFixture.calls[0].args.sessionId, "sess-source");
});

test("script_read source fallback: read-only resource-file pagination when host lacks getResource", async () => {
  const fixture = createFixture();
  const text = "资源文件剧本内容-".repeat(900);
  fixture.writeResource("materials/回退剧本.txt", text);
  fixture.setRpc(async () => { throw new Error("unexpected host rpc: getResource"); });
  const { read } = toolsFor(fixture);
  const first = await callOk(read, { action: "source", scope: "global", path: "materials/回退剧本.txt", offset: 0, limit: 100 });
  assert.equal(first.ok, true);
  assert.equal(first.sourceOrigin, "resource-file");
  assert.equal(first.text, text.slice(0, 100));
  assert.equal(first.sourceChars, text.length);
  assert.equal(first.nextOffset, 100);
  assert.equal(first.done, false);
  assert.equal(first.truncated, true);
  assert.match(first.revision, /^sha256:[0-9a-f]{64}$/);
  assert.equal(first.revisionTracked, false);
  assert.ok(first.warnings.some((w) => /resource-file|回退/.test(w)));
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.calls[0].method, "getResource");
  assert.equal(fixture.readResource("materials/回退剧本.txt"), text);
  assert.deepEqual(fixture.resourceSnapshotFiles(), []);

  let cursor = 0;
  let rebuilt = "";
  let pages = 0;
  while (cursor !== null) {
    const page = await callOk(read, { action: "source", scope: "global", path: "materials/回退剧本.txt", offset: cursor, limit: 12000 });
    assert.equal(page.sourceOrigin, "resource-file");
    assert.ok(byteLen(JSON.stringify(page)) <= RESP_BUDGET);
    rebuilt += page.text;
    cursor = page.nextOffset;
    pages++;
    assert.ok(pages < 10);
  }
  assert.equal(rebuilt, text);
  assert.equal(fixture.readResource("materials/回退剧本.txt"), text);
  assert.deepEqual(fixture.resourceSnapshotFiles(), []);
});

test("script_read source fallback: traversal, out-of-root, non-source and binary paths are rejected before any file read or RPC", async () => {
  const fixture = createFixture();
  const sentinel = join(fixture.dataDir, "data", "secret.txt");
  writeFileSync(sentinel, "TOPSECRET-SENTINEL-CONTENT", "utf8");
  fixture.setRpc(async () => { throw new Error("unexpected host rpc: getResource"); });
  const { read } = toolsFor(fixture);
  const badPaths = [
    "../secret.txt",
    "materials/../../secret.txt",
    "materials/../large.txt",
    "materials/sub/../../../secret.txt",
    "/materials/large.txt",
    "C:/Windows/win.ini",
    "materials\\..\\secret.txt",
    "materials/./large.txt",
    "materials//large.txt",
    "materials/",
    "materials",
    "cards/alice.json",
    "presets/x.txt",
    "scripts/x.txt",
    "worldbooks/x.txt",
    "materials/.write-lock",
  ];
  for (const bad of badPaths) {
    const err = await callErr(read, { action: "source", scope: "global", path: bad });
    assert.equal(err.errorCode, "INVALID_ARGUMENT", bad + " => " + JSON.stringify(err));
    assert.ok(!err.error.includes("TOPSECRET-SENTINEL"), "leaked sentinel via " + bad);
  }
  assert.equal(fixture.hostCallCount(), 0, "invalid paths must be rejected before host RPC/fallback");
  assert.deepEqual(fixture.resourceSnapshotFiles(), []);

  fixture.writeResource("materials/图片.png", "\x89PNG\r\n\x1a\nnot-really-text");
  fixture.writeResource("materials/空字节.txt", "abc\0def");
  const beforeBinary = fixture.calls.length;
  const pngErr = await callErr(read, { action: "source", scope: "global", path: "materials/图片.png" });
  assert.equal(pngErr.errorCode, "INVALID_ARGUMENT");
  assert.equal(fixture.calls.length, beforeBinary, "media extension is rejected before host RPC");
  const nulErr = await callErr(read, { action: "source", scope: "global", path: "materials/空字节.txt" });
  assert.equal(nulErr.errorCode, "INVALID_ARGUMENT");
  assert.ok(!nulErr.error.includes("abc"), "binary file content must not leak");
  assert.equal(fixture.calls.length, beforeBinary + 1, "NUL content is detected during read-only fallback after the host RPC is found unsupported");
  assert.equal(fixture.calls[fixture.calls.length - 1].method, "getResource");

  // Symlink escaping the resources root must be rejected without returning outside content.
  fixture.writeResource("materials/正常.txt", "正常文本");
  try {
    symlinkSync(sentinel, fixture.resourcePath("materials/escape.txt"), "file");
    const symErr = await callErr(read, { action: "source", scope: "global", path: "materials/escape.txt" });
    assert.equal(symErr.errorCode, "INVALID_ARGUMENT");
    assert.ok(!symErr.error.includes("TOPSECRET-SENTINEL"));
  } catch (e) {
    if (e?.code !== "EPERM" && e?.code !== "EACCES") throw e;
  }
  assert.deepEqual(fixture.resourceSnapshotFiles(), []);
});

const WRITE_PARAM_CASES = [
  { action: "import", payload: PAYLOAD },
  { action: "bind", cardPath: "cards/alice.json", path: "materials/demo.txt" },
  { action: "unbind", cardPath: "cards/alice.json" },
  { action: "delete", path: "materials/demo.txt" },
];

test("script_write: missing confirm/scope/expectedRevision, secrets and invalid params are rejected before any host RPC or snapshot", async () => {
  const fixture = createFixture();
  const { write } = toolsFor(fixture);
  for (const base of WRITE_PARAM_CASES) {
    // Missing confirm
    let err = await callErr(write, { ...base, scope: "global", expectedRevision: base.action === "import" ? null : "sha256:" + "a".repeat(64) });
    assert.equal(err.errorCode, "METHOD_NOT_ALLOWED", base.action + " missing confirm => " + JSON.stringify(err));
    assert.match(err.error, /pass confirm:true/);
    // Missing expectedRevision
    err = await callErr(write, { ...base, scope: "global", confirm: true });
    assert.equal(err.errorCode, "METHOD_NOT_ALLOWED", base.action + " missing revision => " + JSON.stringify(err));
    // Invalid revision format
    err = await callErr(write, { ...base, scope: "global", confirm: true, expectedRevision: "not-a-revision" });
    assert.equal(err.errorCode, "INVALID_ARGUMENT", base.action + " bad revision => " + JSON.stringify(err));
    // Scope rules
    err = await callErr(write, { ...base, expectedRevision: base.action === "import" ? null : "sha256:" + "a".repeat(64), confirm: true });
    assert.equal(err.errorCode, "METHOD_NOT_ALLOWED");
    err = await callErr(write, { ...base, scope: "session", confirm: true, expectedRevision: base.action === "import" ? null : "sha256:" + "a".repeat(64) });
    assert.equal(err.errorCode, "METHOD_NOT_ALLOWED");
    err = await callErr(write, { ...base, scope: "card", card: "cards/alice.json", confirm: true, expectedRevision: "sha256:" + "a".repeat(64) });
    assert.equal(err.errorCode, "METHOD_NOT_ALLOWED");
    err = await callErr(write, { ...base, scope: "global", sessionId: "s", confirm: true, expectedRevision: base.action === "import" ? null : "sha256:" + "a".repeat(64) });
    assert.equal(err.errorCode, "METHOD_NOT_ALLOWED");
  }
  const bigValid = { scope: "global", confirm: true, expectedRevision: null };
  for (const bad of [
    { action: "nope", scope: "global", confirm: true, expectedRevision: null },
    { action: "import", scope: "global", confirm: true, expectedRevision: null },
    { action: "import", scope: "global", confirm: true, expectedRevision: null, payload: [] },
    { action: "import", scope: "global", confirm: true, expectedRevision: null, payload: { name: "", text: "x" } },
    { action: "import", scope: "global", confirm: true, expectedRevision: null, payload: { name: "../x.txt", text: "x" } },
    { action: "import", scope: "global", confirm: true, expectedRevision: null, payload: { name: "a.txt", text: "   " } },
    { action: "import", scope: "global", confirm: true, expectedRevision: null, payload: { name: "a.txt", text: "x", apiKey: "k" } },
    { action: "import", scope: "global", confirm: true, expectedRevision: null, payload: { name: "a.txt", text: "x", nested: { token: "t" } } },
    { action: "bind", scope: "global", confirm: true, expectedRevision: null, path: "materials/demo.txt" },
    { action: "bind", scope: "global", confirm: true, expectedRevision: null, cardPath: "cards/alice.json", path: "../secret.txt" },
    { action: "bind", scope: "global", confirm: true, expectedRevision: null, cardPath: "cards/../alice.json", path: "materials/demo.txt" },
    { action: "bind", scope: "global", confirm: true, expectedRevision: null, cardPath: "cards/alice.json", path: "materials/../x.txt" },
    { action: "unbind", scope: "global", confirm: true, expectedRevision: null, cardPath: "cards/sub/alice.json" },
    { action: "delete", scope: "global", confirm: true, expectedRevision: "sha256:" + "a".repeat(64) },
    { action: "delete", scope: "global", confirm: true, expectedRevision: "sha256:" + "a".repeat(64), path: "../secret.txt" },
    { action: "delete", scope: "global", confirm: true, expectedRevision: "sha256:" + "a".repeat(64), path: "cards/alice.json" },
  ]) {
    const err = await callErr(write, bad);
    assert.ok(["INVALID_ARGUMENT", "METHOD_NOT_ALLOWED"].includes(err.errorCode), JSON.stringify(bad) + " => " + JSON.stringify(err));
  }
  assert.equal(fixture.hostCallCount(), 0);
  assert.deepEqual(fixture.resourceSnapshotFiles(), []);
});

test("script_write import (library source): revision null create, snapshot, write after re-read verify, receipt contract", async () => {
  const fixture = createFixture();
  const scripts = new Map();
  fixture.setRpc(async (method, args) => {
    if (method === "importSource") {
      assert.equal(args.payload.name, PAYLOAD.name);
      assert.equal(args.payload.text, PAYLOAD.text);
      const path = "materials/" + args.payload.name;
      const s = scriptInfo(path, args.payload.text, { title: PAYLOAD.name });
      scripts.set(path, s);
      return { source: { path, title: s.title, sourceChars: s.sourceChars, chunkCount: s.chunkCount, importedAt: s.importedAt } };
    }
    if (method === "getScriptInfo") {
      return { script: scripts.get(args.path) ?? null };
    }
    throw new Error("unexpected host rpc: " + method);
  });
  const { write } = toolsFor(fixture);
  const res = await callOk(write, { action: "import", scope: "global", expectedRevision: null, confirm: true, payload: PAYLOAD });
  assert.equal(res.ok, true);
  assert.equal(res.action, "import");
  assert.equal(res.scope, "global");
  assert.equal(typeof res.snapshot, "string");
  assert.equal(res.revisionBefore, null);
  assert.equal(res.revisionTracked, false);
  assert.match(res.revisionAfter, /^sha256:[0-9a-f]{64}$/);
  assert.equal(res.verified, true);
  assert.equal(res.changed, true);
  assert.equal(res.undoSupported, false);
  assert.deepEqual(res.summaryBefore, null);
  assert.equal(res.summaryAfter.path, "materials/" + PAYLOAD.name);
  assert.equal(res.summaryAfter.sourceChars, PAYLOAD.text.length);
  assert.ok(res.warnings.some((w) => /revision/.test(w)));
  assert.ok(!JSON.stringify(res).includes(PAYLOAD.text));
  assert.deepEqual(fixture.calls.map((c) => c.method), ["importSource", "getScriptInfo"]);

  const files = fixture.resourceSnapshotFiles();
  assert.equal(files.length, 1);
  const env = fixture.resourceSnapshotEnvelope(files[0]);
  assert.equal(env.domain, "script");
  assert.equal(env.scope, "global");
  assert.equal(env.revisionBefore, null);
  assert.equal(env.stamp, res.snapshot);
  assert.ok(!JSON.stringify(env).includes(PAYLOAD.text), "snapshot must not embed raw script text");
  assert.equal(existsSync(fixture.resourcePath("materials/" + PAYLOAD.name)), false, "MCP must not write the imported file directly to disk");
});

test("script_write import: session scope forwards sessionId; non-null expectedRevision is a conflict with zero snapshot", async () => {
  const fixture = createFixture();
  fixture.setRpc(async (method, args) => {
    if (method === "importSource") {
      assert.equal(args.sessionId, "sess-import");
      return { source: { path: "materials/" + args.payload.name, title: args.payload.name, sourceChars: args.payload.text.length, chunkCount: 1, importedAt: "2026-12-18T10:00:00.000Z" } };
    }
    if (method === "getScriptInfo") return { script: scriptInfo(args.path, PAYLOAD.text, { title: PAYLOAD.name }) };
    throw new Error("unexpected host rpc: " + method);
  });
  const { write } = toolsFor(fixture);
  const res = await callOk(write, { action: "import", scope: "session", sessionId: "sess-import", expectedRevision: null, confirm: true, payload: PAYLOAD });
  assert.equal(res.scope, "session");
  assert.equal(res.verified, true);
  assert.ok(fixture.calls.every((c) => c.args.sessionId === "sess-import"));

  const conflictFixture = createFixture();
  const conflictWrite = toolsFor(conflictFixture).write;
  const err = await callErr(conflictWrite, { action: "import", scope: "global", expectedRevision: "sha256:" + "b".repeat(64), confirm: true, payload: PAYLOAD });
  assert.equal(err.errorCode, "REVISION_CONFLICT");
  assert.equal(conflictFixture.hostCallCount(), 0);
  assert.deepEqual(conflictFixture.resourceSnapshotFiles(), []);
});

test("script_write import: host RPC failure removes snapshot; verification failure keeps snapshot with verified:false, warnings", async () => {
  const failFixture = createFixture();
  failFixture.setRpc(async (method) => {
    if (method === "importSource") throw new HostError("host refused import", { errorCode: "HOST_ERROR" });
    throw new Error("unexpected host rpc: " + method);
  });
  const err = await callErr(toolsFor(failFixture).write, { action: "import", scope: "global", expectedRevision: null, confirm: true, payload: PAYLOAD });
  assert.equal(err.errorCode, "HOST_ERROR");
  assert.ok(!err.error.includes("apiKey"));
  assert.deepEqual(failFixture.resourceSnapshotFiles(), []);

  const unsupportedFixture = createFixture();
  unsupportedFixture.setRpc(async (method) => {
    if (method === "importSource") throw new Error("unknown method importSource");
    throw new Error("unexpected host rpc: " + method);
  });
  const unsupported = await callErr(toolsFor(unsupportedFixture).write, { action: "import", scope: "global", expectedRevision: null, confirm: true, payload: PAYLOAD });
  assert.equal(unsupported.errorCode, "METHOD_NOT_ALLOWED");
  assert.deepEqual(unsupportedFixture.resourceSnapshotFiles(), []);

  const verifyFixture = createFixture();
  verifyFixture.setRpc(async (method, args) => {
    if (method === "importSource") return { source: { path: "materials/" + args.payload.name, title: args.payload.name, sourceChars: args.payload.text.length, chunkCount: 1, importedAt: "2026-12-18T10:00:00.000Z" } };
    if (method === "getScriptInfo") return { script: null };
    throw new Error("unexpected host rpc: " + method);
  });
  const unverified = await callOk(toolsFor(verifyFixture).write, { action: "import", scope: "global", expectedRevision: null, confirm: true, payload: PAYLOAD });
  assert.equal(unverified.ok, true);
  assert.equal(unverified.verified, false);
  assert.equal(unverified.changed, null);
  assert.equal(unverified.summaryAfter, null);
  assert.ok(unverified.warnings.some((w) => /验证失败|verified/.test(w)));
  assert.equal(verifyFixture.resourceSnapshotFiles().length, 1);
});

test("script_write bind: session bind requires sessionId, forwards it, pre-read revision and snapshot, re-read verification", async () => {
  const fixture = createFixture();
  let binding = null;
  fixture.setRpc(async (method, args) => {
    if (method === "getScriptInfo") {
      assert.equal(args.path, "cards/alice.json");
      return { script: binding };
    }
    if (method === "bindScript") {
      assert.equal(args.cardPath, "cards/alice.json");
      assert.equal(args.path, "materials/demo.txt");
      assert.equal(args.sessionId, "sess-bind");
      binding = scriptInfo("scripts/alice/demo.txt", "演示剧本", { title: "demo.txt", chunkSize: 500, importedAt: "2026-12-18T10:05:00.000Z" });
      return { script: binding };
    }
    throw new Error("unexpected host rpc: " + method);
  });
  const { write } = toolsFor(fixture);
  const noSession = await callErr(write, { action: "bind", scope: "session", confirm: true, expectedRevision: null, cardPath: "cards/alice.json", path: "materials/demo.txt" });
  assert.equal(noSession.errorCode, "METHOD_NOT_ALLOWED");
  assert.equal(fixture.hostCallCount(), 0);

  const res = await callOk(write, { action: "bind", scope: "session", sessionId: "sess-bind", confirm: true, expectedRevision: null, cardPath: "cards/alice.json", path: "materials/demo.txt" });
  assert.equal(res.ok, true);
  assert.equal(res.action, "bind");
  assert.equal(res.scope, "session");
  assert.equal(res.revisionBefore, null);
  assert.equal(res.verified, true);
  assert.equal(res.changed, true);
  assert.equal(res.revisionTracked, false);
  assert.equal(res.revisionAfter, revOf(binding, "cards/alice.json"));
  assert.equal(res.summaryAfter.path, "scripts/alice/demo.txt");
  assert.equal(res.undoSupported, false);
  assert.deepEqual(fixture.calls.map((c) => c.method), ["getScriptInfo", "bindScript", "getScriptInfo"]);
  const files = fixture.resourceSnapshotFiles();
  assert.equal(files.length, 1);
  const env = fixture.resourceSnapshotEnvelope(files[0]);
  assert.equal(env.domain, "script");
  assert.equal(env.target, "cards/alice.json");
  assert.equal(env.scope, "session:sess-bind");
  assert.equal(env.revisionBefore, null);
});

test("script_write bind: existing binding requires exact expectedRevision, wrong revision is REVISION_CONFLICT with no snapshot/write", async () => {
  const fixture = createFixture();
  const existing = scriptInfo("scripts/alice/old.txt", "旧剧本");
  fixture.setRpc(async (method, args) => {
    if (method === "getScriptInfo") {
      assert.equal(args.path, "cards/alice.json");
      return { script: existing };
    }
    if (method === "bindScript") return { script: existing };
    throw new Error("unexpected host rpc: " + method);
  });
  const { write } = toolsFor(fixture);
  const err = await callErr(write, { action: "bind", scope: "global", confirm: true, expectedRevision: null, cardPath: "cards/alice.json", path: "materials/demo.txt" });
  assert.equal(err.errorCode, "REVISION_CONFLICT");
  assert.equal(fixture.calls.length, 1);
  assert.deepEqual(fixture.resourceSnapshotFiles(), []);
  const stale = "sha256:" + "c".repeat(64);
  const err2 = await callErr(write, { action: "bind", scope: "global", confirm: true, expectedRevision: stale, cardPath: "cards/alice.json", path: "materials/demo.txt" });
  assert.equal(err2.errorCode, "REVISION_CONFLICT");
  assert.equal(fixture.calls.length, 2);
  assert.deepEqual(fixture.resourceSnapshotFiles(), []);
});

test("script_write unbind: deleteScript(cardPath), revision check, snapshot retained, post-read verified", async () => {
  const fixture = createFixture();
  let binding = scriptInfo("scripts/alice/demo.txt", "演示剧本");
  const revision = revOf(binding, "cards/alice.json");
  fixture.setRpc(async (method, args) => {
    if (method === "getScriptInfo") {
      assert.equal(args.path, "cards/alice.json");
      return { script: binding };
    }
    if (method === "deleteScript") {
      assert.equal(args.cardPath, "cards/alice.json");
      binding = null;
      return { unbound: true };
    }
    throw new Error("unexpected host rpc: " + method);
  });
  const { write } = toolsFor(fixture);
  const wrong = await callErr(write, { action: "unbind", scope: "global", confirm: true, expectedRevision: "sha256:" + "d".repeat(64), cardPath: "cards/alice.json" });
  assert.equal(wrong.errorCode, "REVISION_CONFLICT");
  assert.deepEqual(fixture.calls.map((c) => c.method), ["getScriptInfo"]);
  assert.deepEqual(fixture.resourceSnapshotFiles(), []);

  fixture.resetCalls();
  const res = await callOk(write, { action: "unbind", scope: "global", confirm: true, expectedRevision: revision, cardPath: "cards/alice.json" });
  assert.equal(res.ok, true);
  assert.equal(res.action, "unbind");
  assert.equal(res.revisionBefore, revision);
  assert.equal(res.revisionAfter, null);
  assert.equal(res.verified, true);
  assert.equal(res.changed, true);
  assert.deepEqual(fixture.calls.map((c) => c.method), ["getScriptInfo", "deleteScript", "getScriptInfo"]);
  assert.equal(fixture.resourceSnapshotFiles().length, 1);
});

test("script_write delete: deleteResource(path) with revision/snapshot/re-read verification and failure cleanup", async () => {
  const fixture = createFixture();
  const scripts = new Map([["materials/demo.txt", scriptInfo("materials/demo.txt", "待删除剧本")]]);
  const revision = revOf(scripts.get("materials/demo.txt"), "materials/demo.txt");
  fixture.setRpc(async (method, args) => {
    if (method === "getScriptInfo") return { script: scripts.get(args.path) ?? null };
    if (method === "deleteResource") {
      assert.equal(args.path, "materials/demo.txt");
      scripts.delete(args.path);
      return { deleted: args.path };
    }
    throw new Error("unexpected host rpc: " + method);
  });
  const { write } = toolsFor(fixture);

  const conflict = await callErr(write, { action: "delete", scope: "global", confirm: true, expectedRevision: null, path: "materials/demo.txt" });
  assert.equal(conflict.errorCode, "REVISION_CONFLICT");
  assert.equal(scripts.has("materials/demo.txt"), true);
  assert.deepEqual(fixture.resourceSnapshotFiles(), []);

  fixture.resetCalls();
  const res = await callOk(write, { action: "delete", scope: "global", confirm: true, expectedRevision: revision, path: "materials/demo.txt" });
  assert.equal(res.ok, true);
  assert.equal(res.action, "delete");
  assert.equal(res.revisionBefore, revision);
  assert.equal(res.revisionAfter, null);
  assert.equal(res.verified, true);
  assert.equal(res.changed, true);
  assert.equal(res.scope, "global");
  assert.deepEqual(fixture.calls.map((c) => c.method), ["getScriptInfo", "deleteResource", "getScriptInfo"]);
  assert.equal(fixture.resourceSnapshotFiles().length, 1);

  const missing = await callErr(write, { action: "delete", scope: "global", confirm: true, expectedRevision: revision, path: "materials/demo.txt" });
  assert.equal(missing.errorCode, "INVALID_ARGUMENT");
});

test("script_write delete: host RPC failure removes snapshot and verification mismatch keeps it", async () => {
  const failFixture = createFixture();
  const existing = scriptInfo("materials/demo.txt", "待删除剧本");
  failFixture.setRpc(async (method) => {
    if (method === "getScriptInfo") return { script: existing };
    if (method === "deleteResource") throw new HostError("delete failed", { errorCode: "HOST_ERROR" });
    throw new Error("unexpected host rpc: " + method);
  });
  const rev = revOf(existing, "materials/demo.txt");
  const err = await callErr(toolsFor(failFixture).write, { action: "delete", scope: "global", confirm: true, expectedRevision: rev, path: "materials/demo.txt" });
  assert.equal(err.errorCode, "HOST_ERROR");
  assert.deepEqual(failFixture.resourceSnapshotFiles(), []);

  const staleFixture = createFixture();
  staleFixture.setRpc(async (method) => {
    if (method === "getScriptInfo") return { script: existing };
    if (method === "deleteResource") return { deleted: "materials/demo.txt" };
    throw new Error("unexpected host rpc: " + method);
  });
  const stale = await callOk(toolsFor(staleFixture).write, { action: "delete", scope: "global", confirm: true, expectedRevision: rev, path: "materials/demo.txt" });
  assert.equal(stale.ok, true);
  assert.equal(stale.verified, false);
  assert.ok(stale.warnings.some((w) => /验证失败|仍可读/.test(w)));
  assert.equal(staleFixture.resourceSnapshotFiles().length, 1);
});


test("script_write import with cardPath: uses importScript, snapshots the card, and verifies the bound script re-read", async () => {
  const fixture = createFixture();
  let binding = null;
  fixture.setRpc(async (method, args) => {
    if (method === "getScriptInfo") {
      assert.equal(args.path, "cards/alice.json");
      return { script: binding };
    }
    if (method === "importScript") {
      assert.equal(args.cardPath, "cards/alice.json");
      assert.equal(args.payload.name, PAYLOAD.name);
      binding = scriptInfo("scripts/alice/imported.txt", PAYLOAD.text, { title: PAYLOAD.name });
      return { script: binding };
    }
    throw new Error("unexpected host rpc: " + method);
  });
  const { write } = toolsFor(fixture);
  const res = await callOk(write, { action: "import", scope: "global", expectedRevision: null, confirm: true, cardPath: "cards/alice.json", payload: PAYLOAD });
  assert.equal(res.ok, true);
  assert.equal(res.verified, true);
  assert.equal(res.changed, true);
  assert.equal(res.summaryBefore, null);
  assert.equal(res.summaryAfter.path, "scripts/alice/imported.txt");
  assert.deepEqual(fixture.calls.map((c) => c.method), ["getScriptInfo", "importScript", "getScriptInfo"]);
  const files = fixture.resourceSnapshotFiles();
  assert.equal(files.length, 1);
  const env = fixture.resourceSnapshotEnvelope(files[0]);
  assert.equal(env.target, "cards/alice.json");
  assert.equal(env.scope, "global");
  assert.equal(env.revisionBefore, null);
  assert.equal(env.stamp, res.snapshot);
  assert.ok(!JSON.stringify(env).includes(PAYLOAD.text));
});

test("script_read source redacts secret-looking text while preserving offsets and metadata", async () => {
  const fixture = createFixture();
  const raw = "普通开头 token=SCRIPTSOURCESECRET 普通结尾";
  fixture.setRpc(async (method, args) => {
    if (method === "getResource") {
      assert.equal(args.path, "materials/secret.txt");
      return { path: args.path, text: raw };
    }
    throw new Error("unexpected host rpc: " + method);
  });
  const { read } = toolsFor(fixture);
  const out = await callOk(read, { action: "source", scope: "global", path: "materials/secret.txt", offset: 0, limit: 500 });
  assert.equal(out.ok, true);
  assert.equal(out.sourceChars, raw.length);
  assert.equal(out.offset, 0);
  assert.equal(out.nextOffset, null);
  assert.equal(out.done, true);
  assert.equal(out.text, "[redacted]");
  assert.ok(!JSON.stringify(out).includes("SCRIPTSOURCESECRET"));
});

test("script_read source pagination does not split UTF-16 surrogate pairs", async () => {
  const fixture = createFixture();
  const raw = "a😀b😀c🚀d";
  fixture.setRpc(async (method, args) => {
    if (method === "getResource") return { path: args.path, text: raw };
    throw new Error("unexpected host rpc: " + method);
  });
  const { read } = toolsFor(fixture);
  let offset = 0;
  let joined = "";
  for (let guard = 0; guard < 20; guard += 1) {
    const page = await callOk(read, { action: "source", scope: "global", path: "materials/emoji.txt", offset, limit: 1 });
    assert.equal(page.text.isWellFormed(), true, "page must not contain lone surrogates");
    assert.ok(page.text.length > 0, "pagination must make progress");
    joined += page.text;
    if (page.done) break;
    assert.ok(page.nextOffset !== null && page.nextOffset > offset);
    offset = page.nextOffset;
  }
  assert.equal(joined, raw);
});
