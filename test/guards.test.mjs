import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, existsSync, statSync, accessSync, constants } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { HostError } from "../lib/host.js";
import { parseScope, requireConfirm, assertRevision, stateRevision, redactSecrets, isSecretKey } from "../lib/guards.js";
import { createResourceSnapshots } from "../lib/resource-snapshots.js";
import { tools as cardTools } from "../tools/cards.js";
import { createFixture, tempDir, cleanupTempDirs, listFilesRecursive, assertInsideDir, BASELINE_TOOL_NAMES } from "./helpers/fixture.mjs";

after(() => cleanupTempDirs());

const byName = (tools, name) => tools.find((t) => t.name === name);
async function callOk(tool, args) {
  const res = await tool.handler(args);
  assert.ok(res?.content?.[0]?.text, "toolResult envelope");
  assert.ok(!res.isError, "unexpected tool error: " + res.content[0].text);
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
function errCode(fn) {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof HostError, "expected HostError, got " + e);
    assert.ok(e.errorCode, "HostError needs errorCode");
    return e;
  }
  assert.fail("expected function to throw");
}

describe("guards: parseScope", () => {
  test("requires explicit scope in the allowed set for every call", () => {
    const allowed = { allowed: ["global", "session", "card"] };
    for (const args of [{}, { scope: undefined }, { scope: null }, { scope: "" }, { scope: "user" }, { scope: 1 }, { scope: ["global"] }]) {
      const e = errCode(() => parseScope(args, allowed));
      assert.equal(e.errorCode, "METHOD_NOT_ALLOWED");
    }
    const sessionOnly = { allowed: ["session"] };
    assert.equal(errCode(() => parseScope({ scope: "global" }, sessionOnly)).errorCode, "METHOD_NOT_ALLOWED");
    assert.equal(errCode(() => parseScope({ scope: "session" }, sessionOnly)).errorCode, "METHOD_NOT_ALLOWED");
    assert.deepEqual(parseScope({ scope: "session", sessionId: "sid-1" }, sessionOnly), { scope: "session", sessionId: "sid-1", card: null });
  });

  test("session scope requires a non-empty sessionId", () => {
    const opts = { allowed: ["global", "session", "card"] };
    for (const sessionId of [undefined, null, "", "   ", 42, {}]) {
      const e = errCode(() => parseScope({ scope: "session", sessionId }, opts));
      assert.equal(e.errorCode, "METHOD_NOT_ALLOWED");
    }
    assert.deepEqual(parseScope({ scope: "session", sessionId: "abc" }, opts), { scope: "session", sessionId: "abc", card: null });
  });

  test("card scope rejects traversal, backslash, absolute paths and non-card files", () => {
    const opts = { allowed: ["global", "session", "card"] };
    const bad = [
      undefined, null, "", 42,
      "../x.json", "cards/../x.json", "cards/..\\x.json", "cards\\hero.json",
      "C:\\cards\\hero.json", "C:/cards/hero.json", "/cards/hero.json",
      "cards/sub/hero.json", "cards/hero.txt", "cards/hero.json/..", "cards/hero.json\0",
      "cards/hero.json ", "other/hero.json",
    ];
    for (const card of bad) {
      const e = errCode(() => parseScope({ scope: "card", card }, opts));
      assert.equal(e.errorCode, "METHOD_NOT_ALLOWED");
    }
    for (const good of ["cards/hero.json", "cards/a b.json", "cards/中文.json"]) {
      assert.deepEqual(parseScope({ scope: "card", card: good }, opts), { scope: "card", sessionId: null, card: good });
    }
    // cards.js path alias is accepted for compatibility
    assert.deepEqual(parseScope({ scope: "card", path: "cards/alias.json" }, opts), { scope: "card", sessionId: null, card: "cards/alias.json" });
  });

  test("global scope carries no session/card ambiguity", () => {
    const opts = { allowed: ["global", "session", "card"] };
    assert.deepEqual(parseScope({ scope: "global" }, opts), { scope: "global", sessionId: null, card: null });
    for (const args of [
      { scope: "global", sessionId: "sid" },
      { scope: "global", card: "cards/hero.json" },
      { scope: "global", path: "cards/hero.json" },
    ]) {
      assert.equal(errCode(() => parseScope(args, opts)).errorCode, "METHOD_NOT_ALLOWED");
    }
  });
});

describe("guards: requireConfirm and revision rules", () => {
  test("requireConfirm rejects missing/false/non-boolean confirm and names pass confirm:true", () => {
    for (const args of [{}, { confirm: false }, { confirm: "true" }, { confirm: 1 }, { confirm: null }, undefined]) {
      const e = errCode(() => requireConfirm(args, "global write"));
      assert.equal(e.errorCode, "METHOD_NOT_ALLOWED");
      assert.match(e.message, /pass confirm:true/);
      assert.match(e.message, /global write/);
    }
    assert.equal(requireConfirm({ confirm: true }, "global write"), true);
  });

  test("assertRevision matches exact revision and rejects mismatches/types/missing", () => {
    assert.equal(assertRevision(7, 7), true);
    assert.equal(assertRevision("sha256:abc", "sha256:abc"), true);
    assert.equal(assertRevision(null, null), true);

    for (const [current, expected, opts] of [
      [7, 6, {}],
      [7, null, {}],
      [7, undefined, {}],
      [7, "7", {}],
      ["7", 7, {}],
      [0, false, {}],
      [null, 0, {}],
      [null, undefined, {}],
      [null, "sha256:x", { allowCreate: true }],
      [7, null, { allowCreate: true }],
      [7, 6, { allowCreate: true, label: "guide" }],
    ]) {
      const e = errCode(() => assertRevision(current, expected, opts));
      assert.equal(e.errorCode, expected === undefined ? "METHOD_NOT_ALLOWED" : "REVISION_CONFLICT");
      if (expected !== undefined && current !== null) {
        assert.match(e.message, new RegExp(String(current)));
      }
    }
    const mismatch = errCode(() => assertRevision(8, 7, { label: "preset" }));
    assert.equal(mismatch.errorCode, "REVISION_CONFLICT");
    assert.match(mismatch.message, /expected/);
    assert.match(mismatch.message, /7/);
    assert.match(mismatch.message, /8/);
    assert.match(mismatch.message, /preset/);
    assert.equal(assertRevision(null, null, { allowCreate: true }), true);
    assert.equal(assertRevision(7, 7, { allowCreate: true }), true);
  });

  test("stateRevision is stable over key order, sensitive to array order, values and types", () => {
    const a = stateRevision({ a: 1, b: [2, { c: 3, d: "x" }], e: null });
    const b = stateRevision({ e: null, b: [2, { d: "x", c: 3 }], a: 1 });
    assert.equal(a, b);
    assert.match(a, /^sha256:[0-9a-f]{64}$/);
    assert.notEqual(a, stateRevision({ a: 1, b: [{ c: 3, d: "x" }, 2], e: null }));
    assert.notEqual(a, stateRevision({ a: 2, b: [2, { c: 3, d: "x" }], e: null }));
    assert.notEqual(stateRevision({ x: 1 }), stateRevision({ x: "1" }));
    assert.notEqual(stateRevision(0), stateRevision(false));
    assert.notEqual(stateRevision(null), stateRevision("null"));
    assert.notEqual(stateRevision([1, 2]), stateRevision([2, 1]));
    assert.equal(stateRevision(42), stateRevision(42));
  });

  test("isSecretKey and redactSecrets cover secret fields and token= content without mutating", () => {
    for (const k of ["apiKey", "api_key", "API-KEY", "clientSecret", "secret", "token", "accessToken", "Cookie", "set-cookie", "authorization", "password"]) {
      assert.equal(isSecretKey(k), true, k);
    }
    for (const k of ["name", "description", "revision", "scriptName", "first_mes"]) assert.equal(isSecretKey(k), false, k);

    const input = {
      name: "Hero",
      apiKey: "sk-live-123",
      nested: { password: "pw-456", cookie: "sid=789", token: "tok-abc", ok: true },
      list: [{ secret: "s-000" }, "plain", 3],
      url: "http://host/x?token=url-token-999",
      header: "Bearer plain-header-value",
      text: "normal text stays",
      note: 'contains token=inline-secret',
    };
    const copy = JSON.parse(JSON.stringify(input));
    const redacted = redactSecrets(input);
    assert.deepEqual(input, copy, "input must not be mutated");
    assert.equal(redacted.name, "Hero");
    assert.equal(redacted.apiKey, "[redacted]");
    assert.equal(redacted.nested.password, "[redacted]");
    assert.equal(redacted.nested.cookie, "[redacted]");
    assert.equal(redacted.nested.token, "[redacted]");
    assert.equal(redacted.nested.ok, true);
    assert.equal(redacted.list[0].secret, "[redacted]");
    assert.equal(redacted.list[1], "plain");
    assert.equal(redacted.url, "[redacted]");
    assert.equal(redacted.header, "[redacted]");
    assert.equal(redacted.note, "[redacted]");
    assert.equal(redacted.text, "normal text stays");
    const s = JSON.stringify(redacted);
    for (const leak of ["sk-live-123", "pw-456", "sid=789", "tok-abc", "s-000", "url-token-999", "inline-secret", "plain-header-value"]) {
      assert.equal(s.includes(leak), false, "leaked " + leak);
    }
  });
});

describe("resource snapshots", () => {
  const keyFor = (domain, target, scope) =>
    createHash("sha1").update(domain + ":" + target + ":" + scope).digest("hex").slice(0, 16);

  test("save writes a versioned envelope under stateDir, unique stamps, safe hash dir and 0600 on POSIX", () => {
    const f = createFixture({ resourceKeep: 5 });
    const dataBefore = listFilesRecursive(f.dataDir);
    const payload = { kind: "guide", name: "g1", body: "hello body" };
    const stamp1 = f.resourceSnapshots.save({ domain: "guide", target: "global", scope: "global", revisionBefore: "sha256:before", payload });
    const stamp2 = f.resourceSnapshots.save({ domain: "guide", target: "global", scope: "global", revisionBefore: "sha256:before", payload: { body: "second" } });
    assert.match(stamp1, /^\d{4}-\d{2}-\d{2}T[\d-]+Z$/);
    assert.match(stamp2, /^\d{4}-\d{2}-\d{2}T[\d-]+Z$/);
    assert.notEqual(stamp1, stamp2);
    assert.ok(stamp2 > stamp1);
    assert.equal(f.resourceSnapshots.keep, 5);

    const rel = "resource-snapshots/" + keyFor("guide", "global", "global") + "/" + stamp1 + ".json";
    const abs = join(f.stateDir, rel);
    assert.ok(existsSync(abs));
    assertInsideDir(f.stateDir, abs);
    assert.ok(!abs.startsWith(f.dataDir), "snapshot must not live in Tavern dataDir");
    assert.deepEqual(listFilesRecursive(f.dataDir), dataBefore, "Tavern dataDir must not be written");

    const env = JSON.parse(readFileSync(abs, "utf8"));
    assert.equal(env.version, 1);
    assert.equal(env.stamp, stamp1);
    assert.equal(typeof env.createdAt, "string");
    assert.equal(env.domain, "guide");
    assert.equal(env.target, "global");
    assert.equal(env.scope, "global");
    assert.equal(env.revisionBefore, "sha256:before");
    assert.ok(env.bytes > 0);
    assert.deepEqual(env.payload, payload);

    const got = f.resourceSnapshots.get({ domain: "guide", target: "global", scope: "global" }, stamp1);
    assert.deepEqual(got, env);
    assert.equal(f.resourceSnapshots.get({ domain: "guide", target: "global", scope: "global" }, "../x"), null);
    assert.equal(f.resourceSnapshots.latest({ domain: "guide", target: "global", scope: "global" }).stamp, stamp2);
    assert.equal(f.resourceSnapshots.latest({ domain: "other", target: "global" }), null);

    const st = statSync(abs);
    accessSync(abs, constants.R_OK | constants.W_OK);
    if (process.platform !== "win32") assert.equal(st.mode & 0o777, 0o600);
  });

  test("keeps only newest N snapshots and prunes oldest", () => {
    const f = createFixture({ resourceKeep: 3 });
    const stamps = [];
    for (let i = 0; i < 5; i++) {
      stamps.push(f.resourceSnapshots.save({ domain: "regex", target: "global", scope: "global", revisionBefore: i, payload: "body-" + i }));
      assert.equal(f.resourceSnapshots.list({ domain: "regex", target: "global", scope: "global" }).length, Math.min(i + 1, 3));
    }
    const listed = f.resourceSnapshots.list({ domain: "regex", target: "global", scope: "global" });
    assert.deepEqual(listed.map((x) => x.stamp), stamps.slice(-3));
    assert.equal(f.resourceSnapshots.get({ domain: "regex", target: "global", scope: "global" }, stamps[0]), null);
    assert.equal(f.resourceSnapshots.remove({ domain: "regex", target: "global", scope: "global" }, stamps[1]), false);
    assert.equal(f.resourceSnapshots.remove({ domain: "regex", target: "global", scope: "global" }, stamps[4]), true);
    assert.equal(f.resourceSnapshots.list({ domain: "regex", target: "global", scope: "global" }).length, 2);
    assert.equal(f.resourceSnapshots.remove({ domain: "regex", target: "global", scope: "global" }, "../x"), false);
  });

  test("rejects payloads over maxBytes with SNAPSHOT_FAILED and writes nothing", () => {
    const f = createFixture({ resourceMaxBytes: 16 });
    const big = "x".repeat(17);
    assert.throws(
      () => f.resourceSnapshots.save({ domain: "preset", target: "p1", scope: "global", revisionBefore: null, payload: big }),
      (e) => e instanceof HostError && e.errorCode === "SNAPSHOT_FAILED",
    );
    assert.equal(f.resourceSnapshots.list({ domain: "preset", target: "p1" }).length, 0);
    assert.deepEqual(f.resourceSnapshotFiles(), []);
    const exact = f.resourceSnapshots.save({ domain: "preset", target: "p1", scope: "global", revisionBefore: null, payload: "0123456789abcdef" });
    assert.ok(exact);
  });

  test("save failure throws SNAPSHOT_FAILED instead of reporting success", () => {
    const parent = tempDir();
    const blocker = join(parent, "not-a-dir");
    writeFileSync(blocker, "file");
    const broken = createResourceSnapshots(blocker);
    assert.throws(
      () => broken.save({ domain: "guide", target: "g", scope: "global", revisionBefore: null, payload: { x: 1 } }),
      (e) => e instanceof HostError && e.errorCode === "SNAPSHOT_FAILED",
    );
  });

  test("list returns metadata only (never payload), supports scope filtering, and env overrides work", () => {
    const f = createFixture();
    f.resourceSnapshots.save({ domain: "guide", target: "global", scope: "global", revisionBefore: "r1", payload: { body: "MARKER_PAYLOAD_ONE" } });
    f.resourceSnapshots.save({ domain: "guide", target: "global", scope: "session:abc", revisionBefore: "r2", payload: "MARKER_PAYLOAD_TWO" });
    const all = f.resourceSnapshots.list({ domain: "guide", target: "global" });
    assert.equal(all.length, 2);
    assert.deepEqual(all.map((x) => x.scope).sort(), ["global", "session:abc"]);
    for (const item of all) {
      assert.equal(Object.hasOwn(item, "payload"), false);
      assert.equal(typeof item.stamp, "string");
      assert.equal(typeof item.bytes, "number");
      assert.ok(item.bytes > 0);
      assert.equal(item.domain, "guide");
      assert.equal(item.target, "global");
      assert.equal(typeof item.createdAt, "string");
    }
    const text = JSON.stringify(all);
    assert.equal(text.includes("MARKER_PAYLOAD_ONE"), false);
    assert.equal(text.includes("MARKER_PAYLOAD_TWO"), false);
    const onlySession = f.resourceSnapshots.list({ domain: "guide", target: "global", scope: "session:abc" });
    assert.equal(onlySession.length, 1);
    assert.equal(onlySession[0].revisionBefore, "r2");
    const latest = f.resourceSnapshots.latest({ domain: "guide", target: "global" });
    assert.equal(latest.payload, "MARKER_PAYLOAD_TWO");

    // secrets in payload must not be written verbatim
    const s2 = createFixture();
    const stamp = s2.resourceSnapshots.save({ domain: "settings", target: "global", scope: "global", revisionBefore: null, payload: { apiKey: "sk-super-secret", safe: 1 } });
    const raw = readFileSync(join(s2.stateDir, "resource-snapshots", keyFor("settings", "global", "global"), stamp + ".json"), "utf8");
    assert.equal(raw.includes("sk-super-secret"), false);
    assert.equal(s2.resourceSnapshots.get({ domain: "settings", target: "global", scope: "global" }, stamp).payload.apiKey, "[redacted]");

    const prevKeep = process.env.DSH_TAVERN_MCP_RESOURCE_SNAPSHOT_KEEP;
    const prevMax = process.env.DSH_TAVERN_MCP_RESOURCE_SNAPSHOT_MAX_BYTES;
    try {
      delete process.env.DSH_TAVERN_MCP_RESOURCE_SNAPSHOT_KEEP;
      delete process.env.DSH_TAVERN_MCP_RESOURCE_SNAPSHOT_MAX_BYTES;
      assert.equal(createResourceSnapshots(tempDir()).keep, 10);
      process.env.DSH_TAVERN_MCP_RESOURCE_SNAPSHOT_KEEP = "2";
      process.env.DSH_TAVERN_MCP_RESOURCE_SNAPSHOT_MAX_BYTES = "8";
      const fromEnv = createResourceSnapshots(tempDir());
      assert.equal(fromEnv.keep, 2);
      assert.throws(
        () => fromEnv.save({ domain: "d", target: "t", scope: "global", revisionBefore: null, payload: "123456789" }),
        (e) => e instanceof HostError && e.errorCode === "SNAPSHOT_FAILED",
      );
    } finally {
      if (prevKeep === undefined) delete process.env.DSH_TAVERN_MCP_RESOURCE_SNAPSHOT_KEEP;
      else process.env.DSH_TAVERN_MCP_RESOURCE_SNAPSHOT_KEEP = prevKeep;
      if (prevMax === undefined) delete process.env.DSH_TAVERN_MCP_RESOURCE_SNAPSHOT_MAX_BYTES;
      else process.env.DSH_TAVERN_MCP_RESOURCE_SNAPSHOT_MAX_BYTES = prevMax;
    }
  });
});

describe("guards enforce zero host calls and zero snapshots before side effects", () => {
  test("scope/confirm/revision failures abort before host RPC or snapshot save", async () => {
    const f = createFixture({ revisions: { "cards/hero.json": 3 } });
    const runGuarded = async (args, { allowed = ["global", "session", "card"], destructive = false, current = 3, allowCreate = false } = {}) => {
      const parsed = parseScope(args, { allowed });
      if (parsed.scope === "global" || destructive) requireConfirm(args, "destructive or global write");
      assertRevision(current, args.expectedRevision, { allowCreate, label: "test" });
      const stamp = f.resourceSnapshots.save({
        domain: "test",
        target: parsed.card ?? parsed.sessionId ?? "global",
        scope: parsed.scope,
        revisionBefore: current,
        payload: { before: true },
      });
      const result = await f.host.rpc("writeTest", { stamp });
      return { parsed, stamp, result };
    };

    const failures = [
      [{}, {}, "METHOD_NOT_ALLOWED"], // missing scope
      [{ scope: "bogus", expectedRevision: 3 }, {}, "METHOD_NOT_ALLOWED"],
      [{ scope: "session", expectedRevision: 3 }, {}, "METHOD_NOT_ALLOWED"], // missing sessionId
      [{ scope: "card", card: "cards/../x.json", expectedRevision: 3 }, {}, "METHOD_NOT_ALLOWED"],
      [{ scope: "global", expectedRevision: 3 }, {}, "METHOD_NOT_ALLOWED"], // global write needs confirm
      [{ scope: "session", sessionId: "s1", expectedRevision: 3 }, { destructive: true }, "METHOD_NOT_ALLOWED"],
      [{ scope: "session", sessionId: "s1" }, {}, "METHOD_NOT_ALLOWED"], // missing expectedRevision
      [{ scope: "session", sessionId: "s1", expectedRevision: 2 }, {}, "REVISION_CONFLICT"],
    ];
    for (const [args, opts, code] of failures) {
      await assert.rejects(() => runGuarded(args, opts), (e) => e instanceof HostError && e.errorCode === code);
      assert.equal(f.hostCallCount(), 0, "no host calls for " + JSON.stringify(args));
      assert.deepEqual(f.resourceSnapshotFiles(), [], "no snapshots for " + JSON.stringify(args));
    }

    // Ordinary session non-destructive write: no confirm required, but revision required.
    f.setRpc(async () => ({ ok: true }));
    const ok = await runGuarded({ scope: "session", sessionId: "s1", expectedRevision: 3 });
    assert.equal(ok.parsed.scope, "session");
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].method, "writeTest");
    assert.equal(f.resourceSnapshotFiles().length, 1);
  });
});

describe("tavern_list_snapshots resource extension and baseline registry", () => {
  test("lists resource snapshots by domain/target without leaking payload; old card mode still works", async () => {
    const f = createFixture({ resourceKeep: 4 });
    const tools = cardTools(f.ctx);
    const listTool = byName(tools, "tavern_list_snapshots");
    assert.ok(listTool);
    f.resourceSnapshots.save({ domain: "regex", target: "global", scope: "global", revisionBefore: "sha256:r1", payload: { body: "MARKER_BODY_A" } });
    f.resourceSnapshots.save({ domain: "regex", target: "global", scope: "global", revisionBefore: "sha256:r2", payload: { body: "MARKER_BODY_B" } });

    const r = await callOk(listTool, { resource: { domain: "regex", target: "global" } });
    assert.equal(r.ok, true);
    assert.equal(r.keep, 4);
    assert.equal(r.count, 2);
    assert.equal(r.totalBytes, r.snapshots.reduce((n, x) => n + (x.bytes ?? 0), 0));
    assert.equal(r.snapshots.length, 2);
    assert.deepEqual(r.resource, { domain: "regex", target: "global" });
    assert.equal(r.snapshots.some((x) => Object.hasOwn(x, "payload")), false);
    assert.equal(JSON.stringify(r).includes("MARKER_BODY_"), false);

    const empty = await callOk(listTool, { resource: { domain: "regex", target: "missing" } });
    assert.equal(empty.count, 0);
    assert.equal(empty.totalBytes, 0);

    const bad = await callErr(listTool, { resource: { domain: "regex" } });
    assert.equal(bad.errorCode, "METHOD_NOT_ALLOWED");

    // legacy card mode unchanged
    const stamp = f.snapshots.save("cards/hero.json", '{"raw":{"name":"Hero"}}');
    const legacy = await callOk(listTool, { card: "cards/hero.json" });
    assert.equal(legacy.ok, true);
    assert.equal(legacy.card, "cards/hero.json");
    assert.equal(legacy.count, 1);
    assert.equal(legacy.snapshots[0].stamp, stamp);
    assert.equal(legacy.keep, 10);
    assert.equal(JSON.stringify(legacy).includes('"name":"Hero"'), false);
  });

  test("baseline 26 tool names are all registered and unique", async () => {
    const { createTools } = await import("../tools/registry.js");
    const all = createTools({});
    const names = all.map((t) => t.name);
    assert.equal(new Set(names).size, names.length, "tool names must be unique");
    assert.ok(names.length >= BASELINE_TOOL_NAMES.length);
    for (const n of BASELINE_TOOL_NAMES) assert.ok(names.includes(n), "missing baseline tool " + n);
  });
});
