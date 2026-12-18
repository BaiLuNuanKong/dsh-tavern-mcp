import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { HostError } from "../lib/host.js";
import { tools as regexTools, domain as regexDomain } from "../tools/regex.js";
import { createFixture, cleanupTempDirs, listFilesRecursive } from "./helpers/fixture.mjs";

after(() => cleanupTempDirs());

const RESP_BUDGET = 30720;
const RESPONSE_KEYS = [
  "ok", "scope", "snapshot", "revisionBefore", "revisionAfter", "revisionTracked",
  "changed", "verified", "undoSupported", "summaryBefore", "summaryAfter", "warnings",
];

const byName = (tools, name) => tools.find((t) => t.name === name);
const byteLen = (value) => Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
function hasUnpairedSurrogate(value) {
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
const hashRev = (scripts) => createHash("sha256").update(JSON.stringify(scripts)).digest("hex");
const fakeRev = (ch) => ch.repeat(64);

async function callOk(tool, args) {
  const res = await tool.handler(args);
  assert.ok(res?.content?.[0]?.text, "toolResult envelope");
  assert.ok(!res.isError, "unexpected tool error: " + res.content[0].text);
  const text = res.content[0].text;
  assert.ok(byteLen(text) <= RESP_BUDGET, "tool response exceeds 30720 bytes: " + byteLen(text));
  return JSON.parse(text);
}

async function callErr(tool, args) {
  try {
    const res = await tool.handler(args);
    if (res.isError) return JSON.parse(res.content[0].text);
    assert.fail("expected tool to reject, got " + JSON.stringify(res));
  } catch (e) {
    assert.ok(e instanceof HostError, "expected HostError, got " + e);
    assert.ok(e.errorCode, "HostError needs errorCode");
    return e;
  }
}

const PLACEMENTS = new Set([1, 2, 3, 5, 6]);
function storeScript(input, index = 0) {
  const s = input && typeof input === "object" ? input : {};
  const id = String(s.id ?? "").trim() || "gen-" + (index + 1);
  const name = String(s.name ?? s.scriptName ?? "").trim().slice(0, 120) || "未命名正则";
  const placement = Array.isArray(s.placement)
    ? [...new Set(s.placement.map(Number).filter((n) => PLACEMENTS.has(n)))].sort((a, b) => a - b)
    : [];
  return {
    id,
    name,
    findRegex: String(s.findRegex ?? ""),
    replaceString: String(s.replaceString ?? ""),
    trimStrings: Array.isArray(s.trimStrings) ? s.trimStrings.map(String).filter(Boolean) : [],
    placement,
    markdownOnly: s.markdownOnly === true,
    promptOnly: s.promptOnly === true,
    runOnEdit: s.runOnEdit === true,
    minDepth: s.minDepth ?? null,
    maxDepth: s.maxDepth ?? null,
    disabled: s.disabled === true || s.enabled === false,
    ...(s.extra ?? {}),
  };
}

function normalizeOverrides(value) {
  const src = value && typeof value === "object" ? value : {};
  const group = (key) => {
    const out = {};
    const items = src[key] && typeof src[key] === "object" ? src[key] : {};
    for (const [rawKey, rawVal] of Object.entries(items)) {
      const k = String(rawKey).trim();
      if (k && typeof rawVal === "boolean") out[k] = rawVal;
    }
    return out;
  };
  return { preset: group("preset"), card: group("card") };
}

function scriptKey(source, script, index) {
  if (source === "preset") return String(script.regexKey ?? script.id ?? "").trim() || "regex-" + (index + 1);
  return String(script.id ?? script.ref ?? "").trim() || "regex-" + (index + 1);
}

function entryOf(source, script, index, overrides) {
  const key = scriptKey(source, script, index);
  const ov = overrides && overrides[source] && Object.hasOwn(overrides[source], key);
  const sourceEnabled = script.disabled !== true;
  return {
    key,
    source,
    id: script.id,
    name: script.name,
    findRegex: script.findRegex,
    replaceString: script.replaceString,
    trimStrings: script.trimStrings ?? [],
    placement: script.placement ?? [],
    markdownOnly: !!script.markdownOnly,
    promptOnly: !!script.promptOnly,
    runOnEdit: !!script.runOnEdit,
    minDepth: script.minDepth ?? null,
    maxDepth: script.maxDepth ?? null,
    sourceEnabled,
    overridden: ov === true,
    enabled: ov ? overrides[source][key] === true : sourceEnabled,
    invalid: !String(script.findRegex ?? "").trim(),
    ...(script.extra ?? {}),
  };
}

function createRegexBackend(fx, options = {}) {
  const db = {
    global: (options.global ?? [
      { id: "g1", name: "trim", findRegex: "/a/g", replaceString: "b", placement: [2] },
    ]).map(storeScript),
    sessions: options.sessions ?? {
      "sid-1": { mode: "play", overrides: { preset: {}, card: {} } },
    },
    preset: options.preset ?? {
      path: "presets/p1.json",
      name: "Preset P1",
      scripts: [
        { id: "p1", name: "preset one", findRegex: "/p/g", replaceString: "P", placement: [2] },
        { id: "p2", name: "preset two", findRegex: "/q/g", replaceString: "Q", placement: [1] },
      ],
    },
    card: options.card ?? {
      path: "cards/c1.json",
      name: "Card C1",
      scripts: [{ id: "c1", name: "card one", findRegex: "/c/g", replaceString: "C", placement: [2] }],
    },
    migrated: options.migrated ?? 0,
    warning: options.warning ?? "",
    customWriteGlobal: null,
    customImport: null,
    customOverride: null,
    customSetOverrides: null,
    writeGlobalError: null,
    importError: null,
    overrideError: null,
    postReadError: null,
    readCount: 0,
  };
  const revision = () => hashRev(db.global);
  const entries = (list, source = "global", ov = null) => list.map((s, i) => entryOf(source, s, i, ov));

  function readFor(args = {}) {
    db.readCount++;
    if (db.postReadError && db.readCount > (db.failReadAfter ?? 1)) throw db.postReadError;
    const sessionId = args && args.sessionId ? String(args.sessionId) : "";
    const session = sessionId ? db.sessions[sessionId] : null;
    if (!session) {
      return {
        sessionId,
        mode: "",
        revision: revision(),
        global: entries(db.global),
        preset: null,
        card: null,
        overrides: { preset: {}, card: {} },
        migrated: db.migrated,
        warning: db.warning,
      };
    }
    const ov = normalizeOverrides(session.overrides);
    return {
      sessionId,
      mode: session.mode ?? "play",
      revision: revision(),
      global: entries(db.global),
      preset: db.preset
        ? { path: db.preset.path, name: db.preset.name, scripts: entries(db.preset.scripts, "preset", ov) }
        : null,
      card: db.card
        ? { path: db.card.path, name: db.card.name, scripts: entries(db.card.scripts, "card", ov) }
        : null,
      overrides: ov,
      migrated: db.migrated,
      warning: db.warning,
    };
  }

  function checkRevision(expected) {
    if (expected && expected !== revision()) {
      throw new Error("正则已被其他窗口修改，请刷新后重试");
    }
  }

  async function defaultWriteGlobal(args) {
    checkRevision(args.revision);
    if (!Array.isArray(args.scripts)) throw new Error("正则列表无效");
    const stored = args.scripts.map((s, i) => {
      const next = storeScript(s, i);
      if (!next.findRegex.trim()) throw new Error("查找正则不能为空");
      return next;
    });
    const seen = new Set();
    for (const s of stored) {
      if (seen.has(s.id)) s.id = "dup-" + seen.size;
      seen.add(s.id);
    }
    db.global = stored;
    return { revision: revision(), global: entries(db.global) };
  }

  async function defaultImport(args) {
    checkRevision(args.revision);
    let incoming;
    try {
      incoming = JSON.parse(String(args.text ?? ""));
    } catch {
      throw new Error("导入文本不是有效 JSON");
    }
    if (!Array.isArray(incoming)) incoming = Array.isArray(incoming?.scripts) ? incoming.scripts : [];
    const stored = incoming.map((s, i) => {
      const next = storeScript(s, db.global.length + i);
      if (!next.findRegex.trim()) throw new Error("查找正则不能为空");
      return next;
    });
    db.global = db.global.concat(stored);
    return { imported: stored.length, revision: revision(), global: entries(db.global) };
  }

  async function setOverridesFor(args, changes) {
    const sid = String(args.sessionId ?? "");
    const session = db.sessions[sid];
    if (!session) throw new Error("请先打开一局游戏");
    const next = normalizeOverrides(session.overrides);
    for (const change of changes) {
      const source = change.source === "preset" || change.source === "card" ? change.source : "";
      if (!source) throw new Error("未知的正则来源");
      const key = String(change.key ?? "").trim();
      if (!key) throw new Error("缺少正则标识");
      if (change.enabled !== null && typeof change.enabled !== "boolean") throw new Error("启用状态无效");
      if (change.enabled === null) delete next[source][key];
      else next[source][key] = change.enabled;
    }
    session.overrides = next;
    return { overrides: normalizeOverrides(next) };
  }

  fx.setRpc(async (method, args = {}) => {
    if (method === "getRegexManager") return readFor(args);
    if (method === "previewRegexScripts") {
      const list = Array.isArray(args.scripts) ? args.scripts : [];
      const text = String(args.text ?? "");
      const applied = list.filter((s) => s && String(s.findRegex ?? "").trim()).map((s) => s.name ?? s.id ?? "script");
      return {
        text: (args.prefix ?? "") + text,
        changed: list.length > 0,
        applied,
        warnings: [],
      };
    }
    if (method === "writeGlobalRegexes") {
      if (db.writeGlobalError) throw db.writeGlobalError;
      if (db.customWriteGlobal) return await db.customWriteGlobal(args, () => defaultWriteGlobal(args));
      return await defaultWriteGlobal(args);
    }
    if (method === "importRegexes") {
      if (db.importError) throw db.importError;
      if (db.customImport) return await db.customImport(args, () => defaultImport(args));
      return await defaultImport(args);
    }
    if (method === "setRegexOverride") {
      if (db.overrideError) throw db.overrideError;
      if (db.customOverride) return await db.customOverride(args, () => setOverridesFor(args, [args]));
      return await setOverridesFor(args, [args]);
    }
    if (method === "setRegexOverrides") {
      if (db.overrideError) throw db.overrideError;
      if (db.customSetOverrides) return await db.customSetOverrides(args, () => setOverridesFor(args, args.changes));
      return await setOverridesFor(args, Array.isArray(args.changes) ? args.changes : []);
    }
    throw new HostError("unexpected host rpc: " + method, { errorCode: "TEST" });
  });
  return { db, revision, readFor, entries };
}

function setup(options = {}) {
  const fx = createFixture(options.fixture);
  const backend = createRegexBackend(fx, options);
  const tools = regexTools(fx.ctx);
  const read = byName(tools, "tavern_regex_read");
  const write = byName(tools, "tavern_regex_write");
  assert.ok(read, "tavern_regex_read registered");
  assert.ok(write, "tavern_regex_write registered");
  return { fx, backend, read, write, ctx: fx.ctx };
}

const snapshotFiles = (fx) => listFilesRecursive(fx.stateDir + "/resource-snapshots").filter((f) => f.endsWith(".json"));

describe("tavern_regex_read", () => {
  test("global get requires explicit scope and returns revision/layers without snapshots", async () => {
    const { fx, backend, read } = setup();
    const missing = await callErr(read, { action: "get" });
    assert.equal(missing.errorCode, "METHOD_NOT_ALLOWED");
    const card = await callErr(read, { action: "get", scope: "card", card: "cards/a.json" });
    assert.equal(card.errorCode, "METHOD_NOT_ALLOWED");
    const extra = await callErr(read, { action: "get", scope: "global", sessionId: "sid-1" });
    assert.equal(extra.errorCode, "METHOD_NOT_ALLOWED");
    assert.equal(fx.calls.length, 0, "scope validation happens before RPC");

    const out = await callOk(read, { action: "get", scope: "global" });
    assert.equal(out.ok, true);
    assert.equal(out.action, "get");
    assert.equal(out.scope, "global");
    assert.equal(out.revision, backend.revision());
    assert.equal(out.revisionTracked, true);
    assert.equal(out.mode, "");
    assert.equal(out.layers.global.count, 1);
    assert.equal(out.layers.preset, null);
    assert.equal(out.total, 1);
    assert.equal(out.entries.length, 1);
    assert.equal(out.entries[0].layer, "global");
    assert.equal(out.entries[0].id, "g1");
    assert.equal(out.nextOffset, null);
    assert.deepEqual(fx.calls.map((c) => [c.method, c.args]), [["getRegexManager", {}]]);
    assert.equal(snapshotFiles(fx).length, 0, "read must not create snapshots");
  });

  test("session get requires sessionId, reads preset/card/overrides and skips snapshots", async () => {
    const { fx, backend, read } = setup();
    const noSid = await callErr(read, { action: "get", scope: "session" });
    assert.equal(noSid.errorCode, "METHOD_NOT_ALLOWED");
    const blank = await callErr(read, { action: "get", scope: "session", sessionId: "   " });
    assert.equal(blank.errorCode, "METHOD_NOT_ALLOWED");
    assert.equal(fx.calls.length, 0);

    const out = await callOk(read, { action: "get", scope: "session", sessionId: "sid-1" });
    assert.equal(out.scope, "session");
    assert.equal(out.sessionId, "sid-1");
    assert.equal(out.revision, backend.revision());
    assert.equal(out.mode, "play");
    assert.deepEqual(out.layers.preset, {
      name: "Preset P1",
      path: "presets/p1.json",
      count: 2,
      enabled: 2,
      invalid: 0,
    });
    assert.equal(out.layers.card.count, 1);
    assert.equal(out.total, 4);
    assert.deepEqual(out.entries.map((e) => [e.layer, e.id]), [
      ["global", "g1"],
      ["preset", "p1"],
      ["preset", "p2"],
      ["card", "c1"],
    ]);
    assert.deepEqual(out.overrides, { preset: {}, card: {} });
    assert.deepEqual(fx.calls.map((c) => [c.method, c.args]), [["getRegexManager", { sessionId: "sid-1" }]]);
    assert.equal(snapshotFiles(fx).length, 0);
  });

  test("get paginates large regex lists within 30720 bytes and pages cover all entries", async () => {
    const scripts = Array.from({ length: 60 }, (_, i) => ({
      id: "g" + i,
      name: "rule-" + i,
      findRegex: "/find" + i + "/g",
      replaceString: "replace-" + i + "-" + "x".repeat(260),
      placement: [2],
    }));
    const { fx, read } = setup({ global: scripts });
    const seen = [];
    let offset = 0;
    let pages = 0;
    while (offset !== null) {
      const out = await callOk(read, { action: "get", scope: "global", offset, limit: 10 });
      assert.ok(byteLen(JSON.stringify(out)) <= RESP_BUDGET);
      pages++;
      for (const e of out.entries) seen.push(e.id);
      if (out.nextOffset !== null) {
        assert.ok(out.truncated, "more pages implies truncated flag");
        assert.ok(out.nextOffset > offset, "nextOffset advances");
      }
      offset = out.nextOffset;
      assert.ok(pages < 20, "pagination must terminate");
    }
    assert.ok(pages >= 6, "60 entries with limit 10 require paging: got " + pages);
    assert.deepEqual(seen, scripts.map((s) => s.id));
    assert.equal(snapshotFiles(fx).length, 0);
  });

  test("get shrinks an oversized single entry below 30720 bytes with truncation warning", async () => {
    const huge = {
      id: "huge",
      name: "huge rule",
      findRegex: "/" + "a".repeat(50000) + "/g",
      replaceString: "b".repeat(50000),
      placement: [2],
    };
    const { read } = setup({ global: [huge] });
    const out = await callOk(read, { action: "get", scope: "global" });
    const bytes = byteLen(JSON.stringify(out));
    assert.ok(bytes <= RESP_BUDGET, "huge get response bytes " + bytes);
    assert.equal(out.ok, true);
    assert.equal(out.entries.length, 1);
    assert.equal(out.truncated, true);
    assert.ok(out.warnings.some((w) => /截断|预算|truncat/i.test(w)), "must warn about truncation");
    assert.ok(out.entries[0].findRegex.length < huge.findRegex.length);
    assert.ok(out.entries[0].textTruncated || out.entries[0].truncated);
  });

  test("get pagination warning never pushes response over 30720 bytes", async () => {
    const scripts = Array.from({ length: 20 }, (_, i) => ({
      id: "w" + i,
      name: "warn-" + i,
      findRegex: "/w/g",
      replaceString: "x".repeat(1400),
      placement: [2],
    }));
    const { backend, read } = setup({ global: scripts });
    for (let filler = 0; filler < 120; filler++) {
      for (const script of backend.db.global) script.replaceString = "x".repeat(1400 + filler);
      const res = await read.handler({ action: "get", scope: "global", limit: 20 });
      assert.ok(!res.isError, "unexpected tool error");
      const text = res.content[0].text;
      assert.ok(
        byteLen(text) <= RESP_BUDGET,
        "filler " + filler + ": get response exceeds 30720 bytes (" + byteLen(text) + ")"
      );
    }
  });

  test("preview truncation keeps surrogate pairs intact", async () => {
    const { fx, read } = setup();
    for (let prefix = 0; prefix < 8; prefix++) {
      const big = "a".repeat(prefix) + "😀".repeat(9000);
      fx.setRpc(async (method) => {
        if (method === "previewRegexScripts") return { text: big, changed: false, applied: [], warnings: [] };
        throw new Error("unexpected rpc " + method);
      });
      const res = await read.handler({ action: "preview", scope: "global", text: "hi" });
      assert.ok(!res.isError, "unexpected preview error");
      const text = res.content[0].text;
      assert.ok(byteLen(text) <= RESP_BUDGET, "preview prefix " + prefix + " exceeds 30720 bytes (" + byteLen(text) + ")");
      const out = JSON.parse(text);
      assert.equal(out.truncated, true);
      assert.equal(hasUnpairedSurrogate(out.text), false, "preview prefix " + prefix + " split a surrogate pair");
    }
  });

  test("preview warning clipping keeps surrogate pairs intact", async () => {
    const { fx, read } = setup();
    for (let prefix = 0; prefix < 8; prefix++) {
      const hostWarning = "a".repeat(prefix) + "😀".repeat(100);
      const applied = Array.from({ length: 80 }, () => "😀".repeat(100));
      fx.setRpc(async (method) => {
        if (method === "previewRegexScripts") return { text: "hi", changed: true, applied, warnings: [hostWarning] };
        throw new Error("unexpected rpc " + method);
      });
      const res = await read.handler({ action: "preview", scope: "global", text: "hi" });
      assert.ok(!res.isError, "unexpected preview error");
      const text = res.content[0].text;
      assert.ok(byteLen(text) <= RESP_BUDGET, "preview warning prefix " + prefix + " exceeds 30720 bytes (" + byteLen(text) + ")");
      const out = JSON.parse(text);
      assert.ok(out.warnings.length >= 2, "host warning should survive shrinking");
      for (const warning of out.warnings) {
        assert.equal(hasUnpairedSurrogate(warning), false, "preview warning prefix " + prefix + " split a surrogate pair");
      }
    }
  });

  test("get redacts credential-shaped fields and values in host data", async () => {
    const { read, backend } = setup({
      global: [{
        id: "sec",
        name: "cred token=SECRETNAME",
        findRegex: "/secret-token=SECRETFIND/g",
        replaceString: "api_key=SECRETREPLACE",
        placement: [2],
        extra: { apiKey: "SECRETKEY", cookie: "session=SECRETCOOKIE", nested: { password: "SECRETPASSWORD" } },
      }],
    });
    backend.db.warning = "migration failed: token=SECRETWARN";
    const out = await callOk(read, { action: "get", scope: "global" });
    const text = JSON.stringify(out);
    for (const secret of ["SECRETNAME", "SECRETFIND", "SECRETREPLACE", "SECRETKEY", "SECRETCOOKIE", "SECRETPASSWORD", "SECRETWARN"]) {
      assert.ok(!text.includes(secret), "leaked " + secret);
    }
    assert.match(text, /[redacted]/);
    assert.equal(out.revisionTracked, true);
  });

  test("preview is read-only, validates scope, forwards fields and truncates/redacts output", async () => {
    const { fx, read } = setup();
    const missing = await callErr(read, { action: "preview", text: "hi" });
    assert.equal(missing.errorCode, "METHOD_NOT_ALLOWED");
    const noSid = await callErr(read, { action: "preview", scope: "session", text: "hi" });
    assert.equal(noSid.errorCode, "METHOD_NOT_ALLOWED");
    assert.equal(fx.calls.length, 0);

    const args = {
      action: "preview",
      scope: "session",
      sessionId: "sid-1",
      text: "hello token=PREVIEWSECRET",
      scripts: [{ id: "s1", name: "one", findRegex: "/hello/g", replaceString: "hi", placement: [2] }],
      placement: 2,
      depth: 3,
      isMarkdown: false,
      isEdit: true,
    };
    const out = await callOk(read, args);
    assert.equal(out.ok, true);
    assert.equal(out.action, "preview");
    assert.equal(out.scope, "session");
    assert.equal(out.truncated, false);
    assert.equal(out.changed, true);
    assert.equal(fx.calls.length, 1, "preview must be a single host preview RPC");
    assert.equal(fx.calls[0].method, "previewRegexScripts");
    assert.deepEqual(fx.calls[0].args, {
      text: args.text,
      scripts: args.scripts,
      placement: 2,
      depth: 3,
      isMarkdown: false,
      isEdit: true,
    });
    assert.equal(snapshotFiles(fx).length, 0, "preview never snapshots");
    assert.ok(!JSON.stringify(out).includes("PREVIEWSECRET"), "preview output must redact credentials");

    const giant = await callOk(read, {
      action: "preview",
      scope: "global",
      text: "z".repeat(60000),
      scripts: [],
    });
    assert.ok(byteLen(JSON.stringify(giant)) <= RESP_BUDGET);
    assert.equal(giant.truncated, true);
    assert.ok(giant.warnings.some((w) => /截断|预算|truncat/i.test(w)));
    assert.ok(giant.text.length < 60000);
    assert.equal(snapshotFiles(fx).length, 0);
  });
});

describe("tavern_regex_write", () => {
  test("write-global forwards revision, snapshots, verifies post-read and returns full receipt", async () => {
    const { fx, backend, write } = setup();
    const before = backend.revision();
    const scripts = [
      { id: "g1", name: "changed", findRegex: "/x/g", replaceString: "y", placement: [2] },
      { id: "g2", name: "added", findRegex: "/z/g", replaceString: "w", placement: [2, 1] },
    ];
    const out = await callOk(write, {
      action: "write-global",
      scope: "global",
      confirm: true,
      expectedRevision: before,
      scripts,
    });
    for (const key of RESPONSE_KEYS) assert.ok(Object.hasOwn(out, key), "receipt missing " + key);
    assert.equal(out.ok, true);
    assert.equal(out.scope, "global");
    assert.equal(out.revisionBefore, before);
    assert.equal(out.revisionAfter, backend.revision());
    assert.notEqual(out.revisionAfter, before);
    assert.equal(out.revisionTracked, true);
    assert.equal(out.changed, true);
    assert.equal(out.verified, true);
    assert.equal(out.undoSupported, false);
    assert.deepEqual(out.summaryBefore, { ...out.summaryBefore });
    assert.equal(out.summaryBefore.globalCount, 1);
    assert.equal(out.summaryAfter.globalCount, 2);
    assert.ok(Array.isArray(out.warnings));
    assert.equal(out.warnings.length, 0);

    const writes = fx.calls.filter((c) => c.method === "writeGlobalRegexes");
    assert.equal(writes.length, 1);
    assert.equal(writes[0].args.revision, before, "host revision must be forwarded unchanged");
    assert.deepEqual(writes[0].args.scripts, scripts);
    assert.deepEqual(fx.calls.map((c) => c.method), ["getRegexManager", "writeGlobalRegexes", "getRegexManager"]);

    const files = snapshotFiles(fx);
    assert.equal(files.length, 1, "one pre-write snapshot");
    assert.ok(files[0].split("/").pop().startsWith(out.snapshot));
    const latest = fx.resourceSnapshots.latest({ domain: "regex", target: "global", scope: "global" });
    assert.ok(latest, "snapshot discoverable by selector");
    assert.equal(latest.stamp, out.snapshot);
    const got = fx.resourceSnapshots.get({ domain: "regex", target: "global", scope: "global" }, out.snapshot);
    assert.equal(got.domain, "regex");
    assert.equal(got.revisionBefore, before);
    assert.deepEqual(got.payload.global[0], {
      key: "g1", source: "global", id: "g1", name: "trim", findRegex: "/a/g", replaceString: "b",
      trimStrings: [], placement: [2], markdownOnly: false, promptOnly: false, runOnEdit: false,
      minDepth: null, maxDepth: null, sourceEnabled: true, overridden: false, enabled: true, invalid: false,
    });
  });

  test("write-global rejects scope, confirm, revision and secret-field violations before RPC/snapshot", async () => {
    const { fx, backend, write } = setup();
    const rev = backend.revision();
    const base = { action: "write-global", scope: "global", confirm: true, expectedRevision: rev, scripts: [] };

    for (const args of [
      { ...base, scope: undefined },
      { ...base, action: "write-global", scope: "session", sessionId: "sid-1" },
      { ...base, confirm: undefined },
      { ...base, confirm: false },
      { ...base, confirm: "true" },
    ]) {
      const e = await callErr(write, args);
      assert.equal(e.errorCode, "METHOD_NOT_ALLOWED", JSON.stringify(args));
    }
    const noRev = { ...base };
    delete noRev.expectedRevision;
    assert.equal((await callErr(write, noRev)).errorCode, "METHOD_NOT_ALLOWED");
    for (const expectedRevision of ["", "not-a-revision", "A".repeat(64), "a".repeat(63), 123, null]) {
      const e = await callErr(write, { ...base, expectedRevision });
      assert.ok(["INVALID_ARGUMENT", "METHOD_NOT_ALLOWED"].includes(e.errorCode), "code for " + expectedRevision + ": " + e.errorCode);
    }
    for (const scripts of ["nope", null, {}, [{ id: "x", findRegex: "" }]]) {
      const e = await callErr(write, { ...base, scripts });
      assert.equal(e.errorCode, "INVALID_ARGUMENT", "bad scripts " + JSON.stringify(scripts));
    }
    const secretTop = await callErr(write, { ...base, apiKey: "TOPSECRET" });
    assert.equal(secretTop.errorCode, "METHOD_NOT_ALLOWED");
    assert.ok(!String(secretTop.message).includes("TOPSECRET"));
    const secretScript = await callErr(write, { ...base, scripts: [{ id: "x", name: "x", findRegex: "/x/", apiKey: "SCRIPTSECRET" }] });
    assert.equal(secretScript.errorCode, "METHOD_NOT_ALLOWED");
    assert.ok(!String(secretScript.message).includes("SCRIPTSECRET"));
    assert.equal(fx.calls.length, 0, "all validation before RPC");
    assert.equal(snapshotFiles(fx).length, 0);

    const stale = fakeRev("d");
    const conflict = await callErr(write, { ...base, expectedRevision: stale });
    assert.equal(conflict.errorCode, "REVISION_CONFLICT");
    assert.match(conflict.message, new RegExp(stale));
    assert.match(conflict.message, new RegExp(rev));
    assert.ok(fx.calls.every((c) => c.method === "getRegexManager"), "conflict must not reach write RPC");
    assert.equal(snapshotFiles(fx).length, 0, "conflict must not snapshot");
  });

  test("write-global removes snapshot and surfaces redacted HostError when host write fails", async () => {
    const { fx, backend, write } = setup();
    backend.db.writeGlobalError = new HostError("宿主写入失败 token=HOSTSECRET", { errorCode: "HOST_SAVE_FAILED" });
    const e = await callErr(write, {
      action: "write-global", scope: "global", confirm: true,
      expectedRevision: backend.revision(),
      scripts: [{ id: "g1", name: "n", findRegex: "/n/g", replaceString: "r", placement: [2] }],
    });
    assert.equal(e.errorCode, "HOST_SAVE_FAILED");
    assert.ok(!String(e.message).includes("HOSTSECRET"));
    assert.ok(!("HOSTSECRET" in e));
    assert.equal(fx.resourceSnapshots.latest({ domain: "regex", target: "global", scope: "global" }), null);
    assert.equal(snapshotFiles(fx).length, 0, "failed write removes pre-write snapshot");
    assert.equal(fx.calls.filter((c) => c.method === "getRegexManager").length, 1);
    assert.deepEqual(fx.calls.map((c) => c.method), ["getRegexManager", "writeGlobalRegexes"]);
  });

  test("write-global maps host revision conflict to REVISION_CONFLICT and removes snapshot", async () => {
    const { fx, backend, write } = setup();
    const stale = fakeRev("e");
    backend.db.customWriteGlobal = async (args) => {
      if (args.revision !== backend.revision()) throw new Error("正则已被其他窗口修改，请刷新后重试");
      return { revision: backend.revision(), global: backend.entries(backend.db.global) };
    };
    // Preflight passes against the current revision, then the host simulate a race.
    backend.db.customWriteGlobal = async () => {
      backend.db.global = [...backend.db.global, storeScript({ id: "race", name: "race", findRegex: "/r/", replaceString: "r", placement: [2] }, 9)];
      throw new Error("正则已被其他窗口修改，请刷新后重试");
    };
    const e = await callErr(write, {
      action: "write-global", scope: "global", confirm: true,
      expectedRevision: backend.revision() === stale ? stale : backend.revision(),
      scripts: [{ id: "g1", name: "v", findRegex: "/v/g", replaceString: "v", placement: [2] }],
    });
    assert.equal(e.errorCode, "REVISION_CONFLICT");
    assert.match(e.message, /期望|expected/i);
    assert.match(e.message, /实际|actual/i);
    assert.equal(snapshotFiles(fx).length, 0);
  });

  test("fake host that ignores requested write yields verified:false with warnings and keeps snapshot", async () => {
    const { fx, backend, write } = setup();
    const before = backend.revision();
    backend.db.customWriteGlobal = async (args) => ({
      revision: args.revision, // stale/unchanged claimed revision
      global: backend.entries(backend.db.global), // old state, request ignored
    });
    const out = await callOk(write, {
      action: "write-global", scope: "global", confirm: true, expectedRevision: before,
      scripts: [{ id: "g1", name: "must-not-silently-pass", findRegex: "/NEW/g", replaceString: "NEW", placement: [2] }],
    });
    assert.equal(out.ok, true);
    assert.equal(out.verified, false);
    assert.ok(out.warnings.length > 0 && out.warnings.some((w) => /验证|不一致|ignored|mismatch/i.test(w)));
    assert.equal(out.changed, false);
    assert.ok(fx.resourceSnapshots.latest({ domain: "regex", target: "global", scope: "global" }), "unverified write keeps snapshot");
  });

  test("post-read failure after successful write returns verified:false and retains snapshot", async () => {
    const { fx, backend, write } = setup();
    backend.db.postReadError = new Error("post read token=POSTSECRET down");
    backend.db.failReadAfter = 1;
    const out = await callOk(write, {
      action: "write-global", scope: "global", confirm: true, expectedRevision: backend.revision(),
      scripts: [{ id: "g1", name: "yes", findRegex: "/y/g", replaceString: "y", placement: [2] }],
    });
    assert.equal(out.ok, true);
    assert.equal(out.verified, false);
    assert.ok(out.warnings.some((w) => /重读|验证/.test(w)), "must warn that post-write verification failed");
    assert.ok(!JSON.stringify(out).includes("POSTSECRET"));
    assert.ok(fx.resourceSnapshots.latest({ domain: "regex", target: "global", scope: "global" }));
  });

  test("import-global requires confirm, forwards revision, snapshots and verifies imported count", async () => {
    const { fx, backend, write } = setup();
    const rev = backend.revision();
    const base = { action: "import-global", scope: "global", expectedRevision: rev, text: JSON.stringify([{ id: "new1", name: "imp", findRegex: "/i/g", replaceString: "I", placement: [2] }]), fileName: "rules.json" };
    const noConfirm = await callErr(write, base);
    assert.equal(noConfirm.errorCode, "METHOD_NOT_ALLOWED");
    assert.equal(fx.calls.length, 0);
    const wrongScope = await callErr(write, { ...base, confirm: true, scope: "session", sessionId: "sid-1" });
    assert.equal(wrongScope.errorCode, "METHOD_NOT_ALLOWED");
    const badText = await callErr(write, { ...base, confirm: true, text: "" });
    assert.equal(badText.errorCode, "INVALID_ARGUMENT");
    assert.equal(fx.calls.length, 0);
    assert.equal(snapshotFiles(fx).length, 0);

    const out = await callOk(write, { ...base, confirm: true });
    for (const key of RESPONSE_KEYS) assert.ok(Object.hasOwn(out, key), "receipt missing " + key);
    assert.equal(out.verified, true);
    assert.equal(out.changed, true);
    assert.equal(out.revisionBefore, rev);
    assert.equal(out.revisionAfter, backend.revision());
    assert.equal(out.summaryBefore.globalCount, 1);
    assert.equal(out.summaryAfter.globalCount, 2);
    assert.equal(out.undoSupported, false);
    assert.equal(out.revisionTracked, true);
    const call = fx.calls.find((c) => c.method === "importRegexes");
    assert.equal(call.args.revision, rev);
    assert.equal(call.args.text, base.text);
    assert.equal(call.args.fileName, "rules.json");
    assert.equal(fx.resourceSnapshots.latest({ domain: "regex", target: "global", scope: "global" }).stamp, out.snapshot);
  });

  test("set-override validates session scope/revision, snapshots session, uses best-effort revision warning", async () => {
    const { fx, backend, write } = setup();
    const before = backend.readFor({ sessionId: "sid-1" });
    const rev = backend.revision();
    const base = {
      action: "set-override", scope: "session", sessionId: "sid-1",
      expectedRevision: rev, source: "preset", key: "p1", enabled: false,
    };
    for (const args of [
      { ...base, scope: "global", sessionId: undefined },
      { ...base, scope: "session", sessionId: undefined },
      { ...base, source: "other" },
      { ...base, key: "  " },
      { ...base, enabled: "false" },
    ]) {
      const e = await callErr(write, args);
      assert.ok(["METHOD_NOT_ALLOWED", "INVALID_ARGUMENT"].includes(e.errorCode), JSON.stringify(args) + " -> " + e.errorCode);
    }
    const missingEnabled = { ...base };
    delete missingEnabled.enabled;
    assert.equal((await callErr(write, missingEnabled)).errorCode, "INVALID_ARGUMENT");
    const missingRev = { ...base };
    delete missingRev.expectedRevision;
    assert.equal((await callErr(write, missingRev)).errorCode, "METHOD_NOT_ALLOWED");
    assert.equal(fx.calls.length, 0);
    assert.equal(snapshotFiles(fx).length, 0);

    const noSid = await callErr(write, { ...base, sessionId: " " });
    assert.equal(noSid.errorCode, "METHOD_NOT_ALLOWED");
    const stale = fakeRev("f");
    const conflict = await callErr(write, { ...base, expectedRevision: stale });
    assert.equal(conflict.errorCode, "REVISION_CONFLICT");
    assert.ok(fx.calls.every((c) => c.method === "getRegexManager"));
    assert.equal(snapshotFiles(fx).length, 0);

    fx.resetCalls();
    const out = await callOk(write, base);
    for (const key of RESPONSE_KEYS) assert.ok(Object.hasOwn(out, key), "receipt missing " + key);
    assert.equal(out.ok, true);
    assert.equal(out.scope, "session");
    assert.equal(out.sessionId, "sid-1");
    assert.equal(out.verified, true);
    assert.equal(out.changed, true);
    assert.equal(out.undoSupported, false);
    assert.equal(out.revisionTracked, false, "host override writes are not revision tracked");
    assert.ok(Array.isArray(out.warnings) && out.warnings.some((w) => /revision|乐观|best-effort|best effort/i.test(w)), "explicit best-effort warning");
    assert.equal(out.revisionBefore, rev);
    assert.equal(out.revisionAfter, backend.revision());
    assert.deepEqual(out.summaryBefore.overrides, { presetCount: 0, cardCount: 0 });
    assert.deepEqual(out.summaryAfter.overrides, { presetCount: 1, cardCount: 0 });
    const call = fx.calls.find((c) => c.method === "setRegexOverride");
    assert.deepEqual(call.args, { sessionId: "sid-1", source: "preset", key: "p1", enabled: false });
    assert.equal(call.args.revision, undefined, "host setRegexOverride has no revision field");
    assert.ok(!fx.calls.some((c) => c.method === "setRegexOverrides"));
    const latest = fx.resourceSnapshots.latest({ domain: "regex", target: "global", scope: "session:sid-1" });
    assert.ok(latest, "session snapshot selector");
    assert.equal(latest.stamp, out.snapshot);
    const got = fx.resourceSnapshots.get({ domain: "regex", target: "global", scope: "session:sid-1" }, out.snapshot);
    assert.deepEqual(got.payload.overrides, { preset: {}, card: {} });
    assert.deepEqual(before.overrides, { preset: {}, card: {} });
  });

  test("set-overrides requires confirm and validates bulk changes before RPC/snapshot", async () => {
    const { fx, backend, write } = setup();
    const rev = backend.revision();
    const base = {
      action: "set-overrides", scope: "session", sessionId: "sid-1", expectedRevision: rev,
      confirm: true,
      changes: [
        { source: "preset", key: "p1", enabled: true },
        { source: "card", key: "c1", enabled: null },
      ],
    };
    const noConfirm = await callErr(write, { ...base, confirm: undefined });
    assert.equal(noConfirm.errorCode, "METHOD_NOT_ALLOWED");
    const wrongScope = await callErr(write, { ...base, scope: "global", sessionId: undefined });
    assert.equal(wrongScope.errorCode, "METHOD_NOT_ALLOWED");
    for (const changes of [
      undefined,
      "nope",
      [],
      Array.from({ length: 201 }, (_, i) => ({ source: "preset", key: "k" + i, enabled: true })),
      [{ source: "unknown", key: "p1", enabled: true }],
      [{ source: "preset", key: "", enabled: true }],
      [{ source: "preset", key: "p1", enabled: "yes" }],
    ]) {
      const e = await callErr(write, { ...base, changes });
      assert.equal(e.errorCode, "INVALID_ARGUMENT", "bad changes " + JSON.stringify(changes)?.slice(0, 80));
    }
    const secret = await callErr(write, { ...base, changes: [{ source: "preset", key: "p1", enabled: true, token: "CHANGESECRET" }] });
    assert.equal(secret.errorCode, "METHOD_NOT_ALLOWED");
    assert.ok(!String(secret.message).includes("CHANGESECRET"));
    assert.equal(fx.calls.length, 0);
    assert.equal(snapshotFiles(fx).length, 0);

    const out = await callOk(write, base);
    assert.equal(out.ok, true);
    assert.equal(out.verified, true);
    assert.equal(out.changed, true);
    assert.equal(out.revisionTracked, false);
    assert.equal(out.undoSupported, false);
    assert.ok(out.warnings.some((w) => /revision|乐观|best-effort|best effort/i.test(w)));
    assert.deepEqual(out.summaryAfter.overrides, { presetCount: 1, cardCount: 0 });
    const call = fx.calls.find((c) => c.method === "setRegexOverrides");
    assert.ok(call);
    assert.deepEqual(call.args, { sessionId: "sid-1", changes: base.changes });
    assert.equal(call.args.revision, undefined);
    assert.equal(snapshotFiles(fx).length, 1);
  });

  test("override write failure removes snapshot; host mismatch yields verified:false and keeps snapshot", async () => {
    const { fx, backend, write } = setup();
    const rev = backend.revision();
    backend.db.overrideError = new HostError("覆盖写入失败 cookie=COOKIESECRET", { errorCode: "HOST_OVERRIDE_FAILED" });
    const e = await callErr(write, {
      action: "set-override", scope: "session", sessionId: "sid-1", expectedRevision: rev,
      source: "preset", key: "p1", enabled: true,
    });
    assert.equal(e.errorCode, "HOST_OVERRIDE_FAILED");
    assert.ok(!String(e.message).includes("COOKIESECRET"));
    assert.equal(snapshotFiles(fx).length, 0);
    assert.equal(fx.resourceSnapshots.latest({ domain: "regex", target: "global", scope: "session:sid-1" }), null);

    backend.db.overrideError = null;
    fx.resetCalls();
    backend.db.customOverride = async (args) => {
      // Host reports success but changed a different key / keeps overrides wrong.
      return { overrides: { preset: { other: true }, card: {} } };
    };
    const out = await callOk(write, {
      action: "set-override", scope: "session", sessionId: "sid-1", expectedRevision: rev,
      source: "preset", key: "p1", enabled: true,
    });
    assert.equal(out.ok, true);
    assert.equal(out.verified, false);
    assert.ok(out.warnings.length > 0);
    assert.ok(fx.resourceSnapshots.latest({ domain: "regex", target: "global", scope: "session:sid-1" }), "unverified write keeps snapshot");
  });

  test("domain export is present and bulk override write does not mutate caller args", async () => {
    assert.equal(regexDomain, "regex");
    const { backend, write } = setup();
    const changes = [
      { source: "preset", key: "p1", enabled: true },
      { source: "card", key: "c1", enabled: null },
    ];
    const args = {
      action: "set-overrides", scope: "session", sessionId: "sid-1", expectedRevision: backend.revision(),
      confirm: true, changes,
    };
    const snapshotArgs = structuredClone(args);
    const out = await callOk(write, args);
    assert.equal(out.ok, true);
    assert.equal(out.verified, true);
    assert.deepEqual(args, snapshotArgs, "caller args must not be mutated by handler");
    assert.equal(Object.hasOwn(args, "changesNormalized"), false);
  });

  test("write with invalid action rejected and registry exposes both tools while preserving baseline tools", async () => {
    const { fx, read, write } = setup();
    assert.equal((await callErr(read, { action: "nope", scope: "global" })).errorCode, "METHOD_NOT_ALLOWED");
    assert.equal((await callErr(write, { action: "nope", scope: "global", confirm: true })).errorCode, "METHOD_NOT_ALLOWED");
    assert.equal(fx.calls.length, 0);
    const mod = await import("../tools/registry.js");
    const registered = mod.toolGroups(fx.ctx).flatMap((g) => g.tools.map((t) => t.name));
    assert.ok(registered.includes("tavern_regex_read"));
    assert.ok(registered.includes("tavern_regex_write"));
    assert.ok(registered.length <= 60);
  });
});
