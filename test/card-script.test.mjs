import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { domain, tools } from "../tools/card-script.js";
import { createFixture, cleanupTempDirs, listFilesRecursive } from "./helpers/fixture.mjs";
import { HostError } from "../lib/host.js";

const CARD = "cards/luna.json";
const SESSION = "session-1";
const RESP_LIMIT = 30720;

after(() => cleanupTempDirs());

const shell = (raw, extra = {}) => ({
  raw,
  meta: { id: "meta-1", importedAt: 1, updatedAt: 2, revisionHistory: [], ...extra },
});

const makeDoc = (name = "Luna", description = "A quiet moonlit archivist.") => ({
  spec: "chara_card_v2",
  spec_version: "2.0",
  data: {
    name,
    description,
    personality: "",
    scenario: "",
    first_mes: "Hello.",
    mes_example: "",
    creator_notes: "",
    system_prompt: "",
    post_history_instructions: "",
    alternate_greetings: [],
    tags: [],
    creator: "tester",
    character_version: "1",
    extensions: { world: "Moon Archive" },
  },
});

const scriptsFixture = () => [
  { id: "s1", ref: "r1", name: "Script One", type: "script", enabled: true, muted: false, audio: false, buttonCount: 2, content: "HIDDEN_SCRIPT_SOURCE_ONE", secret: "SHOULD_NOT_APPEAR" },
  { id: "s2", ref: "r2", name: "Script Two", type: "script", enabled: false, muted: true, audio: true, buttonCount: 0, content: "HIDDEN_SCRIPT_SOURCE_TWO" },
  { id: "s3", ref: "r3", name: "Script Three", type: "script", enabled: true, muted: false, audio: false, buttonCount: 1, content: "HIDDEN_SCRIPT_SOURCE_THREE" },
];

function buildTools(ctx) {
  const list = tools(ctx);
  const read = list.find((t) => t.name === "tavern_card_script_read");
  const write = list.find((t) => t.name === "tavern_card_script_write");
  assert.ok(read && write, "expected both card script tools");
  return { read, write };
}

async function callOk(tool, args) {
  const res = await tool.handler(args);
  assert.ok(res && Array.isArray(res.content), "tool result envelope");
  const text = res.content[0].text;
  assert.ok(Buffer.byteLength(text, "utf8") <= RESP_LIMIT, "response must fit 30720 UTF-8 bytes");
  assert.equal(res.isError, undefined);
  return JSON.parse(text);
}

async function callErr(promise, code, pattern) {
  let thrown = null;
  try {
    const res = await promise;
    // Handlers throw; if a result comes back it must be an error envelope.
    if (res && res.isError) {
      thrown = new Error(JSON.parse(res.content[0].text).error);
      thrown.errorCode = JSON.parse(res.content[0].text).errorCode;
    }
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, "expected tool error " + code);
  assert.equal(thrown.errorCode, code, "errorCode: " + thrown.message);
  if (pattern) assert.match(thrown.message, pattern);
  return thrown;
}

function createCardFixture({ revision = 3, doc = makeDoc(), scripts = scriptsFixture(), overrides = {} } = {}) {
  const fx = createFixture({
    cards: { [CARD]: shell(doc) },
    revisions: revision === null ? {} : { [CARD]: revision },
  });
  const state = {
    doc: structuredClone(doc),
    scripts: scripts.map((s) => ({ ...s })),
    muted: new Map(scripts.map((s) => [s.id, s.muted === true])),
    getScriptCardCalls: 0,
    getCardScriptsCalls: 0,
    replaceCall: null,
    mutedCall: null,
    snapshotCountsAtWrite: null,
  };
  const opts = { ...overrides };
  const listedScripts = () => state.scripts.map((s) => ({
    ...s,
    muted: state.muted.get(s.id) === true,
    content: "HIDDEN_SCRIPT_SOURCE_" + s.id,
  }));

  fx.setRpc(async (method, rawArgs) => {
    const args = rawArgs ?? {};
    if (method === "getScriptCard") {
      state.getScriptCardCalls++;
      if (opts.postReadError && state.getScriptCardCalls > 1) throw new Error("post-read exploded password=hunter2");
      const card = opts.postReadDoc && state.getScriptCardCalls > 1 ? opts.postReadDoc : state.doc;
      return { path: opts.identityPath ?? CARD, card: structuredClone(card), worldName: "Moon Archive", world: { name: "Moon Archive", entries: [] } };
    }
    if (method === "getCardScripts") {
      state.getCardScriptsCalls++;
      if (opts.postScriptsError && state.getCardScriptsCalls > 1) throw new Error("post scripts list failed");
      return { cardName: "Luna", cardId: "luna-id", scripts: listedScripts() };
    }
    if (method === "getCardScriptSource") {
      const script = state.scripts.find((s) => s.ref === args.ref && s.id === args.id);
      if (!script) throw new Error("找不到该脚本，请重新打开卡片脚本页");
      return { content: script.content };
    }
    if (method === "replaceScriptCard") {
      state.replaceCall = structuredClone(args);
      state.snapshotCountsAtWrite = fx.snapshots.list(CARD).length;
      if (opts.failWrite) throw opts.failWrite;
      const hostDoc = opts.replaceTransform ? opts.replaceTransform(structuredClone(args.card)) : args.card;
      state.doc = structuredClone(hostDoc);
      fx.writeResource(CARD, JSON.stringify(shell(hostDoc)));
      fx.bumpRevision(CARD);
      return { card: structuredClone(opts.replaceResultDoc ?? hostDoc) };
    }
    if (method === "setCardScriptMuted") {
      state.mutedCall = structuredClone(args);
      state.snapshotCountsAtWrite = fx.snapshots.list(CARD).length;
      if (opts.failMutedWrite) throw opts.failMutedWrite;
      const script = state.scripts.find((s) => s.id === args.id);
      if (!script) throw new Error("Unknown card script ID");
      state.muted.set(args.id, args.muted);
      return { cardName: "Luna", cardId: "luna-id", scripts: listedScripts() };
    }
    throw new Error("unexpected host rpc: " + method);
  });
  return { fx, state };
}

describe("tavern_card_script module", () => {
  test("exports a non-empty domain and registers tools without reading ctx", () => {
    assert.equal(typeof domain, "string");
    assert.ok(domain.trim().length > 0);
    const list = tools({});
    assert.deepEqual(list.map((t) => t.name), ["tavern_card_script_read", "tavern_card_script_write"]);
    for (const tool of list) {
      assert.equal(typeof tool.description, "string");
      assert.ok(tool.description.length > 10);
      assert.equal(tool.inputSchema.type, "object");
      assert.equal(typeof tool.handler, "function");
      assert.ok(tool.inputSchema.properties.action.enum.length > 0);
    }
  });

  test("schemas keep scope to card only and expose all required actions", () => {
    const list = tools({});
    const read = list.find((t) => t.name === "tavern_card_script_read");
    const write = list.find((t) => t.name === "tavern_card_script_write");
    assert.deepEqual(read.inputSchema.properties.action.enum, ["list", "source"]);
    assert.deepEqual(write.inputSchema.properties.action.enum, ["replace", "set-muted"]);
    assert.deepEqual(read.inputSchema.properties.scope.enum, ["card"]);
    assert.deepEqual(write.inputSchema.properties.scope.enum, ["card"]);
    assert.ok(write.inputSchema.properties.expectedRevision);
    assert.ok(write.inputSchema.properties.confirm);
  });
});

describe("tavern_card_script_read validation", () => {
  test("rejects missing, global or session scope and invalid card paths before any host rpc", async () => {
    const { fx } = createCardFixture();
    const readTool = buildTools(fx.ctx).read;
    const writeTool = buildTools(fx.ctx).write;
    const baseWrite = { action: "replace", card: CARD, sessionId: SESSION, confirm: true, expectedRevision: 3, payload: makeDoc("New") };

    await callErr(readTool.handler({ action: "list", card: CARD, sessionId: SESSION }), "METHOD_NOT_ALLOWED");
    await callErr(readTool.handler({ action: "list", scope: "global", card: CARD, sessionId: SESSION }), "METHOD_NOT_ALLOWED");
    await callErr(readTool.handler({ action: "list", scope: "session", card: CARD, sessionId: SESSION }), "METHOD_NOT_ALLOWED");
    await callErr(writeTool.handler({ ...baseWrite, scope: "session" }), "METHOD_NOT_ALLOWED");
    for (const bad of ["cards/../evil.json", "cards/sub/a.json", "cards/a.txt", "cards\\a.json", "", "/cards/a.json"]) {
      await callErr(readTool.handler({ action: "list", scope: "card", card: bad, sessionId: SESSION }), "METHOD_NOT_ALLOWED");
      await callErr(writeTool.handler({ ...baseWrite, scope: "card", card: bad }), "METHOD_NOT_ALLOWED");
    }
    await callErr(readTool.handler({ action: "list", scope: "card", card: CARD }), "METHOD_NOT_ALLOWED");
    await callErr(readTool.handler({ action: "list", scope: "card", card: CARD, sessionId: "   " }), "METHOD_NOT_ALLOWED");
    await callErr(readTool.handler({ action: "get", scope: "card", card: CARD, sessionId: SESSION }), "METHOD_NOT_ALLOWED");
    await callErr(writeTool.handler({ ...baseWrite, action: "delete" }), "METHOD_NOT_ALLOWED");
    assert.equal(fx.hostCallCount(), 0);
    assert.deepEqual(listFilesRecursive(fx.stateDir + "/snapshots"), []);
  });
});

describe("tavern_card_script_read list", () => {
  test("lists script metadata with pagination and drops source/content fields", async () => {
    const { fx, state } = createCardFixture({ revision: 3 });
    const { read } = buildTools(fx.ctx);
    const page1 = await callOk(read, { action: "list", scope: "card", card: CARD, sessionId: SESSION, offset: 0, limit: 1 });
    assert.equal(page1.ok, true);
    assert.equal(page1.scope, "card");
    assert.equal(page1.action, "list");
    assert.equal(page1.card, CARD);
    assert.equal(page1.cardName, "Luna");
    assert.equal(page1.cardId, "luna-id");
    assert.equal(page1.total, 3);
    assert.equal(page1.offset, 0);
    assert.equal(page1.limit, 1);
    assert.equal(page1.truncated, true);
    assert.equal(page1.nextOffset, 1);
    assert.equal(page1.revision, 3);
    assert.equal(page1.revisionTracked, true);
    assert.equal(page1.scripts.length, 1);
    assert.deepEqual(Object.keys(page1.scripts[0]).sort(), ["audio", "buttonCount", "enabled", "id", "muted", "name", "ref", "type"]);
    assert.equal(page1.scripts[0].id, "s1");
    assert.equal(page1.scripts[0].muted, false);
    const raw1 = JSON.stringify(page1);
    assert.ok(!raw1.includes("HIDDEN_SCRIPT_SOURCE"));
    assert.ok(!raw1.includes("SHOULD_NOT_APPEAR"));

    const page2 = await callOk(read, { action: "list", scope: "card", card: CARD, sessionId: SESSION, offset: 1, limit: 1 });
    assert.equal(page2.scripts[0].id, "s2");
    assert.equal(page2.scripts[0].muted, true);
    assert.equal(page2.nextOffset, 2);

    const last = await callOk(read, { action: "list", scope: "card", card: CARD, sessionId: SESSION, offset: 2, limit: 10 });
    assert.equal(last.scripts.length, 1);
    assert.equal(last.scripts[0].id, "s3");
    assert.equal(last.truncated, false);
    assert.equal(last.nextOffset, undefined);
    assert.deepEqual(fx.calls.map((c) => c.method).filter((m) => m === "getScriptCard").length, 3);
    assert.equal(fx.calls.filter((c) => c.method === "getCardScripts").length, 3);
    assert.equal(state.replaceCall, null);

    const empty = await callOk(read, { action: "list", scope: "card", card: CARD, sessionId: SESSION, offset: 99, limit: 5 });
    assert.deepEqual(empty.scripts, []);
    assert.equal(empty.total, 3);
    assert.equal(empty.truncated, false);
  });

  test("rejects invalid offset/limit and identity mismatch without snapshot", async () => {
    const { fx } = createCardFixture();
    const { read } = buildTools(fx.ctx);
    await callErr(read.handler({ action: "list", scope: "card", card: CARD, sessionId: SESSION, offset: -1 }), "INVALID_ARGUMENT");
    await callErr(read.handler({ action: "list", scope: "card", card: CARD, sessionId: SESSION, limit: 0 }), "INVALID_ARGUMENT");
    await callErr(read.handler({ action: "list", scope: "card", card: CARD, sessionId: SESSION, limit: 1.5 }), "INVALID_ARGUMENT");
    assert.equal(fx.hostCallCount(), 0);

    const other = createCardFixture({ overrides: { identityPath: "cards/other.json" } });
    const otherRead = buildTools(other.fx.ctx).read;
    await callErr(otherRead.handler({ action: "list", scope: "card", card: CARD, sessionId: SESSION }), "METHOD_NOT_ALLOWED");
    assert.equal(other.fx.calls.filter((c) => c.method === "getCardScripts").length, 0);
  });

  test("shrinks large lists to stay within the 30720-byte response budget", async () => {
    const bigScripts = Array.from({ length: 260 }, (_, i) => ({
      id: "id-" + i,
      ref: "ref-" + i,
      name: "Script 名字-" + i + "-" + "x".repeat(400),
      type: "script",
      enabled: true,
      muted: false,
      audio: false,
      buttonCount: i,
      content: "x".repeat(500),
    }));
    const { fx } = createCardFixture({ scripts: bigScripts });
    const { read } = buildTools(fx.ctx);
    const out = await callOk(read, { action: "list", scope: "card", card: CARD, sessionId: SESSION, offset: 10, limit: 100 });
    assert.equal(out.total, 260);
    assert.equal(out.offset, 10);
    assert.ok(out.scripts.length >= 1 && out.scripts.length < 100);
    assert.equal(out.truncated, true);
    assert.equal(out.nextOffset, 10 + out.scripts.length);
    assert.ok(out.warnings.length >= 1);
    assert.equal(out.scripts[0].id, "id-10");
  });
});

describe("tavern_card_script_read source", () => {
  test("paginates long source strings without splitting surrogate pairs and reassembles the full script", async () => {
    const longSource = "开头-" + "a".repeat(3500) + "😀".repeat(800) + "-结尾-" + "b".repeat(40000);
    const scripts = [{ ...scriptsFixture()[0], content: longSource }];
    const { fx } = createCardFixture({ scripts });
    const { read } = buildTools(fx.ctx);
    const first = await callOk(read, { action: "source", scope: "card", card: CARD, sessionId: SESSION, ref: "r1", id: "s1", offset: 0, limit: 3500 });
    assert.equal(first.ok, true);
    assert.equal(first.action, "source");
    assert.equal(first.card, CARD);
    assert.equal(first.ref, "r1");
    assert.equal(first.id, "s1");
    assert.equal(first.offset, 0);
    assert.equal(first.totalChars, longSource.length);
    assert.equal(first.totalBytes, Buffer.byteLength(longSource, "utf8"));
    assert.equal(first.truncated, true);
    assert.ok(first.content.length > 0);
    assert.equal(first.content, longSource.slice(0, first.content.length));
    assert.equal(first.nextOffset, first.content.length);
    const lastUnit = first.content.charCodeAt(first.content.length - 1);
    assert.ok(!(lastUnit >= 0xd800 && lastUnit <= 0xdbff), "must not split a surrogate pair");

    let full = first.content;
    let cursor = first.nextOffset;
    let guard = 0;
    while (cursor !== undefined && guard < 50) {
      guard++;
      const next = await callOk(read, { action: "source", scope: "card", card: CARD, sessionId: SESSION, ref: "r1", id: "s1", offset: cursor, limit: 3500 });
      assert.equal(next.offset, cursor);
      assert.equal(next.content, longSource.slice(cursor, cursor + next.content.length));
      full += next.content;
      cursor = next.nextOffset;
    }
    assert.equal(full, longSource);

    const huge = await callOk(read, { action: "source", scope: "card", card: CARD, sessionId: SESSION, ref: "r1", id: "s1", offset: 0, limit: 1000000 });
    assert.equal(huge.offset, 0);
    assert.equal(huge.content, longSource.slice(0, huge.content.length));
    assert.equal(huge.truncated, true);
    assert.equal(huge.nextOffset, huge.content.length);

    const tail = await callOk(read, { action: "source", scope: "card", card: CARD, sessionId: SESSION, ref: "r1", id: "s1", offset: longSource.length, limit: 100 });
    assert.equal(tail.content, "");
    assert.equal(tail.truncated, false);
    assert.equal(tail.nextOffset, undefined);
  });

  test("validates ref, id and offset before calling the host", async () => {
    const { fx } = createCardFixture();
    const { read } = buildTools(fx.ctx);
    const base = { action: "source", scope: "card", card: CARD, sessionId: SESSION, ref: "r1", id: "s1" };
    await callErr(read.handler({ ...base, ref: "" }), "INVALID_ARGUMENT");
    await callErr(read.handler({ ...base, id: "   " }), "INVALID_ARGUMENT");
    await callErr(read.handler({ ...base, ref: 7 }), "INVALID_ARGUMENT");
    await callErr(read.handler({ ...base, offset: -3 }), "INVALID_ARGUMENT");
    await callErr(read.handler({ ...base, limit: 0 }), "INVALID_ARGUMENT");
    assert.equal(fx.hostCallCount(), 0);
    await callErr(read.handler({ ...base, id: "missing" }), "HOST_ERROR", /找不到该脚本/);
    assert.equal(fx.calls.filter((c) => c.method === "getCardScriptSource").length, 1);
  });
});

describe("tavern_card_script_write replace", () => {
  const baseReplace = (extra = {}) => ({
    action: "replace",
    scope: "card",
    card: CARD,
    sessionId: SESSION,
    expectedRevision: 3,
    confirm: true,
    payload: makeDoc("New Moon"),
    ...extra,
  });

  test("requires confirm:true and expectedRevision and rejects raw bypass fields before rpc/snapshot", async () => {
    const { fx } = createCardFixture();
    const { write } = buildTools(fx.ctx);
    await callErr(write.handler(baseReplace({ confirm: false })), "METHOD_NOT_ALLOWED", /pass confirm:true/);
    await callErr(write.handler(baseReplace({ confirm: "true" })), "METHOD_NOT_ALLOWED", /pass confirm:true/);
    const noRev = baseReplace();
    delete noRev.expectedRevision;
    await callErr(write.handler(noRev), "METHOD_NOT_ALLOWED", /expectedRevision/);
    await callErr(write.handler(baseReplace({ rawOperations: [{ op: "replace", path: "/raw/data/name", value: "Hack" }] })), "METHOD_NOT_ALLOWED");
    await callErr(write.handler(baseReplace({ patch: [{ op: "replace", path: "/name", value: "Hack" }] })), "METHOD_NOT_ALLOWED");
    await callErr(write.handler(baseReplace({ payload: "not-an-object" })), "INVALID_ARGUMENT");
    await callErr(write.handler(baseReplace({ payload: [] })), "INVALID_ARGUMENT");
    await callErr(write.handler(baseReplace({ payload: undefined })), "INVALID_ARGUMENT");
    await callErr(write.handler(baseReplace({ world: "world" })), "INVALID_ARGUMENT");
    await callErr(write.handler(baseReplace({ cover: 42 })), "INVALID_ARGUMENT");
    assert.equal(fx.hostCallCount(), 0);
    assert.deepEqual(listFilesRecursive(fx.stateDir + "/snapshots"), []);
    assert.ok(!fx.readResource(CARD).includes("New Moon"));
  });

  test("rejects stale or invalid revisions without touching host or snapshots", async () => {
    const { fx } = createCardFixture();
    const { write } = buildTools(fx.ctx);
    await callErr(write.handler(baseReplace({ expectedRevision: 2 })), "REVISION_CONFLICT", /expected/i);
    await callErr(write.handler(baseReplace({ expectedRevision: null })), "REVISION_CONFLICT");
    await callErr(write.handler(baseReplace({ expectedRevision: "3" })), "REVISION_CONFLICT");
    assert.equal(fx.hostCallCount(), 0);
    assert.deepEqual(listFilesRecursive(fx.stateDir + "/snapshots"), []);
  });

  test("snapshots before host replace, forwards payload/world/cover and verifies readback", async () => {
    const { fx, state } = createCardFixture({ revision: 3 });
    const { write } = buildTools(fx.ctx);
    const beforeText = fx.readResource(CARD);
    const beforeBytes = Buffer.byteLength(beforeText, "utf8");
    const payload = makeDoc("New Moon", "A rewritten long description.");
    const world = { name: "Moon Archive", entries: [{ id: 1, keys: ["moon"], content: "tides" }] };
    const out = await callOk(write, baseReplace({ payload, world, cover: "aGVsbG8=" }));
    assert.equal(out.ok, true);
    assert.equal(out.action, "replace");
    assert.equal(out.scope, "card");
    assert.equal(out.card, CARD);
    assert.equal(typeof out.snapshot, "string");
    assert.ok(out.snapshot.length > 0);
    assert.equal(out.revisionBefore, 3);
    assert.equal(out.revisionAfter, 4);
    assert.equal(out.revisionTracked, true);
    assert.equal(out.changed, true);
    assert.equal(out.verified, true);
    assert.equal(out.rawEqual, true);
    assert.equal(out.undoSupported, false);
    assert.equal(out.bytesBefore, beforeBytes);
    assert.equal(out.bytesAfter, Buffer.byteLength(fx.readResource(CARD), "utf8"));
    assert.equal(out.summaryBefore.name, "Luna");
    assert.equal(out.summaryAfter.name, "New Moon");
    assert.ok(Array.isArray(out.warnings));

    assert.equal(state.snapshotCountsAtWrite, 1, "snapshot must exist before replaceScriptCard is called");
    const replaceCall = fx.calls.find((c) => c.method === "replaceScriptCard");
    assert.ok(replaceCall);
    assert.equal(replaceCall.args.sessionId, SESSION);
    assert.equal(replaceCall.args.world.name, "Moon Archive");
    assert.equal(replaceCall.args.cover, "aGVsbG8=");
    assert.equal(replaceCall.args.expectedRevision, 3);
    assert.ok(isDeepStrictEqual(replaceCall.args.card, payload));
    const snap = fx.snapshots.get(CARD, out.snapshot);
    assert.equal(snap.text, beforeText);
    const methods = fx.calls.map((c) => c.method);
    assert.deepEqual(methods, ["getScriptCard", "replaceScriptCard", "getScriptCard"]);
  });

  test("removes snapshot on host replace failure and redacts secrets from the error", async () => {
    // Trigger failure with a controlled secret-bearing error.
    const other = createCardFixture({ overrides: { failWrite: new Error("disk full token=supersecret password=hunter2") } });
    const otherWrite = buildTools(other.fx.ctx).write;
    const err = await callErr(otherWrite.handler(baseReplace()), "HOST_ERROR");
    assert.ok(!err.message.includes("supersecret"));
    assert.ok(!err.message.includes("hunter2"));
    assert.equal(other.state.snapshotCountsAtWrite, 1);
    assert.deepEqual(listFilesRecursive(other.fx.stateDir + "/snapshots"), []);
    assert.equal(other.fx.snapshots.list(CARD).length, 0);
    assert.equal(other.fx.readResource(CARD).includes("New Moon"), false);
  });

  test("keeps snapshot and reports verified:false with warnings when post-write readback mismatches or fails", async () => {
    const mismatch = createCardFixture({ overrides: { postReadDoc: makeDoc("Something Else") } });
    const mismatchWrite = buildTools(mismatch.fx.ctx).write;
    const bad = await callOk(mismatchWrite, baseReplace({ payload: makeDoc("Expected") }));
    assert.equal(bad.ok, true);
    assert.equal(bad.verified, false);
    assert.equal(bad.rawEqual, false);
    assert.ok(bad.warnings.some((w) => w.includes("写后")));
    assert.equal(mismatch.fx.snapshots.list(CARD).length, 1);
    assert.ok(mismatch.fx.snapshots.get(CARD, bad.snapshot));

    const broken = createCardFixture({ overrides: { postReadError: true } });
    const brokenWrite = buildTools(broken.fx.ctx).write;
    const out = await callOk(brokenWrite, baseReplace({ payload: makeDoc("Expected") }));
    assert.equal(out.ok, true);
    assert.equal(out.verified, false);
    assert.equal(out.rawEqual, null);
    assert.ok(out.warnings.some((w) => w.includes("写后")));
    assert.ok(!JSON.stringify(out).includes("hunter2"));
    assert.equal(broken.fx.snapshots.list(CARD).length, 1);
  });

  test("untracked card accepts expectedRevision:null, sends host revision 0 and reads the new revision", async () => {
    const { fx } = createCardFixture({ revision: null });
    const { write } = buildTools(fx.ctx);
    await callErr(write.handler(baseReplace({ expectedRevision: 1 })), "REVISION_CONFLICT");
    assert.equal(fx.hostCallCount(), 0);
    const out = await callOk(write, baseReplace({ expectedRevision: null, payload: makeDoc("Fresh") }));
    const replaceCall = fx.calls.find((c) => c.method === "replaceScriptCard");
    assert.equal(replaceCall.args.expectedRevision, 0);
    assert.equal(out.revisionBefore, null);
    assert.equal(out.revisionAfter, 1);
    assert.equal(out.revisionTracked, true);
    assert.equal(out.verified, true);
    assert.equal(out.changed, true);
  });

  test("rejects a session whose card path does not match the requested card", async () => {
    const { fx } = createCardFixture({ overrides: { identityPath: "cards/other.json" } });
    const { write } = buildTools(fx.ctx);
    await callErr(write.handler(baseReplace()), "METHOD_NOT_ALLOWED", /card/i);
    assert.deepEqual(fx.calls.map((c) => c.method), ["getScriptCard"]);
    assert.deepEqual(listFilesRecursive(fx.stateDir + "/snapshots"), []);
  });
});

describe("tavern_card_script_write set-muted", () => {
  const baseMuted = (extra = {}) => ({
    action: "set-muted",
    scope: "card",
    card: CARD,
    sessionId: SESSION,
    expectedRevision: 3,
    id: "s2",
    muted: true,
    ...extra,
  });

  test("mutes a script with snapshot, host call and post-write verification without changing card text", async () => {
    const { fx } = createCardFixture({ revision: 3 });
    const { write } = buildTools(fx.ctx);
    const beforeText = fx.readResource(CARD);
    const out = await callOk(write, baseMuted({ muted: true }));
    assert.equal(out.ok, true);
    assert.equal(out.action, "set-muted");
    assert.equal(out.scope, "card");
    assert.equal(out.card, CARD);
    assert.equal(out.id, "s2");
    assert.equal(out.muted, true);
    assert.equal(out.mutedBefore, true);
    assert.equal(out.mutedAfter, true);
    assert.equal(out.changed, false);
    assert.equal(out.verified, true);
    assert.equal(out.rawEqual, true);
    assert.equal(out.revisionBefore, 3);
    assert.equal(out.revisionAfter, 3);
    assert.equal(out.revisionTracked, true);
    assert.equal(out.undoSupported, false);
    assert.equal(typeof out.snapshot, "string");
    assert.equal(out.bytesBefore, Buffer.byteLength(beforeText, "utf8"));
    assert.equal(out.bytesAfter, out.bytesBefore);
    assert.equal(fx.readResource(CARD), beforeText);
    assert.ok(fx.snapshots.get(CARD, out.snapshot));
    const call = fx.calls.find((c) => c.method === "setCardScriptMuted");
    assert.equal(call.args.sessionId, SESSION);
    assert.equal(call.args.id, "s2");
    assert.equal(call.args.muted, true);
    assert.equal(call.args.expectedRevision, 3);
    assert.deepEqual(fx.calls.map((c) => c.method), ["getScriptCard", "getCardScripts", "setCardScriptMuted", "getCardScripts"]);

    const enabling = createCardFixture({ revision: 3 });
    const enableTool = buildTools(enabling.fx.ctx).write;
    const out2 = await callOk(enableTool, baseMuted({ id: "s1", muted: true }));
    assert.equal(out2.mutedBefore, false);
    assert.equal(out2.mutedAfter, true);
    assert.equal(out2.changed, true);
    assert.equal(out2.verified, true);
  });

  test("validates revision, id and muted before host calls or snapshots", async () => {
    const { fx } = createCardFixture();
    const { write } = buildTools(fx.ctx);
    const noRev = baseMuted();
    delete noRev.expectedRevision;
    await callErr(write.handler(noRev), "METHOD_NOT_ALLOWED");
    await callErr(write.handler(baseMuted({ expectedRevision: 2 })), "REVISION_CONFLICT");
    await callErr(write.handler(baseMuted({ id: "" })), "INVALID_ARGUMENT");
    await callErr(write.handler(baseMuted({ id: "x".repeat(65) })), "INVALID_ARGUMENT");
    await callErr(write.handler(baseMuted({ muted: "yes" })), "INVALID_ARGUMENT");
    await callErr(write.handler(baseMuted({ rawOperations: [] })), "METHOD_NOT_ALLOWED");
    assert.equal(fx.hostCallCount(), 0);
    assert.deepEqual(listFilesRecursive(fx.stateDir + "/snapshots"), []);
  });

  test("unknown script id fails before snapshot and host write; write failure removes snapshot", async () => {
    const { fx } = createCardFixture();
    const { write } = buildTools(fx.ctx);
    await callErr(write.handler(baseMuted({ id: "nope" })), "INVALID_ARGUMENT", /script|脚本/i);
    assert.equal(fx.calls.filter((c) => c.method === "setCardScriptMuted").length, 0);
    assert.deepEqual(listFilesRecursive(fx.stateDir + "/snapshots"), []);

    const failing = createCardFixture({ overrides: { failMutedWrite: new Error("muted write failed token=abc123") } });
    const failWrite = buildTools(failing.fx.ctx).write;
    const err = await callErr(failWrite.handler(baseMuted()), "HOST_ERROR");
    assert.ok(!err.message.includes("abc123"));
    assert.equal(failing.state.snapshotCountsAtWrite, 1);
    assert.equal(failing.fx.snapshots.list(CARD).length, 0);
  });

  test("post-write mute verification failures keep the snapshot and report warnings", async () => {
    const { fx } = createCardFixture({ overrides: { postScriptsError: true } });
    const { write } = buildTools(fx.ctx);
    const out = await callOk(write, baseMuted({ id: "s1", muted: true }));
    assert.equal(out.ok, true);
    assert.equal(out.verified, false);
    assert.ok(out.warnings.some((w) => w.includes("写后")));
    assert.equal(fx.snapshots.list(CARD).length, 1);
  });
});


describe("tavern_card_script_write replace semantic host normalization", () => {
  test("accepts host-normalized managed fields as verified with honest warning (T8-I1)", async () => {
    const payload = makeDoc("Normalized Moon");
    payload.data.character_book = { entries: [{ keys: ["old"], content: "legacy" }] };
    const hostDoc = structuredClone(payload);
    hostDoc.data.character_book = {
      name: "Moon Archive",
      entries: [{ keys: ["old"], content: "reconstructed", enabled: true, insertion_order: 100 }],
    };
    hostDoc.data.extensions = { ...(hostDoc.data.extensions ?? {}), dsh_tavern: { preserved: true } };
    const { fx } = createCardFixture({
      overrides: {
        replaceTransform: (card) => {
          card.data.character_book = structuredClone(hostDoc.data.character_book);
          card.data.extensions = structuredClone(hostDoc.data.extensions);
          return card;
        },
      },
    });
    const { write } = buildTools(fx.ctx);
    const out = await callOk(write, {
      action: "replace", scope: "card", card: CARD, sessionId: SESSION,
      expectedRevision: 3, confirm: true, payload,
    });
    assert.equal(out.ok, true);
    assert.equal(out.verified, true);
    assert.equal(out.rawEqual, false);
    assert.equal(out.semanticEqual, true);
    assert.ok(out.warnings.some((w) => /规范化|托管字段/.test(w)), "warning should explain host-managed normalization");
    assert.ok(!out.warnings.some((w) => /写后重读验证失败/.test(w)), "must not report verification failure");
  });

  test("still reports verification failure when a core field differs (T8-I1)", async () => {
    const { fx } = createCardFixture({
      overrides: {
        replaceTransform: (card) => {
          card.data.name = "Host Changed Core Name";
          return card;
        },
      },
    });
    const { write } = buildTools(fx.ctx);
    const out = await callOk(write, {
      action: "replace", scope: "card", card: CARD, sessionId: SESSION,
      expectedRevision: 3, confirm: true, payload: makeDoc("Expected Name"),
    });
    assert.equal(out.verified, false);
    assert.equal(out.rawEqual, false);
    assert.equal(out.semanticEqual, false);
    assert.ok(out.warnings.some((w) => /写后重读验证失败/.test(w)));
  });
});
