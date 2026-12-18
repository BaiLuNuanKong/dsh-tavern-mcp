import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { HostError } from "../lib/host.js";
import { stateRevision } from "../lib/guards.js";
import { domain, tools as conversationSettingsTools } from "../tools/conversation-settings.js";
import { createFixture, cleanupTempDirs } from "./helpers/fixture.mjs";

after(() => cleanupTempDirs());

const RESP_BUDGET = 30720;
const SESSION_ID = "session-settings-1";
const SHORTCUT_DEFAULTS = {
  story: ["让对手戏角色更主动", "多点暧昧动作", "增加突发插曲", "场景换到白天户外"],
  script: ["侧重角色行动", "直接开新场景"],
};

const clone = (v) => structuredClone(v);
const byteLen = (v) => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v), "utf8");
const stateOfBackground = (s) => ({
  backgroundModel: s.backgroundModel ?? null,
  backgroundTasks: s.backgroundTasks ?? null,
  webSearchEnabled: s.webSearchEnabled ?? null,
  candidateTabs: s.candidateTabs ?? null,
  storyOutputToolCall: s.storyOutputToolCall ?? null,
  disabledForegroundTools: Array.isArray(s.disabledForegroundTools) ? s.disabledForegroundTools : [],
});
const revOfBackground = (s) => stateRevision(stateOfBackground(s));
const stateOfPrefs = (p) => ({
  candidatePickMode: p.candidatePickMode ?? null,
  candidateDismissMode: p.candidateDismissMode ?? null,
  candidateAutoGenerate: p.candidateAutoGenerate ?? null,
  candidateTabs: p.candidateTabs ?? null,
});
const revOfShortcuts = (shortcuts) => stateRevision({ shortcuts: shortcuts ?? null });

const target = (tools) => ({
  read: tools.find((t) => t.name === "tavern_conversation_settings_read"),
  write: tools.find((t) => t.name === "tavern_conversation_settings_write"),
});

let activeCtx = {};
function makeTools() {
  const ctxProxy = new Proxy({}, { get(_target, prop) { return activeCtx[prop]; } });
  const list = conversationSettingsTools(ctxProxy);
  const found = target(list);
  assert.ok(found.read, "read tool exists");
  assert.ok(found.write, "write tool exists");
  return found;
}

function snapshotCount(fixture) {
  let count = 0;
  for (const targetName of ["background-model", "guidance-shortcuts"]) {
    count += fixture.resourceSnapshots.list({ domain, target: targetName }).length;
  }
  return count;
}

async function callOk(tool, args, budget = RESP_BUDGET) {
  const res = await tool.handler(args);
  assert.ok(res?.content?.[0]?.text, "toolResult envelope");
  assert.ok(!res.isError, "unexpected tool error: " + res.content[0].text);
  const text = res.content[0].text;
  assert.ok(byteLen(text) <= budget, "response exceeds " + budget + " bytes: " + byteLen(text));
  return JSON.parse(text);
}

async function callErr(tool, args) {
  try {
    const res = await tool.handler(args);
    assert.ok(res?.isError, "expected tool error, got success: " + JSON.stringify(res));
    return { errorCode: "RESULT_IS_ERROR", message: res.content?.[0]?.text ?? "" };
  } catch (error) {
    assert.ok(error instanceof HostError, "handler must throw HostError: " + (error?.stack ?? error));
    return { errorCode: error.errorCode, message: error.message };
  }
}

function baseBackground(overrides = {}) {
  return {
    ok: true,
    backgroundModel: { provider: "provider-a", model: "model-a" },
    backgroundTasks: { variables: true, foregroundCandidates: false, preset: false, worldbookScreening: false },
    webSearchEnabled: true,
    candidateTabs: false,
    storyOutputToolCall: false,
    disabledForegroundTools: ["tavern_generate_body"],
    ...overrides,
  };
}

function makeHarness(options = {}) {
  const fixture = createFixture();
  activeCtx = fixture.ctx;
  const state = {
    sessions: clone(options.sessions ?? { [SESSION_ID]: baseBackground() }),
    prefs: clone(options.prefs ?? {
      ok: true,
      candidatePickMode: "manual",
      candidateDismissMode: "keep",
      candidateAutoGenerate: false,
      candidateTabs: true,
    }),
    shortcuts: clone(options.shortcuts ?? { story: ["旧一", "旧二"], script: ["脚本旧"] }),
  };
  const getCounts = { background: 0, guidance: 0 };
  const currentShortcuts = () => {
    const raw = state.shortcuts ?? {};
    const pick = (mode) => Array.isArray(raw[mode])
      ? raw[mode].map((s) => String(s).trim()).filter(Boolean)
      : [...SHORTCUT_DEFAULTS[mode]];
    return { story: pick("story"), script: pick("script") };
  };
  const rpc = async (method, args = {}) => {
    if (method === "getConversationBackgroundModel") {
      getCounts.background += 1;
      if (options.failBackgroundRead) throw options.failBackgroundRead;
      const found = state.sessions[args.sessionId];
      if (!found) throw new HostError("会话不存在", { errorCode: "NOT_FOUND" });
      return clone(found);
    }
    if (method === "setConversationBackgroundModel") {
      if (options.failBackgroundWrite) throw options.failBackgroundWrite;
      const found = state.sessions[args.sessionId];
      if (!found) throw new HostError("会话不存在", { errorCode: "NOT_FOUND" });
      const next = clone(found);
      if (Object.hasOwn(args, "backgroundModel")) next.backgroundModel = args.backgroundModel === null ? null : clone(args.backgroundModel);
      if (Object.hasOwn(args, "backgroundTasks")) {
        const current = next.backgroundTasks && typeof next.backgroundTasks === "object" ? next.backgroundTasks : {};
        const patch = args.backgroundTasks && typeof args.backgroundTasks === "object" ? args.backgroundTasks : {};
        next.backgroundTasks = {
          variables: true,
          foregroundCandidates: patch.foregroundCandidates !== undefined ? patch.foregroundCandidates === true : current.foregroundCandidates === true,
          preset: patch.preset !== undefined ? patch.preset === true : current.preset === true,
          worldbookScreening: false,
        };
      }
      if (Object.hasOwn(args, "webSearchEnabled")) next.webSearchEnabled = args.webSearchEnabled;
      if (Object.hasOwn(args, "candidateTabs")) next.candidateTabs = args.candidateTabs;
      if (Object.hasOwn(args, "storyOutputToolCall")) next.storyOutputToolCall = args.storyOutputToolCall;
      if (Object.hasOwn(args, "disabledForegroundTools")) next.disabledForegroundTools = [...new Set(args.disabledForegroundTools)];
      if (!options.noopBackgroundWrite) state.sessions[args.sessionId] = next;
      if (options.afterBackgroundWrite) options.afterBackgroundWrite(state, args);
      return clone(next);
    }
    if (method === "getCandidatePreferences") {
      return clone(state.prefs);
    }
    if (method === "getCandidateGuidanceShortcuts") {
      getCounts.guidance += 1;
      if (options.failGuidanceRead) throw options.failGuidanceRead;
      return { ok: true, shortcuts: currentShortcuts() };
    }
    if (method === "saveCandidateGuidanceShortcuts") {
      if (options.failGuidanceWrite) throw options.failGuidanceWrite;
      const current = currentShortcuts();
      const mode = args.mode;
      const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
      const nextItems = args.items === null ? SHORTCUT_DEFAULTS[mode] : args.items;
      if (!same(current[mode], args.expected) && !same(current[mode], nextItems)) {
        const error = new Error("快捷提示已在别处更新，请检查列表后重试。");
        error.code = "CANDIDATE_SHORTCUTS_CHANGED";
        throw error;
      }
      if (args.items === null) delete state.shortcuts[mode];
      else state.shortcuts[mode] = [...args.items];
      if (options.afterGuidanceWrite) options.afterGuidanceWrite(state, args);
      return { ok: true, shortcuts: currentShortcuts() };
    }
    throw new Error("unexpected host rpc: " + method);
  };
  fixture.setRpc(rpc);
  return { fixture, state, getCounts, rpc };
}

function rpcMethods(fixture) {
  return fixture.calls.map((call) => call.method);
}

describe("module and schema", () => {
  test("exports domain and builds tools without touching ctx", () => {
    assert.equal(domain, "conversation-settings");
    const tools = conversationSettingsTools({});
    assert.equal(tools.length, 2);
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      "tavern_conversation_settings_read",
      "tavern_conversation_settings_write",
    ]);
    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, "object");
      assert.ok(tool.inputSchema.properties.action.enum.length > 0);
      assert.ok(tool.inputSchema.required.includes("action"));
      assert.ok(tool.inputSchema.required.includes("scope"));
      assert.match(tool.description, /[\u4e00-\u9fff]/);
    }
    const write = tools.find((t) => t.name === "tavern_conversation_settings_write");
    assert.ok(write.inputSchema.required.includes("expectedRevision"));
  });
});

describe("tavern_conversation_settings_read", () => {
  test("enforces explicit action and scope before any host RPC", async () => {
    const tools = makeTools();
    const { fixture } = makeHarness();
    const cases = [
      [{ action: "unknown", scope: "session", sessionId: SESSION_ID }, "METHOD_NOT_ALLOWED"],
      [{ action: "get-background-model" }, "METHOD_NOT_ALLOWED"],
      [{ action: "get-background-model", scope: "global" }, "METHOD_NOT_ALLOWED"],
      [{ action: "get-background-model", scope: "session" }, "METHOD_NOT_ALLOWED"],
      [{ action: "get-background-model", scope: "session", sessionId: "  " }, "METHOD_NOT_ALLOWED"],
      [{ action: "get-candidate-prefs", scope: "session", sessionId: SESSION_ID }, "METHOD_NOT_ALLOWED"],
      [{ action: "get-candidate-prefs", scope: "global", sessionId: SESSION_ID }, "METHOD_NOT_ALLOWED"],
      [{ action: "get-guidance-shortcuts", scope: "session", sessionId: SESSION_ID }, "METHOD_NOT_ALLOWED"],
      [{ action: "get-candidate-prefs", scope: "global", apiKey: "dummy-secret-field-value" }, "METHOD_NOT_ALLOWED"],
      [{ action: "get-candidate-prefs", scope: "global", extra: true }, "INVALID_ARGUMENT"],
    ];
    for (const [args, code] of cases) {
      const err = await callErr(tools.read, args);
      assert.equal(err.errorCode, code, JSON.stringify(args));
    }
    assert.equal(fixture.calls.length, 0);
  });

  test("get-background-model reads session config, trims large arrays, redacts and stays within budget", async () => {
    const tools = makeTools();
    const huge = {
      ...baseBackground({
        foregroundTools: Array.from({ length: 40 }, (_, i) => ({
          name: "tool_" + i,
          description: "描述".repeat(1500),
        })),
        modelCatalog: Array.from({ length: 30 }, (_, i) => ({
          provider: "p" + i,
          models: Array.from({ length: 10 }, (_, j) => ({ id: "m" + j, note: "x".repeat(3000) })),
        })),
        mvuCard: { name: "big-card", content: "y".repeat(60000) },
        requestTools: [{ name: "request-a", apiKey: "dummy-catalog-secret-value" }],
        scoringCatalog: Array.from({ length: 20 }, (_, i) => ({ id: i, desc: "z".repeat(2000) })),
      }),
    };
    const { fixture } = makeHarness({ sessions: { [SESSION_ID]: huge } });
    const result = await callOk(tools.read, {
      action: "get-background-model",
      scope: "session",
      sessionId: SESSION_ID,
    });
    assert.deepEqual(fixture.calls, [{ method: "getConversationBackgroundModel", args: { sessionId: SESSION_ID } }]);
    assert.equal(result.ok, true);
    assert.equal(result.action, "get-background-model");
    assert.equal(result.scope, "session");
    assert.equal(result.sessionId, SESSION_ID);
    assert.deepEqual(result.backgroundModel, huge.backgroundModel);
    assert.deepEqual(result.backgroundTasks, huge.backgroundTasks);
    assert.equal(result.webSearchEnabled, true);
    assert.equal(result.candidateTabs, false);
    assert.equal(result.storyOutputToolCall, false);
    assert.deepEqual(result.disabledForegroundTools, ["tavern_generate_body"]);
    assert.equal(result.revision, revOfBackground(huge));
    assert.equal(result.revisionTracked, true);
    assert.equal(result.truncated, true);
    assert.ok(result.truncatedFields && result.truncatedFields.foregroundTools);
    assert.equal(result.truncatedFields.foregroundTools.total, 40);
    assert.ok(result.truncatedFields.foregroundTools.shown < 40);
    assert.ok(Array.isArray(result.warnings) && result.warnings.some((w) => /裁剪|预算|截断/.test(w)));
    const text = JSON.stringify(result);
    assert.ok(!text.includes("dummy-catalog-secret-value"), "secret value must be redacted");
  });

  test("get-background-model supports field pagination for large arrays", async () => {
    const tools = makeTools();
    const items = Array.from({ length: 12 }, (_, i) => ({ name: "tool_" + i, description: "d".repeat(100) }));
    const raw = baseBackground({ foregroundTools: items, modelCatalog: [{ provider: "p", models: [] }] });
    const { fixture } = makeHarness({ sessions: { [SESSION_ID]: raw } });
    const page = await callOk(tools.read, {
      action: "get-background-model",
      scope: "session",
      sessionId: SESSION_ID,
      field: "foregroundTools",
      offset: 2,
      limit: 3,
    });
    assert.equal(page.field, "foregroundTools");
    assert.equal(page.total, 12);
    assert.equal(page.offset, 2);
    assert.equal(page.limit, 3);
    assert.equal(page.nextOffset, 5);
    assert.equal(page.truncated, true);
    assert.deepEqual(page.items, items.slice(2, 5));
    assert.equal(page.modelCatalog, undefined, "non-requested optional arrays are omitted in field mode");
    assert.equal(page.revision, revOfBackground(raw));
    assert.equal(fixture.calls.length, 1);

    const last = await callOk(tools.read, {
      action: "get-background-model",
      scope: "session",
      sessionId: SESSION_ID,
      field: "foregroundTools",
      offset: 10,
      limit: 5,
    });
    assert.equal(last.nextOffset, null);
    assert.equal(last.items.length, 2);

    for (const bad of [
      { field: "notAField" },
      { field: "mvuCard" },
      { offset: -1 },
      { offset: 1.5 },
      { limit: 0 },
      { limit: 101 },
      { field: "foregroundTools", offset: "2" },
    ]) {
      const err = await callErr(tools.read, {
        action: "get-background-model",
        scope: "session",
        sessionId: SESSION_ID,
        ...bad,
      });
      assert.equal(err.errorCode, "INVALID_ARGUMENT", JSON.stringify(bad));
    }
    const crossErr = await callErr(tools.read, {
      action: "get-candidate-prefs",
      scope: "global",
      field: "foregroundTools",
    });
    assert.equal(crossErr.errorCode, "INVALID_ARGUMENT");
    assert.equal(fixture.calls.length, 2, "invalid inputs must not reach the host");
  });

  test("get-candidate-prefs requires global scope and returns preferences with computed revision", async () => {
    const tools = makeTools();
    const prefs = {
      ok: true,
      candidatePickMode: "auto",
      candidateDismissMode: "dismiss",
      candidateAutoGenerate: true,
      candidateTabs: false,
    };
    const { fixture } = makeHarness({ prefs });
    const result = await callOk(tools.read, { action: "get-candidate-prefs", scope: "global" });
    assert.deepEqual(fixture.calls, [{ method: "getCandidatePreferences", args: {} }]);
    assert.equal(result.ok, true);
    assert.equal(result.action, "get-candidate-prefs");
    assert.equal(result.scope, "global");
    assert.equal(result.candidatePickMode, "auto");
    assert.equal(result.candidateDismissMode, "dismiss");
    assert.equal(result.candidateAutoGenerate, true);
    assert.equal(result.candidateTabs, false);
    assert.equal(result.revision, stateRevision(stateOfPrefs(prefs)));
    assert.equal(result.revisionTracked, true);
    assert.deepEqual(result.warnings, []);
  });

  test("get-guidance-shortcuts requires global scope and handles oversized shortcuts within budget", async () => {
    const tools = makeTools();
    const big = {
      story: Array.from({ length: 80 }, (_, i) => "提示" + i + "-" + "长".repeat(2000)),
      script: ["脚本一", "脚本二"],
    };
    const { fixture } = makeHarness({ shortcuts: big });
    const result = await callOk(tools.read, { action: "get-guidance-shortcuts", scope: "global" });
    assert.deepEqual(fixture.calls, [{ method: "getCandidateGuidanceShortcuts", args: {} }]);
    assert.equal(result.action, "get-guidance-shortcuts");
    assert.equal(result.scope, "global");
    assert.equal(result.revision, revOfShortcuts(big));
    assert.equal(result.revisionTracked, true);
    assert.equal(result.truncated, true);
    assert.ok(Array.isArray(result.warnings) && result.warnings.length > 0);
    assert.ok(result.shortcuts && Array.isArray(result.shortcuts.story));
  });

  test("wraps host read errors as redacted HostError", async () => {
    const tools = makeTools();
    const { fixture } = makeHarness({
      failBackgroundRead: new Error("host failed apiKey=dummy-secret-xyz"),
    });
    const err = await callErr(tools.read, {
      action: "get-background-model",
      scope: "session",
      sessionId: SESSION_ID,
    });
    assert.equal(err.errorCode, "HOST_ERROR");
    assert.ok(!err.message.includes("dummy-secret-xyz"));
    assert.equal(fixture.calls.length, 1);
  });
});

describe("tavern_conversation_settings_write", () => {
  test("rejects missing/invalid action, scope, confirm, secrets and malformed patch before host or snapshot", async () => {
    const tools = makeTools();
    const { fixture } = makeHarness();
    const validBg = {
      action: "set-background-model",
      scope: "session",
      sessionId: SESSION_ID,
      expectedRevision: "sha256:" + "0".repeat(64),
      backgroundModel: { provider: "p", model: "m" },
    };
    const cases = [
      [{ ...validBg, action: "unknown" }, "METHOD_NOT_ALLOWED"],
      [{ ...validBg, scope: "global", confirm: true }, "METHOD_NOT_ALLOWED"],
      [{ ...validBg, sessionId: "" }, "METHOD_NOT_ALLOWED"],
      [{ ...validBg, expectedRevision: undefined }, "METHOD_NOT_ALLOWED"],
      [{ ...validBg, expectedRevision: 123 }, "INVALID_ARGUMENT"],
      [{ ...validBg, apiKey: "dummy-secret-field-value" }, "METHOD_NOT_ALLOWED"],
      [{ ...validBg, backgroundModel: { provider: "p", model: "m", apiKey: "dummy-secret-field-value" } }, "METHOD_NOT_ALLOWED"],
      [{ ...validBg, extra: true }, "INVALID_ARGUMENT"],
      [{ ...validBg, backgroundModel: undefined }, "INVALID_ARGUMENT"],
      [{ ...validBg, backgroundModel: { provider: "", model: "m" } }, "INVALID_ARGUMENT"],
      [{ ...validBg, backgroundModel: { provider: "p" } }, "INVALID_ARGUMENT"],
      [{ ...validBg, backgroundModel: { provider: "p", model: "m", unknown: 1 } }, "INVALID_ARGUMENT"],
      [{ ...validBg, backgroundModel: { provider: "p", model: "m", reasoningEffort: "" } }, "INVALID_ARGUMENT"],
      [{ ...validBg, backgroundModel: "p/m" }, "INVALID_ARGUMENT"],
      [{ ...validBg, backgroundTasks: { variables: "yes" } }, "INVALID_ARGUMENT"],
      [{ ...validBg, backgroundTasks: { unknown: true } }, "INVALID_ARGUMENT"],
      [{ ...validBg, backgroundTasks: null }, "INVALID_ARGUMENT"],
      [{ ...validBg, webSearchEnabled: "true" }, "INVALID_ARGUMENT"],
      [{ ...validBg, candidateTabs: 1 }, "INVALID_ARGUMENT"],
      [{ ...validBg, storyOutputToolCall: null }, "INVALID_ARGUMENT"],
      [{ ...validBg, disabledForegroundTools: "tool" }, "INVALID_ARGUMENT"],
      [{ ...validBg, disabledForegroundTools: ["bad tool name"] }, "INVALID_ARGUMENT"],
      [{ ...validBg, disabledForegroundTools: Array.from({ length: 201 }, (_, i) => "tool_" + i) }, "INVALID_ARGUMENT"],
    ];
    for (const [args, code] of cases) {
      const err = await callErr(tools.write, args);
      assert.equal(err.errorCode, code, JSON.stringify(args));
    }

    const guidanceBase = {
      action: "save-guidance-shortcuts",
      scope: "global",
      expectedRevision: "sha256:" + "0".repeat(64),
      mode: "story",
      items: ["新"],
      expected: ["旧"],
    };
    const guidanceCases = [
      [{ ...guidanceBase, confirm: undefined }, "METHOD_NOT_ALLOWED"],
      [{ ...guidanceBase, scope: "session", sessionId: SESSION_ID, confirm: true }, "METHOD_NOT_ALLOWED"],
      [{ ...guidanceBase, scope: "global", sessionId: SESSION_ID }, "METHOD_NOT_ALLOWED"],
      [{ ...guidanceBase, confirm: true, mode: "play" }, "INVALID_ARGUMENT"],
      [{ ...guidanceBase, confirm: true, items: "新" }, "INVALID_ARGUMENT"],
      [{ ...guidanceBase, confirm: true, items: [""] }, "INVALID_ARGUMENT"],
      [{ ...guidanceBase, confirm: true, items: ["a", " a "] }, "INVALID_ARGUMENT"],
      [{ ...guidanceBase, confirm: true, items: ["apiKey=FAKE-CONVERSATION-VALUE"] }, "METHOD_NOT_ALLOWED"],
      [{ ...guidanceBase, confirm: true, expected: ["Bearer FAKE-CONVERSATION-BEARER"] }, "METHOD_NOT_ALLOWED"],
      [{ ...guidanceBase, confirm: true, expected: ["a", "a"] }, "INVALID_ARGUMENT"],
      [{ ...guidanceBase, confirm: true, expected: undefined }, "INVALID_ARGUMENT"],
      [{ ...guidanceBase, confirm: true, expected: "旧" }, "INVALID_ARGUMENT"],
      [{ ...guidanceBase, confirm: true, token: "dummy-secret-field-value" }, "METHOD_NOT_ALLOWED"],
      [{ ...guidanceBase, confirm: true, unexpected: 1 }, "INVALID_ARGUMENT"],
    ];
    for (const [args, code] of guidanceCases) {
      const err = await callErr(tools.write, args);
      assert.equal(err.errorCode, code, JSON.stringify(args));
    }
    assert.equal(fixture.calls.length, 0);
    assert.equal(snapshotCount(fixture), 0);
  });

  test("set-background-model revision guards reject before write/snapshot", async () => {
    const tools = makeTools();
    const { fixture } = makeHarness();
    const args = {
      action: "set-background-model",
      scope: "session",
      sessionId: SESSION_ID,
      backgroundModel: { provider: "p", model: "m" },
    };
    const stale = await callErr(tools.write, { ...args, expectedRevision: "sha256:" + "f".repeat(64) });
    assert.equal(stale.errorCode, "REVISION_CONFLICT");
    assert.deepEqual(rpcMethods(fixture), ["getConversationBackgroundModel"]);

    const nullCreate = await callErr(tools.write, { ...args, expectedRevision: null });
    assert.equal(nullCreate.errorCode, "REVISION_CONFLICT");
    assert.equal(rpcMethods(fixture).includes("setConversationBackgroundModel"), false);
    assert.equal(snapshotCount(fixture), 0);
  });

  test("set-background-model snapshots, writes via session RPC, rereads and verifies", async () => {
    const tools = makeTools();
    const initial = baseBackground();
    const { fixture, state } = makeHarness({ sessions: { [SESSION_ID]: initial } });
    const expectedRevision = revOfBackground(initial);
    const args = {
      action: "set-background-model",
      scope: "session",
      sessionId: SESSION_ID,
      expectedRevision,
      backgroundModel: { provider: " provider-b ", model: " model-b ", reasoningEffort: " high " },
      backgroundTasks: { foregroundCandidates: true, preset: true },
      webSearchEnabled: false,
      candidateTabs: true,
      storyOutputToolCall: true,
      disabledForegroundTools: ["tavern_generate_body", "tavern_read_variables"],
    };
    const result = await callOk(tools.write, args);
    assert.deepEqual(rpcMethods(fixture), [
      "getConversationBackgroundModel",
      "setConversationBackgroundModel",
      "getConversationBackgroundModel",
    ]);
    const writeCall = fixture.calls[1];
    assert.equal(writeCall.args.sessionId, SESSION_ID);
    assert.deepEqual(writeCall.args.backgroundModel, { provider: "provider-b", model: "model-b", reasoningEffort: "high" });
    assert.deepEqual(writeCall.args.backgroundTasks, { foregroundCandidates: true, preset: true });
    assert.equal(writeCall.args.webSearchEnabled, false);
    assert.equal(writeCall.args.candidateTabs, true);
    assert.equal(writeCall.args.storyOutputToolCall, true);
    assert.deepEqual(writeCall.args.disabledForegroundTools, ["tavern_generate_body", "tavern_read_variables"]);

    const after = state.sessions[SESSION_ID];
    assert.equal(result.ok, true);
    assert.equal(result.action, "set-background-model");
    assert.equal(result.scope, "session");
    assert.equal(result.sessionId, SESSION_ID);
    assert.equal(result.revisionBefore, expectedRevision);
    assert.equal(result.revisionAfter, revOfBackground(after));
    assert.notEqual(result.revisionAfter, expectedRevision);
    assert.equal(result.revisionTracked, true);
    assert.equal(result.changed, true);
    assert.equal(result.verified, true);
    assert.equal(result.undoSupported, false);
    assert.equal(typeof result.snapshot, "string");
    assert.ok(Array.isArray(result.warnings) && result.warnings.some((w) => /best-effort|修订号|revision/.test(w)));
    assert.ok(result.summaryBefore && result.summaryAfter);

    const selector = { domain, target: "background-model", scope: "session:" + SESSION_ID };
    const snapshots = fixture.resourceSnapshots.list(selector);
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].stamp, result.snapshot);
    assert.equal(snapshots[0].revisionBefore, expectedRevision);
    const envelope = fixture.resourceSnapshots.get(selector, result.snapshot);
    assert.deepEqual(envelope.payload, stateOfBackground(initial));
  });

  test("failed background write removes its snapshot and wraps host errors without leaking secrets", async () => {
    const tools = makeTools();
    const initial = baseBackground();
    const { fixture } = makeHarness({
      sessions: { [SESSION_ID]: initial },
      failBackgroundWrite: new HostError("宿主拒绝 apiKey=dummy-value-abc", { errorCode: "BUSY" }),
    });
    const err = await callErr(tools.write, {
      action: "set-background-model",
      scope: "session",
      sessionId: SESSION_ID,
      expectedRevision: revOfBackground(initial),
      candidateTabs: true,
    });
    assert.equal(err.errorCode, "BUSY");
    assert.ok(!err.message.includes("dummy-value-abc"));
    assert.equal(snapshotCount(fixture), 0);
    assert.deepEqual(rpcMethods(fixture), ["getConversationBackgroundModel", "setConversationBackgroundModel"]);
  });

  test("background verification mismatch and reread failure are reported honestly and keep snapshots", async () => {
    const tools = makeTools();
    const initial = baseBackground();
    const noop = makeHarness({
      sessions: { [SESSION_ID]: initial },
      noopBackgroundWrite: true,
    });
    const mismatch = await callOk(tools.write, {
      action: "set-background-model",
      scope: "session",
      sessionId: SESSION_ID,
      expectedRevision: revOfBackground(initial),
      webSearchEnabled: false,
    });
    assert.equal(mismatch.verified, false);
    assert.equal(mismatch.changed, false);
    assert.equal(mismatch.revisionAfter, revOfBackground(initial));
    assert.ok(mismatch.warnings.some((w) => /写后验证失败/.test(w)));
    assert.equal(snapshotCount(noop.fixture), 1, "snapshot retained on verification failure");

    const rereadFail = makeHarness({
      sessions: { [SESSION_ID]: initial },
      afterBackgroundWrite: (harnessState, args) => {
        harnessState.sessions[args.sessionId] = { ...harnessState.sessions[args.sessionId], webSearchEnabled: args.webSearchEnabled };
      },
    });
    let reads = 0;
    const baseRpc = rereadFail.rpc;
    rereadFail.fixture.setRpc(async (method, args) => {
      if (method === "getConversationBackgroundModel") {
        reads += 1;
        if (reads === 2) throw new Error("reread failed token=dummy-reread-secret");
      }
      return await baseRpc(method, args);
    });
    const partial = await callOk(tools.write, {
      action: "set-background-model",
      scope: "session",
      sessionId: SESSION_ID,
      expectedRevision: revOfBackground(initial),
      webSearchEnabled: false,
    });
    assert.equal(partial.verified, false);
    assert.equal(partial.revisionAfter, null);
    assert.equal(partial.changed, null);
    assert.ok(partial.warnings.some((w) => /写后重读失败/.test(w)));
    assert.ok(!JSON.stringify(partial).includes("dummy-reread-secret"));
    assert.equal(snapshotCount(rereadFail.fixture), 1);
  });

  test("save-guidance-shortcuts snapshots, forwards mode CAS, rereads and verifies", async () => {
    const tools = makeTools();
    const initial = { story: ["旧一", "旧二"], script: ["脚本旧"] };
    const { fixture, state } = makeHarness({ shortcuts: initial });
    const expectedRevision = revOfShortcuts(initial);
    const result = await callOk(tools.write, {
      action: "save-guidance-shortcuts",
      scope: "global",
      confirm: true,
      expectedRevision,
      mode: "story",
      items: [" 新一 ", "新二"],
      expected: ["旧一", "旧二"],
    });
    assert.deepEqual(rpcMethods(fixture), [
      "getCandidateGuidanceShortcuts",
      "saveCandidateGuidanceShortcuts",
      "getCandidateGuidanceShortcuts",
    ]);
    assert.deepEqual(fixture.calls[1].args, {
      mode: "story",
      items: ["新一", "新二"],
      expected: ["旧一", "旧二"],
    });
    const after = state.shortcuts;
    assert.deepEqual(after, { story: ["新一", "新二"], script: ["脚本旧"] });
    assert.equal(result.ok, true);
    assert.equal(result.action, "save-guidance-shortcuts");
    assert.equal(result.scope, "global");
    assert.equal(result.revisionBefore, expectedRevision);
    assert.equal(result.revisionAfter, revOfShortcuts(after));
    assert.equal(result.revisionTracked, true);
    assert.equal(result.changed, true);
    assert.equal(result.verified, true);
    assert.equal(result.undoSupported, false);
    assert.ok(result.warnings.some((w) => /best-effort|修订号|revision/.test(w)));
    const selector = { domain, target: "guidance-shortcuts", scope: "global" };
    const snaps = fixture.resourceSnapshots.list(selector);
    assert.equal(snaps.length, 1);
    assert.equal(snaps[0].stamp, result.snapshot);
    assert.deepEqual(fixture.resourceSnapshots.get(selector, result.snapshot).payload, { shortcuts: initial });
  });

  test("save-guidance-shortcuts supports null reset with defaults and empty list", async () => {
    const tools = makeTools();
    const initial = { story: ["旧一"], script: ["脚本旧"] };
    const { fixture, state } = makeHarness({ shortcuts: initial });
    const reset = await callOk(tools.write, {
      action: "save-guidance-shortcuts",
      scope: "global",
      confirm: true,
      expectedRevision: revOfShortcuts(initial),
      mode: "story",
      items: null,
      expected: ["旧一"],
    });
    assert.equal(reset.verified, true);
    assert.equal(reset.changed, true);
    assert.equal(Object.hasOwn(state.shortcuts, "story"), false, "host mock removes property; read returns defaults");
    assert.deepEqual(state.shortcuts.script, ["脚本旧"]);
    assert.equal(reset.summaryAfter.story.length > 0, true);

    const current = { story: SHORTCUT_DEFAULTS.story, script: ["脚本旧"] };
    const clear = await callOk(tools.write, {
      action: "save-guidance-shortcuts",
      scope: "global",
      confirm: true,
      expectedRevision: revOfShortcuts(current),
      mode: "script",
      items: [],
      expected: ["脚本旧"],
    });
    assert.equal(clear.verified, true);
    assert.equal(clear.changed, true);
    assert.deepEqual(state.shortcuts.script, []);
    assert.equal(snapshotCount(fixture), 2);
  });

  test("save-guidance-shortcuts maps host CAS conflicts to REVISION_CONFLICT and removes snapshot", async () => {
    const tools = makeTools();
    const initial = { story: ["旧一"], script: ["脚本旧"] };
    const { fixture, state } = makeHarness({ shortcuts: initial });
    const err = await callErr(tools.write, {
      action: "save-guidance-shortcuts",
      scope: "global",
      confirm: true,
      expectedRevision: revOfShortcuts(initial),
      mode: "story",
      items: ["新一"],
      expected: ["不匹配的旧值"],
    });
    assert.equal(err.errorCode, "REVISION_CONFLICT");
    assert.match(err.message, /快捷提示已在别处更新/);
    assert.deepEqual(state.shortcuts, initial);
    assert.equal(snapshotCount(fixture), 0);
    assert.deepEqual(rpcMethods(fixture), ["getCandidateGuidanceShortcuts", "saveCandidateGuidanceShortcuts"]);
  });

  test("guidance write verification failures keep snapshot and giant summaries stay within budget", async () => {
    const tools = makeTools();
    const initial = { story: ["旧一"], script: ["脚本旧"] };
    const noop = makeHarness({ shortcuts: initial });
    const baseRpc = noop.rpc;
    noop.fixture.setRpc(async (method, args) => {
      if (method === "saveCandidateGuidanceShortcuts") return { ok: true, shortcuts: clone(initial) };
      return await baseRpc(method, args);
    });
    const mismatch = await callOk(tools.write, {
      action: "save-guidance-shortcuts",
      scope: "global",
      confirm: true,
      expectedRevision: revOfShortcuts(initial),
      mode: "story",
      items: ["新一"],
      expected: ["旧一"],
    });
    assert.equal(mismatch.verified, false);
    assert.equal(mismatch.changed, false);
    assert.ok(mismatch.warnings.some((w) => /写后验证失败/.test(w)));
    assert.equal(snapshotCount(noop.fixture), 1);

    const giant = makeHarness({ shortcuts: { story: ["旧一"], script: ["脚本旧"] } });
    const hugeItems = Array.from({ length: 30 }, (_, i) => "巨大提示" + i + "-" + "长".repeat(3000));
    const bigRes = await callOk(tools.write, {
      action: "save-guidance-shortcuts",
      scope: "global",
      confirm: true,
      expectedRevision: revOfShortcuts({ story: ["旧一"], script: ["脚本旧"] }),
      mode: "story",
      items: hugeItems,
      expected: ["旧一"],
    });
    assert.equal(bigRes.verified, true);
    assert.equal(bigRes.changed, true);
    assert.equal(bigRes.truncated, true);
    assert.ok(bigRes.warnings.some((w) => /摘要/.test(w)));
  });
});
