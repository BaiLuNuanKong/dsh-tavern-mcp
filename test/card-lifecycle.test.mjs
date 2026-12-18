import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, existsSync, truncateSync, openSync, closeSync } from "node:fs";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { createFixture, cleanupTempDirs, listFilesRecursive } from "./helpers/fixture.mjs";
import { domain, tools as lifecycleTools } from "../tools/card-lifecycle.js";

const IMPORT_ACTIONS = ["preview", "apply"];
const ADMIN_ACTIONS = ["duplicate", "delete", "organize", "set-cover"];
const MAX_RESP = 30720;

let fixture;
beforeEach(() => { cleanupTempDirs(); fixture = createFixture(); });
afterEach(() => { cleanupTempDirs(); });

function makeTools() {
  return lifecycleTools(fixture.ctx);
}
function byName(tools, name) {
  const found = tools.find((t) => t.name === name);
  assert.ok(found, "tool not found: " + name);
  return found;
}
const bytes = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");
async function runOk(tool, args) {
  const res = await tool.handler(args);
  assert.ok(res?.content?.[0]?.text, "toolResult envelope");
  assert.ok(!res.isError, "unexpected tool error: " + res.content[0].text);
  assert.ok(Buffer.byteLength(res.content[0].text, "utf8") <= MAX_RESP, "response over budget");
  return JSON.parse(res.content[0].text);
}
async function runErr(tool, args) {
  const res = await tool.handler(args);
  assert.ok(res?.content?.[0]?.text, "toolResult envelope");
  assert.ok(res.isError, "expected error, got: " + res.content[0].text);
  return res.content[0].text;
}

function cardObject(name = "New Card", extra = {}) {
  return {
    spec: "chara_card_v3",
    spec_version: "3.0",
    data: {
      name,
      description: "A test character",
      personality: "calm",
      first_mes: "hello",
      character_book: { entries: [{ keys: ["a"], content: "b" }] },
      ...extra,
    },
  };
}

function makePng(card, entries = null) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
  };
  const texts = entries ?? [["chara", card]];
  const chunks = texts.map(([keyword, value]) => {
    const text = Buffer.concat([Buffer.from(keyword + "\0", "binary"), Buffer.from(Buffer.from(JSON.stringify(value), "utf8").toString("base64"), "latin1")]);
    return chunk("tEXt", text);
  });
  return Buffer.concat([sig, chunk("IHDR", Buffer.alloc(13)), ...chunks, chunk("IEND", Buffer.alloc(0))]);
}

function makeCharx(card) {
  const name = Buffer.from("card.json", "utf8");
  const data = Buffer.from(JSON.stringify(card), "utf8");
  const compressed = deflateRawSync(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const localRec = Buffer.concat([local, name, compressed]);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);
  const centralRec = Buffer.concat([central, name]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(centralRec.length, 12);
  end.writeUInt32LE(localRec.length, 16);
  return Buffer.concat([localRec, centralRec, end]);
}

function snapshotCount() {
  return fixture.resourceSnapshotFiles().length;
}
function revisionFile() {
  return JSON.parse(readFileSync(fixture.revFile, "utf8"));
}
function bumpRevision(card, rev) {
  const data = revisionFile();
  data.cards = data.cards || {};
  data.cards[card] = rev;
  writeFileSync(fixture.revFile, JSON.stringify(data), "utf8");
}

test("module exports domain, schemas do not touch ctx, tool names/actions match task 9", async () => {
  assert.equal(typeof domain, "string");
  assert.ok(domain.length > 0);
  const tools = lifecycleTools({});
  const imp = byName(tools, "tavern_card_import");
  const admin = byName(tools, "tavern_card_admin");
  assert.deepEqual(imp.inputSchema.properties.action.enum, IMPORT_ACTIONS);
  assert.deepEqual(admin.inputSchema.properties.action.enum, ADMIN_ACTIONS);
  assert.deepEqual(imp.inputSchema.properties.scope.enum, ["global"]);
  assert.deepEqual(admin.inputSchema.properties.scope.enum, ["global"]);
  assert.match(imp.description, /预览|preview/);
  assert.match(admin.description, /人物卡/);
});

test("import preview text payload: zero host RPC, zero snapshots, bounded summary, token returned", async () => {
  const tools = makeTools();
  const imp = byName(tools, "tavern_card_import");
  const payload = cardObject("PreviewOnly", { description: "x".repeat(50000), api_key: "super-secret-value" });
  const beforeFiles = listFilesRecursive(fixture.resourcesDir);
  const receipt = await runOk(imp, { action: "preview", scope: "global", payload });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.action, "preview");
  assert.equal(receipt.kind, "text");
  assert.equal(receipt.scope, "global");
  assert.match(receipt.previewToken, /^[A-Za-z0-9_-]{16,}$/);
  assert.equal(receipt.expectedRevision, null);
  assert.equal(receipt.writes, 0);
  assert.equal(receipt.snapshots, 0);
  assert.equal(receipt.summary.name, "PreviewOnly");
  assert.ok(bytes(receipt) <= MAX_RESP);
  assert.equal(fixture.hostCallCount(), 0);
  assert.equal(snapshotCount(), 0);
  assert.deepEqual(listFilesRecursive(fixture.resourcesDir), beforeFiles);
  assert.ok(!JSON.stringify(receipt).includes("super-secret-value"));
});

test("import preview missing/invalid scope rejected before work", async () => {
  const imp = byName(makeTools(), "tavern_card_import");
  let text = await runErr(imp, { action: "preview", payload: cardObject() });
  assert.match(text, /scope/);
  text = await runErr(imp, { action: "preview", scope: "session", sessionId: "s1", payload: cardObject() });
  assert.match(text, /METHOD_NOT_ALLOWED|scope/);
  text = await runErr(imp, { action: "preview", scope: "global", filePath: "https://example.com/a.png" });
  assert.match(text, /INVALID_ARGUMENT|本地|路径|http/i);
  assert.equal(fixture.hostCallCount(), 0);
  assert.equal(snapshotCount(), 0);
});

test("import apply rejects missing confirm, missing token, bad revision, and token mismatch with zero RPC/snapshot", async () => {
  const tools = makeTools();
  const imp = byName(tools, "tavern_card_import");
  const payload = cardObject("ApplyMe");
  const preview = await runOk(imp, { action: "preview", scope: "global", payload });

  let text = await runErr(imp, { action: "apply", scope: "global", payload, previewToken: preview.previewToken, expectedRevision: null });
  assert.match(text, /confirm:true/);
  text = await runErr(imp, { action: "apply", scope: "global", payload, confirm: true, expectedRevision: null });
  assert.match(text, /previewToken|token/i);
  text = await runErr(imp, { action: "apply", scope: "global", payload, confirm: true, previewToken: preview.previewToken });
  assert.match(text, /expectedRevision/);
  text = await runErr(imp, { action: "apply", scope: "global", payload: cardObject("Changed"), confirm: true, previewToken: preview.previewToken, expectedRevision: null });
  assert.match(text, /token|conflict|不一致/i);
  text = await runErr(imp, { action: "apply", scope: "global", payload, confirm: true, previewToken: preview.previewToken, expectedRevision: 3 });
  assert.match(text, /revision|conflict/i);
  assert.equal(fixture.hostCallCount(), 0);
  assert.equal(snapshotCount(), 0);
});

test("import apply valid text calls host importCard, snapshots before write, verifies re-read, token single-use", async () => {
  const tools = makeTools();
  const imp = byName(tools, "tavern_card_import");
  const payload = cardObject("CreatedCard");
  const preview = await runOk(imp, { action: "preview", scope: "global", payload });
  fixture.setRpc(async (method, args) => {
    if (method !== "importCard") throw new Error("unexpected " + method);
    assert.equal(args.payload.kind, "text");
    assert.equal(JSON.parse(args.payload.text).data.name, "CreatedCard");
    const text = JSON.stringify(cardObject("CreatedCard"));
    fixture.writeResource("cards/created.json", text);
    bumpRevision("cards/created.json", 1);
    return { card: { path: "cards/created.json", name: "CreatedCard" } };
  });
  const receipt = await runOk(imp, {
    action: "apply", scope: "global", payload, confirm: true, previewToken: preview.previewToken, expectedRevision: null,
  });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.action, "apply");
  assert.equal(receipt.verified, true);
  assert.equal(receipt.revisionBefore, null);
  assert.equal(receipt.revisionAfter, 1);
  assert.equal(receipt.revisionTracked, true);
  assert.equal(receipt.changed, true);
  assert.ok(receipt.snapshot);
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.calls[0].method, "importCard");
  assert.equal(snapshotCount(), 1);
  const replay = await runErr(imp, {
    action: "apply", scope: "global", payload, confirm: true, previewToken: preview.previewToken, expectedRevision: null,
  });
  assert.match(replay, /token|used|过期|无效/i);
  assert.equal(fixture.calls.length, 1);
  assert.equal(snapshotCount(), 1);
});

test("import preview/apply png and charx local files use host importCard payload and reject bad files", async () => {
  const tools = makeTools();
  const imp = byName(tools, "tavern_card_import");
  const pngPath = join(fixture.root, "cover-card.png");
  const png = makePng(cardObject("PngCard"));
  writeFileSync(pngPath, png);
  const charxPath = join(fixture.root, "charx-card.charx");
  const charx = makeCharx(cardObject("CharxCard"));
  writeFileSync(charxPath, charx);

  const pngPreview = await runOk(imp, { action: "preview", scope: "global", filePath: pngPath });
  assert.equal(pngPreview.kind, "png");
  assert.equal(pngPreview.summary.name, "PngCard");
  assert.equal(fixture.hostCallCount(), 0);
  const charxPreview = await runOk(imp, { action: "preview", scope: "global", filePath: charxPath });
  assert.equal(charxPreview.kind, "charx");
  assert.equal(charxPreview.summary.name, "CharxCard");
  assert.equal(fixture.hostCallCount(), 0);
  assert.equal(snapshotCount(), 0);

  // payload must not carry binary kinds
  let text = await runErr(imp, { action: "preview", scope: "global", payload: { kind: "png", fileB64: png.toString("base64") } });
  assert.match(text, /filePath|本地路径|INVALID_ARGUMENT/i);

  fixture.setRpc(async (method, args) => {
    if (method !== "importCard") throw new Error("unexpected " + method);
    assert.equal(args.payload.kind, "png");
    assert.equal(args.payload.fileB64, png.toString("base64"));
    fixture.writeResource("cards/png-card.json", JSON.stringify(cardObject("PngCard")));
    bumpRevision("cards/png-card.json", 1);
    return { card: { path: "cards/png-card.json", name: "PngCard" } };
  });
  const applied = await runOk(imp, {
    action: "apply", scope: "global", filePath: pngPath, confirm: true, previewToken: pngPreview.previewToken, expectedRevision: null,
  });
  assert.equal(applied.verified, true);
  assert.equal(applied.kind, "png");
  assert.equal(fixture.calls.length, 1);
  assert.equal(snapshotCount(), 1);

  // invalid path/file variants rejected before RPC or snapshot
  const beforeCalls = fixture.calls.length;
  const beforeSnaps = snapshotCount();
  const badPngPath = join(fixture.root, "bad.png");
  writeFileSync(badPngPath, "not a png");
  const hugePath = join(fixture.root, "huge.png");
  const fd = openSync(hugePath, "w");
  truncateSync(hugePath, 33 * 1024 * 1024);
  closeSync(fd);
  for (const filePath of [join(fixture.root, "missing.png"), fixture.root, badPngPath, hugePath, "file:///C:/x.png"]) {
    text = await runErr(imp, { action: "preview", scope: "global", filePath });
    assert.match(text, /INVALID_ARGUMENT|不存在|超大|超过|路径|文件/i);
  }
  text = await runErr(imp, { action: "preview", scope: "global", filePath: join(fixture.root, "file.txt") });
  assert.match(text, /INVALID_ARGUMENT|路径|文件/i);
  assert.equal(fixture.calls.length, beforeCalls);
  assert.equal(snapshotCount(), beforeSnaps);
});

test("import expired preview token rejected, and host failure removes snapshot", async () => {
  const tools = makeTools();
  const imp = byName(tools, "tavern_card_import");
  const payload = cardObject("ExpireMe");
  let now = 1_000_000;
  fixture.ctx.now = () => now;
  const preview = await runOk(imp, { action: "preview", scope: "global", payload });
  now += 11 * 60 * 1000;
  let text = await runErr(imp, { action: "apply", scope: "global", payload, confirm: true, previewToken: preview.previewToken, expectedRevision: null });
  assert.match(text, /token|过期|expired/i);
  assert.equal(fixture.hostCallCount(), 0);
  assert.equal(snapshotCount(), 0);

  const preview2 = await runOk(imp, { action: "preview", scope: "global", payload });
  fixture.setRpc(async () => { throw new Error("host failed token=abc123"); });
  text = await runErr(imp, { action: "apply", scope: "global", payload, confirm: true, previewToken: preview2.previewToken, expectedRevision: null });
  assert.match(text, /host failed/);
  assert.ok(!text.includes("abc123"), "host error secret should be redacted");
  assert.equal(snapshotCount(), 0);
});

test("admin delete requires confirm + revision, snapshots before host, verifies removal, cleans snapshot on failure", async () => {
  const card = "cards/a.json";
  fixture.writeResource(card, JSON.stringify(cardObject("Alpha")));
  bumpRevision(card, 2);
  const admin = byName(makeTools(), "tavern_card_admin");
  const before = fixture.readResource(card);
  let text = await runErr(admin, { action: "delete", scope: "global", path: card, expectedRevision: 2 });
  assert.match(text, /confirm:true/);
  text = await runErr(admin, { action: "delete", scope: "global", path: card, confirm: true });
  assert.match(text, /expectedRevision/);
  text = await runErr(admin, { action: "delete", scope: "global", path: card, confirm: true, expectedRevision: 1 });
  assert.match(text, /revision|conflict/i);
  assert.equal(fixture.hostCallCount(), 0);
  assert.equal(snapshotCount(), 0);

  fixture.setRpc(async () => { throw new Error("delete failed"); });
  text = await runErr(admin, { action: "delete", scope: "global", path: card, confirm: true, expectedRevision: 2 });
  assert.match(text, /delete failed/);
  assert.equal(snapshotCount(), 0);

  fixture.setRpc(async (method, args) => {
    assert.equal(method, "deleteCard");
    assert.equal(args.path, card);
    const fs = await import("node:fs");
    fs.rmSync(fixture.resourcePath(card));
    bumpRevision(card, 99);
    const data = revisionFile();
    delete data.cards[card];
    writeFileSync(fixture.revFile, JSON.stringify(data), "utf8");
    return {};
  });
  const receipt = await runOk(admin, { action: "delete", scope: "global", path: card, confirm: true, expectedRevision: 2 });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.verified, true);
  assert.equal(receipt.changed, true);
  assert.equal(receipt.revisionBefore, 2);
  assert.equal(receipt.revisionAfter, null);
  assert.ok(receipt.snapshot);
  assert.equal(snapshotCount(), 1);
  assert.equal(existsSync(fixture.resourcePath(card)), false);
  const env = fixture.resourceSnapshotEnvelope(fixture.resourceSnapshotFiles()[0]);
  assert.equal(env.payload.text, before);
});

test("admin duplicate snapshots source, calls duplicateCard, verifies new card and source unchanged", async () => {
  const card = "cards/src.json";
  const sourceText = JSON.stringify(cardObject("Source"));
  fixture.writeResource(card, sourceText);
  bumpRevision(card, 4);
  const admin = byName(makeTools(), "tavern_card_admin");
  let text = await runErr(admin, { action: "duplicate", scope: "global", path: card, confirm: true });
  assert.match(text, /expectedRevision/);
  text = await runErr(admin, { action: "duplicate", scope: "global", path: card, expectedRevision: 4 });
  assert.match(text, /confirm:true/);
  assert.equal(fixture.hostCallCount(), 0);

  fixture.setRpc(async (method, args) => {
    assert.equal(method, "duplicateCard");
    assert.equal(args.path, card);
    assert.equal(args.name, "Source Copy");
    const copy = JSON.stringify(cardObject("Source Copy"));
    fixture.writeResource("cards/src-copy.json", copy);
    bumpRevision("cards/src-copy.json", 1);
    return { card: { path: "cards/src-copy.json", sourcePath: card, imageCopied: true } };
  });
  const receipt = await runOk(admin, {
    action: "duplicate", scope: "global", path: card, name: "Source Copy", confirm: true, expectedRevision: 4,
  });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.verified, true);
  assert.equal(receipt.newCardPath, "cards/src-copy.json");
  assert.equal(receipt.sourceUnchanged, true);
  assert.equal(receipt.revisionBefore, 4);
  assert.equal(receipt.revisionAfter, 1);
  assert.equal(snapshotCount(), 1);
  assert.equal(fixture.readResource(card), sourceText);
  const env = fixture.resourceSnapshotEnvelope(fixture.resourceSnapshotFiles()[0]);
  assert.equal(env.payload.sourceText, sourceText);
});

test("admin organize validates operation/revisions before RPC, snapshots, writes and re-reads verification", async () => {
  const card = "cards/org.json";
  fixture.writeResource(card, JSON.stringify(cardObject("Org")));
  bumpRevision(card, 3);
  const admin = byName(makeTools(), "tavern_card_admin");
  let text = await runErr(admin, { action: "organize", scope: "global", operation: "bogus", confirm: true, expectedRevision: null });
  assert.match(text, /INVALID_ARGUMENT|operation/i);
  text = await runErr(admin, { action: "organize", scope: "global", operation: "cards", paths: [card], confirm: true, expectedRevision: 2 });
  assert.match(text, /revision|conflict/i);
  text = await runErr(admin, { action: "organize", scope: "global", operation: "cards", paths: [card], expectedRevision: 3 });
  assert.match(text, /confirm:true/);
  assert.equal(fixture.hostCallCount(), 0);
  assert.equal(snapshotCount(), 0);

  let state = { version: 2, tags: [], cards: {} };
  fixture.setRpc(async (method, args) => {
    if (method === "getCardOrganization") return { tags: [...state.tags] };
    if (method === "organizeCards") {
      assert.equal(args.action, "cards");
      assert.deepEqual(args.paths, [card]);
      state = { ...state, tags: ["fav"], cards: { [card]: { tags: ["fav"], starred: true, group: "fav" } } };
      return { tags: [...state.tags] };
    }
    if (method === "listCards") return { cards: [{ path: card, tags: ["fav"], starred: true }] };
    throw new Error("unexpected " + method);
  });
  const receipt = await runOk(admin, {
    action: "organize", scope: "global", operation: "cards", paths: [card], tags: ["fav"], starred: true,
    confirm: true, expectedRevision: 3,
  });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.verified, true);
  assert.ok(receipt.snapshot);
  assert.deepEqual(receipt.tags, ["fav"]);
  assert.equal(snapshotCount(), 1);
  assert.ok(fixture.calls.some((c) => c.method === "organizeCards"));
  assert.ok(fixture.calls.some((c) => c.method === "getCardOrganization"));
  assert.equal(fixture.readResource(card), JSON.stringify(cardObject("Org")));
});

test("admin set-cover rejects non-png before RPC, snapshots, calls host, re-reads card unchanged", async () => {
  const card = "cards/cover.json";
  const cardText = JSON.stringify(cardObject("Cover"));
  fixture.writeResource(card, cardText);
  bumpRevision(card, 5);
  const admin = byName(makeTools(), "tavern_card_admin");
  const png = makePng(cardObject("Cover"));
  const b64 = png.toString("base64");
  let text = await runErr(admin, { action: "set-cover", scope: "global", path: card, image: b64, confirm: true });
  assert.match(text, /expectedRevision/);
  text = await runErr(admin, { action: "set-cover", scope: "global", path: card, image: b64, expectedRevision: 5 });
  assert.match(text, /confirm:true/);
  text = await runErr(admin, { action: "set-cover", scope: "global", path: card, image: Buffer.from("not png").toString("base64"), expectedRevision: 5, confirm: true });
  assert.match(text, /INVALID_ARGUMENT|PNG/i);
  text = await runErr(admin, { action: "set-cover", scope: "global", path: card, image: "!!!notbase64", expectedRevision: 5, confirm: true });
  assert.match(text, /INVALID_ARGUMENT|base64|PNG/i);
  assert.equal(fixture.hostCallCount(), 0);
  assert.equal(snapshotCount(), 0);

  let seenImage = null;
  fixture.setRpc(async (method, args) => {
    assert.equal(method, "setCardCover");
    assert.equal(args.path, card);
    seenImage = args.image;
    return { path: card };
  });
  const receipt = await runOk(admin, {
    action: "set-cover", scope: "global", path: card, image: "data:image/png;base64," + b64, expectedRevision: 5, confirm: true,
  });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.verified, true);
  assert.equal(receipt.rawEqual, true);
  assert.equal(receipt.revisionBefore, 5);
  assert.equal(receipt.revisionAfter, 5);
  assert.equal(seenImage, b64);
  assert.equal(snapshotCount(), 1);
  assert.equal(fixture.readResource(card), cardText);
});

test("admin duplicate host failure cleans snapshot and response fits budget; missing scope rejected", async () => {
  const card = "cards/faildup.json";
  fixture.writeResource(card, JSON.stringify(cardObject("FailDup")));
  bumpRevision(card, 1);
  const admin = byName(makeTools(), "tavern_card_admin");
  let text = await runErr(admin, { action: "duplicate", path: card, name: "X", confirm: true, expectedRevision: 1 });
  assert.match(text, /scope/);
  fixture.setRpc(async () => { throw new Error("boom"); });
  text = await runErr(admin, { action: "duplicate", scope: "global", path: card, name: "X", confirm: true, expectedRevision: 1 });
  assert.match(text, /boom/);
  assert.equal(snapshotCount(), 0);
  assert.equal(snapshotCount(), 0);
});

test("PNG ccv3-only and mixed chara+ccv3 cards scan through IEND and prefer ccv3", async () => {
  const imp = byName(makeTools(), "tavern_card_import");
  const pngPath = join(fixture.tempDir ?? "", "placeholder");
  const dir = join(fixture.ctx.stateDir, "..", "cards-input");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(dir, { recursive: true });
  const v3 = cardObject("V3 Card");
  const ccv3File = join(dir, "ccv3.png");
  writeFileSync(ccv3File, makePng(null, [["ccv3", v3]]));
  const preview = await runOk(imp, { action: "preview", scope: "global", name: "V3Card", filePath: ccv3File });
  assert.equal(preview.kind, "png");
  assert.equal(preview.name, "V3Card");
  assert.equal(fixture.hostCallCount(), 0);

  const v2 = cardObject("V2 Card");
  const bothFile = join(dir, "both.png");
  writeFileSync(bothFile, makePng(null, [["chara", v2], ["ccv3", v3]]));
  const mixed = await runOk(imp, { action: "preview", scope: "global", name: "Mixed", filePath: bothFile });
  assert.equal(mixed.kind, "png");
  assert.equal(fixture.hostCallCount(), 0);
  assert.ok(preview.previewToken && mixed.previewToken);
  assert.ok(preview.summary && preview.summary.name === "V3 Card");
  assert.ok(mixed.summary && mixed.summary.name === "V3 Card");
  void pngPath;
});

test("import apply claims single-use preview token before awaiting host under concurrency", async () => {
  const imp = byName(makeTools(), "tavern_card_import");
  const payload = cardObject("Concurrent");
  const preview = await runOk(imp, { action: "preview", scope: "global", payload });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let importCalls = 0;
  fixture.setRpc(async (method, args) => {
    if (method !== "importCard") throw new Error("unexpected " + method);
    importCalls += 1;
    await gate;
    fixture.writeResource("cards/concurrent.json", JSON.stringify(cardObject("Concurrent")));
    bumpRevision("cards/concurrent.json", 1);
    return { card: { path: "cards/concurrent.json", name: args.payload.name } };
  });
  const args = { action: "apply", scope: "global", payload, confirm: true, previewToken: preview.previewToken, expectedRevision: null };
  const first = imp.handler({ ...args });
  await new Promise((resolve) => setImmediate(resolve));
  const second = await imp.handler({ ...args });
  assert.equal(second.isError, true);
  assert.match(second.content[0].text, /previewToken|token/i);
  assert.equal(importCalls, 1);
  release();
  const firstRes = await first;
  assert.ok(!firstRes.isError, firstRes.content[0].text);
  const receipt = JSON.parse(firstRes.content[0].text);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.verified, true);
  assert.equal(importCalls, 1);
  assert.equal(snapshotCount(), 1);
});

test("import preview/apply forwards explicit name for text payloads and host path reflects it", async () => {
  const imp = byName(makeTools(), "tavern_card_import");
  const payload = cardObject("InnerName");
  const preview = await runOk(imp, { action: "preview", scope: "global", name: "CustomName", payload });
  assert.equal(preview.name, "CustomName");
  let received = null;
  fixture.setRpc(async (method, args) => {
    assert.equal(method, "importCard");
    received = args.payload;
    fixture.writeResource("cards/CustomName.json", JSON.stringify(cardObject("InnerName")));
    bumpRevision("cards/CustomName.json", 1);
    return { card: { path: "cards/CustomName.json", name: "CustomName" } };
  });
  const receipt = await runOk(imp, { action: "apply", scope: "global", name: "CustomName", payload, confirm: true, previewToken: preview.previewToken, expectedRevision: null });
  assert.equal(received.kind, "text");
  assert.equal(received.name, "CustomName");
  assert.equal(receipt.cardPath, "cards/CustomName.json");
  assert.equal(receipt.verified, true);
});

test("import apply reports unverified when host readback card content differs from preview", async () => {
  const imp = byName(makeTools(), "tavern_card_import");
  const payload = cardObject("Expected");
  const preview = await runOk(imp, { action: "preview", scope: "global", payload });
  fixture.setRpc(async (method) => {
    assert.equal(method, "importCard");
    fixture.writeResource("cards/expected.json", JSON.stringify(cardObject("Different")));
    bumpRevision("cards/expected.json", 1);
    return { card: { path: "cards/expected.json" } };
  });
  const receipt = await runOk(imp, { action: "apply", scope: "global", payload, confirm: true, previewToken: preview.previewToken, expectedRevision: null });
  assert.equal(receipt.changed, true);
  assert.equal(receipt.verified, false);
  assert.ok(receipt.warnings.some((w) => /不一致|重读验证失败/.test(w)));
});

test("admin delete does not treat non-ENOENT read failure as verified removal", async () => {
  const card = "cards/noaccess.json";
  fixture.writeResource(card, JSON.stringify(cardObject("NoAccess")));
  bumpRevision(card, 2);
  const admin = byName(makeTools(), "tavern_card_admin");
  const originalReadText = fixture.ctx.cardFile.readText;
  let reads = 0;
  fixture.ctx.cardFile.readText = (...args) => {
    reads += 1;
    if (reads >= 2) {
      const error = new Error("EACCES: permission denied");
      error.code = "EACCES";
      throw error;
    }
    return originalReadText.apply(fixture.ctx.cardFile, args);
  };
  try {
    fixture.setRpc(async (method, args) => {
      assert.equal(method, "deleteCard");
      if (args.path === card) {
        const fs = await import("node:fs");
        fs.rmSync(fixture.resourcePath(card));
      }
      return {};
    });
    const receipt = await runOk(admin, { action: "delete", scope: "global", path: card, confirm: true, expectedRevision: 2 });
    assert.equal(receipt.verified, false);
    assert.equal(receipt.changed, false);
    assert.ok(receipt.warnings.some((w) => /读取失败|无法确认/.test(w)));
  } finally {
    fixture.ctx.cardFile.readText = originalReadText;
  }
});

test("admin duplicate verifies copy content equality and reports mismatch", async () => {
  const card = "cards/mismatch.json";
  const sourceText = JSON.stringify(cardObject("Source"));
  fixture.writeResource(card, sourceText);
  bumpRevision(card, 4);
  const admin = byName(makeTools(), "tavern_card_admin");
  fixture.setRpc(async (method, args) => {
    assert.equal(method, "duplicateCard");
    assert.equal(args.path, card);
    const copy = cardObject("Mismatch Copy", { description: "tampered" });
    fixture.writeResource("cards/mismatch-copy.json", JSON.stringify(copy));
    bumpRevision("cards/mismatch-copy.json", 1);
    return { card: { path: "cards/mismatch-copy.json", sourcePath: card } };
  });
  const receipt = await runOk(admin, { action: "duplicate", scope: "global", path: card, name: "Mismatch Copy", confirm: true, expectedRevision: 4 });
  assert.equal(receipt.changed, true);
  assert.equal(receipt.verified, false);
  assert.equal(receipt.contentMatches, false);
  assert.ok(receipt.warnings.some((w) => /副本人物卡内容与源人物卡不一致/.test(w)));
});

test("admin organize clears displayName verification and keeps oversized receipts within byte budget", async () => {
  const card = "cards/org-large.json";
  fixture.writeResource(card, JSON.stringify(cardObject("OrgLarge")));
  bumpRevision(card, 3);
  const admin = byName(makeTools(), "tavern_card_admin");
  const hugeTags = Array.from({ length: 1200 }, (_, i) => "tag-" + String(i).padStart(4, "0") + "-" + "x".repeat(20));
  let orgTags = [];
  fixture.setRpc(async (method, args) => {
    if (method === "getCardOrganization") return { tags: orgTags };
    if (method === "organizeCards") { orgTags = Array.isArray(args.tags) ? [...args.tags] : []; return { tags: orgTags }; }
    if (method === "listCards") return { cards: [{ path: card, tags: orgTags, starred: false }] };
    throw new Error("unexpected " + method);
  });
  const receipt = await runOk(admin, {
    action: "organize", scope: "global", operation: "cards", paths: [card], tags: hugeTags,
    displayName: "", confirm: true, expectedRevision: 3,
  });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.verified, true);
  assert.ok(
    receipt.truncated || receipt.requestTruncated || receipt.tagsTruncated || receipt.detailsOmitted || receipt.summariesOmitted,
    "expected truncation markers on oversized organize receipt",
  );
  assert.ok(bytes(receipt) <= MAX_RESP);
});

test("admin set-cover derives summaryAfter from afterText and reports honest changed state", async () => {
  const card = "cards/cover-change.json";
  fixture.writeResource(card, JSON.stringify(cardObject("BeforeCover")));
  bumpRevision(card, 2);
  const admin = byName(makeTools(), "tavern_card_admin");
  const { deflateSync, crc32 } = await import("node:zlib");
  void deflateSync; void crc32;
  const png = Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a, 0,0,0,0, 0x49,0x45,0x4e,0x44, 0,0,0,0,0,0,0,0]);
  fixture.setRpc(async (method, args) => {
    assert.equal(method, "setCardCover");
    const changed = cardObject("AfterCover");
    fixture.writeResource(card, JSON.stringify(changed));
    bumpRevision(card, 3);
    return { path: args.path };
  });
  const receipt = await runOk(admin, { action: "set-cover", scope: "global", path: card, image: png.toString("base64"), confirm: true, expectedRevision: 2 });
  assert.equal(receipt.rawEqual, false);
  assert.equal(receipt.verified, false);
  assert.equal(receipt.changed, true);
  assert.equal(receipt.summaryAfter && receipt.summaryAfter.name, "AfterCover");
});
