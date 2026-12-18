import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createCardFile } from "../lib/cardfile.js";
import { createSnapshots } from "../lib/snapshots.js";
import { tools as cardTools } from "../tools/cards.js";
import { BASELINE_TOOL_NAMES } from "./helpers/fixture.mjs";

const tempRoots = [];
after(() => { for (const d of tempRoots) rmSync(d, { recursive: true, force: true }); });
function tempDir(prefix = "dsh-tavern-mcp-improve-") {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(d);
  return d;
}

const CARD = "cards/v2.json";
const trackedShell = () => ({
  kind: "dsh-tavern-character-workspace",
  version: 1,
  raw: {
    spec: "chara_card_v2",
    spec_version: "2.0",
    data: {
      name: "Hero",
      description: "hello world",
      first_mes: "hi",
      creator_notes: "note",
      alternate_greetings: ["alt"],
      character_book: {
        name: "Book",
        entries: [
          { id: 1, keys: ["hero"], content: "first" },
          { id: 2, keys: ["world"], content: "second" },
        ],
      },
      extensions: {
        regex_scripts: [{ id: "r1", scriptName: "trim", findRegex: "/a/g", replaceString: "b" }],
        tavern_helper: {
          scripts: [{ id: "s1", type: "script", name: "s1", content: "console.log(1)" }],
          variables: { x: 1 },
        },
      },
    },
  },
  meta: { id: "card-1", importedAt: 1000, revisionHistory: [{ ts: 900, summary: "old" }], updatedAt: 950 },
});

function listCardTools(ctx) {
  return cardTools(ctx);
}
const byName = (tools, name) => tools.find((t) => t.name === name);
async function callOk(tool, args) {
  const res = await tool.handler(args);
  assert.equal(!!res.isError, false, JSON.stringify(res));
  return JSON.parse(res.content[0].text);
}
async function callErr(tool, args) {
  try {
    const res = await tool.handler(args);
    if (res.isError) return JSON.parse(res.content[0].text);
    assert.fail("expected tool to reject, got " + JSON.stringify(res));
  } catch (e) {
    return e;
  }
}

function setup(options = {}) {
  const root = tempDir();
  const dataDir = join(root, "profile-data", "tavern");
  const resources = join(dataDir, "data", "resources");
  mkdirSync(join(resources, "cards"), { recursive: true });
  const shells = options.shells ?? { [CARD]: trackedShell() };
  for (const [rel, shell] of Object.entries(shells)) writeFileSync(join(resources, rel), JSON.stringify(shell));
  const revisions = options.revisions ?? { [CARD]: 7 };
  writeFileSync(join(resources, "..", "card-projection-revisions.json"), JSON.stringify({ version: 1, cards: revisions }));
  const stateDir = join(root, "state");
  const cardFile = createCardFile(dataDir);
  const snapshots = createSnapshots(stateDir, { keep: options.keep ?? 10 });
  const calls = [];
  let rpcImpl;
  const readShell = (p) => JSON.parse(readFileSync(join(resources, p), "utf8"));
  const writeShell = (p, shell) => writeFileSync(join(resources, p), JSON.stringify(shell));
  const bumpRevision = (p) => {
    const file = join(resources, "..", "card-projection-revisions.json");
    const doc = JSON.parse(readFileSync(file, "utf8"));
    if (typeof doc.cards?.[p] === "number") {
      doc.cards[p] += 1;
      writeFileSync(file, JSON.stringify(doc));
      return doc.cards[p];
    }
    doc.cards = { ...(doc.cards || {}), [p]: 1 };
    writeFileSync(file, JSON.stringify(doc));
    return doc.cards[p];
  };
  const defaultRpc = async (method, args = {}) => {
    if (method === "updateCard") {
      if (args.expectedRevision !== undefined) {
        const doc = JSON.parse(readFileSync(join(resources, "..", "card-projection-revisions.json"), "utf8"));
        const current = Number(doc.cards?.[args.path]) || 0;
        if (args.expectedRevision !== current) {
          const err = new Error("revision mismatch");
          err.errorCode = "REVISION_CONFLICT";
          throw err;
        }
      }
      const shell = readShell(args.path);
      const rootObj = cardFile.contentRoot(shell).root;
      if (args.patch && typeof args.patch === "object") Object.assign(rootObj, args.patch);
      writeShell(args.path, shell);
      const revision = bumpRevision(args.path) ?? cardFile.revision(args.path);
      return { ok: true, changed: true, revision };
    }
    if (method === "importCard") {
      const payload = args.payload;
      const raw = payload.kind === "text" ? JSON.parse(payload.text) : payload.raw ?? payload;
      const old = args.replacePath ? readShell(args.replacePath) : {};
      const shell = {
        kind: "dsh-tavern-character-workspace", version: 1, raw,
        meta: { id: old.meta?.id ?? "card-1", importedAt: 2000, revisionHistory: [], updatedAt: 2000 },
      };
      writeShell(args.replacePath, shell);
      bumpRevision(args.replacePath);
      return { ok: true, card: { path: args.replacePath } };
    }
    if (method === "listCards") {
      return { ok: true, cards: [{ path: CARD, name: "Hero" }] };
    }
    return { ok: true };
  };
  rpcImpl = defaultRpc;
  const host = {
    async rpc(method, args) { calls.push({ method, args: args === undefined ? undefined : structuredClone(args) }); return rpcImpl(method, args); },
    async get() { return { ok: true }; },
  };
  const ctx = { host, dataDir, home: root, cardFile, snapshots, stateDir };
  return {
    root, dataDir, resources, stateDir, cardFile, snapshots, ctx, calls,
    setRpc(fn) { rpcImpl = fn; },
    expires: (p) => existsSync(join(resources, p)),
    readShell: (p = CARD) => readShell(p),
  };
}

describe("revision contract for tracked and untracked cards", () => {
  test("untracked cards expose revision:null/revisionTracked:false and accept only expectedRevision:null", async () => {
    const s = setup({ revisions: {} });
    const tools = listCardTools(s.ctx);
    const outline = await callOk(byName(tools, "tavern_card_outline"), { card: CARD });
    assert.equal(outline.revision, null);
    assert.equal(outline.revisionTracked, false);
    const read = await callOk(byName(tools, "tavern_read_card"), { card: CARD });
    assert.equal(read.revision, null);
    assert.equal(read.revisionTracked, false);
    const search = await callOk(byName(tools, "tavern_search_card"), { card: CARD, query: "hello" });
    assert.equal(search.revision, null);
    assert.equal(search.revisionTracked, false);
    const list = await callOk(byName(tools, "tavern_list_cards"), {});
    assert.equal(list.cards[0].revision, null);
    assert.equal(list.cards[0].revisionTracked, false);

    const update = byName(tools, "tavern_update_card");
    const replace = byName(tools, "tavern_replace_card");
    const callsBefore = s.calls.length;
    for (const [tool, args] of [
      [update, { card: CARD, expectedRevision: 0, patch: { description: "changed desc" } }],
      [replace, { card: CARD, confirm: true, expectedRevision: 0, payload: trackedShell().raw }],
    ]) {
      const err = await callErr(tool, args);
      assert.equal(err.errorCode, "REVISION_CONFLICT");
      assert.equal(s.calls.length, callsBefore);
      assert.equal(s.snapshots.list(CARD).length, 0);
    }
    const ok = await callOk(update, { card: CARD, expectedRevision: null, patch: { description: "changed description longer" } });
    assert.equal(ok.ok, true);
    assert.equal(ok.revisionTracked, true);
    assert.equal(ok.revision, 1);
    assert.ok(Array.isArray(ok.warnings) && ok.warnings.length > 0);
    assert.equal(s.calls.length, callsBefore + 1);
    assert.equal(s.calls[callsBefore].method, "updateCard");
    assert.equal(s.calls[callsBefore].args.expectedRevision, 0);
    assert.equal(s.snapshots.list(CARD).length, 1);
  });

  test("tracked cards reject expectedRevision:null or mismatches locally with zero host calls and zero snapshots", async () => {
    const s = setup();
    const tools = listCardTools(s.ctx);
    const outline = await callOk(byName(tools, "tavern_card_outline"), { card: CARD });
    assert.equal(outline.revision, 7);
    assert.equal(outline.revisionTracked, true);
    for (const toolName of ["tavern_update_card", "tavern_replace_card"]) {
      const tool = byName(tools, toolName);
      const base = toolName === "tavern_update_card"
        ? { card: CARD, patch: { description: "new text here" } }
        : { card: CARD, confirm: true, payload: trackedShell().raw };
      for (const expectedRevision of [null, 6, "7"]) {
        const err = await callErr(tool, { ...base, expectedRevision });
        assert.equal(err.errorCode, "REVISION_CONFLICT");
        assert.equal(s.calls.length, 0);
        assert.equal(s.snapshots.list(CARD).length, 0);
      }
      const prop = tool.inputSchema.properties.expectedRevision;
      assert.ok(Array.isArray(prop.type) && prop.type.includes("integer") && prop.type.includes("null"), "schema allows integer|null");
      assert.ok(tool.inputSchema.required.includes("expectedRevision"));
    }
    const undo = byName(tools, "tavern_undo_card");
    const undoProp = undo.inputSchema.properties.expectedRevision;
    assert.ok(Array.isArray(undoProp.type) && undoProp.type.includes("integer") && undoProp.type.includes("null"));
  });
});

describe("write receipts, meta reset reporting and read-only validation", () => {
  test("update and replace receipts report sizes, summaries, rawEqual, validation and meta change", async () => {
    const s = setup();
    const tools = listCardTools(s.ctx);
    const bytesBefore = Buffer.byteLength(readFileSync(join(s.resources, CARD)), "utf8");
    const upd = await callOk(byName(tools, "tavern_update_card"), {
      card: CARD, expectedRevision: 7, patch: { description: "hello world, updated" },
    });
    assert.equal(upd.ok, true);
    assert.equal(upd.revision, 8);
    assert.equal(upd.revisionTracked, true);
    assert.equal(upd.rawEqual, true);
    assert.equal(upd.bytesBefore, bytesBefore);
    assert.ok(upd.bytesAfter > 0);
    assert.equal(upd.metaReset, false);
    assert.equal(upd.summaryBefore.name, "Hero");
    assert.equal(upd.summaryAfter.name, "Hero");
    assert.equal(upd.summaryBefore.worldBookEntries, 2);
    assert.equal(upd.summaryAfter.worldBookEntries, 2);
    assert.equal(upd.summaryAfter.extensionKeys.length, 2);
    assert.equal(upd.validation.valid, true);
    assert.equal(upd.validation.errorCount, 0);
    assert.deepEqual(upd.metaBefore, upd.metaAfter);

    const newRaw = structuredClone(trackedShell().raw);
    newRaw.data.description = "replacement description";
    newRaw.data.character_book.entries = [{ id: 1, keys: ["hero"], content: "first updated" }];
    const rep = await callOk(byName(tools, "tavern_replace_card"), {
      card: CARD, confirm: true, expectedRevision: 8, payload: newRaw,
    });
    assert.equal(rep.ok, true);
    assert.equal(rep.revision, 9);
    assert.equal(rep.rawEqual, true);
    assert.ok(rep.bytesAfter > 0);
    assert.equal(rep.metaReset, true);
    assert.equal(rep.metaBefore.id, "card-1");
    assert.equal(rep.metaAfter.id, "card-1");
    assert.equal(rep.metaAfter.importedAt, 2000);
    assert.equal(rep.metaAfter.revisionHistory, 0);
    assert.equal(rep.summaryAfter.worldBookEntries, 1);
    assert.equal(rep.summaryBefore.worldBookEntries, 2);
    assert.equal(rep.validation.valid, true);
    assert.ok(Array.isArray(rep.warnings) && rep.warnings.some((w) => /meta/i.test(w)));
  });

  test("undo receipt reports metaReset, rawEqual and validation", async () => {
    const s = setup();
    const tools = listCardTools(s.ctx);
    await callOk(byName(tools, "tavern_update_card"), { card: CARD, expectedRevision: 7, patch: { description: "changed longer text" } });
    const undo = await callOk(byName(tools, "tavern_undo_card"), { card: CARD, confirm: true, expectedRevision: 8 });
    assert.equal(undo.ok, true);
    assert.equal(undo.restoredFrom.length > 0, true);
    assert.equal(undo.rawEqual, true);
    assert.equal(undo.metaReset, true);
    assert.equal(undo.summaryAfter.descriptionChars, "hello world".length);
    assert.equal(undo.validation.valid, true);
    assert.ok(Array.isArray(undo.warnings) && undo.warnings.some((w) => /meta/i.test(w)));
  });

  test("tavern_validate_card passes valid fixture, reports broken structures, and is read-only", async () => {
    const s = setup();
    const tools = listCardTools(s.ctx);
    const validate = byName(tools, "tavern_validate_card");
    assert.ok(validate, "tavern_validate_card exists");
    const good = await callOk(validate, { card: CARD });
    assert.equal(good.ok, true);
    assert.equal(good.valid, true);
    assert.equal(good.errorCount, 0);
    assert.equal(good.card, CARD);
    assert.ok(Array.isArray(good.issues));
    assert.equal(good.summary.worldBookEntries, 2);
    assert.equal(good.summary.name, "Hero");
    assert.equal(s.calls.length, 0);
    assert.equal(s.snapshots.list(CARD).length, 0);

    const bad = trackedShell();
    bad.raw.data.character_book.entries = [
      { id: "dup", keys: [], content: "ok" },
      { id: "dup", keys: ["k"], content: "" },
      { keys: "not-array", content: 42 },
    ];
    bad.raw.data.extensions.regex_scripts = [{ id: "", scriptName: "x" }];
    bad.raw.character_book = { entries: [{ id: 9, keys: ["legacy"], content: "misplaced" }] };
    const s2 = setup({ shells: { [CARD]: bad } });
    const v = await callOk(byName(listCardTools(s2.ctx), "tavern_validate_card"), { card: CARD });
    assert.equal(v.ok, true);
    assert.equal(v.valid, false);
    assert.ok(v.errorCount > 0);
    const codes = v.issues.map((i) => i.code);
    assert.ok(codes.includes("DUPLICATE_ENTRY_ID"), "duplicate entry id: " + codes);
    assert.ok(codes.includes("ENTRY_KEYS_INVALID"), "empty keys: " + codes);
    assert.ok(codes.includes("ENTRY_CONTENT_EMPTY"), "empty content: " + codes);
    assert.ok(codes.includes("REGEX_SCRIPT_INVALID"), "regex script shape: " + codes);
    assert.ok(codes.includes("MISPLACED_TOP_LEVEL_BOOK"), "misplaced book: " + codes);

    const missingData = { kind: "dsh-tavern-character-workspace", version: 1, raw: { spec: "chara_card_v3", name: "NoData" }, meta: {} };
    const s3 = setup({ shells: { [CARD]: missingData }, revisions: {} });
    const v3 = await callOk(byName(listCardTools(s3.ctx), "tavern_validate_card"), { card: CARD });
    assert.equal(v3.valid, false);
    assert.ok(v3.issues.some((i) => i.code === "MISSING_V2_DATA" || i.code === "MISSING_V3_DATA"));
    const s4 = setup({ shells: { [CARD]: JSON.parse(JSON.stringify(trackedShell()).replace('"data":{"name"', '"data":{"__proto__":{"polluted":true},"name"')) } });
    const v4 = await callOk(byName(listCardTools(s4.ctx), "tavern_validate_card"), { card: CARD });
    assert.equal(v4.valid, false);
    assert.ok(v4.issues.some((i) => i.code === "DANGEROUS_KEY"));
    assert.equal({}.polluted, undefined);
  });
});

describe("read-only export and diffs", () => {
  test("tavern_export_card writes raw and shell copies under stateDir/exports with bytes and sha256", async () => {
    const s = setup();
    const tools = listCardTools(s.ctx);
    const exp = byName(tools, "tavern_export_card");
    assert.ok(exp, "tavern_export_card exists");
    const raw = await callOk(exp, { card: CARD });
    assert.equal(raw.ok, true);
    assert.equal(raw.format, "raw");
    assert.equal(raw.card, CARD);
    assert.ok(raw.path.startsWith(join(s.stateDir, "exports")));
    assert.ok(raw.path.endsWith(".raw.json"));
    const rawBytes = readFileSync(raw.path);
    assert.equal(raw.bytes, rawBytes.length);
    assert.equal(raw.sha256, createHash("sha256").update(rawBytes).digest("hex"));
    assert.deepEqual(JSON.parse(rawBytes.toString("utf8")), trackedShell().raw);
    assert.equal(raw.revision, 7);
    assert.equal(raw.revisionTracked, true);

    const sh = await callOk(exp, { card: CARD, format: "shell" });
    assert.equal(sh.format, "shell");
    assert.ok(sh.path.startsWith(join(s.stateDir, "exports")) && sh.path.endsWith(".shell.json"));
    const shellFile = JSON.parse(readFileSync(sh.path, "utf8"));
    assert.equal(shellFile.kind, "dsh-tavern-character-workspace");
    assert.equal(shellFile.meta.id, "card-1");
    assert.equal(s.calls.length, 0);
    const bad = await callErr(exp, { card: CARD, format: "exe" });
    assert.equal(bad.errorCode, "METHOD_NOT_ALLOWED");
  });

  test("tavern_diff_card_payload summarizes fields, worldbook, extensions, regex scripts and tavern_helper", async () => {
    const s = setup();
    const tools = listCardTools(s.ctx);
    const diffTool = byName(tools, "tavern_diff_card_payload");
    assert.ok(diffTool, "tavern_diff_card_payload exists");
    const next = structuredClone(trackedShell().raw);
    next.data.description = "hello brave new world";
    next.data.alternate_greetings.push("alt2");
    next.data.character_book.entries[0].content = "first updated content";
    next.data.character_book.entries.splice(1, 1);
    next.data.character_book.entries.push({ id: 3, keys: ["new"], content: "third" });
    next.data.extensions.regex_scripts[0].replaceString = "B";
    next.data.extensions.regex_scripts.push({ id: "r2", scriptName: "extra", findRegex: "/x/g", replaceString: "y" });
    next.data.extensions.tavern_helper.scripts[0].content = "console.log(2)";
    next.data.extensions.tavern_helper.scripts.push({ id: "s2", type: "script", name: "s2", content: "new" });
    next.data.extensions.tavern_helper.variables = { x: 2 };
    next.data.extensions.added_ext = { a: 1 };

    const r = await callOk(diffTool, { card: CARD, payload: next });
    assert.equal(r.ok, true);
    assert.equal(r.same, false);
    assert.ok(r.fields.changed.includes("description"));
    assert.ok(r.fields.changed.includes("alternate_greetings"));
    assert.equal(r.worldBook.addedCount, 1);
    assert.equal(r.worldBook.removedCount, 1);
    assert.equal(r.worldBook.modifiedCount, 1);
    assert.equal(r.worldBook.added[0].id, 3);
    assert.equal(r.worldBook.removed[0].id, 2);
    assert.equal(r.worldBook.modified[0].id, 1);
    assert.ok(r.worldBook.modified[0].fields.includes("content"));
    assert.deepEqual(r.extensions.added, ["added_ext"]);
    assert.ok(r.extensions.changed.includes("regex_scripts"));
    assert.ok(r.extensions.changed.includes("tavern_helper"));
    assert.equal(r.regexScripts.addedCount, 1);
    assert.equal(r.regexScripts.modifiedCount, 1);
    assert.equal(r.regexScripts.added[0].id, "r2");
    assert.ok(r.tavernHelper.changed);
    assert.equal(r.tavernHelper.scripts.addedCount, 1);
    assert.equal(r.tavernHelper.scripts.modifiedCount, 1);
    assert.equal(r.tavernHelper.variablesChanged, true);
    assert.equal(s.calls.length, 0);
    const same = await callOk(diffTool, { card: CARD, payload: trackedShell().raw });
    assert.equal(same.same, true);
    assert.equal(same.worldBook.addedCount, 0);
    assert.equal(same.fields.changed.length, 0);
    const textPayload = await callOk(diffTool, { card: CARD, payload: { kind: "text", name: "x.json", text: JSON.stringify(next) } });
    assert.equal(textPayload.same, false);
    const png = await callErr(diffTool, { card: CARD, payload: { kind: "png", data: "abc" } });
    assert.equal(png.errorCode, "METHOD_NOT_ALLOWED");
  });

  test("tavern_diff_card compares current card against latest or stamped snapshot", async () => {
    const s = setup();
    const tools = listCardTools(s.ctx);
    const diffTool = byName(tools, "tavern_diff_card");
    assert.ok(diffTool, "tavern_diff_card exists");
    const none = await callOk(diffTool, { card: CARD });
    assert.equal(none.ok, false);
    assert.match(none.error, /snapshot/);
    const stamp = s.snapshots.save(CARD, JSON.stringify(trackedShell()));
    const modified = s.readShell(CARD);
    modified.raw.data.description = "changed after snapshot";
    modified.raw.data.character_book.entries.push({ id: 4, keys: ["four"], content: "fourth" });
    writeFileSync(join(s.resources, CARD), JSON.stringify(modified));
    const r = await callOk(diffTool, { card: CARD });
    assert.equal(r.ok, true);
    assert.equal(r.snapshotStamp, stamp);
    assert.equal(r.same, false);
    assert.ok(r.fields.changed.includes("description"));
    assert.equal(r.worldBook.addedCount, 1);
    assert.equal(r.worldBook.added[0].id, 4);
    const missing = await callOk(diffTool, { card: CARD, stamp: "2020-01-01T00-00-00-000Z" });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /snapshot not found/);
    assert.equal(s.calls.length, 0);
  });

  test("diff output stays within the 32 KB budget with many changes while keeping totals", async () => {
    const s = setup({ shells: { [CARD]: { ...trackedShell(), raw: { ...trackedShell().raw, data: { ...trackedShell().raw.data, character_book: { name: "Book", entries: [] } } } } } });
    const tools = listCardTools(s.ctx);
    const next = structuredClone(trackedShell().raw);
    next.data.character_book.entries = [];
    for (let i = 0; i < 800; i++) next.data.character_book.entries.push({ id: 1000 + i, keys: ["key-" + i], content: "x".repeat(80) });
    const r = await callOk(byName(tools, "tavern_diff_card_payload"), { card: CARD, payload: next });
    assert.equal(r.worldBook.addedCount, 800);
    assert.equal(r.worldBook.added.length < 800, true);
    assert.equal(r.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(r), "utf8") <= 32 * 1024 - 2048);
  });
});

describe("snapshot listing info and tool registry docs", () => {
  test("tavern_list_snapshots reports keep, count and totalBytes without card content", async () => {
    const s = setup({ keep: 4 });
    const tools = listCardTools(s.ctx);
    s.snapshots.save(CARD, '{"secret":"body one"}');
    s.snapshots.save(CARD, '{"secret":"body two"}');
    const r = await callOk(byName(tools, "tavern_list_snapshots"), { card: CARD });
    assert.equal(r.ok, true);
    assert.equal(r.keep, 4);
    assert.equal(r.count, 2);
    assert.equal(r.totalBytes, r.snapshots.reduce((n, x) => n + x.bytes, 0));
    assert.equal(JSON.stringify(r).includes("body one"), false);
    const fresh = setup();
    const empty = await callOk(byName(listCardTools(fresh.ctx), "tavern_list_snapshots"), { card: CARD });
    assert.equal(empty.count, 0);
    assert.equal(empty.totalBytes, 0);
    assert.equal(empty.keep, 10);
  });

  test("tool registry exposes baseline tools uniquely and generated docs stay in sync", async () => {
    const { createTools } = await import("../tools/registry.js");
    const all = createTools({});
    const names = all.map((t) => t.name);
    assert.equal(new Set(names).size, names.length, "tool names must be unique");
    assert.ok(names.length >= BASELINE_TOOL_NAMES.length, "must keep at least the baseline 26 tools");
    for (const n of BASELINE_TOOL_NAMES) assert.ok(names.includes(n), "missing baseline tool " + n);
    for (const n of ["tavern_validate_card", "tavern_export_card", "tavern_diff_card", "tavern_diff_card_payload"]) assert.ok(names.includes(n), n);
    for (const t of all) {
      assert.equal(typeof t.name, "string");
      assert.equal(typeof t.description, "string");
      assert.ok(t.inputSchema && t.inputSchema.type === "object", t.name);
      assert.equal(typeof t.handler, "function");
    }
    const root = join(import.meta.dirname, "..");
    const r = spawnSync(process.execPath, ["scripts/generate-tools-doc.mjs", "--check"], { cwd: root, encoding: "utf8" });
    assert.equal(r.status, 0, (r.stdout || "") + (r.stderr || ""));
    const toolsDoc = readFileSync(join(root, "TOOLS.md"), "utf8");
    for (const n of names) assert.ok(toolsDoc.includes("tavern_" ) && toolsDoc.includes(n), "TOOLS.md missing " + n);
    for (const legacy of ["replace_card_text", "validate_card", "restore_card", "copy_card"]) assert.ok(toolsDoc.includes(legacy), "compat missing " + legacy);
    const readme = readFileSync(join(root, "README.md"), "utf8");
    for (const n of ["tavern_validate_card", "tavern_export_card", "tavern_diff_card", "tavern_list_snapshots"]) assert.ok(readme.includes(n), "README missing " + n);
    assert.ok(readme.includes("tools.magpie.call_tool"), "README two-layer outer example");
    assert.ok(readme.includes('tools["dsh-tavern__tavern_status"]') || readme.includes("tools['dsh-tavern__tavern_status']"), "README sandbox example");
    assert.ok(/expectedRevision.*null/.test(readme), "README revision null contract");
  });
});
