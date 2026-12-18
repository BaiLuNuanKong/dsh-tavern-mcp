import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { HostError } from "../lib/host.js";
import { stateRevision } from "../lib/guards.js";
import * as worldbookAdmin from "../tools/worldbook-admin.js";
import { createFixture, cleanupTempDirs, listFilesRecursive, assertInsideDir } from "./helpers/fixture.mjs";

after(() => cleanupTempDirs());

const RESP_BUDGET = 30720;
const TOOL_NAME = "tavern_worldbook_admin";
const byteLen = (value) => Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");

function getTool() {
  assert.equal(worldbookAdmin.domain, "worldbook");
  const tools = worldbookAdmin.tools({});
  assert.ok(Array.isArray(tools));
  assert.equal(tools.length, 1);
  const tool = tools.find((t) => t.name === TOOL_NAME);
  assert.ok(tool, "tavern_worldbook_admin tool is registered");
  assert.equal(typeof tool.handler, "function");
  return tool;
}
const tool = getTool();
let activeTool = tool;

async function callOk(args) {
  const res = await activeTool.handler(args);
  assert.ok(res?.content?.[0]?.text, "toolResult envelope");
  assert.ok(!res.isError, "unexpected tool error: " + res.content[0].text);
  const text = res.content[0].text;
  assert.ok(byteLen(text) <= RESP_BUDGET, "tool response exceeds 30720 bytes: " + byteLen(text));
  return JSON.parse(text);
}

async function callErr(args, errorCode, messageRe) {
  try {
    const res = await activeTool.handler(args);
    assert.fail("expected HostError, got " + (res?.content?.[0]?.text ?? JSON.stringify(res)));
  } catch (error) {
    assert.ok(error instanceof HostError, "expected HostError, got " + (error?.stack ?? error));
    if (errorCode) assert.equal(error.errorCode, errorCode, error.message);
    if (messageRe) assert.match(error.message, messageRe);
    return error;
  }
}

function normSource(value) {
  if (typeof value === "string") return { kind: "standalone", path: value };
  if (value && typeof value === "object") {
    if (value.kind === "card" || (!value.path && value.cardPath)) return { kind: "card", cardPath: value.cardPath };
    return { kind: "standalone", path: value.path };
  }
  return value;
}

function makeHarness(options = {}) {
  const fx = createFixture(options.fixture ?? {});
  activeTool = worldbookAdmin.tools(fx.ctx).find((t) => t.name === TOOL_NAME);
  const books = new Map();
  for (const [p, b] of Object.entries(options.books ?? {})) {
    books.set(p, {
      name: b.name ?? p,
      revision: b.revision ?? "rev-before",
      globalEnabled: Boolean(b.globalEnabled),
      document: b.document ?? { name: b.name ?? p, entries: { "0": { uid: 0, key: ["k"], content: "c" } } },
    });
  }
  const cardBooks = new Map(Object.entries(options.cardBooks ?? {}));
  const bindings = new Map();
  for (const [card, list] of Object.entries(options.bindings ?? {})) bindings.set(card, list.map(normSource));
  const sessions = { ...(options.sessions ?? {}) };
  const unsupported = new Set(options.unsupported ?? []);
  const writes = [];
  const calls = [];
  const origResetCalls = fx.resetCalls;
  fx.resetCalls = () => { origResetCalls(); calls.length = 0; };

  const makeBinding = (cardPath) => {
    const list = bindings.get(cardPath) ?? [];
    if (list.length === 0) return { kind: "none", source: null, name: "", available: true };
    if (list.length === 1) {
      const s = list[0];
      return { kind: s.kind === "card" ? "embedded" : "standalone", source: s, name: s.path ?? s.cardPath ?? "", available: true };
    }
    return {
      kind: "multiple",
      source: list[0],
      name: (list[0].path ?? list[0].cardPath ?? "") + " +" + (list.length - 1),
      available: true,
      books: list.map((s) => ({ source: s, name: s.path ?? s.cardPath ?? "", available: true })),
    };
  };

  const resolveStandaloneName = (name) => {
    const base = String(name).split(/[\\/]/).pop().trim();
    const parsed = base.replace(/\.[^.]*$/, "");
    return "worldbooks/" + (parsed || "未命名世界书") + ".json";
  };

  async function rpc(method, args = {}) {
    calls.push({ method, args });
    if (unsupported.has(method)) throw new Error("未知方法: " + method);
    switch (method) {
      case "listWorldBooks": {
        const resp = {
          standalone: [...books].map(([path, b]) => ({
            kind: "standalone", path, name: b.name, entryCount: Object.keys(b.document?.entries ?? {}).length,
            globalEnabled: b.globalEnabled, revision: b.revision, updatedAt: b.revision,
          })),
          embedded: [],
        };
        if (args && typeof args.sessionId === "string") {
          resp.sessionCardPath = sessions[args.sessionId] ?? null;
          resp.sessionCardName = args.sessionId;
        }
        return resp;
      }
      case "getWorldBook": {
        const src = normSource(args.source);
        if (src.kind === "standalone") {
          const b = books.get(src.path);
          if (!b) throw new Error("世界书不存在: " + src.path);
          return { source: src, revision: b.revision, globalEnabled: b.globalEnabled, view: { name: b.name }, name: b.name, document: b.document };
        }
        const cb = cardBooks.get(src.cardPath);
        if (!cb) throw new Error("人物卡不存在: " + src.cardPath);
        return { source: src, revision: cb.revision ?? null, globalEnabled: false, view: { name: cb.name }, name: cb.name, document: cb.document };
      }
      case "getWorldBookBinding":
        return { binding: makeBinding(args.cardPath) };
      case "importWorldBook": {
        writes.push(method);
        const payload = args.payload ?? {};
        let doc;
        try { doc = JSON.parse(payload.text); } catch { throw new Error("世界书 JSON 无效"); }
        const path = resolveStandaloneName(payload.name || "未命名世界书.json");
        if (books.has(path)) throw new Error("文件已存在: " + path);
        const name = typeof doc?.name === "string" && doc.name.trim() ? doc.name : path.replace(/^worldbooks\//, "").replace(/\.json$/, "");
        books.set(path, { name, revision: "rev-imported", globalEnabled: false, document: doc });
        return { worldBook: { kind: "standalone", path, name, entryCount: Object.keys(doc?.entries ?? {}).length } };
      }
      case "exportWorldBook": {
        const src = normSource(args.source);
        if (src.kind === "standalone") {
          const b = books.get(src.path);
          if (!b) throw new Error("世界书不存在: " + src.path);
          return { worldBook: { name: b.name, document: b.document } };
        }
        const cb = cardBooks.get(src.cardPath);
        if (!cb) throw new Error("人物卡不存在: " + src.cardPath);
        return { worldBook: { name: cb.name, document: cb.document } };
      }
      case "deleteWorldBook": {
        writes.push(method);
        const src = normSource(args.source);
        if (src.kind === "standalone") {
          if (!books.has(src.path)) throw new Error("世界书不存在: " + src.path);
          books.delete(src.path);
          return { removed: src.path, kind: "standalone" };
        }
        if (!cardBooks.has(src.cardPath)) throw new Error("人物卡不存在: " + src.cardPath);
        cardBooks.delete(src.cardPath);
        for (const [card, list] of bindings) {
          bindings.set(card, list.filter((s) => !(s.kind === "card" && s.cardPath === src.cardPath)));
        }
        return { removed: src.cardPath, kind: "embedded" };
      }
      case "renameResource": {
        writes.push(method);
        const oldPath = args.path;
        if (!books.has(oldPath)) throw new Error("世界书不存在: " + oldPath);
        if (typeof args.name !== "string" || /[\\/:*?"<>|]/.test(args.name) || /^\.+$/.test(args.name)) {
          throw new Error("文件名不合法: " + args.name);
        }
        const withExt = /\.json$/i.test(args.name) ? args.name : args.name.replace(/\.[^.]*$/, "") + ".json";
        const newPath = "worldbooks/" + withExt;
        if (newPath !== oldPath && books.has(newPath)) throw new Error("文件已存在: " + newPath);
        const b = books.get(oldPath);
        books.delete(oldPath);
        books.set(newPath, b);
        return { resource: { oldPath, path: newPath } };
      }
      case "setWorldBookBindings": {
        writes.push(method);
        bindings.set(args.cardPath, (args.sources ?? []).map(normSource));
        return { binding: makeBinding(args.cardPath) };
      }
      case "bindWorldBook": {
        writes.push(method);
        const cur = bindings.get(args.cardPath) ?? [];
        const src = normSource(args.source);
        if (!cur.some((s) => JSON.stringify(s) === JSON.stringify(src))) cur.push(src);
        bindings.set(args.cardPath, cur);
        return { binding: makeBinding(args.cardPath) };
      }
      case "unbindWorldBook": {
        writes.push(method);
        const cur = bindings.get(args.cardPath) ?? [];
        const src = normSource(args.source);
        bindings.set(args.cardPath, cur.filter((s) => JSON.stringify(s) !== JSON.stringify(src)));
        return { binding: makeBinding(args.cardPath) };
      }
      case "setGlobalWorldBook": {
        writes.push(method);
        const src = normSource(args.source);
        if (src.kind !== "standalone") throw new Error("仅独立世界书可设置全局");
        const b = books.get(src.path);
        if (!b) throw new Error("世界书不存在: " + src.path);
        b.globalEnabled = Boolean(args.enabled);
        if (options.globalRevision !== undefined) b.revision = options.globalRevision;
        return { source: src, revision: b.revision, globalEnabled: b.globalEnabled, lean: true };
      }
      default:
        throw new Error("未知方法: " + method);
    }
  }

  fx.setRpc(rpc);
  return { fx, books, cardBooks, bindings, sessions, writes, calls, makeBinding, rpc };
}

test("module exports worldbook domain and tavern_worldbook_admin with documented action schema", () => {
  assert.equal(TOOL_NAME, "tavern_worldbook_admin");
  const schema = tool.inputSchema;
  assert.equal(schema.type, "object");
  assert.deepEqual([...schema.required].sort(), ["action", "scope"]);
  assert.deepEqual([...schema.properties.action.enum].sort(), ["bind", "bindings", "delete", "export", "import", "rename", "set-global", "unbind"]);
  assert.deepEqual([...schema.properties.scope.enum].sort(), ["card", "global", "session"]);
  assert.match(tool.description, /世界书/);
  assert.doesNotThrow(() => worldbookAdmin.tools({}));
});

test("rejects bad action/scope combinations before any host RPC or snapshot", async () => {
  const h = makeHarness();
  await callErr({}, "METHOD_NOT_ALLOWED", /action/i);
  await callErr({ action: "bogus", scope: "global" }, "METHOD_NOT_ALLOWED", /action/i);
  await callErr({ action: "export", source: "worldbooks/a.json" }, "METHOD_NOT_ALLOWED", /scope/i);
  await callErr({ action: "export", scope: "planet", source: "worldbooks/a.json" }, "METHOD_NOT_ALLOWED", /scope/i);
  await callErr({ action: "import", scope: "session", sessionId: "s1", payload: { name: "a.json", text: "{}" }, expectedRevision: null, confirm: true }, "METHOD_NOT_ALLOWED", /scope/i);
  await callErr({ action: "export", scope: "session", source: "worldbooks/a.json" }, "METHOD_NOT_ALLOWED", /sessionId/i);
  await callErr({ action: "export", scope: "card", card: "not-a-card.json", source: "worldbooks/a.json" }, "METHOD_NOT_ALLOWED", /card/i);
  await callErr({ action: "export", scope: "card", cardPath: "cards/../only.json" }, "METHOD_NOT_ALLOWED", /card path|card/i);
  await callErr({ action: "set-global", scope: "global", sessionId: "s1", source: "worldbooks/a.json", enabled: true, expectedRevision: "r", confirm: true }, "METHOD_NOT_ALLOWED", /scope/i);
  assert.equal(h.fx.hostCallCount(), 0);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);
  assert.deepEqual(listFilesRecursive(h.fx.resourcesDir), []);
});

test("import validation: confirm, expectedRevision:null, payload, secret keys all fail before host calls", async () => {
  const h = makeHarness();
  const base = { action: "import", scope: "global", payload: { name: "new.json", text: JSON.stringify({ name: "new", entries: {} }) }, expectedRevision: null, confirm: true };
  const noConfirm = { ...base };
  delete noConfirm.confirm;
  await callErr(noConfirm, "METHOD_NOT_ALLOWED", /pass confirm:true/);
  const noRev = { ...base };
  delete noRev.expectedRevision;
  await callErr(noRev, "METHOD_NOT_ALLOWED", /expectedRevision/i);
  await callErr({ ...base, expectedRevision: "existing-rev" }, "REVISION_CONFLICT");
  await callErr({ ...base, payload: { name: "new.json", text: "{not json" } }, "INVALID_ARGUMENT", /JSON/i);
  await callErr({ ...base, payload: { name: "new.json", text: "" } }, "INVALID_ARGUMENT", /text/i);
  await callErr({ ...base, payload: { name: "../evil.json", text: "{}" } }, "INVALID_ARGUMENT", /name/i);
  await callErr({ ...base, payload: { name: "new.json", text: "{}", api_key: "sk-test" } }, "METHOD_NOT_ALLOWED", /secret|credential/i);
  await callErr({ ...base, apiKey: "sk-test" }, "METHOD_NOT_ALLOWED", /secret|credential/i);
  assert.equal(h.fx.hostCallCount(), 0);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);
});

test("import collision with existing worldbook returns REVISION_CONFLICT with zero write/snapshot", async () => {
  const h = makeHarness({ books: { "worldbooks/dup.json": { name: "dup", revision: "rev-dup" } } });
  await callErr({
    action: "import", scope: "global", payload: { name: "dup.json", text: "{}" }, expectedRevision: null, confirm: true,
  }, "REVISION_CONFLICT", /expected|null|already|dup/i);
  assert.deepEqual(h.calls.map((c) => c.method), ["listWorldBooks"]);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);
  assert.deepEqual(listFilesRecursive(h.fx.resourcesDir), []);
});

test("import success saves snapshot, calls importWorldBook, re-reads and verifies created worldbook", async () => {
  const h = makeHarness();
  const payload = { name: "新世界书.json", text: JSON.stringify({ name: "新世界书", entries: { "0": { uid: 0, key: ["k"], content: "hello" } } }) };
  const out = await callOk({ action: "import", scope: "global", payload, expectedRevision: null, confirm: true });
  assert.equal(out.ok, true);
  assert.equal(out.scope, "global");
  assert.equal(out.path, "worldbooks/新世界书.json");
  assert.equal(out.revisionBefore, null);
  assert.equal(out.revisionAfter, "rev-imported");
  assert.equal(out.changed, true);
  assert.equal(out.verified, true);
  assert.equal(out.undoSupported, false);
  assert.equal(out.revisionTracked, false);
  assert.ok(out.snapshot);
  assert.ok(out.warnings.some((w) => /revision/.test(w)));
  assert.deepEqual(h.writes, ["importWorldBook"]);
  assert.deepEqual(h.calls.map((c) => c.method), ["listWorldBooks", "importWorldBook", "getWorldBook"]);
  assert.deepEqual(h.calls[1].args, { payload });
  const files = h.fx.resourceSnapshotFiles();
  assert.equal(files.length, 1);
  const env = h.fx.resourceSnapshotEnvelope(files[0]);
  assert.equal(env.domain, "worldbook");
  assert.equal(env.target, "worldbooks/新世界书.json");
  assert.equal(env.scope, "global");
  assert.equal(env.revisionBefore, null);
  assert.deepEqual(listFilesRecursive(h.fx.resourcesDir), []);
});

test("export global writes large artifact only under stateDir/exports with path/hash/bytes and no snapshot", async () => {
  const big = "L".repeat(60000);
  const document = { name: "big", entries: { "0": { uid: 0, key: ["k"], content: big } } };
  const h = makeHarness({ books: { "worldbooks/big.json": { name: "big", revision: "rev-big", document } } });
  const beforeResources = listFilesRecursive(h.fx.resourcesDir);
  const out = await callOk({ action: "export", scope: "global", source: "worldbooks/big.json" });
  assert.equal(out.ok, true);
  assert.equal(out.scope, "global");
  assert.equal(out.name, "big");
  assert.ok(out.path && out.path.length < 1024);
  assert.ok(resolve(out.path).startsWith(resolve(h.fx.stateDir, "exports")));
  assertInsideDir(join(h.fx.stateDir, "exports"), out.path);
  assert.ok(existsSync(out.path));
  const data = readFileSync(out.path);
  assert.equal(out.bytes, data.length);
  assert.ok(out.bytes > RESP_BUDGET);
  assert.equal(out.sha256, createHash("sha256").update(data).digest("hex"));
  assert.ok(!JSON.stringify(out).includes(big), "receipt must not include full exported document");
  assert.equal("document" in out, false);
  assert.equal("text" in out, false);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);
  assert.deepEqual(h.calls.map((c) => c.method), ["exportWorldBook"]);
  assert.deepEqual(listFilesRecursive(h.fx.resourcesDir), beforeResources);
});

test("export card scope sends card source and session scope resolves sessionCardPath without snapshots", async () => {
  const h = makeHarness({
    cardBooks: { "cards/c.json": { name: "card book", revision: "rev-card", document: { name: "card book", entries: { "0": { uid: 0, key: ["c"], content: "card" } } } } },
    sessions: { s1: "cards/c.json" },
  });
  const cardOut = await callOk({ action: "export", scope: "card", card: "cards/c.json" });
  assert.equal(cardOut.ok, true);
  assert.equal(cardOut.scope, "card");
  assert.ok(cardOut.bytes > 0);
  assert.equal(readFileSync(cardOut.path).length, cardOut.bytes);
  assert.equal(h.calls.at(-1).args.source.kind, "card");
  assert.equal(h.calls.at(-1).args.source.cardPath, "cards/c.json");
  const sessionOut = await callOk({ action: "export", scope: "session", sessionId: "s1", source: undefined });
  assert.equal(sessionOut.ok, true);
  assert.equal(sessionOut.scope, "session");
  assert.equal(sessionOut.sessionId, "s1");
  assert.deepEqual(h.calls.at(-2), { method: "listWorldBooks", args: { sessionId: "s1" } });
  assert.equal(h.calls.at(-1).method, "exportWorldBook");
  assert.equal(h.calls.at(-1).args.source.cardPath, "cards/c.json");
  await callErr({ action: "export", scope: "global", source: "worldbooks/../evil.json" }, "INVALID_ARGUMENT", /source/i);
  await callErr({ action: "export", scope: "card", card: "cards/c.json", source: "worldbooks/other.json" }, "INVALID_ARGUMENT", /source|card/i);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);
  assert.deepEqual(h.writes, []);
});

test("delete requires confirm/revision, snapshots, verifies absence via not-found re-read", async () => {
  const h = makeHarness({ books: { "worldbooks/del.json": { name: "del", revision: "rev-del" } } });
  const base = { action: "delete", scope: "global", source: "worldbooks/del.json", confirm: true, expectedRevision: "rev-del" };
  const noConfirm = { ...base };
  delete noConfirm.confirm;
  await callErr(noConfirm, "METHOD_NOT_ALLOWED", /pass confirm:true/);
  const noRev = { ...base };
  delete noRev.expectedRevision;
  await callErr(noRev, "METHOD_NOT_ALLOWED", /expectedRevision/i);
  await callErr({ ...base, expectedRevision: "wrong" }, "REVISION_CONFLICT", /wrong|rev-del/);
  assert.deepEqual(h.writes, []);
  assert.equal(h.fx.resourceSnapshotFiles().length, 0);

  h.fx.resetCalls();
  const out = await callOk(base);
  assert.equal(out.ok, true);
  assert.equal(out.action, "delete");
  assert.equal(out.revisionBefore, "rev-del");
  assert.equal(out.revisionAfter, null);
  assert.equal(out.changed, true);
  assert.equal(out.verified, true);
  assert.equal(out.undoSupported, false);
  assert.deepEqual(h.writes, ["deleteWorldBook"]);
  assert.deepEqual(h.calls.map((c) => c.method), ["getWorldBook", "deleteWorldBook", "getWorldBook"]);
  const files = h.fx.resourceSnapshotFiles();
  assert.equal(files.length, 1);
  assert.equal(h.fx.resourceSnapshotEnvelope(files[0]).target, "worldbooks/del.json");
  assert.equal(h.books.has("worldbooks/del.json"), false);
  assert.deepEqual(listFilesRecursive(h.fx.resourcesDir), []);
});

test("delete verification failure keeps snapshot and reports verified:false warnings", async () => {
  const h = makeHarness({ books: { "worldbooks/stuck.json": { name: "stuck", revision: "rev-stuck" } } });
  const origRpc = h.rpc;
  h.fx.setRpc(async (method, args) => {
    if (method === "deleteWorldBook") { h.writes.push(method); return { removed: args.source.path }; }
    return await origRpc(method, args);
  });
  const out = await callOk({ action: "delete", scope: "global", source: "worldbooks/stuck.json", expectedRevision: "rev-stuck", confirm: true });
  assert.equal(out.verified, false);
  assert.ok(out.warnings.some((w) => /写后验证失败|删除|仍可/.test(w)));
  assert.equal(h.fx.resourceSnapshotFiles().length, 1);
  assert.equal(out.changed, true);
});

test("failed write RPC removes snapshot and wraps host errors", async () => {
  const h = makeHarness({ books: { "worldbooks/fail.json": { name: "fail", revision: "rev-fail" } } });
  const origRpc = h.rpc;
  h.fx.setRpc(async (method, args) => {
    if (method === "deleteWorldBook") throw new Error("backend unavailable");
    return await origRpc(method, args);
  });
  const error = await callErr({ action: "delete", scope: "global", source: "worldbooks/fail.json", expectedRevision: "rev-fail", confirm: true }, "HOST_ERROR", /backend unavailable/);
  assert.ok(error instanceof HostError);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);
  assert.equal(h.books.has("worldbooks/fail.json"), true);
});

test("missing host method normalizes to METHOD_NOT_ALLOWED and never writes files or keeps failed snapshot", async () => {
  const h = makeHarness({ books: { "worldbooks/gone.json": { name: "gone", revision: "rev-gone" } }, unsupported: ["deleteWorldBook"] });
  const before = listFilesRecursive(h.fx.resourcesDir);
  await callErr({ action: "delete", scope: "global", source: "worldbooks/gone.json", expectedRevision: "rev-gone", confirm: true }, "METHOD_NOT_ALLOWED", /未知方法|unknown|method/i);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);
  assert.deepEqual(listFilesRecursive(h.fx.resourcesDir), before);
  assert.equal(h.books.has("worldbooks/gone.json"), true);
});

test("snapshot failure (SNAPSHOT_FAILED) aborts before host write", async () => {
  const huge = "X".repeat(400);
  const h = makeHarness({ books: { "worldbooks/big.json": { name: "big", revision: "rev-big", document: { name: "big", entries: { "0": { content: huge } } } } }, fixture: { resourceMaxBytes: 64 } });
  await callErr({ action: "delete", scope: "global", source: "worldbooks/big.json", expectedRevision: "rev-big", confirm: true }, "SNAPSHOT_FAILED");
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);
  assert.equal(h.books.has("worldbooks/big.json"), true);
});

test("rename updates path via renameResource, verifies new/old reads and keeps snapshot", async () => {
  const h = makeHarness({ books: { "worldbooks/old.json": { name: "old", revision: "rev-old", document: { name: "old", entries: {} } } } });
  await callErr({ action: "rename", scope: "global", source: "worldbooks/old.json", name: "../escape.json", expectedRevision: "rev-old", confirm: true }, "INVALID_ARGUMENT", /name/i);
  assert.deepEqual(h.writes, []);
  await callErr({ action: "rename", scope: "global", source: "worldbooks/old.json", name: "new.json", expectedRevision: "wrong", confirm: true }, "REVISION_CONFLICT");
  assert.deepEqual(h.writes, []);
  h.fx.resetCalls();
  const out = await callOk({ action: "rename", scope: "global", source: "worldbooks/old.json", name: "new.json", expectedRevision: "rev-old", confirm: true });
  assert.equal(out.ok, true);
  assert.equal(out.action, "rename");
  assert.equal(out.oldPath, "worldbooks/old.json");
  assert.equal(out.path, "worldbooks/new.json");
  assert.equal(out.verified, true);
  assert.equal(out.undoSupported, false);
  assert.deepEqual(h.writes, ["renameResource"]);
  const renameCall = h.calls.find((c) => c.method === "renameResource");
  assert.deepEqual(renameCall.args, { path: "worldbooks/old.json", name: "new.json" });
  assert.equal(h.books.has("worldbooks/new.json"), true);
  assert.equal(h.books.has("worldbooks/old.json"), false);
  const files = h.fx.resourceSnapshotFiles();
  assert.equal(files.length, 1);
  assert.equal(h.fx.resourceSnapshotEnvelope(files[0]).target, "worldbooks/old.json");
});

test("set-global forwards standalone source/enabled/lean, validates revision and verifies read-back", async () => {
  const h = makeHarness({ books: { "worldbooks/a.json": { name: "a", revision: "rev-a", globalEnabled: false } }, globalRevision: "rev-a2" });
  await callErr({ action: "set-global", scope: "global", source: "worldbooks/a.json", enabled: "yes", expectedRevision: "rev-a", confirm: true }, "INVALID_ARGUMENT", /enabled/i);
  await callErr({ action: "set-global", scope: "global", source: { kind: "card", cardPath: "cards/a.json" }, enabled: true, expectedRevision: "rev-a", confirm: true }, "METHOD_NOT_ALLOWED", /standalone|global/i);
  assert.deepEqual(h.writes, []);
  const out = await callOk({ action: "set-global", scope: "global", source: "worldbooks/a.json", enabled: true, expectedRevision: "rev-a", confirm: true });
  assert.equal(out.ok, true);
  assert.equal(out.action, "set-global");
  assert.equal(out.revisionBefore, "rev-a");
  assert.equal(out.revisionAfter, "rev-a2");
  assert.equal(out.revisionTracked, true);
  assert.equal(out.changed, true);
  assert.equal(out.verified, true);
  assert.equal(out.summaryAfter.globalEnabled, true);
  const globalCall = h.calls.find((c) => c.method === "setGlobalWorldBook");
  assert.deepEqual(globalCall.args, { source: { kind: "standalone", path: "worldbooks/a.json" }, enabled: true, lean: true });
  assert.equal(h.fx.resourceSnapshotFiles().length, 1);
});

test("set-global accepts unchanged worldbook revision because host only writes binding table", async () => {
  const h = makeHarness({ books: { "worldbooks/a.json": { name: "a", revision: "rev-a", globalEnabled: false } }, globalRevision: "rev-a" });
  const out = await callOk({ action: "set-global", scope: "global", source: "worldbooks/a.json", enabled: true, expectedRevision: "rev-a", confirm: true });
  assert.equal(out.revisionBefore, "rev-a");
  assert.equal(out.revisionAfter, "rev-a");
  assert.equal(out.changed, true);
  assert.equal(out.verified, true);
  assert.equal(out.summaryAfter.globalEnabled, true);
  assert.equal(out.warnings.some((w) => /revision/.test(w)), false);
  assert.equal(h.fx.resourceSnapshotFiles().length, 1);
});

test("binding actions accept session scope via listWorldBooks.sessionCardPath and use stateRevision", async () => {
  const h = makeHarness({
    books: { "worldbooks/a.json": { name: "a", revision: "rev-a" }, "worldbooks/b.json": { name: "b", revision: "rev-b" } },
    bindings: { "cards/s.json": ["worldbooks/a.json"] },
    sessions: { s1: "cards/s.json" },
  });
  const beforeBinding = h.makeBinding("cards/s.json");
  const beforeRev = stateRevision(beforeBinding);
  const base = { action: "bindings", scope: "session", sessionId: "s1", sources: ["worldbooks/a.json", { kind: "standalone", path: "worldbooks/b.json" }], expectedRevision: beforeRev, confirm: true };
  const noConfirm = { ...base };
  delete noConfirm.confirm;
  await callErr(noConfirm, "METHOD_NOT_ALLOWED", /pass confirm:true/);
  await callErr({ ...base, expectedRevision: "wrong" }, "REVISION_CONFLICT");
  await callErr({ ...base, sources: ["worldbooks/a.json", "worldbooks/a.json"] }, "INVALID_ARGUMENT", /duplicate|重复/i);
  assert.deepEqual(h.writes, []);
  h.fx.resetCalls();
  const out = await callOk(base);
  assert.equal(out.ok, true);
  assert.equal(out.scope, "session");
  assert.equal(out.sessionId, "s1");
  assert.equal(out.cardPath, "cards/s.json");
  assert.equal(out.revisionBefore, beforeRev);
  assert.equal(out.revisionTracked, false);
  assert.equal(out.verified, true);
  assert.equal(out.changed, true);
  assert.deepEqual(h.writes, ["setWorldBookBindings"]);
  const write = h.calls.find((c) => c.method === "setWorldBookBindings");
  assert.deepEqual(write.args, { cardPath: "cards/s.json", sources: [{ kind: "standalone", path: "worldbooks/a.json" }, { kind: "standalone", path: "worldbooks/b.json" }] });
  assert.deepEqual(h.bindings.get("cards/s.json"), write.args.sources);
  const snap = h.fx.resourceSnapshotEnvelope(h.fx.resourceSnapshotFiles()[0]);
  assert.equal(snap.domain, "worldbook");
  assert.equal(snap.target, "cards/s.json");
  assert.equal(snap.scope, "session:s1");
});

test("bind and unbind card scope pass normalized cardPath/source and verify post-read binding", async () => {
  const h = makeHarness({
    books: { "worldbooks/a.json": { name: "a", revision: "rev-a" } },
    bindings: { "cards/c.json": [] },
  });
  const noneRev = stateRevision(h.makeBinding("cards/c.json"));
  const bindOut = await callOk({ action: "bind", scope: "card", cardPath: "cards/c.json", source: "worldbooks/a.json", expectedRevision: noneRev, confirm: true });
  assert.equal(bindOut.ok, true);
  assert.equal(bindOut.scope, "card");
  assert.equal(bindOut.cardPath, "cards/c.json");
  assert.equal(bindOut.verified, true);
  assert.deepEqual(h.calls.find((c) => c.method === "bindWorldBook").args, { cardPath: "cards/c.json", source: { kind: "standalone", path: "worldbooks/a.json" } });

  const oneRev = stateRevision(h.makeBinding("cards/c.json"));
  await callErr({ action: "unbind", scope: "card", cardPath: "cards/c.json", source: "worldbooks/a.json", expectedRevision: "wrong", confirm: true }, "REVISION_CONFLICT");
  const unbindOut = await callOk({ action: "unbind", scope: "card", cardPath: "cards/c.json", source: "worldbooks/a.json", expectedRevision: oneRev, confirm: true });
  assert.equal(unbindOut.verified, true);
  assert.equal(unbindOut.summaryAfter.sources.length, 0);
  assert.deepEqual(h.calls.filter((c) => c.method === "unbindWorldBook").at(-1).args, { cardPath: "cards/c.json", source: { kind: "standalone", path: "worldbooks/a.json" } });
  assert.equal(h.fx.resourceSnapshotFiles().length, 2);
});

test("binding verification failure keeps snapshot and reports warning", async () => {
  const h = makeHarness({ books: { "worldbooks/a.json": { name: "a", revision: "rev-a" } }, bindings: { "cards/c.json": [] } });
  const origRpc = h.rpc;
  h.fx.setRpc(async (method, args) => {
    if (method === "bindWorldBook") { h.writes.push(method); return { binding: { kind: "none", source: null } }; }
    return await origRpc(method, args);
  });
  const out = await callOk({ action: "bind", scope: "card", card: "cards/c.json", source: "worldbooks/a.json", expectedRevision: stateRevision(h.makeBinding("cards/c.json")), confirm: true });
  assert.equal(out.verified, false);
  assert.ok(out.warnings.some((w) => /写后验证失败|绑定/.test(w)));
  assert.equal(h.fx.resourceSnapshotFiles().length, 1);
});

test("rename normalizes non-json and extensionless targets to .json before host RPC", async () => {
  const h = makeHarness({
    books: {
      "worldbooks/first.json": { name: "first", revision: "rev-first" },
      "worldbooks/second.json": { name: "second", revision: "rev-second" },
    },
  });
  const first = await callOk({ action: "rename", scope: "global", source: "worldbooks/first.json", name: "renamed.txt", expectedRevision: "rev-first", confirm: true });
  assert.equal(first.ok, true);
  assert.equal(first.path, "worldbooks/renamed.json");
  assert.equal(first.verified, true);
  const firstCall = h.calls.find((c) => c.method === "renameResource");
  assert.deepEqual(firstCall.args, { path: "worldbooks/first.json", name: "renamed.json" });

  const second = await callOk({ action: "rename", scope: "global", source: "worldbooks/second.json", name: "plain", expectedRevision: "rev-second", confirm: true });
  assert.equal(second.path, "worldbooks/plain.json");
  assert.equal(second.verified, true);
  const renameCalls = h.calls.filter((c) => c.method === "renameResource");
  assert.deepEqual(renameCalls.at(-1).args, { path: "worldbooks/second.json", name: "plain.json" });
});

test("worldbook responses with huge multibyte content stay within the 30720-byte budget", async () => {
  const big = "汉".repeat(900);
  const sources = Array.from({ length: 80 }, (_, i) => "worldbooks/" + big + i + ".json");
  const h = makeHarness();
  const beforeBinding = h.makeBinding("cards/c.json");
  const out = await callOk({
    action: "bindings",
    scope: "card",
    card: "cards/c.json",
    sources,
    expectedRevision: stateRevision(beforeBinding),
    confirm: true,
  });
  assert.ok(out.truncated === true || out.ok === true, "oversized response is either truncated or a full ok receipt");
  assert.ok(byteLen(out) <= RESP_BUDGET);
  assert.equal(JSON.stringify(out).length > 0, true);
});
