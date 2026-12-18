import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { createFixture, cleanupTempDirs } from "./helpers/fixture.mjs";
import { stateRevision } from "../lib/guards.js";
import { domain, tools } from "../tools/memory.js";

const RESP_BUDGET = 30720;
const CARD = "cards/demo.json";
const SESSION = "sess-memory-1";

const byteLen = (value) => Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function toolByName(name, ctx = {}) {
  const all = tools(ctx);
  const found = all.find((tool) => tool.name === name);
  assert.ok(found, "missing tool " + name);
  return found;
}

const readFor = (fixture) => toolByName("tavern_memory_read", fixture.ctx);
const writeFor = (fixture) => toolByName("tavern_memory_write", fixture.ctx);

async function callOk(tool, args) {
  const res = await tool.handler(args);
  assert.ok(res && Array.isArray(res.content) && res.content.length > 0, "tool must return content array");
  assert.notEqual(res.isError, true, "unexpected tool error envelope: " + JSON.stringify(res).slice(0, 300));
  const text = res.content[0].text;
  assert.ok(byteLen(text) <= RESP_BUDGET, "response is " + byteLen(text) + " bytes, over " + RESP_BUDGET);
  const out = JSON.parse(text);
  assert.equal(out.ok, true);
  return out;
}

async function callErr(tool, args) {
  try {
    const res = await tool.handler(args);
    if (res && res.isError) return JSON.parse(res.content[0].text);
    assert.fail("expected tool error, got " + JSON.stringify(res).slice(0, 400));
  } catch (error) {
    return { message: String(error?.message ?? error), errorCode: error?.errorCode, error };
  }
}

function snapshotFiles(fixture) {
  return fixture.resourceSnapshotFiles();
}

function setupMemoryHost(fixture, initial) {
  const state = { data: structuredClone(initial), writes: [] };
  fixture.setRpc(async (method, args) => {
    if (method === "getScriptCard") return { path: CARD };
    if (method === "getCardMemory") {
      if (state.readError) throw state.readError;
      return structuredClone(state.data);
    }
    if (method === "changeCardMemoryPreference") {
      state.writes.push({ method, args: structuredClone(args) });
      const current = state.data.preferences;
      if (args.action === "add") {
        if (!current.includes(args.content)) current.push(args.content);
        return { saved: true };
      }
      if (args.action === "replace") {
        const at = current.indexOf(args.oldText);
        if (at === -1) throw new Error("偏好已变化，请重新读取后使用旧原文修改");
        current.splice(at, 1, args.content);
        return { saved: true };
      }
      if (args.action === "remove") {
        const at = current.indexOf(args.oldText);
        if (at === -1) throw new Error("偏好已变化，请重新读取后使用旧原文修改");
        current.splice(at, 1);
        return { saved: true };
      }
      throw new Error("不支持的偏好操作");
    }
    if (method === "changeCardMemoryExperience") {
      state.writes.push({ method, args: structuredClone(args) });
      if (args.action === "archive") {
        state.data.experiences = state.data.experiences.filter((item) => item.id !== args.id);
        return { archived: true, document: { id: args.id, status: "archived" } };
      }
      if (args.action === "save") {
        const id = args.id || "exp-" + (state.data.experiences.length + 1);
        const item = {
          id,
          scope: args.scope || "card",
          title: args.title,
          content: JSON.stringify({
            problem: args.problem || "",
            attempts: args.attempts || "",
            solution: args.solution || "",
            status: args.status || "unverified",
            evidence: args.evidence || "",
          }),
        };
        state.data.experiences = [item, ...state.data.experiences.filter((existing) => existing.id !== id)].slice(0, 5);
        return { saved: true, document: { id } };
      }
      throw new Error("不支持的经验操作");
    }
    throw new Error("unexpected host rpc: " + method);
  });
  return state;
}

after(cleanupTempDirs);

describe("tavern_memory registration", () => {
  test("exports domain and build-time factory safe with empty context", () => {
    assert.equal(domain, "memory");
    const built = tools({});
    assert.ok(Array.isArray(built));
    const names = built.map((tool) => tool.name);
    assert.deepEqual(names, ["tavern_memory_read", "tavern_memory_write"]);
    for (const tool of built) {
      assert.equal(typeof tool.description, "string");
      assert.ok(/[\u4e00-\u9fff]/.test(tool.description), "description should be Chinese");
      assert.equal(tool.inputSchema?.type, "object");
      assert.equal(typeof tool.handler, "function");
    }
    const readRequired = built.find((tool) => tool.name === "tavern_memory_read").inputSchema.required ?? [];
    const writeRequired = built.find((tool) => tool.name === "tavern_memory_write").inputSchema.required ?? [];
    assert.ok(readRequired.includes("action") && readRequired.includes("scope"));
    assert.ok(writeRequired.includes("action") && writeRequired.includes("scope") && writeRequired.includes("expectedRevision"));
  });
});

describe("tavern_memory_read", () => {
  test("returns revision, preferences and paged experiences with stable revision across pages", async () => {
    const fixture = createFixture();
    const payload = {
      enabled: true,
      preferences: ["简洁回答", "使用中文"],
      experiences: Array.from({ length: 25 }, (_, i) => ({
        id: "e" + i,
        scope: "card",
        title: "经验" + i,
        content: "内容" + i,
      })),
    };
    fixture.setRpc(async (method, args) => {
      if (method === "getScriptCard") return { path: CARD };
      if (method === "getScriptCard") return { path: CARD };
      if (method !== "getCardMemory") throw new Error("unexpected rpc: " + method);
      if (args.query) {
        return { enabled: true, preferences: payload.preferences, experiences: payload.experiences.filter((e) => e.title.includes(args.query)) };
      }
      return structuredClone(payload);
    });

    const first = await callOk(readFor(fixture), { action: "get", scope: "card", card: CARD, sessionId: SESSION, offset: 0, limit: 10 });
    assert.equal(first.scope, "card");
    assert.equal(first.card, CARD);
    assert.equal(first.enabled, true);
    assert.equal(first.revision, stateRevision(payload));
    assert.equal(first.revisionTracked, false);
    assert.deepEqual(first.preferences, payload.preferences);
    assert.equal(first.total, 25);
    assert.equal(first.experiences.length, 10);
    assert.equal(first.experiences[0].id, "e0");
    assert.equal(first.experiences[9].id, "e9");
    assert.equal(first.nextOffset, 10);
    assert.deepEqual(
      fixture.calls.find((call) => call.method === "getCardMemory"),
      { method: "getCardMemory", args: { sessionId: SESSION } },
    );
    assert.deepEqual(fixture.calls.find((call) => call.method === "getScriptCard"), {
      method: "getScriptCard",
      args: { sessionId: SESSION },
    });
    assert.equal(fixture.calls.filter((call) => call.method === "getCardMemory").length, 1);

    const second = await callOk(readFor(fixture), { action: "get", scope: "card", card: CARD, sessionId: SESSION, offset: 10, limit: 10 });
    assert.equal(second.revision, first.revision);
    assert.equal(second.experiences.length, 10);
    assert.equal(second.experiences[0].id, "e10");
    assert.equal(second.nextOffset, 20);

    const last = await callOk(readFor(fixture), { action: "get", scope: "card", card: CARD, sessionId: SESSION, offset: 20, limit: 10 });
    assert.equal(last.experiences.length, 5);
    assert.equal(last.experiences[0].id, "e20");
    assert.equal(last.nextOffset, null);

    const queried = await callOk(readFor(fixture), { action: "get", scope: "card", card: CARD, sessionId: SESSION, query: "经验1" });
    const queryCall = fixture.calls[fixture.calls.length - 1];
    assert.deepEqual(queryCall, { method: "getCardMemory", args: { sessionId: SESSION, query: "经验1" } });
    assert.ok(queried.experiences.every((item) => item.title.includes("经验1")));
  });

  test("uses host revision field when provided", async () => {
    const fixture = createFixture();
    fixture.setRpc(async (method) => {
      if (method === "getScriptCard") return { path: CARD };
      if (method === "getScriptCard") return { path: CARD };
      if (method !== "getCardMemory") throw new Error("unexpected rpc: " + method);
      return { enabled: true, preferences: [], experiences: [], revision: "host-rev-7" };
    });
    const out = await callOk(readFor(fixture), { action: "get", scope: "card", card: CARD, sessionId: SESSION });
    assert.equal(out.revision, "host-rev-7");
    assert.equal(out.revisionTracked, true);
  });

  test("reports enabled false honestly when host has no chat", async () => {
    const fixture = createFixture();
    fixture.setRpc(async (method) => {
      if (method === "getScriptCard") return { path: CARD };
      if (method === "getScriptCard") return { path: CARD };
      if (method !== "getCardMemory") throw new Error("unexpected rpc: " + method);
      return { enabled: false };
    });
    const out = await callOk(readFor(fixture), { action: "get", scope: "card", card: CARD, sessionId: SESSION });
    assert.equal(out.enabled, false);
    assert.deepEqual(out.preferences, []);
    assert.deepEqual(out.experiences, []);
    assert.equal(out.revision, stateRevision({ enabled: false }));
    assert.ok(out.warnings.length > 0);
  });

  test("rejects missing/invalid scope or card before any host call or snapshot", async () => {
    const fixture = createFixture();
    fixture.setRpc(async () => { throw new Error("host must not be called"); });
    const cases = [
      { action: "get", scope: "card", sessionId: SESSION },
      { action: "get", scope: "card", card: "other/demo.json", sessionId: SESSION },
      { action: "get", scope: "card", card: "cards/../evil.json", sessionId: SESSION },
      { action: "get", scope: "card", card: "cards\\evil.json", sessionId: SESSION },
      { action: "get", scope: "session", sessionId: SESSION },
      { action: "get", scope: "global" },
      { action: "get", card: CARD, sessionId: SESSION },
      { action: "get", scope: "card", card: CARD, sessionId: "" },
      { action: "delete", scope: "card", card: CARD, sessionId: SESSION },
    ];
    for (const args of cases) {
      const err = await callErr(readFor(fixture), args);
      assert.equal(err.errorCode, "METHOD_NOT_ALLOWED", "case: " + JSON.stringify(args));
    }
    assert.equal(fixture.hostCallCount(), 0);
    assert.deepEqual(snapshotFiles(fixture), []);
  });

  test("rejects invalid pagination and query types before host call", async () => {
    const fixture = createFixture();
    for (const extra of [{ limit: 0 }, { limit: 101 }, { offset: -1 }, { limit: 1.5 }, { query: 42 }]) {
      const err = await callErr(readFor(fixture), { action: "get", scope: "card", card: CARD, sessionId: SESSION, ...extra });
      assert.equal(err.errorCode, "INVALID_ARGUMENT", "extra: " + JSON.stringify(extra));
    }
    assert.equal(fixture.hostCallCount(), 0);
  });

  test("fits oversized read responses within the 32KB budget with honest truncation metadata", async () => {
    const fixture = createFixture();
    const payload = {
      enabled: true,
      preferences: Array.from({ length: 80 }, (_, i) => "偏好" + i + "-" + "长".repeat(500)),
      experiences: Array.from({ length: 80 }, (_, i) => ({
        id: "big-" + i,
        scope: "card",
        title: "标题" + i,
        content: "内容".repeat(600) + i,
      })),
    };
    fixture.setRpc(async (method) => {
      if (method === "getScriptCard") return { path: CARD };
      if (method !== "getCardMemory") throw new Error("unexpected rpc: " + method);
      return structuredClone(payload);
    });
    const out = await callOk(readFor(fixture), { action: "get", scope: "card", card: CARD, sessionId: SESSION, offset: 0, limit: 100 });
    assert.equal(out.truncated, true);
    assert.ok(out.warnings.length > 0);
    const served = out.experiences.length;
    assert.ok(served >= 1 && served < 80);
    assert.equal(out.total, 80);
    assert.equal(out.nextOffset, served);
    assert.ok(out.preferences.length < 80);
    assert.equal(out.preferencesTruncated, true);
    assert.equal(out.revision, stateRevision(payload));
  });

  test("redacts secret-looking fields and credential text without deleting ordinary content", async () => {
    const fixture = createFixture();
    const payload = {
      enabled: true,
      preferences: [
        "喜欢简洁回答",
        "备忘 token=TOKENLEAK123",
        "api_key=sk-leak-999",
        "普通说明：token 数量统计很重要",
      ],
      experiences: [
        { id: "e1", scope: "card", title: "正常标题", content: "普通经验，提到 token 但不是说密钥", apiKey: "FIELDLEAK999" },
        { id: "e2", scope: "card", title: "凭据样例", content: "Authorization: UserSecretBearer999", password: "PWLEAK999" },
      ],
    };
    fixture.setRpc(async (method) => {
      if (method === "getScriptCard") return { path: CARD };
      if (method !== "getCardMemory") throw new Error("unexpected rpc: " + method);
      return structuredClone(payload);
    });
    const res = await readFor(fixture).handler({ action: "get", scope: "card", card: CARD, sessionId: SESSION });
    const rawText = res.content[0].text;
    for (const secret of ["TOKENLEAK123", "sk-leak-999", "FIELDLEAK999", "PWLEAK999", "UserSecretBearer999"]) {
      assert.ok(!rawText.includes(secret), "response leaked " + secret);
    }
    const out = JSON.parse(rawText);
    assert.ok(out.preferences.includes("喜欢简洁回答"));
    assert.ok(out.preferences.includes("普通说明：token 数量统计很重要"));
    assert.equal(out.experiences.find((item) => item.id === "e1").content, "普通经验，提到 token 但不是说密钥");
    assert.equal(out.experiences.find((item) => item.id === "e1").apiKey, "[redacted]");
    assert.equal(out.revision, stateRevision(payload));
    assert.ok(!rawText.includes("TOKENLEAK123"));
  });
});

describe("tavern_memory_write", () => {
  test("set-preference add forwards correct host args, snapshots before state and verifies", async () => {
    const fixture = createFixture();
    const initial = { enabled: true, preferences: ["旧偏好"], experiences: [] };
    const state = setupMemoryHost(fixture, initial);
    const rev = stateRevision(initial);

    const out = await callOk(writeFor(fixture), {
      action: "set-preference",
      scope: "card",
      card: CARD,
      sessionId: SESSION,
      expectedRevision: rev,
      operation: "add",
      content: "新偏好",
    });

    assert.equal(out.scope, "card");
    assert.equal(out.verified, true);
    assert.equal(out.changed, true);
    assert.equal(out.undoSupported, false);
    assert.equal(out.revisionBefore, rev);
    assert.equal(out.revisionAfter, stateRevision(state.data));
    assert.equal(out.revisionTracked, false);
    assert.equal(typeof out.snapshot, "string");
    assert.ok(Array.isArray(out.warnings));
    assert.ok(out.warnings.some((w) => w.includes("revisionTracked:false") || w.includes("stateRevision")));
    assert.ok(isObject(out.summaryBefore) && isObject(out.summaryAfter));
    assert.deepEqual(state.writes[0], {
      method: "changeCardMemoryPreference",
      args: { sessionId: SESSION, action: "add", content: "新偏好" },
    });
    const files = snapshotFiles(fixture);
    assert.equal(files.length, 1);
    assert.ok(files[0].endsWith(out.snapshot + ".json"));
    const envelope = fixture.resourceSnapshotEnvelope(files[0]);
    assert.equal(envelope.domain, "memory");
    assert.equal(envelope.target, CARD);
    assert.equal(envelope.revisionBefore, rev);
    assert.deepEqual(envelope.payload.preferences, ["旧偏好"]);
  });

  test("set-preference replace/remove map explicit operations and touch only expected values", async () => {
    const fixture = createFixture();
    const initial = { enabled: true, preferences: ["甲偏好", "乙偏好"], experiences: [] };
    const state = setupMemoryHost(fixture, initial);
    let rev = stateRevision(state.data);

    const replaced = await callOk(writeFor(fixture), {
      action: "set-preference", scope: "card", card: CARD, sessionId: SESSION,
      expectedRevision: rev, operation: "replace", oldText: "甲偏好", content: "甲偏好-改",
    });
    assert.equal(replaced.verified, true);
    assert.deepEqual(state.writes[0].args, { sessionId: SESSION, action: "replace", content: "甲偏好-改", oldText: "甲偏好" });

    rev = replaced.revisionAfter;
    const removed = await callOk(writeFor(fixture), {
      action: "set-preference", scope: "card", card: CARD, sessionId: SESSION,
      expectedRevision: rev, operation: "remove", oldText: "乙偏好", confirm: true,
    });
    assert.equal(removed.verified, true);
    assert.deepEqual(state.writes[1].args, { sessionId: SESSION, action: "remove", oldText: "乙偏好" });
    assert.deepEqual(state.data.preferences, ["甲偏好-改"]);
    assert.equal(snapshotFiles(fixture).length, 2);
  });

  test("set-preference alias preferenceAction is accepted but missing action/value is rejected before RPC", async () => {
    const fixture = createFixture();
    const initial = { enabled: true, preferences: [], experiences: [] };
    const state = setupMemoryHost(fixture, initial);
    const rev = stateRevision(initial);

    const bad = [
      { operation: undefined, content: "x" },
      { operation: "add" },
      { operation: "add", content: "   " },
      { operation: "replace", content: "x" },
      { operation: "remove" },
      { operation: "remove", oldText: "" },
      { operation: "bogus", content: "x" },
      { operation: "add", content: "x".repeat(1001) },
    ];
    for (const extra of bad) {
      const args = { action: "set-preference", scope: "card", card: CARD, sessionId: SESSION, expectedRevision: rev, ...extra };
      if (extra.operation === undefined) delete args.operation;
      const err = await callErr(writeFor(fixture), args);
      assert.ok(["METHOD_NOT_ALLOWED", "INVALID_ARGUMENT"].includes(err.errorCode), "unexpected code for " + JSON.stringify(extra) + ": " + err.errorCode);
    }
    assert.equal(fixture.hostCallCount(), 0);
    assert.deepEqual(snapshotFiles(fixture), []);

    const ok = await callOk(writeFor(fixture), {
      action: "set-preference", scope: "card", card: CARD, sessionId: SESSION,
      expectedRevision: rev, preferenceAction: "add", content: "别名动作",
    });
    assert.equal(ok.verified, true);
    assert.equal(state.writes[0].args.action, "add");
  });

  test("record-experience save forwards explicit values and verifies via re-read", async () => {
    const fixture = createFixture();
    const initial = { enabled: true, preferences: [], experiences: [{ id: "old", scope: "card", title: "旧经验", content: "{}" }] };
    const state = setupMemoryHost(fixture, initial);
    const rev = stateRevision(initial);

    const out = await callOk(writeFor(fixture), {
      action: "record-experience", scope: "card", card: CARD, sessionId: SESSION,
      expectedRevision: rev, operation: "save",
      title: "新经验", problem: "问题", attempts: "尝试", solution: "方案",
      status: "unverified",
    });
    assert.equal(out.verified, true);
    assert.equal(out.changed, true);
    assert.equal(out.revisionAfter, stateRevision(state.data));
    assert.deepEqual(state.writes[0], {
      method: "changeCardMemoryExperience",
      args: {
        sessionId: SESSION, action: "save", title: "新经验",
        problem: "问题", attempts: "尝试", solution: "方案", status: "unverified",
      },
    });
    assert.equal(snapshotFiles(fixture).length, 1);
  });

  test("record-experience archive and validated status evidence map correctly", async () => {
    const fixture = createFixture();
    const initial = { enabled: true, preferences: [], experiences: [{ id: "old1", scope: "card", title: "旧", content: "{}" }] };
    const state = setupMemoryHost(fixture, initial);
    let rev = stateRevision(initial);

    const saved = await callOk(writeFor(fixture), {
      action: "record-experience", scope: "card", card: CARD, sessionId: SESSION,
      expectedRevision: rev, operation: "save", title: "已验证经验",
      status: "runtime-verified", evidence: "运行日志第 3 行", experienceScope: "shared",
    });
    assert.equal(saved.verified, true);
    assert.deepEqual(state.writes[0].args, {
      sessionId: SESSION, action: "save", title: "已验证经验", status: "runtime-verified", evidence: "运行日志第 3 行", scope: "shared",
    });

    rev = saved.revisionAfter;
    const archived = await callOk(writeFor(fixture), {
      action: "record-experience", scope: "card", card: CARD, sessionId: SESSION,
      expectedRevision: rev, operation: "archive", id: "old1", confirm: true,
    });
    assert.equal(archived.verified, true);
    assert.deepEqual(state.writes[1].args, { sessionId: SESSION, action: "archive", id: "old1" });
    assert.ok(!state.data.experiences.some((item) => item.id === "old1"));
    assert.equal(snapshotFiles(fixture).length, 2);
  });

  test("record-experience rejects missing/unknown operations and incomplete values before RPC", async () => {
    const fixture = createFixture();
    const initial = { enabled: true, preferences: [], experiences: [] };
    setupMemoryHost(fixture, initial);
    const rev = stateRevision(initial);
    const bad = [
      {},
      { operation: "bogus", title: "x" },
      { operation: "save" },
      { operation: "save", title: "   " },
      { operation: "save", title: "x", status: "bogus" },
      { operation: "save", title: "x", status: "static-validated" },
      { operation: "save", title: "x", status: "user-confirmed", evidence: "  " },
      { operation: "save", title: "x".repeat(161) },
      { operation: "save", title: "x", problem: 5 },
      { operation: "archive" },
      { operation: "archive", id: "  " },
      { operation: "save", title: "x", experienceScope: "global" },
    ];
    for (const extra of bad) {
      const err = await callErr(writeFor(fixture), {
        action: "record-experience", scope: "card", card: CARD, sessionId: SESSION, expectedRevision: rev, ...extra,
      });
      assert.ok(["METHOD_NOT_ALLOWED", "INVALID_ARGUMENT"].includes(err.errorCode), "unexpected code for " + JSON.stringify(extra) + ": " + err.errorCode);
    }
    assert.equal(fixture.hostCallCount(), 0);
    assert.deepEqual(snapshotFiles(fixture), []);
  });

  test("write requires valid card/scope and rejects secret-named fields and unsupported actions before host RPC", async () => {
    const fixture = createFixture();
    const initial = { enabled: true, preferences: [], experiences: [] };
    setupMemoryHost(fixture, initial);
    const rev = stateRevision(initial);
    const base = { action: "set-preference", scope: "card", card: CARD, sessionId: SESSION, expectedRevision: rev, operation: "add", content: "x" };
    const cases = [
      { ...base, card: undefined },
      { ...base, card: "cards/../x.json" },
      { ...base, scope: "global" },
      { ...base, scope: undefined },
      { ...base, action: "delete-memory" },
      { ...base, apiKey: "sk-should-reject" },
      { ...base, token: "tok-should-reject" },
    ];
    for (const args of cases) {
      if (args.card === undefined) delete args.card;
      if (args.scope === undefined) delete args.scope;
      const err = await callErr(writeFor(fixture), args);
      assert.equal(err.errorCode, "METHOD_NOT_ALLOWED", "case: " + JSON.stringify(args));
      assert.ok(!String(err.message).includes("sk-should-reject"));
      assert.ok(!String(err.message).includes("tok-should-reject"));
    }
    assert.equal(fixture.hostCallCount(), 0);
    assert.deepEqual(snapshotFiles(fixture), []);
  });

  test("revision missing or mismatched is rejected with zero writes and zero snapshots", async () => {
    const fixture = createFixture();
    const initial = { enabled: true, preferences: ["旧"], experiences: [] };
    const state = setupMemoryHost(fixture, initial);
    const rev = stateRevision(initial);
    const base = { action: "set-preference", scope: "card", card: CARD, sessionId: SESSION, operation: "add", content: "新" };

    const missing = await callErr(writeFor(fixture), base);
    assert.equal(missing.errorCode, "METHOD_NOT_ALLOWED");
    assert.equal(fixture.hostCallCount(), 0);
    assert.deepEqual(snapshotFiles(fixture), []);

    const wrong = "sha256:" + "0".repeat(64);
    const conflict = await callErr(writeFor(fixture), { ...base, expectedRevision: wrong });
    assert.equal(conflict.errorCode, "REVISION_CONFLICT");
    assert.ok(conflict.message.includes(wrong), "conflict message should name expected revision");
    assert.ok(conflict.message.includes(rev), "conflict message should name actual revision");
    assert.equal(state.writes.length, 0);
    assert.deepEqual(snapshotFiles(fixture), []);
    assert.equal(fixture.calls.filter((call) => call.method === "changeCardMemoryPreference").length, 0);
  });

  test("failed host write removes the just-created snapshot and redacts error secrets", async () => {
    const fixture = createFixture();
    const initial = { enabled: true, preferences: ["旧"], experiences: [] };
    const rev = stateRevision(initial);
    fixture.setRpc(async (method) => {
      if (method === "getScriptCard") return { path: CARD };
      if (method === "getCardMemory") return structuredClone(initial);
      if (method === "changeCardMemoryPreference") throw new Error("宿主写入失败 token=FAILSECRET123");
      throw new Error("unexpected rpc: " + method);
    });
    const err = await callErr(writeFor(fixture), {
      action: "set-preference", scope: "card", card: CARD, sessionId: SESSION,
      expectedRevision: rev, operation: "add", content: "新偏好",
    });
    assert.ok(err.errorCode, "wrapped host error should carry an errorCode");
    assert.ok(!String(err.message).includes("FAILSECRET123"), "error must not leak token");
    assert.deepEqual(snapshotFiles(fixture), []);
  });

  test("post-write verification failure keeps snapshot and reports verified false with warnings", async () => {
    const fixture = createFixture();
    const initial = { enabled: true, preferences: ["旧偏好"], experiences: [] };
    fixture.setRpc(async (method) => {
      if (method === "getScriptCard") return { path: CARD };
      if (method === "getCardMemory") return structuredClone(initial);
      if (method === "changeCardMemoryPreference") return { saved: true };
      throw new Error("unexpected rpc: " + method);
    });
    const out = await callOk(writeFor(fixture), {
      action: "set-preference", scope: "card", card: CARD, sessionId: SESSION,
      expectedRevision: stateRevision(initial), operation: "add", content: "没写入的偏好",
    });
    assert.equal(out.ok, true);
    assert.equal(out.verified, false);
    assert.equal(out.revisionAfter, stateRevision(initial));
    assert.equal(out.changed, false);
    assert.ok(out.warnings.some((w) => w.includes("写后验证失败")));
    assert.equal(snapshotFiles(fixture).length, 1);
  });

  test("experience save outside host top-5 re-read is reported unverified, not silently success", async () => {
    const fixture = createFixture();
    const initial = {
      enabled: true,
      preferences: [],
      experiences: Array.from({ length: 5 }, (_, i) => ({ id: "e" + i, scope: "card", title: "已有" + i, content: "{}" })),
    };
    const state = setupMemoryHost(fixture, initial);
    // Simulate host search only returning the original top 5 even after save.
    fixture.setRpc(async (method, args) => {
      if (method === "getScriptCard") return { path: CARD };
      if (method === "changeCardMemoryExperience") {
        state.writes.push({ method, args: structuredClone(args) });
        return { saved: true, document: { id: "hidden-new" } };
      }
      if (method === "getCardMemory") return structuredClone(initial);
      throw new Error("unexpected rpc: " + method);
    });
    const out = await callOk(writeFor(fixture), {
      action: "record-experience", scope: "card", card: CARD, sessionId: SESSION,
      expectedRevision: stateRevision(initial), operation: "save", title: "不在前五的新经验",
    });
    assert.equal(out.ok, true);
    assert.equal(out.verified, false);
    assert.ok(out.warnings.some((w) => w.includes("写后验证失败")));
    assert.ok(out.warnings.some((w) => w.includes("前 5") || w.includes("前5") || w.includes("搜索")));
    assert.equal(snapshotFiles(fixture).length, 1);
    assert.equal(state.writes.length, 1);
  });

  test("failed post-write re-read keeps snapshot and reports verified false", async () => {
    const fixture = createFixture();
    const initial = { enabled: true, preferences: ["旧"], experiences: [] };
    let reads = 0;
    fixture.setRpc(async (method) => {
      if (method === "getScriptCard") return { path: CARD };
      if (method === "getCardMemory") {
        reads += 1;
        if (reads === 1) return structuredClone(initial);
        throw new Error("写后读取失败 token=POSTFAILSECRET");
      }
      if (method === "changeCardMemoryPreference") return { saved: true };
      throw new Error("unexpected rpc: " + method);
    });
    const out = await callOk(writeFor(fixture), {
      action: "set-preference", scope: "card", card: CARD, sessionId: SESSION,
      expectedRevision: stateRevision(initial), operation: "add", content: "新偏好",
    });
    assert.equal(out.verified, false);
    assert.equal(out.revisionAfter, null);
    assert.ok(out.warnings.some((w) => w.includes("写后重读失败")));
    assert.ok(!JSON.stringify(out).includes("POSTFAILSECRET"));
    assert.equal(snapshotFiles(fixture).length, 1);
  });

  test("snapshot and write receipt redact secret-looking memory content but keep normal content", async () => {
    const fixture = createFixture();
    const initial = { enabled: true, preferences: ["普通偏好", "token=SNAPSHOTLEAK777"], experiences: [] };
    const state = setupMemoryHost(fixture, initial);
    const out = await callOk(writeFor(fixture), {
      action: "set-preference", scope: "card", card: CARD, sessionId: SESSION,
      expectedRevision: stateRevision(initial), operation: "add", content: "普通新偏好",
    });
    assert.equal(out.verified, true);
    const files = snapshotFiles(fixture);
    assert.equal(files.length, 1);
    const envelopeText = JSON.stringify(fixture.resourceSnapshotEnvelope(files[0]));
    assert.ok(!envelopeText.includes("SNAPSHOTLEAK777"), "snapshot leaked secret-shaped content");
    assert.ok(envelopeText.includes("普通偏好"));
    assert.ok(!JSON.stringify(out).includes("SNAPSHOTLEAK777"));
    assert.ok(state.data.preferences.includes("普通新偏好"));
    assert.ok(!JSON.stringify(out).includes("token=SNAPSHOTLEAK777"));
  });

  test("requires a non-empty sessionId bound to the requested card before any memory RPC", async () => {
    const fixture = createFixture();
    fixture.setRpc(async (method) => {
      if (method === "getScriptCard") return { path: "cards/other.json" };
      if (method === "getCardMemory") return { enabled: true, preferences: [], experiences: [] };
      if (method === "changeCardMemoryPreference" || method === "changeCardMemoryExperience") throw new Error("write must not run on mismatch");
      throw new Error("unexpected rpc: " + method);
    });
    const missing = await callErr(readFor(fixture), { action: "get", scope: "card", card: CARD });
    assert.equal(missing.errorCode, "METHOD_NOT_ALLOWED");
    const mismatched = await callErr(readFor(fixture), { action: "get", scope: "card", card: CARD, sessionId: "sess-for-other-card" });
    assert.equal(mismatched.errorCode, "METHOD_NOT_ALLOWED");
    assert.equal(fixture.calls.filter((c) => c.method === "getCardMemory").length, 0);
    assert.deepEqual(snapshotFiles(fixture), []);

    const writeMissing = await callErr(writeFor(fixture), {
      action: "set-preference", scope: "card", card: CARD, expectedRevision: "x", operation: "add", content: "新偏好",
    });
    assert.equal(writeMissing.errorCode, "METHOD_NOT_ALLOWED");
    const writeMismatch = await callErr(writeFor(fixture), {
      action: "set-preference", scope: "card", card: CARD, sessionId: "sess-for-other-card", expectedRevision: "x", operation: "add", content: "新偏好",
    });
    assert.equal(writeMismatch.errorCode, "METHOD_NOT_ALLOWED");
    assert.equal(fixture.calls.filter((c) => c.method === "changeCardMemoryPreference" || c.method === "changeCardMemoryExperience").length, 0);
    assert.deepEqual(snapshotFiles(fixture), []);
  });

  test("destructive remove/archive require explicit confirm:true before host RPC or snapshot", async () => {
    const fixture = createFixture();
    const initial = { enabled: true, preferences: ["旧"], experiences: [{ id: "old1", scope: "card", title: "旧", content: "{}" }] };
    const state = setupMemoryHost(fixture, initial);
    const rev = stateRevision(initial);
    for (const confirm of [undefined, false]) {
      const removeArgs = {
        action: "set-preference", scope: "card", card: CARD, sessionId: SESSION,
        expectedRevision: rev, operation: "remove", oldText: "旧",
      };
      if (confirm !== undefined) removeArgs.confirm = confirm;
      const removeErr = await callErr(writeFor(fixture), removeArgs);
      assert.equal(removeErr.errorCode, "METHOD_NOT_ALLOWED");
      assert.match(removeErr.message, /pass confirm:true/);

      const archiveArgs = {
        action: "record-experience", scope: "card", card: CARD, sessionId: SESSION,
        expectedRevision: rev, operation: "archive", id: "old1",
      };
      if (confirm !== undefined) archiveArgs.confirm = confirm;
      const archiveErr = await callErr(writeFor(fixture), archiveArgs);
      assert.equal(archiveErr.errorCode, "METHOD_NOT_ALLOWED");
      assert.match(archiveErr.message, /pass confirm:true/);
    }
    assert.equal(state.writes.length, 0);
    assert.deepEqual(snapshotFiles(fixture), []);
    assert.equal(fixture.calls.filter((c) => c.method !== "getScriptCard").length, 0);
  });

  test("archive is verified:false when host search cannot observe the archived record", async () => {
    const fixture = createFixture();
    const initial = { enabled: true, revision: "rev-a", preferences: [], experiences: [{ id: "other", scope: "card", title: "其他", content: "{}" }] };
    fixture.setRpc(async (method) => {
      if (method === "getScriptCard") return { path: CARD };
      if (method === "getCardMemory") return structuredClone(initial);
      if (method === "changeCardMemoryExperience") return { archived: true };
      throw new Error("unexpected rpc: " + method);
    });
    const out = await callOk(writeFor(fixture), {
      action: "record-experience", scope: "card", card: CARD, sessionId: SESSION,
      expectedRevision: "rev-a", operation: "archive", id: "hidden-archived", confirm: true,
    });
    assert.equal(out.changed, false);
    assert.equal(out.verified, false);
    assert.equal(out.revisionTracked, true);
    assert.ok(out.warnings.some((w) => w.includes("前 5") && /unverifiable/.test(w)));
  });

  test("failed post-write re-read reports revisionTracked:false even when host revisions were used", async () => {
    const fixture = createFixture();
    const initial = { enabled: true, revision: "rev-a", preferences: ["旧"], experiences: [] };
    let reads = 0;
    fixture.setRpc(async (method) => {
      if (method === "getScriptCard") return { path: CARD };
      if (method === "getCardMemory") {
        reads += 1;
        if (reads === 1) return structuredClone(initial);
        throw new Error("post read failed");
      }
      if (method === "changeCardMemoryPreference") return { saved: true };
      throw new Error("unexpected rpc: " + method);
    });
    const out = await callOk(writeFor(fixture), {
      action: "set-preference", scope: "card", card: CARD, sessionId: SESSION,
      expectedRevision: "rev-a", operation: "add", content: "新",
    });
    assert.equal(out.verified, false);
    assert.equal(out.revisionTracked, false);
    assert.equal(out.revisionAfter, null);
  });

  test("oversized single experience is skipped with honest warning and pagination advances", async () => {
    const fixture = createFixture();
    const huge = (id) => {
      const item = { id, scope: "card", title: "超大" };
      for (let i = 0; i < 80; i += 1) item["f" + i] = "x".repeat(480);
      return item;
    };
    const payload = { enabled: true, preferences: [], experiences: [huge("big-0"), huge("big-1")] };
    fixture.setRpc(async (method) => {
      if (method === "getScriptCard") return { path: CARD };
      if (method === "getCardMemory") return structuredClone(payload);
      throw new Error("unexpected rpc: " + method);
    });
    const out = await callOk(readFor(fixture), { action: "get", scope: "card", card: CARD, sessionId: SESSION, offset: 0, limit: 100 });
    assert.equal(out.experiences.length, 0);
    assert.ok(out.nextOffset !== null && out.nextOffset > 0);
    assert.equal(out.hasMore, true);
    assert.equal(out.truncated, true);
    assert.ok(out.warnings.some((w) => /跳过/.test(w) && /oversized/.test(w)));
    assert.ok(Buffer.byteLength(JSON.stringify(out), "utf8") <= 30720);

    const last = await callOk(readFor(fixture), { action: "get", scope: "card", card: CARD, sessionId: SESSION, offset: 1, limit: 100 });
    assert.equal(last.experiences.length, 0);
    assert.equal(last.nextOffset, null);
    assert.equal(last.hasMore, false);
  });
});
