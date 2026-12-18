import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { HostError } from "../lib/host.js";
import { fitResponse } from "../lib/plugin-adapters.js";
import { domain, tools as pluginTools } from "../tools/plugins.js";
import { createFixture, cleanupTempDirs } from "./helpers/fixture.mjs";

after(() => cleanupTempDirs());

const RESP_BUDGET = 30720;
const byteLen = (v) => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v), "utf8");
const clone = (v) => structuredClone(v);
const sha256Re = /^sha256:[0-9a-f]{64}$/;

function build(ctx) {
  const list = pluginTools(ctx);
  return { list, read: list.find((t) => t.name === "tavern_plugin_read"), write: list.find((t) => t.name === "tavern_plugin_write") };
}
function bodyOf(result) {
  assert.equal(result.isError, undefined);
  return JSON.parse(result.content[0].text);
}
async function reject(promise, code, includes) {
  let error = null;
  try { await promise; } catch (err) { error = err; }
  assert.ok(error, "expected rejection");
  assert.equal(error.errorCode, code, "unexpected error: " + String(error && error.message));
  if (includes) assert.ok(String(error.message).includes(includes), "message missing " + JSON.stringify(includes) + ": " + error.message);
  return error;
}
const FORBIDDEN = ["install", "enable", "disable", "remove", "cast", "generate", "roll", "turn"];

describe("plugin module shape and list", () => {
  test("exports domain and two tools without touching ctx", () => {
    assert.equal(domain, "plugin");
    const list = pluginTools({});
    assert.deepEqual(list.map((t) => t.name).sort(), ["tavern_plugin_read", "tavern_plugin_write"]);
    for (const tool of list) {
      assert.equal(typeof tool.description, "string");
      assert.ok(tool.description.length > 10);
      assert.equal(typeof tool.handler, "function");
      assert.deepEqual([...tool.inputSchema.properties.scope.enum].sort(), ["card", "global", "session"]);
    }
    const read = list.find((t) => t.name === "tavern_plugin_read");
    const write = list.find((t) => t.name === "tavern_plugin_write");
    assert.deepEqual([...read.inputSchema.properties.action.enum].sort(), ["config", "list", "state", "variables"]);
    assert.deepEqual([...write.inputSchema.properties.action.enum].sort(), ["set-variables", "update-config"]);
  });

  test("list works for every scope without host calls and names whitelisted plugins", async () => {
    const fx = createFixture();
    const { read } = build(fx.ctx);
    for (const scopeArgs of [{ scope: "global" }, { scope: "session", sessionId: "s1" }, { scope: "card", card: "cards/hero.json" }]) {
      const out = bodyOf(await read.handler({ action: "list", ...scopeArgs }));
      assert.equal(out.ok, true);
      assert.equal(out.action, "list");
      assert.equal(out.scope, scopeArgs.scope);
      assert.match(out.revision, sha256Re);
      assert.equal(out.revisionTracked, false);
      const ids = out.plugins.map((p) => p.id);
      for (const id of ["narrative-damper", "fate-dice", "plot-compass", "side-director", "variables"]) assert.ok(ids.includes(id), "missing plugin " + id);
    }
    assert.equal(fx.hostCallCount(), 0);
    assert.equal(fx.resourceSnapshotFiles().length, 0);
  });
});

describe("tavern_plugin_read scope and whitelist guards", () => {
  test("requires explicit valid scope", async () => {
    const fx = createFixture();
    const { read } = build(fx.ctx);
    await reject(read.handler({ action: "state", plugin: "fate-dice" }), "METHOD_NOT_ALLOWED");
    await reject(read.handler({ action: "state", plugin: "fate-dice", scope: "session" }), "METHOD_NOT_ALLOWED");
    await reject(read.handler({ action: "state", plugin: "fate-dice", scope: "global", sessionId: "s1" }), "METHOD_NOT_ALLOWED");
    await reject(read.handler({ action: "state", plugin: "fate-dice", scope: "card", card: "../evil.json" }), "METHOD_NOT_ALLOWED");
    await reject(read.handler({ action: "list", scope: "global", card: "cards/a.json" }), "METHOD_NOT_ALLOWED");
    assert.equal(fx.hostCallCount(), 0);
  });

  test("forbidden and unknown actions/plugins/handlers are METHOD_NOT_ALLOWED with zero host calls or snapshots", async () => {
    const fx = createFixture();
    const { read, write } = build(fx.ctx);
    for (const action of [...FORBIDDEN, "exec", "bogus", undefined]) {
      await reject(read.handler({ action, plugin: "fate-dice", scope: "session", sessionId: "s1" }), "METHOD_NOT_ALLOWED");
      await reject(write.handler({ action, plugin: "fate-dice", scope: "session", sessionId: "s1", confirm: true, expectedRevision: "r", config: { rule: "coc" } }), "METHOD_NOT_ALLOWED");
    }
    for (const plugin of ["unknown-plugin", "install", "enable", "disable", "remove", "cast", "generate", "roll", "turn"]) {
      await reject(read.handler({ action: "config", plugin, scope: "global" }), "METHOD_NOT_ALLOWED");
      await reject(write.handler({ action: "update-config", plugin, scope: "global", confirm: true, expectedRevision: "r", config: { x: 1 } }), "METHOD_NOT_ALLOWED");
    }
    await reject(read.handler({ action: "config", plugin: "narrative-damper", scope: "global", handler: "setNarrativeDamperKey" }), "METHOD_NOT_ALLOWED");
    await reject(read.handler({ action: "config", plugin: "narrative-damper", scope: "global", handler: "updateNarrativeDamperSettings" }), "METHOD_NOT_ALLOWED");
    await reject(write.handler({ action: "update-config", plugin: "narrative-damper", scope: "session", sessionId: "s1", confirm: true, expectedRevision: "r", handler: "setNarrativeDamperKey", config: { provider: "x" } }), "METHOD_NOT_ALLOWED");
    await reject(write.handler({ action: "update-config", plugin: "fate-dice", scope: "global", confirm: true, expectedRevision: "r", handler: "fate-dice:reroll-turn", config: {} }), "METHOD_NOT_ALLOWED");
    await reject(write.handler({ action: "update-config", plugin: "side-director", scope: "session", sessionId: "s1", confirm: true, expectedRevision: "r", handler: "dsh-tavern-story-director/send", config: { message: "hi" } }), "METHOD_NOT_ALLOWED");
    await reject(write.handler({ action: "update-config", plugin: "plot-compass", scope: "global", confirm: true, expectedRevision: "r", handler: "plot-compass:generate", config: {} }), "METHOD_NOT_ALLOWED");
    await reject(read.handler({ action: "state", plugin: "fate-dice", scope: "global", config: {} }), "INVALID_ARGUMENT");
    assert.equal(fx.hostCallCount(), 0);
    assert.equal(fx.resourceSnapshotFiles().length, 0);
  });

  test("narrative-damper config read redacts key/apiKey and never leaks rotated secrets", async () => {
    const fx = createFixture();
    let secret = "FAKE-DAMPER-KEY-ONE";
    let token = "FAKE-DAMPER-TOKEN-ONE";
    fx.setRpc(async (method) => {
      assert.equal(method, "getNarrativeDamperSettings");
      return {
        config: { provider: "openai-compatible", baseUrl: "https://example.invalid/v1", model: "m1", apiKey: secret, token, maxTokens: 1024 },
        credential: { configured: true, source: "stored", keyName: "NARRATIVE_DAMPER_KEY" },
        endpointUrl: "https://example.invalid/v1/chat",
      };
    });
    const { read } = build(fx.ctx);
    const first = bodyOf(await read.handler({ action: "config", plugin: "narrative-damper", scope: "global" }));
    assert.equal(first.ok, true);
    assert.equal(first.plugin, "narrative-damper");
    assert.equal(first.handler, "getNarrativeDamperSettings");
    assert.equal(first.revisionTracked, false);
    assert.match(first.revision, sha256Re);
    assert.deepEqual(first.data.config.apiKey, { set: true });
    assert.deepEqual(first.data.config.token, { set: true });
    assert.equal(first.data.config.model, "m1");
    assert.equal(first.data.credential.configured, true);
    const text1 = JSON.stringify(first);
    assert.ok(!text1.includes("FAKE-DAMPER-KEY-ONE"));
    assert.ok(!text1.includes("FAKE-DAMPER-TOKEN-ONE"));
    assert.deepEqual(fx.calls, [{ method: "getNarrativeDamperSettings", args: {} }]);
    // Host config rotates the secret: still redacted, never echoed.
    secret = "FAKE-DAMPER-KEY-TWO";
    token = "FAKE-DAMPER-TOKEN-TWO";
    const second = bodyOf(await read.handler({ action: "config", plugin: "narrative-damper", scope: "global" }));
    const text2 = JSON.stringify(second);
    assert.ok(!text2.includes("FAKE-DAMPER-KEY-TWO"));
    assert.ok(!text2.includes("FAKE-DAMPER-TOKEN-TWO"));
    assert.ok(!text2.includes("FAKE-DAMPER-KEY-ONE"));
    assert.deepEqual(second.data.config.apiKey, { set: true });
    assert.deepEqual(second.data.config.token, { set: true });
    // state read maps to the same whitelisted core RPC
    const stateOut = bodyOf(await read.handler({ action: "state", plugin: "narrative-damper", scope: "session", sessionId: "s1" }));
    assert.equal(stateOut.action, "state");
    assert.deepEqual(stateOut.data.config.apiKey, { set: true });
    assert.equal(fx.calls.length, 3);
  });

  test("fate-dice session state goes through the whitelisted handler and redacts", async () => {
    const fx = createFixture();
    fx.setRpc(async (method, args) => {
      assert.equal(method, "callPluginHandler");
      assert.deepEqual(args, { name: "fate-dice:workbench", args: { gameId: "s-fate" } });
      return { result: { ok: true, name: "fate-dice", rule: "d20", settings: { rule: "d20", autoCheck: true, apiKey: "FAKE-FATE-KEY" }, lastRoll: null } };
    });
    const { read } = build(fx.ctx);
    const out = bodyOf(await read.handler({ action: "state", plugin: "fate-dice", scope: "session", sessionId: "s-fate" }));
    assert.equal(out.ok, true);
    assert.equal(out.plugin, "fate-dice");
    assert.equal(out.handler, "fate-dice:workbench");
    assert.equal(out.data.rule, "d20");
    assert.deepEqual(out.data.settings.apiKey, { set: true });
    assert.equal(out.revisionTracked, false);
    assert.match(out.revision, sha256Re);
    assert.ok(!JSON.stringify(out).includes("FAKE-FATE-KEY"));
  });

  test("fate-dice global read passes no gameId and oversized result shrinks under budget", async () => {
    const fx = createFixture();
    fx.setRpc(async (method, args) => {
      assert.equal(method, "callPluginHandler");
      assert.deepEqual(args, { name: "fate-dice:workbench", args: {} });
      return { result: { ok: true, blob: "骰".repeat(40000), rule: "d20" } };
    });
    const { read } = build(fx.ctx);
    const result = await read.handler({ action: "config", plugin: "fate-dice", scope: "global" });
    assert.ok(byteLen(result.content[0].text) <= RESP_BUDGET);
    const out = bodyOf(result);
    assert.equal(out.truncated, true);
    assert.equal(out.ok, true);
  });

  test("plot-compass and side-director reads use exact whitelisted handlers", async () => {
    const fx = createFixture();
    fx.setRpc(async (method, args) => {
      assert.equal(method, "callPluginHandler");
      if (args.name === "plot-compass:state") {
        assert.deepEqual(args.args, { gameId: "s-plot" });
        return { result: { ok: true, plotCompass: { goal: "save the city", preferences: { tone: "dark" } } } };
      }
      if (args.name === "dsh-tavern-story-director/state") {
        assert.deepEqual(args.args, { gameId: "s-side" });
        return { result: { phase: "idle", characters: [{ name: "Alice" }] } };
      }
      if (args.name === "dsh-tavern-story-director/models") {
        assert.deepEqual(args.args, { gameId: "s-side" });
        return { result: { catalog: [{ id: "m1" }] } };
      }
      throw new Error("unexpected handler " + args.name);
    });
    const { read } = build(fx.ctx);
    const plot = bodyOf(await read.handler({ action: "config", plugin: "plot-compass", scope: "session", sessionId: "s-plot" }));
    assert.equal(plot.handler, "plot-compass:state");
    assert.equal(plot.data.plotCompass.goal, "save the city");
    await reject(read.handler({ action: "state", plugin: "plot-compass", scope: "global" }), "METHOD_NOT_ALLOWED");
    const side = bodyOf(await read.handler({ action: "state", plugin: "side-director", scope: "session", sessionId: "s-side" }));
    assert.equal(side.plugin, "side-director");
    assert.equal(side.handler, "dsh-tavern-story-director/state");
    assert.equal(side.data.phase, "idle");
    const models = bodyOf(await read.handler({ action: "config", plugin: "side-director", scope: "session", sessionId: "s-side", handler: "dsh-tavern-story-director/models" }));
    assert.equal(models.data.catalog[0].id, "m1");
    assert.equal(fx.calls.length, 3);
  });

  test("variables read is paged, key-sorted and redacted", async () => {
    const fx = createFixture();
    fx.setRpc(async (method, args) => {
      assert.equal(method, "getSession");
      assert.deepEqual(args, { sessionId: "s-vars" });
      return { view: { id: "s-vars", messages: [{ swipeId: 0, variables: [{ zeta: 4, alpha: { x: 1 }, beta: 2, delta: 5, gamma: "Bearer FAKE-BEARER-VALUE", apiKey: "FAKE-VAR-KEY" }] }] } };
    });
    const { read } = build(fx.ctx);
    const page1 = bodyOf(await read.handler({ action: "variables", plugin: "variables", scope: "session", sessionId: "s-vars", offset: 0, limit: 2 }));
    assert.equal(page1.ok, true);
    assert.equal(page1.action, "variables");
    assert.equal(page1.plugin, "variables");
    assert.equal(page1.total, 6);
    assert.deepEqual(page1.target, { messageId: 0, swipeId: 0 });
    assert.equal(page1.found, true);
    assert.equal(page1.offset, 0);
    assert.equal(page1.limit, 2);
    assert.equal(page1.nextOffset, 2);
    assert.equal(page1.truncated, true);
    assert.deepEqual(page1.entries.map((e) => e.key), ["alpha", "apiKey"]);
    assert.deepEqual(page1.entries[0].value, { x: 1 });
    assert.deepEqual(page1.entries[1].value, { set: true });
    assert.match(page1.revision, sha256Re);
    assert.ok(!JSON.stringify(page1).includes("FAKE-VAR-KEY"));
    // default plugin when action=variables
    const page3 = bodyOf(await read.handler({ action: "variables", scope: "session", sessionId: "s-vars", offset: 4, limit: 2 }));
    assert.deepEqual(page3.entries.map((e) => e.key), ["gamma", "zeta"]);
    assert.equal(page3.entries[0].value, "[redacted]");
    assert.equal(page3.entries[1].value, 4);
    assert.equal(page3.nextOffset, null);
    assert.equal(page3.truncated, false);
    assert.ok(!JSON.stringify(page3).includes("FAKE-BEARER-VALUE"));
    assert.equal(fx.calls.length, 2);
  });

  test("variables read validates paging, rejects non-session scope without host calls", async () => {
    const fx = createFixture();
    const { read } = build(fx.ctx);
    await reject(read.handler({ action: "variables", scope: "session", sessionId: "s1", offset: -1, limit: 10 }), "INVALID_ARGUMENT");
    await reject(read.handler({ action: "variables", scope: "session", sessionId: "s1", offset: 0, limit: 0 }), "INVALID_ARGUMENT");
    await reject(read.handler({ action: "variables", scope: "session", sessionId: "s1", limit: 500 }), "INVALID_ARGUMENT");
    await reject(read.handler({ action: "variables", scope: "session", sessionId: "s1", messageId: -1 }), "INVALID_ARGUMENT");
    await reject(read.handler({ action: "variables", scope: "session", sessionId: "s1", swipeId: 10000 }), "INVALID_ARGUMENT");
    await reject(read.handler({ action: "variables", plugin: "variables", scope: "global" }), "METHOD_NOT_ALLOWED", "scope=session");
    await reject(read.handler({ action: "variables", plugin: "variables", scope: "card", card: "cards/hero.json" }), "METHOD_NOT_ALLOWED", "scope=session");
    assert.equal(fx.hostCallCount(), 0);
  });

  test("variables read targets explicit message/swipe projection and warns when variables are absent", async () => {
    const fx = createFixture();
    const view = { id: "s-target", messages: [
      { swipeId: 1, variables: [{ n: 1 }, { n: 11 }] },
      { swipeId: 0, variables: [] },
      { swipeId: 0 },
    ], tavernHelper: { messages: [{ swipes_data: "not-object" }, { swipes_data: "not-object" }, { swipes_data: [{ n: 31 }, { n: 32 }] }] } };
    fx.setRpc(async (method, args) => {
      assert.equal(method, "getSession");
      assert.deepEqual(args, { sessionId: "s-target" });
      return { view };
    });
    const { read } = build(fx.ctx);
    const explicit = bodyOf(await read.handler({ action: "variables", scope: "session", sessionId: "s-target", messageId: 0, swipeId: 1 }));
    assert.deepEqual(explicit.target, { messageId: 0, swipeId: 1 });
    assert.equal(explicit.found, true);
    assert.deepEqual(explicit.entries, [{ key: "n", value: 11 }]);
    const latest = bodyOf(await read.handler({ action: "variables", scope: "session", sessionId: "s-target" }));
    assert.deepEqual(latest.target, { messageId: 2, swipeId: 0 });
    assert.equal(latest.found, true);
    assert.equal(latest.total, 1);
    assert.equal(latest.entries.find((e) => e.key === "n").value, 31);
    const missing = bodyOf(await read.handler({ action: "variables", scope: "session", sessionId: "s-target", messageId: 1 }));
    assert.deepEqual(missing.target, { messageId: 1, swipeId: 0 });
    assert.equal(missing.found, false);
    assert.deepEqual(missing.entries, []);
    assert.ok(missing.warnings.some((w) => w.includes("未找到")));
    await reject(read.handler({ action: "variables", scope: "session", sessionId: "s-target", messageId: 9 }), "INVALID_ARGUMENT");
  });

  test("variables read keeps huge values within the response budget", async () => {
    const fx = createFixture();
    fx.setRpc(async () => ({ view: { id: "s-big", messages: [{ swipeId: 0, variables: [{ a: 1, big: "y".repeat(60000), z: 2 }] }] } }));
    const { read } = build(fx.ctx);
    const result = await read.handler({ action: "variables", scope: "session", sessionId: "s-big", offset: 0, limit: 200 });
    assert.ok(byteLen(result.content[0].text) <= RESP_BUDGET);
    const out = bodyOf(result);
    assert.equal(out.ok, true);
    const raw = result.content[0].text;
    assert.ok(raw.length < 40000);
    const bigEntry = out.entries?.find((e) => e.key === "big");
    assert.ok(bigEntry, "big entry should be present or truncated preview");
    assert.ok(JSON.stringify(bigEntry).length < 12000);
  });
});

describe("tavern_plugin_write guards", () => {
  test("rejects invalid scope, missing confirm, missing/invalid expectedRevision and reserved config keys before host calls", async () => {
    const fx = createFixture();
    const { write } = build(fx.ctx);
    await reject(write.handler({ action: "update-config", plugin: "narrative-damper", expectedRevision: "r", config: { model: "x" } }), "METHOD_NOT_ALLOWED");
    await reject(write.handler({ action: "update-config", plugin: "narrative-damper", scope: "global", expectedRevision: "r", config: { model: "x" } }), "METHOD_NOT_ALLOWED", "pass confirm:true");
    await reject(write.handler({ action: "update-config", plugin: "narrative-damper", scope: "session", sessionId: "s1", expectedRevision: "r", config: { model: "x" } }), "METHOD_NOT_ALLOWED", "pass confirm:true");
    await reject(write.handler({ action: "update-config", plugin: "narrative-damper", scope: "global", confirm: true, config: { model: "x" } }), "METHOD_NOT_ALLOWED");
    await reject(write.handler({ action: "update-config", plugin: "narrative-damper", scope: "global", confirm: true, expectedRevision: null, config: { model: "x" } }), "INVALID_ARGUMENT");
    await reject(write.handler({ action: "update-config", plugin: "narrative-damper", scope: "global", confirm: true, expectedRevision: "r", config: {} }), "INVALID_ARGUMENT");
    await reject(write.handler({ action: "update-config", plugin: "narrative-damper", scope: "global", confirm: true, expectedRevision: "r", config: { model: "x", apiKey: "FAKE-CONFIG-KEY" } }), "METHOD_NOT_ALLOWED");
    await reject(write.handler({ action: "update-config", plugin: "narrative-damper", scope: "global", confirm: true, expectedRevision: "r", config: { model: "Bearer FAKE-CONFIG-KEY" } }), "METHOD_NOT_ALLOWED");
    await reject(write.handler({ action: "update-config", plugin: "fate-dice", scope: "global", confirm: true, expectedRevision: "r", config: { rule: "d20", token: "FAKE-CONFIG-TOKEN" } }), "METHOD_NOT_ALLOWED");
    await reject(write.handler({ action: "update-config", plugin: "fate-dice", scope: "global", confirm: true, expectedRevision: "r", config: { gameId: "other", rule: "d20" } }), "INVALID_ARGUMENT");
    await reject(write.handler({ action: "set-variables", scope: "session", sessionId: "s1", confirm: true, expectedRevision: "r", variables: { apiKey: "FAKE-VARS-KEY" } }), "METHOD_NOT_ALLOWED");
    await reject(write.handler({ action: "set-variables", scope: "session", sessionId: "s1", expectedRevision: "r", variables: { hp: 20 } }), "METHOD_NOT_ALLOWED", "pass confirm:true");
    await reject(write.handler({ action: "set-variables", scope: "session", sessionId: "s1", confirm: true, variables: { hp: 20 } }), "METHOD_NOT_ALLOWED");
    await reject(write.handler({ action: "set-variables", scope: "session", sessionId: "s1", confirm: true, expectedRevision: "r", variables: {} }), "INVALID_ARGUMENT");
    await reject(write.handler({ action: "set-variables", scope: "card", card: "cards/a.json", confirm: true, expectedRevision: "r", variables: { hp: 20 } }), "METHOD_NOT_ALLOWED");
    await reject(write.handler({ action: "set-variables", scope: "global", confirm: true, expectedRevision: "r", variables: { hp: 20 } }), "METHOD_NOT_ALLOWED");
    let error = null;
    try { await write.handler({ action: "set-variables", scope: "session", sessionId: "s1", confirm: true, expectedRevision: "r", variables: { apiKey: "FAKE-VARS-KEY" } }); } catch (e) { error = e; }
    assert.ok(!String(error.message).includes("FAKE-VARS-KEY"));
    assert.equal(fx.hostCallCount(), 0);
    assert.equal(fx.resourceSnapshotFiles().length, 0);
  });

  test("plot-compass multi-handler write requires an explicit whitelisted handler", async () => {
    const fx = createFixture();
    const { write } = build(fx.ctx);
    await reject(write.handler({ action: "update-config", plugin: "plot-compass", scope: "session", sessionId: "s1", expectedRevision: "r", config: { model: "m2" } }), "METHOD_NOT_ALLOWED");
    await reject(write.handler({ action: "update-config", plugin: "plot-compass", scope: "global", confirm: true, expectedRevision: "r", handler: "plot-compass:set-model", config: { model: "m2" } }), "METHOD_NOT_ALLOWED");
    assert.equal(fx.hostCallCount(), 0);
  });
});

describe("tavern_plugin_write flows", () => {
  test("narrative-damper update-config snapshots redacted state, writes non-secret patch and verifies", async () => {
    const fx = createFixture();
    let apiKey = "FAKE-DAMPER-KEY-ONE";
    let token = "FAKE-DAMPER-TOKEN-ONE";
    let config = { provider: "openai-compatible", baseUrl: "https://example.invalid/v1", model: "m1", temperature: 0.2, apiKey, token };
    let updates = 0;
    fx.setRpc(async (method, args) => {
      if (method === "getNarrativeDamperSettings") {
        return { config: clone(config), credential: { configured: true, source: "stored", keyName: "NARRATIVE_DAMPER_KEY" }, endpointUrl: "https://example.invalid/v1/chat" };
      }
      if (method === "updateNarrativeDamperSettings") {
        updates += 1;
        assert.deepEqual(args, { patch: { model: "m2", temperature: 0.7 } });
        config = { ...config, ...args.patch };
        return { config: clone(config), credential: { configured: true, source: "stored", keyName: "NARRATIVE_DAMPER_KEY" }, endpointUrl: "https://example.invalid/v1/chat" };
      }
      throw new Error("unexpected rpc " + method);
    });
    const { read, write } = build(fx.ctx);
    const before = bodyOf(await read.handler({ action: "config", plugin: "narrative-damper", scope: "global" }));
    fx.resetCalls();
    const out = bodyOf(await write.handler({
      action: "update-config", plugin: "narrative-damper", scope: "global", confirm: true,
      expectedRevision: before.revision, config: { model: "m2", temperature: 0.7 },
    }));
    assert.equal(out.ok, true);
    assert.equal(out.action, "update-config");
    assert.equal(out.plugin, "narrative-damper");
    assert.equal(out.scope, "global");
    assert.equal(out.revisionBefore, before.revision);
    assert.notEqual(out.revisionAfter, before.revision);
    assert.equal(out.revisionTracked, false);
    assert.equal(out.changed, true);
    assert.equal(out.verified, true);
    assert.equal(out.undoSupported, false);
    assert.ok(out.warnings.some((w) => w.includes("撤销") || w.toLowerCase().includes("undo")));
    assert.ok(out.warnings.some((w) => w.includes("修订") || w.toLowerCase().includes("revision")));
    assert.equal(typeof out.snapshot, "string");
    assert.ok(out.snapshot.length > 0);
    assert.deepEqual(fx.calls.map((c) => c.method), ["getNarrativeDamperSettings", "updateNarrativeDamperSettings", "getNarrativeDamperSettings"]);
    assert.equal(updates, 1);
    // snapshot: redacted, contains before state, no raw secrets
    const files = fx.resourceSnapshotFiles();
    assert.equal(files.length, 1);
    const env = fx.resourceSnapshotEnvelope(files[0]);
    assert.equal(env.domain, "plugin");
    assert.equal(env.revisionBefore, before.revision);
    const envText = JSON.stringify(env);
    assert.ok(!envText.includes("FAKE-DAMPER-KEY-ONE"));
    assert.ok(!envText.includes("FAKE-DAMPER-TOKEN-ONE"));
    assert.equal(env.payload.data.config.apiKey, "[redacted]");
    assert.equal(env.payload.data.config.token, "[redacted]");
    assert.equal(env.payload.data.config.model, "m1");
    // after write, another read still redacts rotated secrets
    apiKey = "FAKE-DAMPER-KEY-THREE";
    const after = bodyOf(await read.handler({ action: "config", plugin: "narrative-damper", scope: "global" }));
    assert.ok(!JSON.stringify(after).includes("FAKE-DAMPER-KEY-THREE"));
    assert.deepEqual(after.data.config.apiKey, { set: true });
    assert.equal(after.data.config.model, "m2");
  });

  test("narrative-damper write conflict and host failure: zero snapshots or removed snapshot", async () => {
    const fx = createFixture();
    let failWrite = false;
    let config = { model: "m1", apiKey: "FAKE-DAMPER-KEY-CONFLICT" };
    fx.setRpc(async (method, args) => {
      if (method === "getNarrativeDamperSettings") return { config: clone(config), credential: { configured: true } };
      if (method === "updateNarrativeDamperSettings") {
        if (failWrite) throw new HostError("host write failed", { errorCode: "HOST_FAILED" });
        config = { ...config, ...args.patch };
        return { config: clone(config), credential: { configured: true } };
      }
      throw new Error("unexpected rpc " + method);
    });
    const { read, write } = build(fx.ctx);
    const before = bodyOf(await read.handler({ action: "config", plugin: "narrative-damper", scope: "global" }));
    fx.resetCalls();
    await reject(write.handler({ action: "update-config", plugin: "narrative-damper", scope: "global", confirm: true, expectedRevision: "sha256:stale", config: { model: "m2" } }), "REVISION_CONFLICT");
    assert.deepEqual(fx.calls.map((c) => c.method), ["getNarrativeDamperSettings"]);
    assert.equal(fx.resourceSnapshotFiles().length, 0);
    fx.resetCalls();
    failWrite = true;
    await reject(write.handler({ action: "update-config", plugin: "narrative-damper", scope: "global", confirm: true, expectedRevision: before.revision, config: { model: "m2" } }), "HOST_FAILED");
    assert.equal(fx.resourceSnapshotFiles().length, 0);
  });

  test("narrative-damper reports verified:false when read-back does not show the patch", async () => {
    const fx = createFixture();
    fx.setRpc(async (method) => {
      if (method === "getNarrativeDamperSettings") return { config: { model: "m1" }, credential: { configured: false } };
      if (method === "updateNarrativeDamperSettings") return { config: { model: "m1" }, credential: { configured: false } };
      throw new Error("unexpected rpc " + method);
    });
    const { read, write } = build(fx.ctx);
    const before = bodyOf(await read.handler({ action: "config", plugin: "narrative-damper", scope: "global" }));
    fx.resetCalls();
    const out = bodyOf(await write.handler({ action: "update-config", plugin: "narrative-damper", scope: "global", confirm: true, expectedRevision: before.revision, config: { model: "m9" } }));
    assert.equal(out.verified, false);
    assert.equal(out.changed, false);
    assert.equal(out.undoSupported, false);
    assert.ok(out.warnings.length >= 2);
    assert.equal(fx.resourceSnapshotFiles().length, 1);
  });

  test("fate-dice update-config requires confirm, uses save-global-settings, snapshots and verifies read-back", async () => {
    const fx = createFixture();
    let settings = { rule: "d20", autoCheck: true };
    fx.setRpc(async (method, args) => {
      assert.equal(method, "callPluginHandler");
      if (args.name === "fate-dice:workbench") {
        assert.deepEqual(args.args, { gameId: "s-fate" });
        return { result: { ok: true, rule: settings.rule, settings: clone(settings), globalSettings: clone(settings) } };
      }
      if (args.name === "fate-dice:save-global-settings") {
        assert.deepEqual(args.args, { settings: { rule: "coc" }, gameId: "s-fate" });
        settings = { ...settings, ...args.args.settings };
        return { result: { ok: true, settings: clone(settings) } };
      }
      throw new Error("unexpected handler " + args.name);
    });
    const { read, write } = build(fx.ctx);
    const before = bodyOf(await read.handler({ action: "config", plugin: "fate-dice", scope: "session", sessionId: "s-fate" }));
    fx.resetCalls();
    await reject(write.handler({ action: "update-config", plugin: "fate-dice", scope: "session", sessionId: "s-fate", expectedRevision: before.revision, config: { rule: "coc" } }), "METHOD_NOT_ALLOWED", "pass confirm:true");
    assert.equal(fx.hostCallCount(), 0);
    assert.equal(fx.resourceSnapshotFiles().length, 0);
    const out = bodyOf(await write.handler({ action: "update-config", plugin: "fate-dice", scope: "session", sessionId: "s-fate", confirm: true, expectedRevision: before.revision, config: { rule: "coc" } }));
    assert.equal(out.ok, true);
    assert.equal(out.plugin, "fate-dice");
    assert.equal(out.handler, "fate-dice:save-global-settings");
    assert.equal(out.verified, true);
    assert.equal(out.changed, true);
    assert.equal(out.revisionTracked, false);
    assert.equal(out.undoSupported, false);
    assert.equal(out.scope, "session");
    assert.equal(out.sessionId, "s-fate");
    assert.ok(out.warnings.some((w) => w.includes("撤销") || w.toLowerCase().includes("undo")));
    assert.ok(out.warnings.some((w) => w.includes("全局") && w.includes("scope=global")));
    assert.deepEqual(fx.calls.map((c) => [c.method, c.args.name]), [
      ["callPluginHandler", "fate-dice:workbench"],
      ["callPluginHandler", "fate-dice:save-global-settings"],
      ["callPluginHandler", "fate-dice:workbench"],
    ]);
    assert.equal(fx.resourceSnapshotFiles().length, 1);
    const fateEnv = fx.resourceSnapshotEnvelope(fx.resourceSnapshotFiles()[0]);
    assert.equal(fateEnv.scope, "global");
    assert.equal(fateEnv.payload.storageScope, "global");
  });

  test("session-scoped plot-compass update-config follows semantic read-back (modelSelection), revision and snapshot", async () => {
    const fx = createFixture();
    let model = "m1";
    fx.setRpc(async (method, args) => {
      assert.equal(method, "callPluginHandler");
      if (args.name === "plot-compass:state") {
        assert.deepEqual(args.args, { gameId: "s-plot" });
        return { result: { ok: true, enabled: true, modelSelection: model, idleTimeoutSec: 120, plotCompass: { goal: { text: "g1", horizon: "short", enabled: true }, strength: "guided" } } };
      }
      if (args.name === "plot-compass:set-model") {
        assert.deepEqual(args.args, { model: "m2", gameId: "s-plot" });
        model = "m2";
        return { result: { ok: true, modelSelection: model, plotCompassModel: model } };
      }
      throw new Error("unexpected handler " + args.name);
    });
    const { read, write } = build(fx.ctx);
    const before = bodyOf(await read.handler({ action: "state", plugin: "plot-compass", scope: "session", sessionId: "s-plot" }));
    fx.resetCalls();
    const out = bodyOf(await write.handler({
      action: "update-config", plugin: "plot-compass", scope: "session", sessionId: "s-plot",
      handler: "plot-compass:set-model", config: { model: "m2" }, expectedRevision: before.revision,
    }));
    assert.equal(out.ok, true);
    assert.equal(out.handler, "plot-compass:set-model");
    assert.equal(out.verified, true);
    assert.equal(out.changed, true);
    assert.equal(out.undoSupported, false);
    assert.ok(out.warnings.length >= 1);
    const snapFiles = fx.resourceSnapshotFiles();
    assert.equal(snapFiles.length, 1);
    assert.deepEqual(fx.calls.map((c) => c.args.name), ["plot-compass:state", "plot-compass:set-model", "plot-compass:state"]);
    // stale revision now conflicts with zero write and zero snapshot
    fx.resetCalls();
    await reject(write.handler({
      action: "update-config", plugin: "plot-compass", scope: "session", sessionId: "s-plot",
      handler: "plot-compass:set-model", config: { model: "m3" }, expectedRevision: before.revision,
    }), "REVISION_CONFLICT");
    assert.deepEqual(fx.calls.map((c) => c.args.name), ["plot-compass:state"]);
    assert.equal(fx.resourceSnapshotFiles().length, 1);
  });

  test("side-director save-character uses characters archive for semantic archive-entry verification", async () => {
    const fx = createFixture();
    let characters = [];
    fx.setRpc(async (method, args) => {
      assert.equal(method, "callPluginHandler");
      if (args.name === "dsh-tavern-story-director/state") {
        assert.deepEqual(args.args, { gameId: "s-side" });
        return { result: { phase: "idle", characterCount: characters.length, model: { provider: "p1", model: "m1" } } };
      }
      if (args.name === "dsh-tavern-story-director/characters") {
        assert.deepEqual(args.args, { gameId: "s-side" });
        return { result: { characters: clone(characters) } };
      }
      if (args.name === "dsh-tavern-story-director/save-character") {
        assert.deepEqual(args.args, { name: "Alice", identity: "detective", gameId: "s-side" });
        characters = [...characters, { name: "Alice", identity: "detective" }];
        return { result: { ok: true, saved: { name: "Alice" }, archive: { characters: clone(characters) } } };
      }
      throw new Error("unexpected handler " + args.name);
    });
    const { read, write } = build(fx.ctx);
    const before = bodyOf(await read.handler({ action: "state", plugin: "side-director", scope: "session", sessionId: "s-side" }));
    fx.resetCalls();
    const out = bodyOf(await write.handler({
      action: "update-config", plugin: "side-director", scope: "session", sessionId: "s-side",
      handler: "dsh-tavern-story-director/save-character", config: { name: "Alice", identity: "detective" }, expectedRevision: before.revision,
    }));
    assert.equal(out.ok, true);
    assert.equal(out.verified, true);
    assert.equal(out.changed, true);
    assert.equal(out.undoSupported, false);
    assert.equal(fx.resourceSnapshotFiles().length, 1);
    assert.deepEqual(fx.calls.map((c) => c.args.name), [
      "dsh-tavern-story-director/state",
      "dsh-tavern-story-director/save-character",
      "dsh-tavern-story-director/state",
      "dsh-tavern-story-director/characters",
    ]);
  });

  test("set-variables session flow needs confirm, snapshots, sends message option and verifies whole-object replacement", async () => {
    const fx = createFixture();
    let vars = { hp: 10, mp: 5, apiKey: "FAKE-VARS-KEY-STORED" };
    fx.setRpc(async (method, args) => {
      if (method === "getSession") {
        assert.deepEqual(args, { sessionId: "s-vars" });
        return { view: { id: "s-vars", messages: [{ swipeId: 0, variables: [clone(vars)] }] } };
      }
      if (method === "updateMvuPanelVariables") {
        assert.deepEqual(args, { sessionId: "s-vars", variables: { hp: 20 }, option: { type: "message", message_id: 0, swipe_id: 0 } });
        vars = clone(args.variables);
        return { ok: true, stale: false, variables: clone(vars) };
      }
      throw new Error("unexpected rpc " + method);
    });
    const { read, write } = build(fx.ctx);
    const before = bodyOf(await read.handler({ action: "variables", plugin: "variables", scope: "session", sessionId: "s-vars", limit: 2, offset: 0 }));
    const fullBefore = bodyOf(await read.handler({ action: "variables", plugin: "variables", scope: "session", sessionId: "s-vars", limit: 50, offset: 0 }));
    assert.equal(before.revision, fullBefore.revision);
    fx.resetCalls();
    const out = bodyOf(await write.handler({
      action: "set-variables", scope: "session", sessionId: "s-vars", confirm: true,
      expectedRevision: fullBefore.revision, variables: { hp: 20 },
    }));
    assert.equal(out.ok, true);
    assert.equal(out.action, "set-variables");
    assert.equal(out.plugin, "variables");
    assert.equal(out.scope, "session");
    assert.deepEqual(out.target, { messageId: 0, swipeId: 0 });
    assert.equal(out.revisionBefore, fullBefore.revision);
    assert.notEqual(out.revisionAfter, fullBefore.revision);
    assert.equal(out.revisionTracked, false);
    assert.equal(out.changed, true);
    assert.equal(out.verified, true);
    assert.equal(out.undoSupported, false);
    assert.ok(out.warnings.some((w) => w.includes("撤销") || w.toLowerCase().includes("undo")));
    assert.ok(out.warnings.some((w) => w.includes("修订") || w.toLowerCase().includes("revision")));
    assert.equal(typeof out.snapshot, "string");
    assert.deepEqual(fx.calls.map((c) => c.method), ["getSession", "updateMvuPanelVariables", "getSession"]);
    const files = fx.resourceSnapshotFiles();
    assert.equal(files.length, 1);
    const env = fx.resourceSnapshotEnvelope(files[0]);
    assert.equal(env.domain, "plugin");
    assert.equal(env.revisionBefore, fullBefore.revision);
    assert.equal(env.payload.data.hp, 10);
    assert.equal(env.payload.data.apiKey, "[redacted]");
    assert.ok(!JSON.stringify(env).includes("FAKE-VARS-KEY-STORED"));
    // read after write: whole replacement removed omitted keys; secret still redacted
    const after = bodyOf(await read.handler({ action: "variables", plugin: "variables", scope: "session", sessionId: "s-vars", limit: 50, offset: 0 }));
    const map = Object.fromEntries(after.entries.map((e) => [e.key, e.value]));
    assert.deepEqual(map, { hp: 20 });
  });

  test("set-variables targets swipe, rejects non-session, and reports mismatch, stale and host failure honestly", async () => {
    const fx = createFixture();
    const view = { id: "s-v", messages: [{ swipeId: 0, variables: [] }, { swipeId: 1, variables: [{ hp: 1 }, { hp: 10 }] }] };
    let mode = "ok";
    let seenOption = null;
    fx.setRpc(async (method, args) => {
      if (method === "getSession") return { view: clone(view) };
      if (method === "updateMvuPanelVariables") {
        seenOption = args.option;
        if (mode === "fail") throw new HostError("host write failed", { errorCode: "HOST_FAILED" });
        if (mode === "ignore") return { ok: true };
        const target = view.messages[args.option.message_id].variables;
        target[args.option.swipe_id] = mode === "normalize" ? { hp: String(args.variables.hp) } : clone(args.variables);
        return { ok: true, stale: mode === "stale" };
      }
      throw new Error("unexpected rpc " + method);
    });
    const { read, write } = build(fx.ctx);
    await reject(write.handler({ action: "set-variables", scope: "global", confirm: true, expectedRevision: "sha256:any", variables: { hp: 20 } }), "METHOD_NOT_ALLOWED", "scope=session");
    await reject(write.handler({ action: "set-variables", scope: "card", card: "cards/hero.json", confirm: true, expectedRevision: "sha256:any", variables: { hp: 20 } }), "METHOD_NOT_ALLOWED", "scope=session");
    assert.equal(fx.hostCallCount(), 0);
    const before = bodyOf(await read.handler({ action: "variables", plugin: "variables", scope: "session", sessionId: "s-v" }));
    assert.deepEqual(before.target, { messageId: 1, swipeId: 1 });
    fx.resetCalls();
    await reject(write.handler({ action: "set-variables", scope: "session", sessionId: "s-v", confirm: true, expectedRevision: "sha256:stale", variables: { hp: 20 } }), "REVISION_CONFLICT");
    assert.deepEqual(fx.calls.map((c) => c.method), ["getSession"]);
    assert.equal(fx.resourceSnapshotFiles().length, 0);
    fx.resetCalls();
    mode = "fail";
    await reject(write.handler({ action: "set-variables", scope: "session", sessionId: "s-v", confirm: true, expectedRevision: before.revision, variables: { hp: 20 } }), "HOST_FAILED");
    assert.equal(fx.resourceSnapshotFiles().length, 0);
    fx.resetCalls();
    mode = "ignore";
    const out = bodyOf(await write.handler({ action: "set-variables", scope: "session", sessionId: "s-v", confirm: true, expectedRevision: before.revision, variables: { hp: 20 } }));
    assert.equal(out.verified, false);
    assert.equal(out.changed, false);
    assert.equal(out.undoSupported, false);
    assert.ok(out.warnings.length >= 2);
    assert.equal(fx.resourceSnapshotFiles().length, 1);
    fx.resetCalls();
    mode = "stale";
    const staleOut = bodyOf(await write.handler({ action: "set-variables", scope: "session", sessionId: "s-v", confirm: true, expectedRevision: before.revision, variables: { hp: 20 } }));
    assert.deepEqual(seenOption, { type: "message", message_id: 1, swipe_id: 1 });
    assert.equal(staleOut.verified, false);
    assert.ok(staleOut.warnings.some((w) => w.includes("stale") || w.includes("过期") || w.includes("冲突")));
    assert.equal(fx.resourceSnapshotFiles().length, 2);
    const next = bodyOf(await read.handler({ action: "variables", plugin: "variables", scope: "session", sessionId: "s-v" }));
    mode = "normalize";
    const normalized = bodyOf(await write.handler({ action: "set-variables", scope: "session", sessionId: "s-v", confirm: true, expectedRevision: next.revision, variables: { hp: 30 } }));
    assert.equal(normalized.verified, false);
    assert.ok(normalized.warnings.some((w) => w.includes("不一致") || w.includes("归一化")));
    assert.equal(fx.resourceSnapshotFiles().length, 3);
    mode = "ok";
    const explicitBefore = bodyOf(await read.handler({ action: "variables", plugin: "variables", scope: "session", sessionId: "s-v", messageId: 0, swipeId: 0 }));
    const explicit = bodyOf(await write.handler({ action: "set-variables", scope: "session", sessionId: "s-v", confirm: true, expectedRevision: explicitBefore.revision, messageId: 0, swipeId: 0, variables: { hp: 40 } }));
    assert.deepEqual(explicit.target, { messageId: 0, swipeId: 0 });
    assert.equal(explicit.verified, true);
    assert.deepEqual(view.messages[0].variables[0], { hp: 40 });
  });

  test("fitResponse preserves the response budget and never splits a UTF-16 surrogate pair", () => {
    const note = "a".repeat(255) + "\u{1F600}" + "b".repeat(300);
    const out = fitResponse({ note, huge: "x".repeat(RESP_BUDGET + 100) });
    assert.ok(byteLen(out) <= RESP_BUDGET);
    assert.equal(/[\uD800-\uDBFF]$/.test(out.note), false);
    assert.equal(/^[\uDC00-\uDFFF]/.test(out.note), false);
    assert.equal(out.note.length, 255);
  });

  test("handler readback uses declared semantic paths only and never unrelated decoys", async () => {
    {
      const fx = createFixture();
      let state = { config: { model: "m1" }, model: "m1" };
      fx.setRpc(async (method, args) => {
        if (method === "getNarrativeDamperSettings") return clone(state);
        if (method === "updateNarrativeDamperSettings") { state = { ...state, model: (args.config && args.config.model) || args.model }; return { ok: true }; }
        throw new Error("unexpected rpc " + method);
      });
      const { read, write } = build(fx.ctx);
      const before = bodyOf(await read.handler({ action: "config", plugin: "narrative-damper", scope: "global" }));
      const out = bodyOf(await write.handler({ action: "update-config", plugin: "narrative-damper", scope: "global", confirm: true, expectedRevision: before.revision, config: { model: "m2" } }));
      assert.equal(out.verified, false);
      assert.ok(out.warnings.some((w) => w.includes("不一致") || w.includes("语义目标路径")));
      assert.equal(fx.resourceSnapshotFiles().length, 1);
    }
    {
      const fx = createFixture();
      let state = { rule: "d20", globalSettings: { rule: "d20" } };
      fx.setRpc(async (method, args) => {
        if (method !== "callPluginHandler") throw new Error("unexpected rpc " + method);
        if (args.name === "fate-dice:workbench") return { result: clone(state) };
        if (args.name === "fate-dice:save-global-settings") { state = { ...state, rule: args.args.settings.rule }; return { result: { ok: true } }; }
        throw new Error("unexpected handler " + args.name);
      });
      const { read, write } = build(fx.ctx);
      const before = bodyOf(await read.handler({ action: "config", plugin: "fate-dice", scope: "global" }));
      const out = bodyOf(await write.handler({ action: "update-config", plugin: "fate-dice", scope: "global", confirm: true, expectedRevision: before.revision, config: { rule: "coc" } }));
      assert.equal(out.verified, false);
      assert.ok(out.warnings.some((w) => w.includes("语义目标路径") || w.includes("fate-dice:workbench")));
      assert.equal(fx.resourceSnapshotFiles().length, 1);
    }
  });

  test("plot-compass semantic readback accepts host normalization and reports mismatched modelSelection", async () => {
    {
      const fx = createFixture();
      let state = { enabled: true, modelSelection: "background", idleTimeoutSec: 60, plotCompass: { goal: { text: "old", horizon: "short", enabled: true }, strength: "guided" } };
      fx.setRpc(async (method, args) => {
        if (method !== "callPluginHandler") throw new Error("unexpected rpc " + method);
        if (args.name === "plot-compass:state") return { result: clone(state) };
        if (args.name === "plot-compass:set-goal") {
          assert.equal(args.args.gameId, "s-goal");
          state = { ...state, plotCompass: { ...state.plotCompass, goal: { text: args.args.text.trim(), horizon: args.args.horizon, enabled: args.args.enabled } } };
          return { result: { ok: true, plotCompass: clone(state.plotCompass) } };
        }
        throw new Error("unexpected handler " + args.name);
      });
      const { read, write } = build(fx.ctx);
      const before = bodyOf(await read.handler({ action: "state", plugin: "plot-compass", scope: "session", sessionId: "s-goal" }));
      const out = bodyOf(await write.handler({ action: "update-config", plugin: "plot-compass", scope: "session", sessionId: "s-goal", handler: "plot-compass:set-goal", confirm: true, expectedRevision: before.revision, patch: { text: "  new city  ", horizon: "short", enabled: true } }));
      assert.equal(out.verified, true);
      assert.equal(out.changed, true);
    }
    {
      const fx = createFixture();
      let state = { enabled: true, modelSelection: "background", idleTimeoutSec: 60, plotCompass: {} };
      fx.setRpc(async (method, args) => {
        if (method !== "callPluginHandler") throw new Error("unexpected rpc " + method);
        if (args.name === "plot-compass:state") return { result: clone(state) };
        if (args.name === "plot-compass:set-model") { state = { ...state, model: "saved-model" }; return { result: { ok: true, modelSelection: "background" } }; }
        throw new Error("unexpected handler " + args.name);
      });
      const { read, write } = build(fx.ctx);
      const before = bodyOf(await read.handler({ action: "state", plugin: "plot-compass", scope: "session", sessionId: "s-model" }));
      const out = bodyOf(await write.handler({ action: "update-config", plugin: "plot-compass", scope: "session", sessionId: "s-model", handler: "plot-compass:set-model", confirm: true, expectedRevision: before.revision, patch: { model: "saved-model" } }));
      assert.equal(out.verified, false);
      assert.ok(out.warnings.some((w) => w.includes("语义目标路径")));
      assert.equal(fx.resourceSnapshotFiles().length, 1);
    }
  });

  test("side-director archive verification accepts trimmed fields and rejects an unsaved entry", async () => {
    for (const mode of ["save", "ignore"]) {
      const fx = createFixture();
      let state = { phase: "idle", characterCount: 0 };
      let archive = { characters: [] };
      fx.setRpc(async (method, args) => {
        if (method !== "callPluginHandler") throw new Error("unexpected rpc " + method);
        if (args.name === "dsh-tavern-story-director/state") return { result: clone(state) };
        if (args.name === "dsh-tavern-story-director/characters") return { result: clone(archive) };
        if (args.name === "dsh-tavern-story-director/save-character") {
          assert.deepEqual(args.args, { gameId: "s-side", name: "Alice", identity: "  detective  " });
          if (mode === "save") { archive = { characters: [{ name: "Alice", identity: args.args.identity.trim(), extra: "host-metadata" }] }; state = { ...state, characterCount: 1 }; }
          return { result: { saved: args.args.name, archive: clone(archive) } };
        }
        throw new Error("unexpected handler " + args.name);
      });
      const { read, write } = build(fx.ctx);
      const before = bodyOf(await read.handler({ action: "state", plugin: "side-director", scope: "session", sessionId: "s-side" }));
      const out = bodyOf(await write.handler({ action: "update-config", plugin: "side-director", scope: "session", sessionId: "s-side", handler: "dsh-tavern-story-director/save-character", confirm: true, expectedRevision: before.revision, patch: { name: "Alice", identity: "  detective  " } }));
      assert.equal(out.verified, mode === "save");
      if (mode === "ignore") assert.ok(out.warnings.some((w) => w.includes("语义目标路径")));
      assert.equal(fx.resourceSnapshotFiles().length, 1);
    }
  });
});
