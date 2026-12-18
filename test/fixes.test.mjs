import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createCardFile } from "../lib/cardfile.js";
import { createSnapshots } from "../lib/snapshots.js";
import { createHost, HostError } from "../lib/host.js";
import { tools as cardTools } from "../tools/cards.js";
import { tools as rpcTools } from "../tools/rpc.js";

const tempRoots = [];
after(() => { for (const d of tempRoots) rmSync(d, { recursive: true, force: true }); });
function tempDir(prefix = "dsh-tavern-mcp-") {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(d);
  return d;
}

const CARD = "cards/v2.json";
const V2_SHELL = {
  kind: "dsh-tavern-character-workspace", version: 1,
  raw: {
    spec: "chara_card_v2", spec_version: "2.0", name: "Hero", description: "", first_mes: "hi",
    data: {
      name: "Hero", description: "hello world", first_mes: "hi", creator_notes: "note",
      alternate_greetings: ["alt"],
      character_book: { name: "Book", entries: [{ content: "first" }, { content: "second" }] },
      extensions: { regex_scripts: [{ id: 1 }], tavern_helper: { x: 1 } },
    },
  },
  meta: { note: "v2" },
};
const V3_SHELL = {
  kind: "dsh-tavern-character-workspace", version: 1,
  raw: {
    spec: "chara_card_v3", name: "Hero3",
    data: {
      name: "Hero3", description: "v3 desc",
      character_book: { name: "Book3", entries: [{ content: "only" }] },
      extensions: { foo: 1 },
    },
  },
  meta: {},
};
const LEGACY_SHELL = {
  kind: "dsh-tavern-character-workspace", version: 1,
  raw: {
    name: "Old", description: "legacy desc",
    alternate_greetings: ["lg"],
    character_book: { name: "OldBook", entries: [{ content: "old1" }, { content: "old2" }] },
    extensions: { foo: 1 },
  },
  meta: {},
};

function setup(shells = { "v2.json": V2_SHELL }) {
  const root = tempDir();
  const dataDir = join(root, "profile-data", "tavern");
  mkdirSync(join(dataDir, "data", "resources", "cards"), { recursive: true });
  const revs = {};
  for (const [name, shell] of Object.entries(shells)) {
    writeFileSync(join(dataDir, "data", "resources", "cards", name), JSON.stringify(shell));
    revs["cards/" + name] = 7;
  }
  writeFileSync(join(dataDir, "data", "card-projection-revisions.json"), JSON.stringify({ version: 1, cards: revs }));
  const calls = [];
  const host = {
    rpc: async (method, args) => { calls.push({ method, args }); return { ok: true, changed: true, revision: 8 }; },
    get: async () => ({ ok: true }),
    get base() { return "http://127.0.0.1:1"; },
    get home() { return root; },
  };
  const ctx = {
    host, dataDir, home: root,
    cardFile: createCardFile(dataDir),
    snapshots: createSnapshots(join(root, "state")),
  };
  return {
    root, dataDir, stateDir: join(root, "state"), calls, ctx,
    setRpc(fn) { host.rpc = async (method, args) => { calls.push({ method, args }); return fn(method, args); }; },
    cardTools: cardTools(ctx), rpcTools: rpcTools(ctx),
  };
}
const byName = (list, name) => list.find((t) => t.name === name);
async function callOk(tool, args) {
  const res = await tool.handler(args);
  assert.ok(!res.isError, "unexpected error: " + JSON.stringify(res));
  return JSON.parse(res.content[0].text);
}
async function callErr(tool, args, code) {
  await assert.rejects(() => tool.handler(args), (e) => {
    assert.equal(e.errorCode, code, "got " + e.errorCode + ": " + e.message);
    return true;
  });
}

describe("card v2/v3 content root", () => {
  test("outline lists fields, book entries and extensions under raw.data", async () => {
    const s = setup({ "v2.json": V2_SHELL, "v3.json": V3_SHELL, "legacy.json": LEGACY_SHELL });
    const outline = byName(s.cardTools, "tavern_card_outline");
    const r2 = await callOk(outline, { card: CARD });
    assert.equal(r2.worldBookEntries, 2);
    assert.deepEqual(r2.extensionKeys.slice().sort(), ["regex_scripts", "tavern_helper"]);
    const p2 = Object.fromEntries(r2.fields.map((f) => [f.pointer, f.chars]));
    assert.equal(p2["/raw/data/description"], "hello world".length);
    assert.equal(p2["/raw/data/creator_notes"], "note".length);
    assert.equal(p2["/raw/data/alternate_greetings/0"], 3);
    assert.equal(p2["/raw/data/character_book/entries/0"], 5);
    assert.equal(p2["/raw/data/character_book/entries/1"], 6);
    assert.equal(p2["/raw/description"], undefined);

    const r3 = await callOk(outline, { card: "cards/v3.json" });
    assert.equal(r3.worldBookEntries, 1);
    const p3 = Object.fromEntries(r3.fields.map((f) => [f.pointer, f.chars]));
    assert.equal(p3["/raw/data/description"], "v3 desc".length);
    assert.deepEqual(r3.extensionKeys, ["foo"]);

    const rl = await callOk(outline, { card: "cards/legacy.json" });
    assert.equal(rl.worldBookEntries, 2);
    const pl = Object.fromEntries(rl.fields.map((f) => [f.pointer, f.chars]));
    assert.equal(pl["/raw/description"], "legacy desc".length);
    assert.equal(pl["/raw/alternate_greetings/0"], 2);
    assert.deepEqual(rl.extensionKeys, ["foo"]);
  });

  test("read_card default pointer follows the card layout", async () => {
    const s = setup({ "v2.json": V2_SHELL, "v3.json": V3_SHELL, "legacy.json": LEGACY_SHELL });
    const read = byName(s.cardTools, "tavern_read_card");
    const r2 = await callOk(read, { card: CARD });
    assert.equal(r2.pointer, "/raw/data/description");
    assert.equal(r2.text, "hello world");
    assert.equal(r2.done, true);
    const r3 = await callOk(read, { card: "cards/v3.json" });
    assert.equal(r3.pointer, "/raw/data/description");
    assert.equal(r3.text, "v3 desc");
    const rl = await callOk(read, { card: "cards/legacy.json" });
    assert.equal(rl.pointer, "/raw/description");
    assert.equal(rl.text, "legacy desc");
    const explicit = await callOk(read, { card: CARD, pointer: "/raw/data/creator_notes" });
    assert.equal(explicit.text, "note");
  });
});

describe("card path validation", () => {
  test("rejects traversal and non-card paths before touching disk or host", async () => {
    const s = setup();
    const outline = byName(s.cardTools, "tavern_card_outline");
    const bad = ["../x.json", "cards/../../x.json", "cards\\x.json", "cards/a/b.json", "cards/x.txt", "/etc/passwd", "cards/C:x.json"];
    for (const p of bad) await callErr(outline, { card: p }, "METHOD_NOT_ALLOWED");
    const list = byName(s.cardTools, "tavern_list_snapshots");
    if (list) await callErr(list, { card: "../x.json" }, "METHOD_NOT_ALLOWED");
    assert.equal(s.calls.length, 0);
  });
});

describe("character_book whole-book guard", () => {
  test("rejects operation-shaped value and shrinking book with zero host calls / snapshots", async () => {
    const s = setup();
    const upd = byName(s.cardTools, "tavern_update_card");
    await callErr(upd, { card: CARD, expectedRevision: 7, patch: { character_book: { operations: [{ op: "add", entry: {} }] } } }, "METHOD_NOT_ALLOWED");
    await callErr(upd, { card: CARD, expectedRevision: 7, patch: { character_book: { name: "Book", entries: [{ content: "first" }] } } }, "METHOD_NOT_ALLOWED");
    assert.equal(s.calls.length, 0);
    assert.equal(s.ctx.snapshots.list(CARD).length, 0);
  });

  test("allows growth without flag; requires allowBookShrink to shrink", async () => {
    const s = setup();
    const upd = byName(s.cardTools, "tavern_update_card");
    s.setRpc(async (method, args) => {
      if (method === "updateCard" && args.patch?.character_book) {
        const p = join(s.dataDir, "data", "resources", "cards", "v2.json");
        const shell = JSON.parse(readFileSync(p, "utf8"));
        shell.raw.data.character_book = args.patch.character_book;
        writeFileSync(p, JSON.stringify(shell));
      }
      return { ok: true, changed: true, revision: 8 };
    });
    const grow = [ ...V2_SHELL.raw.data.character_book.entries, { content: "third" } ];
    const r1 = await callOk(upd, { card: CARD, expectedRevision: 7, patch: { character_book: { name: "Book", entries: grow } } });
    assert.equal(r1.ok, true);
    assert.equal(s.calls.length, 1);
    assert.equal(s.calls[0].method, "updateCard");
    assert.equal(s.ctx.snapshots.list(CARD).length, 1);

    await callErr(upd, { card: CARD, expectedRevision: 7, patch: { character_book: { name: "Book", entries: grow.slice(0, 2) } } }, "METHOD_NOT_ALLOWED");
    assert.equal(s.calls.length, 1);
    const r2 = await callOk(upd, { card: CARD, expectedRevision: 7, allowBookShrink: true, patch: { character_book: { name: "Book", entries: grow.slice(0, 2) } } });
    assert.equal(r2.ok, true);
    assert.equal(s.calls.length, 2);
  });

  test("legacy top-level character_book is guarded too", async () => {
    const s = setup({ "legacy.json": LEGACY_SHELL });
    const upd = byName(s.cardTools, "tavern_update_card");
    await callErr(upd, { card: "cards/legacy.json", expectedRevision: 7, patch: { character_book: { name: "OldBook", entries: [{ content: "old1" }] } } }, "METHOD_NOT_ALLOWED");
    assert.equal(s.calls.length, 0);
    const r = await callOk(upd, { card: "cards/legacy.json", expectedRevision: 7, allowBookShrink: true, patch: { character_book: { name: "OldBook", entries: [{ content: "old1" }] } } });
    assert.equal(r.ok, true);
  });
});

describe("revision guards and snapshot cleanup", () => {
  test("stale expectedRevision is rejected locally with no host call or snapshot", async () => {
    const s = setup();
    const upd = byName(s.cardTools, "tavern_update_card");
    await callErr(upd, { card: CARD, expectedRevision: 6, patch: { name: "Changed" } }, "REVISION_CONFLICT");
    assert.equal(s.calls.length, 0);
    assert.equal(s.ctx.snapshots.list(CARD).length, 0);
    const rep = byName(s.cardTools, "tavern_replace_card");
    await callErr(rep, { card: CARD, confirm: true, expectedRevision: 6, payload: V2_SHELL }, "REVISION_CONFLICT");
    assert.equal(s.calls.length, 0);
    assert.equal(s.ctx.snapshots.list(CARD).length, 0);
  });

  test("failed host write removes the snapshot it just saved", async () => {
    const s = setup();
    s.setRpc(() => { throw new HostError("revision conflict", { errorCode: "REVISION_CONFLICT" }); });
    const upd = byName(s.cardTools, "tavern_update_card");
    await callErr(upd, { card: CARD, expectedRevision: 7, patch: { name: "Changed" } }, "REVISION_CONFLICT");
    assert.equal(s.ctx.snapshots.list(CARD).length, 0);
    const rep = byName(s.cardTools, "tavern_replace_card");
    await callErr(rep, { card: CARD, confirm: true, expectedRevision: 7, payload: V2_SHELL }, "REVISION_CONFLICT");
    assert.equal(s.ctx.snapshots.list(CARD).length, 0);
  });
});

describe("tavern_rpc and undo safety", () => {
  test("tavern_rpc only allows read methods", async () => {
    const s = setup();
    const rpc = byName(s.rpcTools, "tavern_rpc");
    for (const m of ["updateCard", "updateWorldBook", "updatePresetEntry", "movePresetEntry", "updatePresetRegex", "importCard", "deleteCard"]) {
      await callErr(rpc, { method: m, args: {} }, "METHOD_NOT_ALLOWED");
    }
    assert.equal(s.calls.length, 0);
    const r = await callOk(rpc, { method: "listCards", args: {} });
    assert.equal(r.ok, true);
    assert.equal(s.calls[0].method, "listCards");
  });

  test("tavern_undo_card requires confirm and honors expectedRevision", async () => {
    const s = setup();
    const file = join(s.dataDir, "data", "resources", "cards", "v2.json");
    const stamp = s.ctx.snapshots.save(CARD, readFileSync(file, "utf8"));
    const undo = byName(s.cardTools, "tavern_undo_card");
    await callErr(undo, { card: CARD, stamp }, "METHOD_NOT_ALLOWED");
    await callErr(undo, { card: CARD, stamp, confirm: true, expectedRevision: 6 }, "REVISION_CONFLICT");
    assert.equal(s.calls.length, 0);
    s.setRpc(async (method, args) => { assert.equal(method, "importCard"); assert.equal(args.replacePath, CARD); return { ok: true, card: { path: CARD } }; });
    const r = await callOk(undo, { card: CARD, stamp, confirm: true, expectedRevision: 7 });
    assert.equal(r.ok, true);
    assert.equal(r.restoredFrom, stamp);
    assert.equal(r.byteEqual, true);
    assert.equal(s.calls.length, 1);
  });

  test("tavern_list_snapshots lists metadata without card content", async () => {
    const s = setup();
    const t = byName(s.cardTools, "tavern_list_snapshots");
    assert.ok(t, "tavern_list_snapshots tool exists");
    const stamp = s.ctx.snapshots.save(CARD, JSON.stringify(V2_SHELL));
    const r = await callOk(t, { card: CARD });
    assert.equal(r.ok, true);
    assert.equal(r.snapshots.length, 1);
    assert.equal(r.snapshots[0].stamp, stamp);
    assert.ok(r.snapshots[0].bytes > 0);
    assert.equal(JSON.stringify(r).includes("hello world"), false);
  });
});

describe("snapshots library", () => {
  test("unique sortable stamps, keep limit, list, get validation, remove", () => {
    const dir = join(tempDir(), "state");
    const snaps = createSnapshots(dir, { keep: 3 });
    const stamps = [];
    for (let i = 0; i < 5; i++) stamps.push(snaps.save("cards/x.json", '{"v":' + i + "}"));
    assert.equal(new Set(stamps).size, 5);
    const list = snaps.list("cards/x.json");
    assert.equal(list.length, 3);
    assert.deepEqual(list.map((x) => x.stamp), stamps.slice(-3));
    assert.ok(list.every((x) => x.bytes > 0 && !("text" in x)));
    const latest = snaps.latest("cards/x.json");
    assert.equal(latest.stamp, stamps.at(-1));
    assert.equal(latest.text, '{"v":4}');
    assert.equal(snaps.get("cards/x.json", "../../x"), null);
    assert.equal(snaps.get("cards/x.json", stamps.at(-1) + ".json"), null);
    assert.equal(snaps.get("cards/x.json", stamps.at(-1)).text, '{"v":4}');
    assert.equal(snaps.remove("cards/x.json", stamps.at(-1)), true);
    assert.equal(snaps.list("cards/x.json").length, 2);
    assert.equal(snaps.remove("cards/x.json", "bogus"), false);
  });
});

function writeHostFiles(home, port, logOffset) {
  mkdirSync(join(home, "logs"), { recursive: true });
  const pidPath = join(home, "logs", "tavern.pid.json");
  writeFileSync(pidPath, JSON.stringify({ pid: process.pid, port, bindHost: "127.0.0.1", logOffset, startedAt: new Date().toISOString() }));
  return join(home, "logs", "tavern.log");
}

function listen(handler) {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

async function fakeHost(token) {
  let expected = token;
  const seen = [];
  const { server, port } = await listen((req, res) => {
    seen.push({ method: req.method, url: req.url, cookie: req.headers.cookie || null });
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/connect") {
      if (url.searchParams.get("token") !== expected) { res.writeHead(302, { location: "/" }); res.end(); return; }
      res.writeHead(302, { location: "/", "set-cookie": "dsh-auth=" + expected + "; Path=/; HttpOnly; SameSite=Strict" });
      res.end();
      return;
    }
    if (req.method === "GET" && url.pathname === "/version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ pkgVersion: "test" }));
      return;
    }
    if (req.method === "POST" && url.pathname.startsWith("/api/dsh-tavern/")) {
      if ((req.headers.cookie || "") !== "dsh-auth=" + expected) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "forbidden", errorCode: "AUTH_FAILED" }));
        return;
      }
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, method: url.pathname.split("/").pop(), args: body ? JSON.parse(body) : {} }));
      });
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  return { server, port, seen, setToken(t) { expected = t; }, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

describe("outline budget paging", () => {
  test("large outlines page within the 32 KB budget without losing fields", async () => {
    const shell = JSON.parse(JSON.stringify(V2_SHELL));
    shell.raw.data.character_book.entries = Array.from({ length: 900 }, (_, i) => ({ content: "entry " + i }));
    const s = setup({ "huge.json": shell });
    const outline = byName(s.cardTools, "tavern_card_outline");
    const first = await outline.handler({ card: "cards/huge.json" });
    assert.ok(!first.isError);
    assert.ok(Buffer.byteLength(first.content[0].text, "utf8") <= 32 * 1024, "page exceeds 32 KB");
    let page = JSON.parse(first.content[0].text);
    assert.equal(page.totalFields, 9 + 1 + 900);
    const seen = page.fields.map((f) => f.pointer);
    assert.ok(page.nextOffset > 0, "expected paging");
    while (page.nextOffset) {
      const res = await outline.handler({ card: "cards/huge.json", offset: page.nextOffset });
      assert.ok(Buffer.byteLength(res.content[0].text, "utf8") <= 32 * 1024, "page exceeds 32 KB");
      page = JSON.parse(res.content[0].text);
      seen.push(...page.fields.map((f) => f.pointer));
    }
    assert.equal(seen.length, 9 + 1 + 900);
    assert.equal(new Set(seen).size, seen.length);
  });
});

describe("host discovery, relogin and timeouts", () => {
  test("createHost requires DSH_HOME (no hard-coded path)", () => {
    const old = process.env.DSH_HOME;
    delete process.env.DSH_HOME;
    try {
      assert.throws(() => createHost(), (e) => e.errorCode === "CONFIG_ERROR" && /DSH_HOME/.test(e.message));
    } finally {
      if (old !== undefined) process.env.DSH_HOME = old;
    }
  });

  test("re-login on 401 and re-discover after host restarts on a new port", async () => {
    const home = tempDir();
    const token1 = "tok1aaaaaaaaaaaaaaaaaaaaaaaa";
    const token2 = "tok2bbbbbbbbbbbbbbbbbbbbbbbb";
    const token3 = "tok3cccccccccccccccccccccccc";
    const fh1 = await fakeHost(token1);
    const logPath = writeHostFiles(home, fh1.port, 0);
    writeFileSync(logPath, "launch token=" + token1 + "\n");
    const host = createHost({ home, timeoutMs: 2000 });
    try {
      const a = await host.rpc("echo", { n: 1 });
      assert.equal(a.ok, true);
      assert.equal(host.base, "http://127.0.0.1:" + fh1.port);

      fh1.setToken(token2);
      appendFileSync(logPath, "relaunch token=" + token2 + "\n");
      const b = await host.rpc("echo", { n: 2 });
      assert.equal(b.args.n, 2);
      assert.equal(fh1.seen.filter((x) => x.method === "POST" && x.url.startsWith("/api/dsh-tavern/")).length >= 3, true);

      const restartOffset = statSync(logPath).size;
      appendFileSync(logPath, "token=" + token3 + "\n");
      const fh2 = await fakeHost(token3);
      writeHostFiles(home, fh2.port, restartOffset);
      await fh1.close();
      try {
        const c = await host.rpc("echo", { n: 3 });
        assert.equal(c.args.n, 3);
        assert.equal(host.base, "http://127.0.0.1:" + fh2.port);
        const v = await host.get("/version");
        assert.equal(v.pkgVersion, "test");
      } finally {
        await fh2.close();
      }
    } finally {
      await fh1.close().catch(() => {});
    }
  });

  test("requests time out instead of hanging forever", async () => {
    const home = tempDir();
    const token = "tok000000000000000000000000";
    const server = createServer(() => {});
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const logPath = writeHostFiles(home, port, 0);
    writeFileSync(logPath, "token=" + token + "\n");
    const host = createHost({ home, timeoutMs: 120 });
    const t0 = Date.now();
    try {
      await assert.rejects(() => host.rpc("echo", {}), (e) => e.errorCode === "TAVERN_UNREACHABLE" && /timed? ?out|timeout|unreachable/i.test(e.message));
      assert.ok(Date.now() - t0 < 1500, "should fail fast");
    } finally {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
  });
});
