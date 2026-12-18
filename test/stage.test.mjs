import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { HostError } from "../lib/host.js";
import { domain, tools as stageTools } from "../tools/stage.js";
import { createFixture, cleanupTempDirs } from "./helpers/fixture.mjs";

after(() => cleanupTempDirs());

const RESP_BUDGET = 30720;
const byteLen = (v) => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v), "utf8");
const clone = (v) => structuredClone(v);

function build(ctx) {
  const list = stageTools(ctx);
  return { list, read: list.find((t) => t.name === "tavern_stage_read"), write: list.find((t) => t.name === "tavern_stage_write") };
}
function bodyOf(result) {
  assert.equal(result.isError, undefined);
  return JSON.parse(result.content[0].text);
}
async function reject(promise, code, includes) {
  let error = null;
  try { await promise; } catch (err) { error = err; }
  assert.ok(error, "expected rejection");
  assert.ok(error instanceof HostError || error.errorCode, "expected HostError, got " + String(error));
  assert.equal(error.errorCode, code);
  if (includes) assert.ok(String(error.message).includes(includes), "message missing " + JSON.stringify(includes) + ": " + error.message);
  return error;
}

describe("stage module shape", () => {
  test("exports domain and two tools without touching ctx", () => {
    assert.equal(domain, "stage");
    const list = stageTools({});
    assert.deepEqual(list.map((t) => t.name).sort(), ["tavern_stage_read", "tavern_stage_write"]);
    for (const tool of list) {
      assert.equal(typeof tool.description, "string");
      assert.ok(tool.description.length > 10);
      assert.equal(tool.inputSchema.type, "object");
      assert.equal(typeof tool.handler, "function");
    }
    const read = list.find((t) => t.name === "tavern_stage_read");
    const write = list.find((t) => t.name === "tavern_stage_write");
    assert.deepEqual([...read.inputSchema.properties.action.enum].sort(), ["assets", "engine", "history", "settings", "state"]);
    assert.deepEqual([...write.inputSchema.properties.action.enum].sort(), ["update-engine-config", "update-settings"]);
    assert.deepEqual([...read.inputSchema.properties.scope.enum].sort(), ["global", "session"]);
    assert.deepEqual([...write.inputSchema.properties.scope.enum].sort(), ["global", "session"]);
  });
});

describe("tavern_stage_read guards", () => {
  test("rejects unknown, forbidden and write actions with zero host calls", async () => {
    const fx = createFixture();
    const { read } = build(fx.ctx);
    for (const action of ["install", "enable", "disable", "remove", "cast", "generate", "roll", "turn", "upload", "update-settings", "bogus", undefined]) {
      await reject(read.handler({ action, scope: "global" }), "METHOD_NOT_ALLOWED");
    }
    assert.equal(fx.hostCallCount(), 0);
    assert.equal(fx.resourceSnapshotFiles().length, 0);
  });

  test("requires explicit valid scope and sessionId", async () => {
    const fx = createFixture();
    const { read } = build(fx.ctx);
    await reject(read.handler({ action: "state" }), "METHOD_NOT_ALLOWED");
    await reject(read.handler({ action: "state", scope: "card", card: "cards/a.json" }), "METHOD_NOT_ALLOWED");
    await reject(read.handler({ action: "state", scope: "session" }), "METHOD_NOT_ALLOWED");
    await reject(read.handler({ action: "state", scope: "global", sessionId: "s1" }), "METHOD_NOT_ALLOWED");
    assert.equal(fx.hostCallCount(), 0);
  });

  test("state reads getStageRuntimeStatus and redacts secrets", async () => {
    const fx = createFixture();
    fx.setRpc(async () => ({ enabled: true, label: "stage", apiKey: "FAKE-STAGE-KEY", nested: { token: "FAKE-NESTED-TOKEN", cookie: "FAKE-COOKIE-VALUE", ok: 1 } }));
    const { read } = build(fx.ctx);
    const out = bodyOf(await read.handler({ action: "state", scope: "global" }));
    assert.equal(out.ok, true);
    assert.equal(out.action, "state");
    assert.equal(out.scope, "global");
    assert.equal(out.revisionTracked, false);
    assert.match(out.revision, /^sha256:[0-9a-f]{64}$/);
    assert.equal(out.data.enabled, true);
    assert.deepEqual(out.data.apiKey, { set: true });
    assert.deepEqual(out.data.nested.token, { set: true });
    assert.deepEqual(out.data.nested.cookie, { set: true });
    assert.equal(out.data.nested.ok, 1);
    const text = JSON.stringify(out);
    assert.ok(!text.includes("FAKE-STAGE-KEY"));
    assert.ok(!text.includes("FAKE-NESTED-TOKEN"));
    assert.ok(!text.includes("FAKE-COOKIE-VALUE"));
    assert.deepEqual(fx.calls, [{ method: "getStageRuntimeStatus", args: {} }]);
  });

  test("settings read uses host-native revision and redacts", async () => {
    const fx = createFixture();
    fx.setRpc(async () => ({ values: { enabled: false, level: "balanced", authorization: "Bearer FAKE-BEARER-VALUE" }, revision: "hex-native-1", writable: true }));
    const { read } = build(fx.ctx);
    const out = bodyOf(await read.handler({ action: "settings", scope: "session", sessionId: "sess-1" }));
    assert.equal(out.revision, "hex-native-1");
    assert.equal(out.revisionTracked, true);
    assert.equal(out.sessionId, "sess-1");
    assert.deepEqual(out.data.values.authorization, { set: true });
    assert.ok(!JSON.stringify(out).includes("FAKE-BEARER-VALUE"));
    assert.deepEqual(fx.calls, [{ method: "getAutoCastSettings", args: {} }]);
  });

  test("engine read uses getAssetEngineSettings and redacts judge secrets", async () => {
    const fx = createFixture();
    fx.setRpc(async () => ({ values: { dialogueTheme: "classic", judge: { provider: "openai-compatible", keyName: "JUDGE_KEY", apiKey: "FAKE-JUDGE-KEY" } }, revision: "eng-rev-1", writable: true, live: true }));
    const { read } = build(fx.ctx);
    const out = bodyOf(await read.handler({ action: "engine", scope: "global" }));
    assert.equal(out.revision, "eng-rev-1");
    assert.equal(out.revisionTracked, true);
    assert.deepEqual(out.data.values.judge.apiKey, { set: true });
    assert.equal(out.data.values.judge.keyName, "JUDGE_KEY");
    assert.ok(!JSON.stringify(out).includes("FAKE-JUDGE-KEY"));
    assert.deepEqual(fx.calls, [{ method: "getAssetEngineSettings", args: {} }]);
  });

  test("assets read calls getCgGallery with whitelisted paging params only", async () => {
    const fx = createFixture();
    fx.setRpc(async () => ({ items: [{ id: "cg1", url: "asset://x", token: "FAKE-GALLERY-TOKEN" }], cursor: "c2", total: 2 }));
    const { read } = build(fx.ctx);
    const out = bodyOf(await read.handler({ action: "assets", scope: "session", sessionId: "s-assets", cursor: "c1", limit: 12, source: "all", order: "newest" }));
    assert.equal(out.ok, true);
    assert.equal(out.scope, "session");
    assert.deepEqual(fx.calls, [{ method: "getCgGallery", args: { sessionId: "s-assets", cursor: "c1", limit: 12, source: "all", order: "newest" } }]);
    assert.deepEqual(out.data.items[0].token, { set: true });
    assert.ok(!JSON.stringify(out).includes("FAKE-GALLERY-TOKEN"));
  });

  test("history requires session scope and calls getStageModHistory", async () => {
    const fx = createFixture();
    fx.setRpc(async () => ({ turns: [{ turn: 1, items: [] }], kinds: ["cg"] }));
    const { read } = build(fx.ctx);
    await reject(read.handler({ action: "history", scope: "global" }), "METHOD_NOT_ALLOWED");
    assert.equal(fx.hostCallCount(), 0);
    const out = bodyOf(await read.handler({ action: "history", scope: "session", sessionId: "s-hist" }));
    assert.equal(out.ok, true);
    assert.equal(out.data.turns.length, 1);
    assert.deepEqual(fx.calls, [{ method: "getStageModHistory", args: { sessionId: "s-hist" } }]);
  });

  test("oversized state is shrunk to the 30720 byte budget and marked", async () => {
    const fx = createFixture();
    const big = Array.from({ length: 200 }, (_, i) => ({ id: "item-" + i, text: "舞".repeat(400), apiKey: "FAKE-BIG-KEY-" + i }));
    fx.setRpc(async () => ({ enabled: true, big }));
    const { read } = build(fx.ctx);
    const result = await read.handler({ action: "state", scope: "global" });
    assert.ok(byteLen(result.content[0].text) <= RESP_BUDGET);
    const out = bodyOf(result);
    assert.equal(out.truncated, true);
    assert.equal(out.ok, true);
    assert.ok(!result.content[0].text.includes("FAKE-BIG-KEY-0"));
  });

  test("rejects unknown extra params before host calls", async () => {
    const fx = createFixture();
    const { read } = build(fx.ctx);
    await reject(read.handler({ action: "state", scope: "global", handler: "callPluginHandler" }), "INVALID_ARGUMENT");
    await reject(read.handler({ action: "state", scope: "global", path: "cards/a.json" }), "METHOD_NOT_ALLOWED");
    await reject(read.handler({ action: "state", scope: "global", card: "a" }), "METHOD_NOT_ALLOWED");
    await reject(read.handler({ action: "assets", scope: "global", limit: 0 }), "INVALID_ARGUMENT");
    assert.equal(fx.hostCallCount(), 0);
  });
});

describe("tavern_stage_write guards", () => {
  test("rejects forbidden/unknown actions and invalid scope with zero host calls or snapshots", async () => {
    const fx = createFixture();
    const { write } = build(fx.ctx);
    for (const action of ["generate", "cast", "upload", "start", "roll", "turn", "install", "bogus", undefined]) {
      await reject(write.handler({ action, scope: "global", confirm: true, expectedRevision: "r", patch: { enabled: true } }), "METHOD_NOT_ALLOWED");
    }
    await reject(write.handler({ action: "update-settings", expectedRevision: "r", confirm: true, patch: { enabled: true } }), "METHOD_NOT_ALLOWED");
    await reject(write.handler({ action: "update-settings", scope: "card", card: "cards/a.json", expectedRevision: "r", confirm: true, patch: { enabled: true } }), "METHOD_NOT_ALLOWED");
    await reject(write.handler({ action: "update-settings", scope: "session", expectedRevision: "r", confirm: true, patch: { enabled: true } }), "METHOD_NOT_ALLOWED");
    assert.equal(fx.hostCallCount(), 0);
    assert.equal(fx.resourceSnapshotFiles().length, 0);
  });

  test("requires confirm:true, expectedRevision and a non-secret whitelisted patch before any host call", async () => {
    const fx = createFixture();
    const { write } = build(fx.ctx);
    await reject(write.handler({ action: "update-settings", scope: "global", expectedRevision: "r1", patch: { enabled: true } }), "METHOD_NOT_ALLOWED", "pass confirm:true");
    await reject(write.handler({ action: "update-settings", scope: "global", confirm: true, expectedRevision: "r1", config: { enabled: true } }), "INVALID_ARGUMENT");
    await reject(write.handler({ action: "update-settings", scope: "session", sessionId: "s1", confirm: true, expectedRevision: "r1", patch: { enabled: true }, card: "a" }), "INVALID_ARGUMENT");
    await reject(write.handler({ action: "update-settings", scope: "session", sessionId: "s1", confirm: true, expectedRevision: "r1", patch: { enabled: true }, path: "cards/a.json" }), "INVALID_ARGUMENT");
    await reject(write.handler({ action: "update-settings", scope: "session", sessionId: "s1", expectedRevision: "r1", patch: { enabled: true } }), "METHOD_NOT_ALLOWED", "pass confirm:true");
    await reject(write.handler({ action: "update-settings", scope: "global", confirm: true, patch: { enabled: true } }), "METHOD_NOT_ALLOWED");
    await reject(write.handler({ action: "update-settings", scope: "global", confirm: true, expectedRevision: 12, patch: { enabled: true } }), "INVALID_ARGUMENT");
    await reject(write.handler({ action: "update-settings", scope: "global", confirm: true, expectedRevision: "r1", patch: { enabled: true, apiKey: "FAKE-WRITE-KEY" } }), "METHOD_NOT_ALLOWED");
    await reject(write.handler({ action: "update-settings", scope: "global", confirm: true, expectedRevision: "r1", patch: { enabled: "not-bool" } }), "INVALID_ARGUMENT");
    await reject(write.handler({ action: "update-settings", scope: "global", confirm: true, expectedRevision: "r1", patch: { unknownKey: 1 } }), "INVALID_ARGUMENT");
    await reject(write.handler({ action: "update-settings", scope: "global", confirm: true, expectedRevision: "r1", patch: {} }), "INVALID_ARGUMENT");
    await reject(write.handler({ action: "update-engine-config", scope: "global", confirm: true, expectedRevision: "r1", patch: { judge: { apiKey: "FAKE-JUDGE-WRITE-KEY" } } }), "METHOD_NOT_ALLOWED");
    let error = null;
    try { await write.handler({ action: "update-settings", scope: "global", confirm: true, expectedRevision: "r1", patch: { apiKey: "FAKE-WRITE-KEY" } }); } catch (e) { error = e; }
    assert.ok(!String(error.message).includes("FAKE-WRITE-KEY"));
    error = null;
    try { await write.handler({ action: "update-engine-config", scope: "global", confirm: true, expectedRevision: "r1", patch: { judge: { apiKey: "FAKE-JUDGE-WRITE-KEY" } } }); } catch (e) { error = e; }
    assert.ok(!String(error.message).includes("FAKE-JUDGE-WRITE-KEY"));
    assert.equal(fx.hostCallCount(), 0);
    assert.equal(fx.resourceSnapshotFiles().length, 0);
  });

  test("update-settings writes through snapshot, host CAS and verified re-read", async () => {
    const fx = createFixture();
    let state = { values: { enabled: false, level: "balanced", sprites: true, voices: true, music: false }, revision: "rev-1", writable: true };
    fx.setRpc(async (method, args) => {
      if (method === "getAutoCastSettings") return clone(state);
      if (method === "saveAutoCastSettings") {
        assert.equal(args.expectedRevision, "rev-1");
        assert.deepEqual(args.patch, { enabled: true, level: "aggressive" });
        state = { values: { ...state.values, ...args.patch }, revision: "rev-2", writable: true };
        return { values: clone(state.values), revision: state.revision, writable: true };
      }
      throw new Error("unexpected rpc " + method);
    });
    const { write } = build(fx.ctx);
    const out = bodyOf(await write.handler({ action: "update-settings", scope: "global", confirm: true, expectedRevision: "rev-1", patch: { enabled: true, level: "aggressive" } }));
    assert.equal(out.ok, true);
    assert.equal(out.action, "update-settings");
    assert.equal(out.scope, "global");
    assert.equal(out.revisionBefore, "rev-1");
    assert.equal(out.revisionAfter, "rev-2");
    assert.equal(out.revisionTracked, true);
    assert.equal(out.changed, true);
    assert.equal(out.verified, true);
    assert.equal(out.undoSupported, false);
    assert.ok(out.warnings.length >= 1);
    assert.ok(out.warnings.some((w) => w.includes("撤销") || w.toLowerCase().includes("undo")));
    assert.equal(typeof out.bytesBefore, "number");
    assert.equal(typeof out.bytesAfter, "number");
    assert.equal(out.rawEqual, false);
    assert.deepEqual(fx.calls.map((c) => c.method), ["getAutoCastSettings", "saveAutoCastSettings", "getAutoCastSettings"]);
    const files = fx.resourceSnapshotFiles();
    assert.equal(files.length, 1);
    const env = fx.resourceSnapshotEnvelope(files[0]);
    assert.equal(env.domain, "stage");
    assert.equal(env.revisionBefore, "rev-1");
    assert.equal(env.payload.values?.enabled ?? env.payload.data?.values?.enabled, false);
    assert.equal(out.snapshot, env.stamp);
  });

  test("update-settings revision conflict makes zero snapshots and zero writes", async () => {
    const fx = createFixture();
    fx.setRpc(async (method) => {
      if (method === "getAutoCastSettings") return { values: { enabled: false }, revision: "rev-current", writable: true };
      throw new Error("unexpected rpc " + method);
    });
    const { write } = build(fx.ctx);
    await reject(write.handler({ action: "update-settings", scope: "global", confirm: true, expectedRevision: "rev-stale", patch: { enabled: true } }), "REVISION_CONFLICT", "rev-current");
    assert.deepEqual(fx.calls.map((c) => c.method), ["getAutoCastSettings"]);
    assert.equal(fx.resourceSnapshotFiles().length, 0);
  });

  test("update-settings removes the snapshot when the host write fails", async () => {
    const fx = createFixture();
    fx.setRpc(async (method) => {
      if (method === "getAutoCastSettings") return { values: { enabled: false }, revision: "rev-1", writable: true };
      if (method === "saveAutoCastSettings") throw new HostError("host write failed", { errorCode: "HOST_FAILED" });
      throw new Error("unexpected rpc " + method);
    });
    const { write } = build(fx.ctx);
    await reject(write.handler({ action: "update-settings", scope: "global", confirm: true, expectedRevision: "rev-1", patch: { enabled: true } }), "HOST_FAILED");
    assert.equal(fx.resourceSnapshotFiles().length, 0);
  });

  test("update-settings reports verified:false and warnings when re-read does not reflect the patch", async () => {
    const fx = createFixture();
    fx.setRpc(async (method) => {
      if (method === "getAutoCastSettings") return { values: { enabled: false }, revision: "rev-1", writable: true };
      if (method === "saveAutoCastSettings") return { values: { enabled: false }, revision: "rev-1", writable: true };
      throw new Error("unexpected rpc " + method);
    });
    const { write } = build(fx.ctx);
    const out = bodyOf(await write.handler({ action: "update-settings", scope: "global", confirm: true, expectedRevision: "rev-1", patch: { enabled: true } }));
    assert.equal(out.verified, false);
    assert.equal(out.changed, false);
    assert.equal(out.undoSupported, false);
    assert.ok(out.warnings.length >= 2);
    assert.equal(fx.resourceSnapshotFiles().length, 1);
  });

  test("update-engine-config snapshots, writes and verifies non-secret engine config", async () => {
    const fx = createFixture();
    let values = { schemaVersion: 1, dialogueTheme: "classic", judge: { provider: "unset", keyName: "" }, dialogue: { enabled: true } };
    let revision = "eng-1";
    fx.setRpc(async (method, args) => {
      if (method === "getAssetEngineSettings") return { values: clone(values), revision, writable: true, live: true };
      if (method === "saveAssetEngineSettings") {
        assert.equal(args.expectedRevision, "eng-1");
        if (args.patch.judge) values = { ...values, judge: { ...values.judge, ...args.patch.judge } };
        if (args.patch.dialogueTheme) values = { ...values, dialogueTheme: args.patch.dialogueTheme };
        revision = "eng-2";
        return { values: clone(values), revision, writable: true, live: true };
      }
      throw new Error("unexpected rpc " + method);
    });
    const { write } = build(fx.ctx);
    const out = bodyOf(await write.handler({
      action: "update-engine-config", scope: "global", confirm: true, expectedRevision: "eng-1",
      patch: { dialogueTheme: "crt", judge: { provider: "openai-compatible", keyName: "JUDGE_KEY", model: "m" } },
    }));
    assert.equal(out.ok, true);
    assert.equal(out.action, "update-engine-config");
    assert.equal(out.verified, true);
    assert.equal(out.changed, true);
    assert.equal(out.revisionBefore, "eng-1");
    assert.equal(out.revisionAfter, "eng-2");
    assert.equal(out.revisionTracked, true);
    assert.equal(out.undoSupported, false);
    assert.equal(fx.resourceSnapshotFiles().length, 1);
    assert.deepEqual(fx.calls.map((c) => c.method), ["getAssetEngineSettings", "saveAssetEngineSettings", "getAssetEngineSettings"]);
    assert.deepEqual(fx.calls[1].args, { patch: { dialogueTheme: "crt", judge: { provider: "openai-compatible", keyName: "JUDGE_KEY", model: "m" } }, expectedRevision: "eng-1" });
  });

  test("update-engine-config rejects forbidden/schema keys before host calls", async () => {
    const fx = createFixture();
    const { write } = build(fx.ctx);
    await reject(write.handler({ action: "update-engine-config", scope: "session", sessionId: "s1", confirm: true, expectedRevision: "e1", patch: { schemaVersion: 2 } }), "INVALID_ARGUMENT");
    await reject(write.handler({ action: "update-engine-config", scope: "global", confirm: true, expectedRevision: "e1", patch: { importPreset: {} } }), "INVALID_ARGUMENT");
    await reject(write.handler({ action: "update-engine-config", scope: "global", expectedRevision: "e1", patch: { dialogueTheme: "crt" } }), "METHOD_NOT_ALLOWED", "pass confirm:true");
    assert.equal(fx.hostCallCount(), 0);
    assert.equal(fx.resourceSnapshotFiles().length, 0);
  });
});
