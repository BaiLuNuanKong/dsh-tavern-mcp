import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { HostError } from "../lib/host.js";
import { stateRevision } from "../lib/guards.js";
import * as presetAdmin from "../tools/preset-admin.js";
import { createFixture, cleanupTempDirs, listFilesRecursive, assertInsideDir } from "./helpers/fixture.mjs";

after(() => cleanupTempDirs());

const RESP_BUDGET = 30720;
const TOOL_NAME = "tavern_preset_admin";
const byteLen = (value) => Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");

const tool = (() => {
  assert.equal(presetAdmin.domain, "preset");
  const tools = presetAdmin.tools({});
  assert.ok(Array.isArray(tools));
  assert.equal(tools.length, 1);
  const found = tools.find((t) => t.name === TOOL_NAME);
  assert.ok(found, "tavern_preset_admin tool is registered");
  assert.equal(typeof found.handler, "function");
  return found;
})();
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

function makeHarness(options = {}) {
  const fx = createFixture(options.fixture ?? {});
  activeTool = presetAdmin.tools(fx.ctx).find((t) => t.name === TOOL_NAME);
  const presets = new Map();
  for (const [p, d] of Object.entries(options.presets ?? {})) {
    presets.set(p, {
      path: p,
      name: d.name ?? p,
      title: d.title ?? d.name ?? p,
      revision: d.revision ?? "rev-" + p,
      text: d.text ?? JSON.stringify({ name: d.name ?? p, prompts: [] }),
      detailExtra: d.detailExtra,
    });
  }
  let activePresetPath = options.activePresetPath ?? null;
  const sessions = { ...(options.sessions ?? {}) };
  const unsupported = new Set(options.unsupported ?? []);
  const writes = [];
  const calls = [];
  const origResetCalls = fx.resetCalls;
  fx.resetCalls = () => { origResetCalls(); calls.length = 0; };

  const presetPathForName = (name) => {
    const base = String(name).split(/[\\/]/).pop().trim();
    const parsed = base.replace(/\.[^.]*$/, "");
    return "presets/" + (parsed || "未命名预设") + ".json";
  };
  const catalogItem = (p, d) => ({
    path: p, title: d.title, name: d.name, valid: true, recognized: true,
    generationCompatible: true, promptCount: 0, revision: d.revision,
  });
  const detailOf = (d) => ({
    path: d.path, name: d.name, title: d.title, revision: d.revision, valid: true, recognized: true,
    ...(d.detailExtra ? { detailExtra: d.detailExtra } : {}),
  });

  async function rpc(method, args = {}) {
    calls.push({ method, args });
    if (unsupported.has(method)) throw new Error("未知方法: " + method);
    switch (method) {
      case "listPresets":
        return {
          presets: [...presets.values()].map((d) => catalogItem(d.path, d)),
          activePresetPath,
          activePresetTitle: activePresetPath ? (presets.get(activePresetPath)?.title ?? "") : "",
        };
      case "getPreset": {
        const d = presets.get(args.path);
        if (!d) throw new Error("预设不存在: " + args.path);
        return { preset: detailOf(d) };
      }
      case "exportPreset": {
        const d = presets.get(args.path);
        if (!d) throw new Error("预设不存在: " + args.path);
        return { name: d.name, text: d.text };
      }
      case "importPreset": {
        writes.push(method);
        const payload = args.payload ?? {};
        if (typeof payload.text !== "string" || payload.text.trim() === "") throw new Error("预设文件为空");
        try { JSON.parse(payload.text); } catch { throw new Error("预设文件无效"); }
        const p = presetPathForName(payload.name || "未命名预设.json");
        if (presets.has(p)) throw new Error("文件已存在: " + p);
        const d = { path: p, name: payload.name.replace(/\.[^.]*$/, "") || "未命名预设", title: payload.name.replace(/\.[^.]*$/, "") || "未命名预设", revision: "rev-imported", text: payload.text };
        presets.set(p, d);
        return { preset: detailOf(d) };
      }
      case "deletePreset": {
        writes.push(method);
        if (!presets.has(args.path)) throw new Error("预设不存在: " + args.path);
        presets.delete(args.path);
        if (activePresetPath === args.path) activePresetPath = null;
        return { removed: args.path };
      }
      case "renameResource": {
        writes.push(method);
        const oldPath = args.path;
        const d = presets.get(oldPath);
        if (!d) throw new Error("预设不存在: " + oldPath);
        if (typeof args.name !== "string" || /[\\/:*?"<>|]/.test(args.name) || /^\.+$/.test(args.name)) throw new Error("文件名不合法: " + args.name);
        const base = args.name.trim();
        const newPath = "presets/" + (/\.json$/i.test(base) ? base : base.replace(/\.[^.]*$/, "") + ".json");
        if (newPath !== oldPath && presets.has(newPath)) throw new Error("文件已存在: " + newPath);
        presets.delete(oldPath);
        d.path = newPath;
        presets.set(newPath, d);
        if (activePresetPath === oldPath) activePresetPath = newPath;
        return { resource: { oldPath, path: newPath } };
      }
      case "selectPreset": {
        writes.push(method);
        if (args.path === "") {
          activePresetPath = null;
          return { activePresetPath: null };
        }
        if (!presets.has(args.path)) throw new Error("预设不存在: " + args.path);
        activePresetPath = args.path;
        return { activePresetPath };
      }
      case "applyConversationPreset": {
        writes.push(method);
        if (options.applyError) throw new Error(options.applyError);
        if (typeof args.sessionId !== "string" || !args.sessionId) throw new Error("sessionId required");
        if (!presets.has(args.path)) throw new Error("预设不存在: " + args.path);
        if (options.applyRuntime === null) return { runtimePreset: null };
        const d = presets.get(args.path);
        return { runtimePreset: options.applyRuntime ?? { id: args.path, name: d.name } };
      }
      case "previewPresetConversion": {
        if (!presets.has(args.path)) throw new Error("预设不存在: " + args.path);
        return { preview: options.preview ?? { presetPath: args.path, orderGroupIndex: args.orderGroupIndex ?? 0, summary: "ok" } };
      }
      default:
        throw new Error("未知方法: " + method);
    }
  }

  fx.setRpc(rpc);
  return {
    fx, presets, writes, calls, presetPathForName,
    getActive: () => activePresetPath,
    setActive: (v) => { activePresetPath = v; },
  };
}

test("module exports preset domain and tavern_preset_admin with documented required fields", () => {
  assert.equal(TOOL_NAME, "tavern_preset_admin");
  const schema = tool.inputSchema;
  assert.equal(schema.type, "object");
  assert.deepEqual([...schema.required].sort(), ["action", "scope"]);
  assert.deepEqual([...schema.properties.action.enum].sort(), ["apply-session", "delete", "export", "import", "preview-conversion", "rename", "select"]);
  assert.deepEqual([...schema.properties.scope.enum].sort(), ["global", "session"]);
  assert.match(tool.description, /预设/);
  assert.doesNotThrow(() => presetAdmin.tools({}));
});

test("rejects missing/illegal scope and scope-action mismatches before host calls or snapshots", async () => {
  const h = makeHarness({ presets: { "presets/a.json": { name: "a" } } });
  await callErr({}, "METHOD_NOT_ALLOWED", /action/i);
  await callErr({ action: "nope", scope: "global" }, "METHOD_NOT_ALLOWED", /action/i);
  await callErr({ action: "export", presetPath: "presets/a.json" }, "METHOD_NOT_ALLOWED", /scope/i);
  await callErr({ action: "export", scope: "card", card: "cards/c.json", presetPath: "presets/a.json" }, "METHOD_NOT_ALLOWED", /scope/i);
  await callErr({ action: "export", scope: "session", sessionId: "s1", presetPath: "presets/a.json" }, "METHOD_NOT_ALLOWED", /scope/i);
  await callErr({ action: "apply-session", scope: "global", sessionId: "s1", presetPath: "presets/a.json", expectedRevision: "rev-a", confirm: true }, "METHOD_NOT_ALLOWED", /scope/i);
  await callErr({ action: "apply-session", scope: "session", presetPath: "presets/a.json", expectedRevision: "rev-a", confirm: true }, "METHOD_NOT_ALLOWED", /sessionId/i);
  await callErr({ action: "select", scope: "global", sessionId: "s1", presetPath: "presets/a.json", expectedRevision: "r", confirm: true }, "METHOD_NOT_ALLOWED", /scope/i);
  await callErr({ action: "export", scope: "global", path: "presets/a.json" }, "METHOD_NOT_ALLOWED", /scope/i);
  assert.equal(h.fx.hostCallCount(), 0);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);
  assert.deepEqual(listFilesRecursive(h.fx.resourcesDir), []);
});

test("import requires confirm and expectedRevision:null and rejects invalid payload/secret keys before host calls", async () => {
  const h = makeHarness();
  const base = { action: "import", scope: "global", payload: { name: "new.json", text: JSON.stringify({ name: "new", prompts: [] }) }, expectedRevision: null, confirm: true };
  const noConfirm = { ...base };
  delete noConfirm.confirm;
  await callErr(noConfirm, "METHOD_NOT_ALLOWED", /pass confirm:true/);
  const noRev = { ...base };
  delete noRev.expectedRevision;
  await callErr(noRev, "METHOD_NOT_ALLOWED", /expectedRevision/i);
  await callErr({ ...base, expectedRevision: "rev-existing" }, "REVISION_CONFLICT");
  await callErr({ ...base, payload: { name: "new.json", text: "" } }, "INVALID_ARGUMENT", /text|空/i);
  await callErr({ ...base, payload: { name: "new.json", text: "{bad" } }, "INVALID_ARGUMENT", /JSON/i);
  await callErr({ ...base, payload: { name: "..\\evil.json", text: "{}" } }, "INVALID_ARGUMENT", /name/i);
  await callErr({ ...base, payload: { name: "new.json", text: "{}", token: "abc" } }, "METHOD_NOT_ALLOWED", /secret|credential/i);
  await callErr({ ...base, cookie: "sid=1" }, "METHOD_NOT_ALLOWED", /secret|credential/i);
  assert.equal(h.fx.hostCallCount(), 0);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);
});

test("import collision returns REVISION_CONFLICT with zero write/snapshot", async () => {
  const h = makeHarness({ presets: { "presets/dup.json": { name: "dup" } } });
  await callErr({ action: "import", scope: "global", payload: { name: "dup.json", text: "{}" }, expectedRevision: null, confirm: true }, "REVISION_CONFLICT", /expected|null|dup/i);
  assert.deepEqual(h.calls.map((c) => c.method), ["listPresets"]);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);
  assert.deepEqual(listFilesRecursive(h.fx.resourcesDir), []);
});

test("import success saves snapshot, forwards payload, re-reads and verifies preset", async () => {
  const h = makeHarness();
  const payload = { name: "new.json", text: JSON.stringify({ name: "new", prompts: [{ content: "hi" }] }) };
  const out = await callOk({ action: "import", scope: "global", payload, expectedRevision: null, confirm: true });
  assert.equal(out.ok, true);
  assert.equal(out.action, "import");
  assert.equal(out.path, "presets/new.json");
  assert.equal(out.revisionBefore, null);
  assert.equal(out.revisionAfter, "rev-imported");
  assert.equal(out.changed, true);
  assert.equal(out.verified, true);
  assert.equal(out.undoSupported, false);
  assert.equal(out.revisionTracked, false);
  assert.ok(out.warnings.some((w) => /revision/.test(w)));
  assert.deepEqual(h.writes, ["importPreset"]);
  assert.deepEqual(h.calls.map((c) => c.method), ["listPresets", "importPreset", "getPreset"]);
  assert.deepEqual(h.calls[1].args, { payload });
  const files = h.fx.resourceSnapshotFiles();
  assert.equal(files.length, 1);
  const env = h.fx.resourceSnapshotEnvelope(files[0]);
  assert.equal(env.domain, "preset");
  assert.equal(env.target, "presets/new.json");
  assert.equal(env.scope, "global");
  assert.equal(env.revisionBefore, null);
  assert.deepEqual(listFilesRecursive(h.fx.resourcesDir), []);
});

test("export writes large preset artifact only under stateDir/exports/presets with path/hash/bytes and no snapshot", async () => {
  const huge = "Z".repeat(60000) + '"}}';
  const text = JSON.stringify({ name: "huge", prompts: [], blob: "Z".repeat(60000) });
  const h = makeHarness({ presets: { "presets/huge.json": { name: "huge", revision: "rev-huge", text } } });
  const beforeResources = listFilesRecursive(h.fx.resourcesDir);
  const out = await callOk({ action: "export", scope: "global", presetPath: "presets/huge.json" });
  assert.equal(out.ok, true);
  assert.equal(out.scope, "global");
  assert.equal(out.name, "huge");
  assert.ok(out.path && out.path.length < 1024);
  assert.ok(resolve(out.path).startsWith(resolve(h.fx.stateDir, "exports")));
  assertInsideDir(join(h.fx.stateDir, "exports"), out.path);
  assert.ok(existsSync(out.path));
  const data = readFileSync(out.path);
  assert.equal(out.bytes, data.length);
  assert.equal(out.bytes, Buffer.byteLength(text, "utf8"));
  assert.ok(out.bytes > RESP_BUDGET);
  assert.equal(out.sha256, createHash("sha256").update(data).digest("hex"));
  assert.ok(!JSON.stringify(out).includes(huge), "receipt must not include exported preset text");
  assert.equal("text" in out, false);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);
  assert.deepEqual(h.calls.map((c) => c.method), ["exportPreset"]);
  assert.deepEqual(listFilesRecursive(h.fx.resourcesDir), beforeResources);
});

test("delete requires confirm/revision, snapshots preset, re-reads and verifies absence", async () => {
  const h = makeHarness({ presets: { "presets/del.json": { name: "del", revision: "rev-del" } } });
  const base = { action: "delete", scope: "global", presetPath: "presets/del.json", confirm: true, expectedRevision: "rev-del" };
  const noConfirm = { ...base };
  delete noConfirm.confirm;
  await callErr(noConfirm, "METHOD_NOT_ALLOWED", /pass confirm:true/);
  const noRev = { ...base };
  delete noRev.expectedRevision;
  await callErr(noRev, "METHOD_NOT_ALLOWED", /expectedRevision/i);
  await callErr({ ...base, expectedRevision: "bad" }, "REVISION_CONFLICT", /bad|rev-del/);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);

  h.fx.resetCalls();
  const out = await callOk(base);
  assert.equal(out.ok, true);
  assert.equal(out.action, "delete");
  assert.equal(out.revisionBefore, "rev-del");
  assert.equal(out.revisionAfter, null);
  assert.equal(out.changed, true);
  assert.equal(out.verified, true);
  assert.equal(out.undoSupported, false);
  assert.deepEqual(h.writes, ["deletePreset"]);
  assert.deepEqual(h.calls.map((c) => c.method), ["getPreset", "deletePreset", "getPreset"]);
  const files = h.fx.resourceSnapshotFiles();
  assert.equal(files.length, 1);
  const env = h.fx.resourceSnapshotEnvelope(files[0]);
  assert.equal(env.domain, "preset");
  assert.equal(env.target, "presets/del.json");
  assert.equal(env.scope, "global");
  assert.deepEqual(listFilesRecursive(h.fx.resourcesDir), []);
});

test("delete verification failure retains snapshot and reports verified:false", async () => {
  const h = makeHarness({ presets: { "presets/stuck.json": { name: "stuck", revision: "rev-stuck" } } });
  const orig = h.fx.host.rpc;
  h.fx.setRpc(async (method, args) => {
    if (method === "deletePreset") { h.writes.push(method); return { removed: args.path }; }
    if (method === "getPreset") { const d = h.presets.get(args.path); if (!d) throw new Error("预设不存在: " + args.path); return { preset: { path: d.path, name: d.name, title: d.title, revision: d.revision } }; }
    return await orig(method, args);
  });
  const out = await callOk({ action: "delete", scope: "global", presetPath: "presets/stuck.json", expectedRevision: "rev-stuck", confirm: true });
  assert.equal(out.verified, false);
  assert.ok(out.warnings.some((w) => /写后验证失败|删除|仍可/.test(w)));
  assert.equal(out.changed, true);
  assert.equal(h.fx.resourceSnapshotFiles().length, 1);
});

test("failed write RPC removes snapshot; missing host method maps to METHOD_NOT_ALLOWED with zero filesystem writes", async () => {
  const h = makeHarness({ presets: { "presets/fail.json": { name: "fail", revision: "rev-fail" } }, unsupported: ["deletePreset"] });
  const before = listFilesRecursive(h.fx.resourcesDir);
  const err = await callErr({ action: "delete", scope: "global", presetPath: "presets/fail.json", expectedRevision: "rev-fail", confirm: true }, "METHOD_NOT_ALLOWED", /未知方法|unknown|method/i);
  assert.ok(err instanceof HostError);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);
  assert.deepEqual(listFilesRecursive(h.fx.resourcesDir), before);
  assert.equal(h.presets.has("presets/fail.json"), true);

  const h2 = makeHarness({ presets: { "presets/fail.json": { name: "fail", revision: "rev-fail" } } });
  h2.fx.setRpc(async (method) => {
    if (method === "getPreset") return { preset: { path: "presets/fail.json", name: "fail", title: "fail", revision: "rev-fail" } };
    if (method === "deletePreset") throw new Error("backend unavailable");
    throw new Error("unexpected");
  });
  await callErr({ action: "delete", scope: "global", presetPath: "presets/fail.json", expectedRevision: "rev-fail", confirm: true }, "HOST_ERROR", /backend unavailable/);
  assert.deepEqual(h2.fx.resourceSnapshotFiles(), []);
});

test("snapshot failure aborts before delete RPC", async () => {
  const h = makeHarness({ presets: { "presets/big.json": { name: "big", revision: "rev-big", detailExtra: { blob: "X".repeat(500) } } }, fixture: { resourceMaxBytes: 64 } });
  await callErr({ action: "delete", scope: "global", presetPath: "presets/big.json", expectedRevision: "rev-big", confirm: true }, "SNAPSHOT_FAILED");
  assert.deepEqual(h.writes, []);
  assert.equal(h.presets.has("presets/big.json"), true);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);
});

test("rename validates name/revision, updates path via renameResource and verifies new/old", async () => {
  const h = makeHarness({ presets: { "presets/old.json": { name: "old", revision: "rev-old" } } });
  await callErr({ action: "rename", scope: "global", presetPath: "presets/old.json", name: "../escape.json", expectedRevision: "rev-old", confirm: true }, "INVALID_ARGUMENT", /name/i);
  assert.deepEqual(h.writes, []);
  const out = await callOk({ action: "rename", scope: "global", presetPath: "presets/old.json", name: "new.json", expectedRevision: "rev-old", confirm: true });
  assert.equal(out.ok, true);
  assert.equal(out.action, "rename");
  assert.equal(out.oldPath, "presets/old.json");
  assert.equal(out.path, "presets/new.json");
  assert.equal(out.verified, true);
  assert.equal(out.undoSupported, false);
  const call = h.calls.find((c) => c.method === "renameResource");
  assert.deepEqual(call.args, { path: "presets/old.json", name: "new.json" });
  assert.equal(h.presets.has("presets/new.json"), true);
  assert.equal(h.presets.has("presets/old.json"), false);
  const env = h.fx.resourceSnapshotEnvelope(h.fx.resourceSnapshotFiles()[0]);
  assert.equal(env.domain, "preset");
  assert.equal(env.target, "presets/old.json");
  assert.equal(env.scope, "global");
});

test("select global requires confirm + virtual active revision, snapshots active pointer and verifies catalog", async () => {
  const h = makeHarness({ presets: { "presets/a.json": { name: "a", revision: "rev-a" }, "presets/b.json": { name: "b", revision: "rev-b" } }, activePresetPath: "presets/a.json" });
  const expected = stateRevision({ activePresetPath: "presets/a.json" });
  const base = { action: "select", scope: "global", presetPath: "presets/b.json", expectedRevision: expected, confirm: true };
  const noConfirm = { ...base };
  delete noConfirm.confirm;
  await callErr(noConfirm, "METHOD_NOT_ALLOWED", /pass confirm:true/);
  const noRev = { ...base };
  delete noRev.expectedRevision;
  await callErr(noRev, "METHOD_NOT_ALLOWED", /expectedRevision/i);
  await callErr({ ...base, expectedRevision: "wrong" }, "REVISION_CONFLICT");
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);

  h.fx.resetCalls();
  const out = await callOk(base);
  assert.equal(out.ok, true);
  assert.equal(out.action, "select");
  assert.equal(out.revisionBefore, expected);
  assert.equal(out.revisionTracked, false);
  assert.equal(out.changed, true);
  assert.equal(out.verified, true);
  assert.equal(out.summaryBefore.activePresetPath, "presets/a.json");
  assert.equal(out.summaryAfter.activePresetPath, "presets/b.json");
  assert.deepEqual(h.writes, ["selectPreset"]);
  assert.deepEqual(h.calls.map((c) => c.method), ["listPresets", "selectPreset", "listPresets"]);
  const env = h.fx.resourceSnapshotEnvelope(h.fx.resourceSnapshotFiles()[0]);
  assert.equal(env.domain, "preset");
  assert.equal(env.target, "active-preset");
  assert.equal(env.scope, "global");
  assert.equal(h.getActive(), "presets/b.json");

  const clearOut = await callOk({ action: "select", scope: "global", presetPath: "", expectedRevision: out.revisionAfter, confirm: true });
  assert.equal(clearOut.summaryAfter.activePresetPath, null);
  assert.equal(clearOut.verified, true);
  assert.equal(h.getActive(), null);
});

test("apply-session requires sessionId, confirm, expectedRevision and presetPath; verifies runtimePreset id and preset revision", async () => {
  const h = makeHarness({ presets: { "presets/p.json": { name: "My Preset", revision: "rev-p" } } });
  const base = { action: "apply-session", scope: "session", sessionId: "s1", presetPath: "presets/p.json", expectedRevision: "rev-p", confirm: true };
  const noConfirm = { ...base };
  delete noConfirm.confirm;
  await callErr(noConfirm, "METHOD_NOT_ALLOWED", /pass confirm:true/);
  const noRev = { ...base };
  delete noRev.expectedRevision;
  await callErr(noRev, "METHOD_NOT_ALLOWED", /expectedRevision/i);
  await callErr({ ...base, expectedRevision: "stale" }, "REVISION_CONFLICT", /stale|rev-p/);
  await callErr({ ...base, presetPath: "" }, "INVALID_ARGUMENT", /presetPath/i);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);

  h.fx.resetCalls();
  const out = await callOk(base);
  assert.equal(out.ok, true);
  assert.equal(out.action, "apply-session");
  assert.equal(out.scope, "session");
  assert.equal(out.sessionId, "s1");
  assert.equal(out.presetPath, "presets/p.json");
  assert.equal(out.revisionBefore, "rev-p");
  assert.equal(out.revisionAfter, "rev-p");
  assert.equal(out.revisionTracked, true);
  assert.equal(out.changed, true);
  assert.equal(out.verified, true);
  assert.equal(out.undoSupported, false);
  assert.equal(out.runtimePreset.id, "presets/p.json");
  assert.equal(out.runtimePreset.name, "My Preset");
  assert.deepEqual(h.writes, ["applyConversationPreset"]);
  assert.deepEqual(h.calls.map((c) => c.method), ["getPreset", "applyConversationPreset", "getPreset"]);
  assert.deepEqual(h.calls[1].args, { sessionId: "s1", path: "presets/p.json" });
  const files = h.fx.resourceSnapshotFiles();
  assert.equal(files.length, 1);
  const env = h.fx.resourceSnapshotEnvelope(files[0]);
  assert.equal(env.domain, "preset");
  assert.equal(env.target, "presets/p.json");
  assert.equal(env.scope, "session:s1");
});

test("apply-session maps host concurrency error to REVISION_CONFLICT, removes snapshot, and missing method to METHOD_NOT_ALLOWED", async () => {
  const h = makeHarness({ presets: { "presets/p.json": { name: "p", revision: "rev-p" } }, applyError: "当前游戏已变化，请刷新后重试" });
  await callErr({ action: "apply-session", scope: "session", sessionId: "s1", presetPath: "presets/p.json", expectedRevision: "rev-p", confirm: true }, "REVISION_CONFLICT", /刷新后重试|当前游戏已变化/);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);
  assert.equal(h.presets.has("presets/p.json"), true);

  const h2 = makeHarness({ presets: { "presets/p.json": { name: "p", revision: "rev-p" } }, unsupported: ["applyConversationPreset"] });
  const before = listFilesRecursive(h2.fx.resourcesDir);
  await callErr({ action: "apply-session", scope: "session", sessionId: "s1", presetPath: "presets/p.json", expectedRevision: "rev-p", confirm: true }, "METHOD_NOT_ALLOWED", /未知方法|unknown|method/i);
  assert.deepEqual(h2.fx.resourceSnapshotFiles(), []);
  assert.deepEqual(listFilesRecursive(h2.fx.resourcesDir), before);
});

test("apply-session reports unverified when host returns runtimePreset with wrong id or null", async () => {
  const h1 = makeHarness({ presets: { "presets/p.json": { name: "p", revision: "rev-p" } }, applyRuntime: { id: "presets/other.json", name: "other" } });
  const out1 = await callOk({ action: "apply-session", scope: "session", sessionId: "s1", presetPath: "presets/p.json", expectedRevision: "rev-p", confirm: true });
  assert.equal(out1.verified, false);
  assert.ok(out1.warnings.some((w) => /runtimePreset|写后验证失败/.test(w)));
  assert.equal(h1.fx.resourceSnapshotFiles().length, 1);

  const h2 = makeHarness({ presets: { "presets/p.json": { name: "p", revision: "rev-p" } }, applyRuntime: null });
  const out2 = await callOk({ action: "apply-session", scope: "session", sessionId: "s1", presetPath: "presets/p.json", expectedRevision: "rev-p", confirm: true });
  assert.equal(out2.verified, false);
  assert.equal(h2.fx.resourceSnapshotFiles().length, 1);
});

test("preview-conversion is read-only, needs no confirm/revision, validates orderGroupIndex, and bounds large preview", async () => {
  const h = makeHarness({ presets: { "presets/p.json": { name: "p", revision: "rev-p" } } });
  const small = await callOk({ action: "preview-conversion", scope: "global", presetPath: "presets/p.json", orderGroupIndex: 2 });
  assert.equal(small.ok, true);
  assert.equal(small.action, "preview-conversion");
  assert.equal(small.scope, "global");
  assert.equal(small.orderGroupIndex, 2);
  assert.deepEqual(small.preview, { presetPath: "presets/p.json", orderGroupIndex: 2, summary: "ok" });
  assert.deepEqual(h.calls.map((c) => c.method), ["previewPresetConversion"]);
  assert.deepEqual(h.calls[0].args, { path: "presets/p.json", orderGroupIndex: 2 });
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);

  await callErr({ action: "preview-conversion", scope: "global", presetPath: "presets/p.json", orderGroupIndex: -1 }, "INVALID_ARGUMENT", /orderGroupIndex/i);
  await callErr({ action: "preview-conversion", scope: "global", presetPath: "presets/p.json", orderGroupIndex: "1" }, "INVALID_ARGUMENT", /orderGroupIndex/i);
  await callErr({ action: "preview-conversion", scope: "global", presetPath: "presets/../x.json" }, "INVALID_ARGUMENT", /presetPath/i);
  assert.equal(h.calls.length, 1);

  const bigHarness = makeHarness({ presets: { "presets/p.json": { name: "p", revision: "rev-p" } }, preview: { blob: "P".repeat(100000) } });
  const big = await callOk({ action: "preview-conversion", scope: "global", presetPath: "presets/p.json" });
  assert.equal(big.ok, true);
  assert.ok(byteLen(JSON.stringify(big)) <= RESP_BUDGET);
  assert.ok(!JSON.stringify(big).includes("P".repeat(8192)), "large preview must be truncated");
  assert.deepEqual(bigHarness.writes, []);
  assert.deepEqual(bigHarness.fx.resourceSnapshotFiles(), []);
});

test("preview-conversion missing host method normalizes to METHOD_NOT_ALLOWED with zero writes", async () => {
  const h = makeHarness({ presets: { "presets/p.json": { name: "p", revision: "rev-p" } }, unsupported: ["previewPresetConversion"] });
  const before = listFilesRecursive(h.fx.resourcesDir);
  await callErr({ action: "preview-conversion", scope: "global", presetPath: "presets/p.json" }, "METHOD_NOT_ALLOWED", /未知方法|unknown|method/i);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(listFilesRecursive(h.fx.resourcesDir), before);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);
});

test("rename normalizes non-json and extensionless targets to .json before host RPC", async () => {
  const h = makeHarness({
    presets: {
      "presets/first.json": { name: "first", revision: "rev-first" },
      "presets/second.json": { name: "second", revision: "rev-second" },
    },
  });
  const first = await callOk({ action: "rename", scope: "global", presetPath: "presets/first.json", name: "renamed.txt", expectedRevision: "rev-first", confirm: true });
  assert.equal(first.ok, true);
  assert.equal(first.path, "presets/renamed.json");
  assert.equal(first.verified, true);
  const firstCall = h.calls.find((c) => c.method === "renameResource");
  assert.deepEqual(firstCall.args, { path: "presets/first.json", name: "renamed.json" });

  const second = await callOk({ action: "rename", scope: "global", presetPath: "presets/second.json", name: "plain", expectedRevision: "rev-second", confirm: true });
  assert.equal(second.path, "presets/plain.json");
  assert.equal(second.verified, true);
  const renameCalls = h.calls.filter((c) => c.method === "renameResource");
  assert.deepEqual(renameCalls.at(-1).args, { path: "presets/second.json", name: "plain.json" });
});

test("preview-conversion bounds multibyte preview JSON within 30720 UTF-8 bytes", async () => {
  const rows = Array.from({ length: 40 }, () => ({ blob: "汉".repeat(1024) }));
  const h = makeHarness({ presets: { "presets/p.json": { name: "p", revision: "rev-p" } }, preview: { rows } });
  const out = await callOk({ action: "preview-conversion", scope: "global", presetPath: "presets/p.json" });
  assert.ok(out.truncated === true || out.ok === true, "oversized response is either truncated or a full ok receipt");
  assert.ok(byteLen(JSON.stringify(out)) <= RESP_BUDGET);
  assert.ok(!JSON.stringify(out).includes("汉".repeat(8192)), "large multibyte preview must be truncated");
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.fx.resourceSnapshotFiles(), []);
});
