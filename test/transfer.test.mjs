import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HostError } from "../lib/host.js";
import { domain, tools as buildTools } from "../tools/transfer.js";
import { createFixture, cleanupTempDirs, listFilesRecursive, assertInsideDir } from "./helpers/fixture.mjs";

after(() => cleanupTempDirs());

const RESP_BUDGET = 30720;
const byteLen = (value) => Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const byName = (tools, name) => tools.find((t) => t.name === name);
const toolNames = ["tavern_transfer_read", "tavern_transfer_export", "tavern_transfer_import"];

function setup(options = {}) {
  const fixture = createFixture(options);
  const toolList = buildTools(fixture.ctx);
  assert.equal(toolList.length, 3);
  return {
    fixture,
    read: byName(toolList, "tavern_transfer_read"),
    exp: byName(toolList, "tavern_transfer_export"),
    imp: byName(toolList, "tavern_transfer_import"),
  };
}

async function callOk(tool, args) {
  const res = await tool.handler(args);
  assert.ok(res?.content?.[0]?.text, "toolResult envelope");
  assert.ok(!res.isError, "unexpected tool error: " + res.content[0].text);
  const text = res.content[0].text;
  assert.ok(byteLen(text) <= RESP_BUDGET, "response exceeds budget: " + byteLen(text));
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
    return { errorCode: e.errorCode, message: e.message };
  }
}

const writeCalls = (fixture) => fixture.calls.filter((c) =>
  ["createTransferExport", "exportSettingsBundle", "applyTransferBundle", "importSettingsBundle", "undoTransferImport"].includes(c.method));

function catalog(items, tag = "v1", extra = {}) {
  return {
    parts: [
      { kind: "cards", group: "story", label: "角色卡", unit: "张", supported: true, note: "", items, bytes: 123 },
      { kind: "worldbooks", group: "lore", label: "世界书", unit: "本", supported: true, note: "", items: [], bytes: 0 },
    ],
    groups: [{ id: "story", label: "剧情" }, { id: "lore", label: "设定" }],
    tavern: { name: "Test Tavern", tag },
    ...extra,
  };
}

const catalogItem = (i) => ({ id: "card-" + i, title: "角色卡 " + i, path: "cards/card-" + i + ".json", bytes: 100 + i });

function baseTransferRpc(overrides = {}) {
  return async (method, args) => {
    if (overrides[method]) return await overrides[method](args);
    if (method === "getTransferCatalog") return catalog([catalogItem(1), catalogItem(2), catalogItem(3)], "v1");
    if (method === "previewTransferBundle") {
      assert.deepEqual(args, { uploadId: "upload-1" });
      return {
        token: "host-preview-token-1",
        bundle: { name: "bundle.zip", createdAt: "2026-12-18T00:00:00.000Z", source: "mcp", bytes: 42, totals: {}, parts: { cards: { bytes: 42 } }, canApply: true, issues: [] },
      };
    }
    throw new Error("unexpected rpc: " + method);
  };
}

describe("transfer tool registration", () => {
  test("exports domain and tools constructed without ctx access", () => {
    assert.equal(domain, "transfer");
    const list = buildTools({});
    assert.deepEqual(list.map((t) => t.name), toolNames);
    for (const tool of list) {
      assert.ok(tool.description && /[\u4e00-\u9fff]/.test(tool.description), "Chinese description expected");
      assert.equal(tool.inputSchema?.type, "object");
    }
  });
});

describe("tavern_transfer_read", () => {
  test("catalog paginates items and enforces global scope before RPC", async () => {
    const { fixture, read } = setup({ rpc: baseTransferRpc() });
    const err = await callErr(read, { action: "catalog", limit: 2 });
    assert.equal(err.errorCode, "METHOD_NOT_ALLOWED");
    assert.equal(fixture.hostCallCount(), 0);

    const err2 = await callErr(read, { action: "catalog", scope: "global", sessionId: "s1" });
    assert.ok(err2.errorCode);
    assert.equal(fixture.hostCallCount(), 0);

    const p1 = await callOk(read, { action: "catalog", scope: "global", limit: 2 });
    assert.equal(p1.ok, true);
    assert.equal(p1.scope, "global");
    assert.equal(p1.action, "catalog");
    assert.equal(p1.total, 3);
    assert.equal(p1.items.length, 2);
    assert.equal(p1.items[0].id, "card-1");
    assert.equal(p1.items[0].part, "cards");
    assert.equal(p1.hasMore, true);
    assert.equal(p1.nextOffset, 2);
    assert.equal(p1.truncated, false);
    assert.equal(p1.tavern.name, "Test Tavern");
    assert.match(p1.expectedRevision, /^sha256:[0-9a-f]{64}$/);

    const p2 = await callOk(read, { action: "catalog", scope: "global", limit: 2, offset: 2 });
    assert.equal(p2.items.length, 1);
    assert.equal(p2.items[0].id, "card-3");
    assert.equal(p2.hasMore, false);
    assert.equal(p2.nextOffset, null);
  });

  test("catalog truncates huge catalogs within response budget", async () => {
    const huge = [];
    for (let i = 0; i < 600; i++) huge.push({ id: "id-" + i, title: "T" + i, description: "x".repeat(200) });
    const { read } = setup({ rpc: baseTransferRpc({ getTransferCatalog: async () => catalog(huge, "huge") }) });
    const page = await callOk(read, { action: "catalog", scope: "global", limit: 200 });
    assert.ok(page.items.length < 200, "items trimmed to fit budget");
    assert.equal(page.truncated, true);
    assert.equal(page.total, 600);
    assert.equal(page.declaredLimit, 200);
    assert.equal(page.nextOffset, page.offset + page.items.length);
    assert.equal(page.hasMore, true);
    assert.ok(page.warnings.length >= 1);
  });

  test("progress actions validate ids, pass through RPC and truncate large payloads", async () => {
    const seen = [];
    const { fixture, read } = setup({
      rpc: async (method, args) => {
        seen.push([method, args]);
        if (method === "getTransferExportProgress") {
          return { running: true, stage: "pack", kind: "cards", label: "L".repeat(40000), itemTitle: "t", items: ["a".repeat(40000)], total: 10, elapsedMs: 5 };
        }
        if (method === "getTransferImportProgress") {
          return { running: false, kind: "transfer-bundle", label: "导入完成", items: [], total: 2, elapsedMs: 7, secretToken: "tok-abc" };
        }
        throw new Error("unexpected " + method);
      },
    });
    const missing = await callErr(read, { action: "export-progress", scope: "global" });
    assert.ok(missing.errorCode);
    assert.equal(fixture.hostCallCount(), 0);

    const ep = await callOk(read, { action: "export-progress", scope: "global", exportId: "exp-1" });
    assert.equal(ep.action, "export-progress");
    assert.equal(ep.truncated, true);
    assert.equal(seen[0][0], "getTransferExportProgress");
    assert.deepEqual(seen[0][1], { exportId: "exp-1" });

    const missing2 = await callErr(read, { action: "import-progress", scope: "global" });
    assert.ok(missing2.errorCode);
    const ip = await callOk(read, { action: "import-progress", scope: "global", token: "host-preview-token-1" });
    assert.equal(ip.action, "import-progress");
    assert.equal(seen[1][0], "getTransferImportProgress");
    assert.deepEqual(seen[1][1], { token: "host-preview-token-1" });
    assert.ok(!JSON.stringify(ip).includes("tok-abc"), "secret redacted");
  });

  test("unknown action rejects before RPC", async () => {
    const { fixture, read } = setup({ rpc: baseTransferRpc() });
    const err = await callErr(read, { action: "nope", scope: "global" });
    assert.ok(err.errorCode);
    assert.equal(fixture.hostCallCount(), 0);
  });
});

describe("tavern_transfer_export", () => {
  const exportDir = (fixture) => join(fixture.stateDir, "exports", "transfer");

  test("create requires confirm and writes bundle only inside stateDir/exports/transfer with hash", async () => {
    const payload = Buffer.from("BUNDLE-ZIP-CONTENT-1234567890");
    const { fixture, exp } = setup({
      rpc: async (method, args) => {
        if (method === "createTransferExport") {
          assert.deepEqual(args.selection, { cards: true });
          return {
            filename: "../../escape/dsh-tavern-export.zip",
            name: "backup",
            base64: payload.toString("base64"),
            bytes: payload.length,
            totals: { cards: 1 },
            parts: { cards: { bytes: payload.length } },
          };
        }
        throw new Error("unexpected " + method);
      },
    });
    const before = listFilesRecursive(fixture.dataDir);
    const rejected = await callErr(exp, { action: "create", scope: "global", selection: { cards: true } });
    assert.equal(rejected.errorCode, "METHOD_NOT_ALLOWED");
    assert.equal(fixture.hostCallCount(), 0);

    const res = await callOk(exp, { action: "create", scope: "global", confirm: true, selection: { cards: true }, name: "backup" });
    assert.equal(res.ok, true);
    assert.equal(res.action, "create");
    assert.equal(res.scope, "global");
    assert.equal(res.bytes, payload.length);
    assert.equal(res.sha256, sha256(payload));
    assert.equal(res.verified, true);
    assert.equal(res.truncated, false);
    assert.ok(!JSON.stringify(res).includes(payload.toString("base64")), "raw base64 not leaked in response");
    const abs = join(exportDir(fixture), res.filename);
    assertInsideDir(exportDir(fixture), res.path);
    assert.equal(res.path, abs);
    assert.equal(existsSync(abs), true);
    assert.equal(sha256(readFileSync(abs)), sha256(payload));
    assert.deepEqual(listFilesRecursive(fixture.dataDir), before, "Tavern data untouched");

    const missingSel = await callErr(exp, { action: "create", scope: "global", confirm: true });
    assert.ok(missingSel.errorCode);
    assert.equal(writeCalls(fixture).length, 1);
  });

  test("migration-script writes file and returns path/bytes/hash without body", async () => {
    const text = "// migration script\n" + "console.log('x');\n".repeat(3000);
    const { fixture, exp } = setup({
      rpc: async (method) => {
        if (method === "exportSillyTavernMigrationScript") return { filename: "dsh-tavern-migration.js", text };
        throw new Error("unexpected " + method);
      },
    });
    const missingConfirm = await callErr(exp, { action: "migration-script", scope: "global" });
    assert.equal(missingConfirm.errorCode, "METHOD_NOT_ALLOWED");
    assert.equal(fixture.hostCallCount(), 0);

    const res = await callOk(exp, { action: "migration-script", scope: "global", confirm: true });
    assert.equal(res.bytes, Buffer.byteLength(text));
    assert.equal(res.sha256, sha256(text));
    assert.equal(res.verified, true);
    assert.equal(res.text, undefined);
    assert.equal(res.path, join(exportDir(fixture), res.filename));
    assert.equal(readFileSync(res.path, "utf8"), text);
  });

  test("settings-bundle uses exportSettingsBundle, validates include, and redacts secrets from file and response", async () => {
    const rawBundle = {
      spec: "dsh-tavern.bundle",
      version: 1,
      preset: { name: "p", apiKey: "sk-live-secret-123", nested: { password: "pw-secret" }, prompt: "hello" },
      systemPrompts: [{ name: "main", content: "You are helpful", headers: { Authorization: "Bearer abc.def.ghi" }, token: "tok-secret" }],
    };
    let seenArgs;
    const { fixture, exp } = setup({
      rpc: async (method, args) => {
        if (method === "exportSettingsBundle") {
          seenArgs = args;
          return { name: "my-settings.dshpreset.json", text: JSON.stringify(rawBundle, null, 2) + "\n" };
        }
        throw new Error("unexpected " + method);
      },
    });
    const bad = await callErr(exp, { action: "settings-bundle", scope: "global", confirm: true, include: {} });
    assert.ok(bad.errorCode);
    assert.equal(fixture.hostCallCount(), 0);

    const res = await callOk(exp, {
      action: "settings-bundle", scope: "global", confirm: true,
      include: { preset: true, systemPrompts: true }, name: "my-settings",
    });
    assert.deepEqual(seenArgs.include, { preset: true, systemPrompts: true });
    assert.equal(seenArgs.name, "my-settings");
    assert.equal(res.verified, true);
    assert.equal(res.redacted, true);
    assert.ok(!JSON.stringify(res).includes("sk-live-secret-123"));
    assert.ok(!JSON.stringify(res).includes("pw-secret"));
    assert.ok(!JSON.stringify(res).includes("tok-secret"));
    assert.ok(!JSON.stringify(res).includes("abc.def.ghi"));
    const file = join(exportDir(fixture), res.filename);
    assertInsideDir(exportDir(fixture), file);
    const fileText = readFileSync(file, "utf8");
    assert.ok(!fileText.includes("sk-live-secret-123"));
    assert.ok(!fileText.includes("pw-secret"));
    assert.ok(!fileText.includes("tok-secret"));
    assert.ok(!fileText.includes("abc.def.ghi"));
    const parsed = JSON.parse(fileText);
    assert.equal(parsed.preset.nested.password, "[redacted]");
    assert.equal(parsed.preset.prompt, "hello");
    assert.equal(res.sha256, sha256(fileText));
  });
});

describe("tavern_transfer_import", () => {
  const makePreview = async (imp, extra = {}) => callOk(imp, {
    action: "preview", scope: "global", kind: "transfer-bundle", uploadId: "upload-1", ...extra,
  });

  test("transfer-bundle preview returns token bound to hash + revision + expiry with zero snapshots/writes", async () => {
    const fixture = createFixture();
    const rpc = baseTransferRpc({
      previewTransferBundle: async (args) => ({
        token: "host-preview-token-1",
        bundle: { name: "bundle.zip", createdAt: "2026-12-18T00:00:00Z", source: "mcp", bytes: 42, totals: {}, parts: { cards: { bytes: 42 } }, canApply: true, issues: [], note: "Bearer topsecret" },
      }),
    });
    fixture.setRpc(rpc);
    const toolList = buildTools(fixture.ctx);
    const imp = byName(toolList, "tavern_transfer_import");
    const read = byName(toolList, "tavern_transfer_read");
    const filesBefore = listFilesRecursive(fixture.stateDir);
    const pv = await makePreview(imp);
    assert.equal(pv.ok, true);
    assert.equal(pv.action, "preview");
    assert.equal(pv.kind, "transfer-bundle");
    assert.ok(typeof pv.previewToken === "string" && pv.previewToken.length >= 16);
    assert.match(pv.contentHash, /^sha256:[0-9a-f]{64}$/);
    assert.match(pv.expectedRevision, /^sha256:[0-9a-f]{64}$/);
    assert.ok(Date.parse(pv.expiresAt) > Date.now());
    assert.equal(pv.bundle.canApply, true);
    assert.ok(!JSON.stringify(pv).includes("topsecret"), "bundle text redacted");
    assert.deepEqual(fixture.resourceSnapshotFiles(), []);
    assert.deepEqual(listFilesRecursive(fixture.stateDir), filesBefore, "preview writes nothing");
    assert.deepEqual(fixture.calls.map((c) => c.method), ["previewTransferBundle", "getTransferCatalog"]);
    assert.ok(!JSON.stringify(pv).includes("host-preview-token-1"), "host token not exposed");

    fixture.setRpc(async (method, args) => {
      if (method === "getTransferImportProgress") {
        assert.deepEqual(args, { token: "host-preview-token-1" });
        return { running: false, kind: "transfer-bundle", label: "完成", items: [], total: 0, elapsedMs: 1 };
      }
      return await rpc(method, args);
    });
    const prog = await callOk(read, { action: "import-progress", scope: "global", previewToken: pv.previewToken });
    assert.equal(prog.action, "import-progress");
  });

  test("preview rejects invalid inputs before any RPC", async () => {
    const { fixture, imp } = setup();
    const cases = [
      { action: "preview", scope: "global", kind: "transfer-bundle" },
      { action: "preview", scope: "global", kind: "nope", uploadId: "u" },
      { action: "preview", scope: "card", kind: "transfer-bundle", uploadId: "u" },
      { action: "preview", scope: "global", kind: "settings-bundle", payload: { name: "x.json", text: "not json" } },
    ];
    for (const args of cases) {
      const err = await callErr(imp, args);
      assert.ok(err.errorCode, JSON.stringify(args));
    }
    assert.equal(fixture.hostCallCount(), 0);
  });

  test("settings-bundle preview hashes payload and supports file path under exports", async () => {
    const { fixture, imp } = setup({ rpc: baseTransferRpc() });
    const text = JSON.stringify({ spec: "dsh-tavern.bundle", version: 1, preset: { name: "p" }, systemPrompts: [] });
    const pv = await callOk(imp, { action: "preview", scope: "global", kind: "settings-bundle", payload: { name: "s.dshpreset.json", text } });
    assert.equal(pv.kind, "settings-bundle");
    assert.equal(pv.undoSupported, false);
    assert.equal(pv.contentHash, "sha256:" + sha256(text));
    assert.equal(pv.summary.name, "s.dshpreset.json");
    assert.equal(pv.summary.hasPreset, true);
    assert.deepEqual(fixture.resourceSnapshotFiles(), []);
    assert.deepEqual(fixture.calls.map((c) => c.method), ["getTransferCatalog"]);

    const exportDir = join(fixture.stateDir, "exports", "transfer");
    mkdirSync(exportDir, { recursive: true });
    const file = join(exportDir, "saved.dshpreset.json");
    writeFileSync(file, text);
    const pv2 = await callOk(imp, { action: "preview", scope: "global", kind: "settings-bundle", bundlePath: "exports/transfer/saved.dshpreset.json" });
    assert.equal(pv2.contentHash, pv.contentHash);
    const badPath = await callErr(imp, { action: "preview", scope: "global", kind: "settings-bundle", bundlePath: "../card.json" });
    assert.ok(badPath.errorCode);
  });

  test("apply rejects missing/expired token, content change, and revision change with zero snapshots/writes", async () => {
    const realNow = Date.now;
    let rev = "v1";
    let bundleName = "bundle.zip";
    const fixture = createFixture();
    const imp = byName(buildTools(fixture.ctx), "tavern_transfer_import");
    fixture.setRpc(async (method) => {
      if (method === "getTransferCatalog") return catalog([catalogItem(1)], rev);
      if (method === "previewTransferBundle") {
        return { token: "host-token", bundle: { name: bundleName, createdAt: "2026-12-18T00:00:00Z", source: "mcp", bytes: 42, totals: {}, parts: {}, canApply: true, issues: [] } };
      }
      if (method === "applyTransferBundle") {
        return { ok: true, results: [{ created: [] }], undoToken: "undo-1" };
      }
      throw new Error("unexpected " + method);
    });
    try {
      const pv = await makePreview(imp);
      const callsBefore = fixture.calls.length;

      for (const bad of [
        { action: "apply", scope: "global", kind: "transfer-bundle", confirm: true, expectedRevision: pv.expectedRevision },
        { action: "apply", scope: "global", kind: "transfer-bundle", previewToken: pv.previewToken, expectedRevision: pv.expectedRevision },
        { action: "apply", scope: "global", kind: "transfer-bundle", previewToken: pv.previewToken, confirm: true },
      ]) {
        const err = await callErr(imp, bad);
        assert.ok(err.errorCode, JSON.stringify(bad));
      }
      assert.equal(fixture.calls.length, callsBefore, "no RPC for malformed apply");
      assert.deepEqual(fixture.resourceSnapshotFiles(), []);

      const changed = await callErr(imp, {
        action: "apply", scope: "global", kind: "transfer-bundle", confirm: true,
        previewToken: pv.previewToken, expectedRevision: pv.expectedRevision, contentHash: "sha256:" + "0".repeat(64),
      });
      assert.equal(changed.errorCode, "CONTENT_CHANGED");
      assert.equal(fixture.calls.length, callsBefore);

      bundleName = "bundle-changed.zip";
      const changed2 = await callErr(imp, {
        action: "apply", scope: "global", kind: "transfer-bundle", confirm: true,
        previewToken: pv.previewToken, expectedRevision: pv.expectedRevision,
      });
      assert.equal(changed2.errorCode, "CONTENT_CHANGED");
      assert.equal(writeCalls(fixture).length, 0);
      assert.deepEqual(fixture.resourceSnapshotFiles(), []);
      bundleName = "bundle.zip";

      rev = "v2";
      const conflict = await callErr(imp, {
        action: "apply", scope: "global", kind: "transfer-bundle", confirm: true,
        previewToken: pv.previewToken, expectedRevision: pv.expectedRevision,
      });
      assert.equal(conflict.errorCode, "REVISION_CONFLICT");
      assert.equal(writeCalls(fixture).length, 0);
      assert.deepEqual(fixture.resourceSnapshotFiles(), []);
      rev = "v1";

      Date.now = () => realNow() + 16 * 60 * 1000;
      const expired = await callErr(imp, {
        action: "apply", scope: "global", kind: "transfer-bundle", confirm: true,
        previewToken: pv.previewToken, expectedRevision: pv.expectedRevision,
      });
      assert.equal(expired.errorCode, "PREVIEW_EXPIRED");
      assert.equal(writeCalls(fixture).length, 0);
      assert.deepEqual(fixture.resourceSnapshotFiles(), []);
    } finally {
      Date.now = realNow;
    }
  });

  test("valid transfer-bundle apply snapshots before RPC, verifies after, and is single-use", async () => {
    let applied = false;
    let snapshotCountDuringApply = -1;
    const fixture = createFixture();
    const imp = byName(buildTools(fixture.ctx), "tavern_transfer_import");
    fixture.setRpc(async (method, args) => {
      if (method === "getTransferCatalog") return catalog([catalogItem(1)], applied ? "v2" : "v1");
      if (method === "previewTransferBundle") {
        return { token: "host-token", bundle: { name: "bundle.zip", createdAt: "2026-12-18T00:00:00Z", source: "mcp", bytes: 42, totals: {}, parts: {}, canApply: true, issues: [] } };
      }
      if (method === "applyTransferBundle") {
        assert.deepEqual(args, { token: "host-token", policies: { conflict: "skip" }, selection: { cards: ["card-1"] } });
        snapshotCountDuringApply = fixture.resourceSnapshotFiles().length;
        applied = true;
        return { ok: true, results: [{ created: [{ kind: "cards", title: "角色卡 1", path: "cards/card-1.json" }] }], undoToken: "undo-token-1" };
      }
      throw new Error("unexpected " + method);
    });
    const pv = await makePreview(imp);
    const res = await callOk(imp, {
      action: "apply", scope: "global", kind: "transfer-bundle", confirm: true,
      previewToken: pv.previewToken, expectedRevision: pv.expectedRevision,
      policies: { conflict: "skip" }, selection: { cards: ["card-1"] },
    });
    assert.equal(res.ok, true);
    assert.equal(res.applied, true);
    assert.equal(res.verified, true);
    assert.equal(res.changed, true);
    assert.equal(res.undoSupported, true);
    assert.equal(res.undoToken, "undo-token-1");
    assert.equal(res.revisionBefore, pv.expectedRevision);
    assert.notEqual(res.revisionAfter, pv.expectedRevision);
    assert.deepEqual(res.warnings, []);
    assert.equal(res.snapshotRestorable, false);
    assert.equal(res.snapshotRestoreMode, "host-undo-required");
    const snapEnv = JSON.parse(readFileSync(join(fixture.stateDir, "resource-snapshots", fixture.resourceSnapshotFiles()[0]), "utf8"));
    assert.equal(snapEnv.payload.kind, "transfer-bundle");
    assert.equal(snapEnv.payload.contentHash, pv.contentHash);
    assert.deepEqual(snapEnv.payload.selection, { cards: ["card-1"] });
    assert.deepEqual(snapEnv.payload.policies, { conflict: "skip" });
    assert.equal(snapEnv.payload.summaryBefore.name, "Test Tavern");
    assert.equal(snapEnv.payload.snapshotRestorable, false);
    assert.equal(snapEnv.payload.restore.requiresHostUndo, true);
    assert.ok(!JSON.stringify(snapEnv).includes("host-token"));
    assert.ok(!JSON.stringify(snapEnv).includes("undo-token-1"));
    assert.equal(snapshotCountDuringApply, 1, "snapshot must exist before write RPC");
    const files = fixture.resourceSnapshotFiles();
    assert.equal(files.length, 1);
    const env = fixture.resourceSnapshotEnvelope(files[0]);
    assert.equal(env.domain, "transfer");
    assert.equal(env.scope, "global");
    assert.equal(env.revisionBefore, pv.expectedRevision);
    assert.ok(JSON.stringify(env).includes("\"contentHash\""));

    const writesAfter = writeCalls(fixture).length;
    const replay = await callErr(imp, {
      action: "apply", scope: "global", kind: "transfer-bundle", confirm: true,
      previewToken: pv.previewToken, expectedRevision: pv.expectedRevision,
    });
    assert.ok(replay.errorCode);
    assert.equal(writeCalls(fixture).length, writesAfter);
    assert.equal(fixture.resourceSnapshotFiles().length, 1);
  });

  test("apply failure removes snapshot; large apply results are truncated to budget", async () => {
    const fixture = createFixture();
    const imp = byName(buildTools(fixture.ctx), "tavern_transfer_import");
    let fail = true;
    let applied = false;
    fixture.setRpc(async (method) => {
      if (method === "getTransferCatalog") return catalog([catalogItem(1)], applied ? "v2" : "v1");
      if (method === "previewTransferBundle") {
        return { token: "host-token", bundle: { name: "bundle.zip", createdAt: "2026-12-18T00:00:00Z", source: "mcp", bytes: 42, totals: {}, parts: {}, canApply: true, issues: [] } };
      }
      if (method === "applyTransferBundle") {
        if (fail) throw new HostError("写入冲突", { errorCode: "CONFLICT" });
        applied = true;
        return { ok: true, results: Array.from({ length: 400 }, (_, i) => ({ created: [{ kind: "cards", title: "卡片" + i, path: "cards/" + i + ".json", detail: "d".repeat(300) }] })), undoToken: "undo-token-1" };
      }
      throw new Error("unexpected " + method);
    });
    const pv = await makePreview(imp);
    const failed = await callErr(imp, {
      action: "apply", scope: "global", kind: "transfer-bundle", confirm: true,
      previewToken: pv.previewToken, expectedRevision: pv.expectedRevision,
    });
    assert.ok(failed.errorCode);
    assert.deepEqual(fixture.resourceSnapshotFiles(), [], "snapshot removed after failed write");

    fail = false;
    const pv2 = await makePreview(imp);
    const big = await callOk(imp, {
      action: "apply", scope: "global", kind: "transfer-bundle", confirm: true,
      previewToken: pv2.previewToken, expectedRevision: pv2.expectedRevision,
    });
    assert.equal(big.truncated, true);
    assert.equal(big.verified, true);
    assert.ok(Array.isArray(big.warnings) && big.warnings.length >= 1);
  });

  test("settings-bundle apply uses stored payload, detects content change, snapshots, verifies and has no undo", async () => {
    const fixture = createFixture();
    const imp = byName(buildTools(fixture.ctx), "tavern_transfer_import");
    const text = JSON.stringify({ spec: "dsh-tavern.bundle", version: 1, preset: { name: "p", apiKey: "sk-secret-xyz" }, systemPrompts: [] });
    const changedText = text.replace("\"p\"", "\"q\"");
    let imported = false;
    let seenImport = null;
    let snapshotDuringImport = -1;
    fixture.setRpc(async (method, args) => {
      if (method === "getTransferCatalog") return catalog([catalogItem(1)], imported ? "v2" : "v1");
      if (method === "importSettingsBundle") {
        seenImport = args;
        snapshotDuringImport = fixture.resourceSnapshotFiles().length;
        imported = true;
        return { ok: true, imported: { preset: { name: "p" }, systemPrompts: 0 } };
      }
      throw new Error("unexpected " + method);
    });
    const pv = await callOk(imp, { action: "preview", scope: "global", kind: "settings-bundle", payload: { name: "s.dshpreset.json", text } });
    assert.equal(pv.undoSupported, false);
    const contentChanged = await callErr(imp, {
      action: "apply", scope: "global", kind: "settings-bundle", confirm: true,
      previewToken: pv.previewToken, expectedRevision: pv.expectedRevision,
      payload: { name: "s.dshpreset.json", text: changedText },
    });
    assert.equal(contentChanged.errorCode, "CONTENT_CHANGED");
    assert.deepEqual(fixture.resourceSnapshotFiles(), []);
    assert.equal(writeCalls(fixture).length, 0);

    const res = await callOk(imp, {
      action: "apply", scope: "global", kind: "settings-bundle", confirm: true,
      previewToken: pv.previewToken, expectedRevision: pv.expectedRevision,
      include: { preset: true, systemPrompts: false },
    });
    assert.equal(res.applied, true);
    assert.equal(res.verified, true);
    assert.equal(res.undoSupported, false);
    assert.equal(seenImport.include.preset, true);
    assert.equal(seenImport.include.systemPrompts, false);
    assert.deepEqual(seenImport.payload, { name: "s.dshpreset.json", text });
    assert.equal(snapshotDuringImport, 1);
    assert.equal(fixture.resourceSnapshotFiles().length, 1);
    const files = fixture.resourceSnapshotFiles();
    const envText = readFileSync(join(fixture.stateDir, "resource-snapshots", files[0]), "utf8");
    assert.ok(!envText.includes("sk-secret-xyz"), "actual secret not written into snapshot");
    assert.ok(!envText.includes("sk-secret-xyz"), "secret not written into snapshot");
    const env = JSON.parse(envText);
    assert.equal(env.payload.settingsPayload.content.preset.apiKey, "[redacted]");
    assert.deepEqual(env.payload.include, { preset: true, systemPrompts: false });
    assert.equal(env.payload.snapshotRestorable, false);
    assert.equal(env.payload.restore.fullPriorStateIncluded, false);
    assert.equal(env.payload.restore.byReapply, true);
  });

  test("undo supports transfer-bundle pass-through/verification, skipped warnings and failures", async () => {
    const fixture = createFixture();
    const toolList = buildTools(fixture.ctx);
    const imp = byName(toolList, "tavern_transfer_import");
    const read = byName(toolList, "tavern_transfer_read");
    let undone = false;
    let mode = "ok";
    let snapshotDuringUndo = -1;
    fixture.setRpc(async (method, args) => {
      if (method === "getTransferCatalog") return catalog([catalogItem(1)], undone ? "v2" : "v1");
      if (method === "undoTransferImport") {
        if (mode === "ok") {
          assert.deepEqual(args, { token: "undo-token-1" });
          snapshotDuringUndo = fixture.resourceSnapshotFiles().length;
          undone = true;
          return { ok: true, removed: [{ kind: "cards", title: "角色卡 1", path: "cards/card-1.json" }], skipped: [] };
        }
        if (mode === "skipped") {
          return { ok: true, removed: [], skipped: [{ kind: "cards", title: "角色卡 1", path: "cards/card-1.json", reason: "导入后内容已改动" }] };
        }
        throw new HostError("这次导入已不能撤销", { errorCode: "INVALID_ARGUMENT" });
      }
      throw new Error("unexpected " + method);
    });

    const unsupported = await callErr(imp, {
      action: "undo", scope: "global", kind: "settings-bundle", confirm: true,
      expectedRevision: "sha256:" + "a".repeat(64), undoToken: "u1",
    });
    assert.equal(unsupported.errorCode, "METHOD_NOT_ALLOWED");
    assert.equal(fixture.hostCallCount(), 0);

    const currentRev = (await callOk(read, { action: "catalog", scope: "global" })).expectedRevision;
    const okRes = await callOk(imp, {
      action: "undo", scope: "global", kind: "transfer-bundle", confirm: true,
      expectedRevision: currentRev, undoToken: "undo-token-1",
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.undone, true);
    assert.equal(okRes.undoSupported, true);
    assert.equal(okRes.verified, true);
    assert.deepEqual(okRes.warnings, []);
    assert.equal(okRes.removed, 1);
    assert.equal(snapshotDuringUndo, 1);
    assert.equal(fixture.resourceSnapshotFiles().length, 1);

    const rev2 = (await callOk(read, { action: "catalog", scope: "global" })).expectedRevision;
    assert.notEqual(rev2, currentRev);
    mode = "skipped";
    const skipped = await callOk(imp, {
      action: "undo", scope: "global", kind: "transfer-bundle", confirm: true,
      expectedRevision: rev2, undoToken: "undo-token-2",
    });
    assert.equal(skipped.verified, false);
    assert.equal(skipped.undone, false);
    assert.equal(skipped.undoSupported, true);
    assert.ok(skipped.warnings.some((w) => w.includes("导入后内容已改动")));
    assert.equal(fixture.resourceSnapshotFiles().length, 2);

    mode = "fail";
    const failed = await callOk(imp, {
      action: "undo", scope: "global", kind: "transfer-bundle", confirm: true,
      expectedRevision: rev2, undoToken: "undo-token-3",
    });
    assert.equal(failed.undone, false);
    assert.equal(failed.verified, false);
    assert.equal(failed.undoSupported, true);
    assert.ok(failed.warnings.some((w) => w.includes("不能撤销")));
    assert.equal(fixture.resourceSnapshotFiles().length, 2, "failed undo snapshot removed");
  });
});


describe("transfer regression hardening", () => {
  const transferDirOf = (fixture) => join(fixture.stateDir, "exports", "transfer");

  test("export omits includeImages when caller omits it and documents host defaults/hash limits", async () => {
    const seen = [];
    const { fixture, exp } = setup({
      rpc: async (method, args) => {
        assert.equal(method, "createTransferExport");
        seen.push(args);
        return {};
      },
    });
    await callOk(exp, { action: "create", scope: "global", confirm: true, selection: { cards: true } });
    await callOk(exp, { action: "create", scope: "global", confirm: true, selection: { cards: true }, includeImages: false });
    await callOk(exp, { action: "create", scope: "global", confirm: true, selection: { cards: true }, includeImages: true });
    assert.equal("includeImages" in seen[0], false, "omitted includeImages must preserve host default");
    assert.equal(seen[1].includeImages, false);
    assert.equal(seen[2].includeImages, true);
    assert.equal(fixture.hostCallCount(), 3);

    const exportTool = byName(buildTools({}), "tavern_transfer_export");
    const importTool = byName(buildTools({}), "tavern_transfer_import");
    assert.match(exportTool.inputSchema.properties.includeImages.description, /默认.*true/);
    assert.match(importTool.description, /预览摘要/);
    assert.match(importTool.inputSchema.properties.contentHash.description, /摘要.*原始字节/);
    assert.match(importTool.description, /脱敏.*快照/);
  });

  test("expectedRevision mismatch rejects before preview RPC or local bundle read", async () => {
    const { fixture, imp } = setup({ rpc: baseTransferRpc() });
    const pv = await callOk(imp, { action: "preview", scope: "global", kind: "transfer-bundle", uploadId: "upload-1" });
    const callsBefore = fixture.hostCallCount();
    const wrongRevision = "sha256:" + "c".repeat(64);
    assert.notEqual(wrongRevision, pv.expectedRevision);
    const err = await callErr(imp, {
      action: "apply", scope: "global", kind: "transfer-bundle", confirm: true,
      previewToken: pv.previewToken, expectedRevision: wrongRevision,
    });
    assert.equal(err.errorCode, "REVISION_CONFLICT");
    assert.equal(fixture.hostCallCount(), callsBefore, "no RPC after expectedRevision mismatch");
    assert.deepEqual(fixture.resourceSnapshotFiles(), []);

    const settings = await setup({ rpc: baseTransferRpc() });
    const text = JSON.stringify({ spec: "dsh-tavern.bundle", preset: { name: "p" } });
    const spv = await callOk(settings.imp, {
      action: "preview", scope: "global", kind: "settings-bundle", payload: { name: "s.dshpreset.json", text },
    });
    const callsAfterPreview = settings.fixture.hostCallCount();
    const sErr = await callErr(settings.imp, {
      action: "apply", scope: "global", kind: "settings-bundle", confirm: true,
      previewToken: spv.previewToken, expectedRevision: wrongRevision,
      bundlePath: "does-not-exist.json",
    });
    assert.equal(sErr.errorCode, "REVISION_CONFLICT");
    assert.equal(settings.fixture.hostCallCount(), callsAfterPreview, "no RPC after expectedRevision mismatch");
    assert.deepEqual(settings.fixture.resourceSnapshotFiles(), []);
  });

  test("concurrent settings-bundle apply cannot claim the same preview token twice", async () => {
    const { fixture, imp } = setup();
    const text = JSON.stringify({ spec: "dsh-tavern.bundle", version: 1, preset: { name: "p" }, systemPrompts: [] });
    let imported = false;
    let importCalls = 0;
    let enteredResolve;
    const entered = new Promise((resolve) => { enteredResolve = resolve; });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    fixture.setRpc(async (method) => {
      if (method === "getTransferCatalog") return catalog([catalogItem(1)], imported ? "v2" : "v1");
      if (method === "importSettingsBundle") {
        importCalls += 1;
        enteredResolve();
        await gate;
        imported = true;
        return { ok: true, imported: { preset: { name: "p" }, systemPrompts: 0 } };
      }
      throw new Error("unexpected " + method);
    });
    const pv = await callOk(imp, {
      action: "preview", scope: "global", kind: "settings-bundle", payload: { name: "s.dshpreset.json", text },
    });
    const args = {
      action: "apply", scope: "global", kind: "settings-bundle", confirm: true,
      previewToken: pv.previewToken, expectedRevision: pv.expectedRevision,
    };
    const firstPromise = imp.handler(args);
    await entered;
    let secondErr;
    try {
      secondErr = await callErr(imp, args);
    } finally {
      release();
    }
    const first = await firstPromise;
    assert.ok(!first.isError, "first apply should succeed: " + first.content?.[0]?.text);
    const firstOut = JSON.parse(first.content[0].text);
    assert.equal(firstOut.applied, true);
    assert.equal(secondErr.errorCode, "INVALID_ARGUMENT");
    assert.match(secondErr.message, /并发|正在被应用/);
    assert.equal(importCalls, 1);
    assert.equal(fixture.resourceSnapshotFiles().length, 1);
    assert.equal(fixture.calls.filter((c) => c.method === "importSettingsBundle").length, 1);
  });

  test("catalog pagination advances past a single oversized item instead of stalling", async () => {
    const huge = { ...catalogItem(2), title: "oversize-" + "X".repeat(42000) };
    const { read } = setup({
      rpc: async (method) => {
        if (method === "getTransferCatalog") return catalog([catalogItem(1), huge, catalogItem(3)], "v1");
        throw new Error("unexpected " + method);
      },
    });
    let offset = 0;
    let pages = 0;
    let sawSkipped = false;
    const seen = [];
    while (offset !== null && pages < 10) {
      const page = await callOk(read, { action: "catalog", scope: "global", offset, limit: 10 });
      pages += 1;
      seen.push(...page.items.map((item) => item.id));
      if (page.truncated && page.warnings.some((w) => w.includes("截断") || w.includes("跳过"))) sawSkipped = true;
      if (page.nextOffset !== null) assert.ok(page.nextOffset > offset, "nextOffset must advance");
      offset = page.nextOffset;
    }
    assert.ok(pages < 10, "pagination must terminate");
    assert.equal(offset, null);
    assert.deepEqual(seen, ["card-1", "card-2", "card-3"]);
    assert.equal(sawSkipped, true);
  });

  test("export never overwrites files after collision suffixes are saturated", async () => {
    const payload = Buffer.from("NEW-EXPORT-CONTENT");
    const { fixture, exp } = setup({
      rpc: async (method) => {
        assert.equal(method, "createTransferExport");
        return { filename: "same.zip", base64: payload.toString("base64"), bytes: payload.length };
      },
    });
    const dir = transferDirOf(fixture);
    mkdirSync(dir, { recursive: true });
    const existingNames = ["same.zip"];
    for (let i = 1; i <= 99; i++) existingNames.push(`same-${i}.zip`);
    for (const [i, name] of existingNames.entries()) {
      writeFileSync(join(dir, name), "OLD-" + i);
    }
    const out = await callOk(exp, {
      action: "create", scope: "global", confirm: true, selection: { cards: true },
    });
    assert.ok(!existingNames.includes(out.filename), "new name must avoid saturated suffixes");
    assert.equal(out.verified, true);
    assert.equal(sha256(readFileSync(out.path)), sha256(payload));
    for (const [i, name] of existingNames.entries()) {
      assert.equal(readFileSync(join(dir, name), "utf8"), "OLD-" + i, "existing file overwritten: " + name);
    }
  });

  test("export directory symlink/junction escape is rejected without writes", async () => {
    const fixture = createFixture();
    const outside = join(fixture.stateDir, "outside-target");
    const transferDir = transferDirOf(fixture);
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(fixture.stateDir, "exports"), { recursive: true });
    symlinkSync(outside, transferDir, "junction");
    const exp = byName(buildTools(fixture.ctx), "tavern_transfer_export");
    fixture.setRpc(async (method) => {
      throw new Error("RPC must not be called: " + method);
    });
    const err = await callErr(exp, {
      action: "create", scope: "global", confirm: true, selection: { cards: true },
    });
    assert.ok(err.errorCode);
    assert.equal(fixture.hostCallCount(), 0);
    assert.deepEqual(listFilesRecursive(outside), []);
  });

  test("settings bundlePath read rejects a junction that escapes exports/transfer", async () => {
    const { fixture, imp } = setup();
    const outside = join(fixture.stateDir, "outside-settings");
    const transferDir = transferDirOf(fixture);
    mkdirSync(outside, { recursive: true });
    mkdirSync(transferDir, { recursive: true });
    const text = JSON.stringify({ spec: "dsh-tavern.bundle", version: 1, preset: { name: "p" }, systemPrompts: [] });
    writeFileSync(join(outside, "settings.json"), text);
    symlinkSync(outside, join(transferDir, "linked"), "junction");
    let imported = 0;
    fixture.setRpc(async (method) => {
      if (method === "getTransferCatalog") return catalog([catalogItem(1)], "v1");
      if (method === "importSettingsBundle") { imported += 1; return { ok: true }; }
      throw new Error("unexpected " + method);
    });
    const pv = await callOk(imp, {
      action: "preview", scope: "global", kind: "settings-bundle", payload: { name: "settings.json", text },
    });
    const beforeCalls = fixture.hostCallCount();
    const err = await callErr(imp, {
      action: "apply", scope: "global", kind: "settings-bundle", confirm: true,
      previewToken: pv.previewToken, expectedRevision: pv.expectedRevision,
      bundlePath: join(transferDir, "linked", "settings.json"),
    });
    assert.equal(err.errorCode, "INVALID_ARGUMENT");
    assert.equal(imported, 0);
    assert.deepEqual(fixture.resourceSnapshotFiles(), []);
    assert.equal(fixture.hostCallCount(), beforeCalls);
  });
});
