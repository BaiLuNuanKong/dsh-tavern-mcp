import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { createFixture, cleanupTempDirs } from "./helpers/fixture.mjs";
import { HostError } from "../lib/host.js";
import { stateRevision } from "../lib/guards.js";
import { domain, tools } from "../tools/persona.js";

after(() => cleanupTempDirs());

const PLAYER_INIT = {
  playerPersonas: {
    items: [
      { id: "p1", name: "默认玩家", description: "默认的玩家设定" },
      { id: "p2", name: "旅人", description: "四处旅行的设定" },
    ],
    defaultId: "p1",
    cardDefaults: { "cards/demo.json": "p2" },
  },
  cardPersonas: {
    activeId: "c1",
    items: [
      { id: "c1", name: "温柔", text: "温柔的说话方式" },
      { id: "c2", name: "冷静", text: "冷静的说话方式" },
    ],
  },
};

function clone(value) {
  return structuredClone(value);
}

function createPersonaHost(initial = PLAYER_INIT) {
  const state = {
    playerPersonas: clone(initial.playerPersonas ?? { items: [], defaultId: null, cardDefaults: {} }),
    cardPersonas: clone(initial.cardPersonas ?? { activeId: null, items: [] }),
  };
  let playerSeq = 1;
  let cardSeq = 1;
  let noopPlayerWrite = false;
  let noopCardWrite = false;
  let failManageMessage = null;
  let failManageSkip = 0;
  let getError = null;
  let failGetOnCall = 0;
  let getCount = 0;

  function uniqueName(items, base, excludeId) {
    let name = base;
    let n = 2;
    while (items.some((it) => it.id !== excludeId && it.name === name)) {
      name = base + " (" + n + ")";
      n += 1;
    }
    return name;
  }

  function applyPlayer(args) {
    const a = args || {};
    if (a.action === "save") {
      if (typeof a.name !== "string" || !a.name.trim() || a.name.length > 80) throw new Error("名称不能为空且不超过80字符");
      if (typeof a.description !== "string" || a.description.length > 16000) throw new Error("描述必须是不超过16000字符的字符串");
      const name = a.name.trim();
      const description = a.description.trim();
      if (a.id) {
        const idx = state.playerPersonas.items.findIndex((it) => it.id === a.id);
        if (idx < 0) throw new Error("玩家设定不存在");
        state.playerPersonas.items[idx] = { id: a.id, name, description };
      } else {
        state.playerPersonas.items.push({ id: "player-" + playerSeq++, name, description });
      }
    } else if (a.action === "delete") {
      const idx = state.playerPersonas.items.findIndex((it) => it.id === a.id);
      if (idx < 0) throw new Error("玩家设定不存在");
      state.playerPersonas.items.splice(idx, 1);
      if (state.playerPersonas.defaultId === a.id) state.playerPersonas.defaultId = null;
      for (const [card, personaId] of Object.entries(state.playerPersonas.cardDefaults)) {
        if (personaId === a.id) delete state.playerPersonas.cardDefaults[card];
      }
    } else {
      throw new Error("未知的玩家设定操作");
    }
    return { playerPersonas: clone(state.playerPersonas) };
  }

  function applyCard(args) {
    const a = args || {};
    if (a.action === "create") {
      if (typeof a.name !== "string" || !a.name.trim() || a.name.length > 80) throw new Error("名称不能为空且不超过80字符");
      const name = uniqueName(state.cardPersonas.items, a.name.trim(), null);
      const id = "persona-" + cardSeq++;
      state.cardPersonas.items.push({ id, name, text: "" });
      state.cardPersonas.activeId = id;
    } else if (a.action === "save") {
      const idx = state.cardPersonas.items.findIndex((it) => it.id === a.id);
      if (idx < 0) throw new Error("性格不存在");
      if (typeof a.text !== "string" || a.text.length > 100000) throw new Error("文本必须是不超过100000字符的字符串");
      state.cardPersonas.items[idx].text = a.text.trim();
    } else if (a.action === "rename") {
      const idx = state.cardPersonas.items.findIndex((it) => it.id === a.id);
      if (idx < 0) throw new Error("性格不存在");
      if (typeof a.name !== "string" || !a.name.trim() || a.name.length > 80) throw new Error("名称不能为空且不超过80字符");
      state.cardPersonas.items[idx].name = uniqueName(state.cardPersonas.items, a.name.trim(), a.id);
    } else if (a.action === "delete") {
      const idx = state.cardPersonas.items.findIndex((it) => it.id === a.id);
      if (idx < 0) throw new Error("性格不存在");
      state.cardPersonas.items.splice(idx, 1);
      if (state.cardPersonas.activeId === a.id) state.cardPersonas.activeId = null;
    } else {
      throw new Error("未知的性格操作");
    }
    return { cardPersonas: clone(state.cardPersonas) };
  }

  const rpc = async (method, args) => {
    if (method === "getPlayerPersonas") {
      getCount += 1;
      if (failGetOnCall && getCount === failGetOnCall) throw getError;
      return { playerPersonas: clone(state.playerPersonas) };
    }
    if (method === "getCardPersonas") {
      getCount += 1;
      if (failGetOnCall && getCount === failGetOnCall) throw getError;
      return { cardPersonas: clone(state.cardPersonas) };
    }
    if (method === "managePlayerPersona") {
      if (failManageMessage) {
        if (failManageSkip > 0) {
          failManageSkip -= 1;
        } else {
          const msg = failManageMessage;
          failManageMessage = null;
          throw new Error(msg);
        }
      }
      if (noopPlayerWrite) {
        noopPlayerWrite = false;
        return { playerPersonas: clone(state.playerPersonas) };
      }
      return applyPlayer(args);
    }
    if (method === "manageCardPersona") {
      if (failManageMessage) {
        if (failManageSkip > 0) {
          failManageSkip -= 1;
        } else {
          const msg = failManageMessage;
          failManageMessage = null;
          throw new Error(msg);
        }
      }
      if (noopCardWrite) {
        noopCardWrite = false;
        return { cardPersonas: clone(state.cardPersonas) };
      }
      return applyCard(args);
    }
    throw new Error("unexpected host rpc: " + method);
  };

  return {
    rpc,
    state,
    setNoopPlayerWrite(value) { noopPlayerWrite = value; },
    setNoopCardWrite(value) { noopCardWrite = value; },
    failNextManage(message, skip = 0) { failManageMessage = message; failManageSkip = skip; },
    setGetError(error, onCall = 0) { getError = error; failGetOnCall = onCall; },
    attachTo(fixture) { fixture.setRpc(rpc); },
  };
}

async function setup(initial = PLAYER_INIT) {
  const fixture = createFixture();
  const host = createPersonaHost(initial);
  host.attachTo(fixture);
  const built = tools(fixture.ctx);
  const readTool = built.find((t) => t.name === "tavern_persona_read");
  const writeTool = built.find((t) => t.name === "tavern_persona_write");
  assert.ok(readTool, "tavern_persona_read must be registered");
  assert.ok(writeTool, "tavern_persona_write must be registered");
  async function invoke(tool, args) {
    const result = await tool.handler(args);
    assert.equal(result.content[0].type, "text");
    return JSON.parse(result.content[0].text);
  }
  return {
    fixture,
    host,
    read: (args) => invoke(readTool, args),
    write: (args) => invoke(writeTool, args),
  };
}

async function callError(invoke, args) {
  try {
    await invoke(args);
  } catch (error) {
    return error;
  }
  assert.fail("expected tool call to fail");
}

function assertHostError(error, errorCode) {
  assert.ok(error instanceof HostError, "expected HostError, got " + (error && error.stack));
  if (errorCode) assert.equal(error.errorCode, errorCode);
}

function playerRevision(host) {
  return stateRevision(host.state.playerPersonas);
}

function cardRevision(host) {
  return stateRevision(host.state.cardPersonas);
}

function assertZeroSideEffects(t, fixture) {
  assert.equal(fixture.hostCallCount(), 0, "no host RPC may happen before validation passes");
  assert.equal(fixture.resourceSnapshotFiles().length, 0, "no snapshot may be created before validation passes");
}

function assertPayloadFits(result) {
  const bytes = Buffer.byteLength(JSON.stringify(result), "utf8");
  assert.ok(bytes <= 30720, "response must fit 30720 bytes, got " + bytes);
  return bytes;
}

function playerItems(count, description) {
  const items = [];
  for (let i = 0; i < count; i += 1) {
    const suffix = String(i).padStart(4, "0");
    items.push({
      id: "bulk-p" + suffix,
      name: ("批量玩家" + suffix + "                          ").slice(0, 40),
      description,
    });
  }
  return items;
}

function cardItems(count, text) {
  const items = [];
  for (let i = 0; i < count; i += 1) {
    const suffix = String(i).padStart(4, "0");
    items.push({ id: "bulk-c" + suffix, name: "批量性格" + suffix, text });
  }
  return items;
}

describe("persona module registration", () => {
  test("exports domain and builds tools without touching ctx", () => {
    assert.equal(domain, "persona");
    assert.equal(typeof tools, "function");
    const built = tools({});
    assert.deepEqual(built.map((t) => t.name).sort(), ["tavern_persona_read", "tavern_persona_write"]);
    for (const tool of built) {
      assert.equal(typeof tool.description, "string");
      assert.ok(tool.description.length > 20, "description should document behavior in Chinese");
      assert.equal(typeof tool.inputSchema, "object");
      assert.equal(tool.inputSchema.type, "object");
    }
    const readTool = built.find((t) => t.name === "tavern_persona_read");
    const writeTool = built.find((t) => t.name === "tavern_persona_write");
    assert.deepEqual(readTool.inputSchema.properties.action.enum, ["list-player", "get-player", "list-card", "get-card"]);
    assert.deepEqual(writeTool.inputSchema.properties.action.enum, ["save-player", "delete-player", "save-card", "delete-card"]);
    assert.deepEqual(readTool.inputSchema.properties.scope.enum, ["global", "card"]);
    assert.deepEqual(writeTool.inputSchema.properties.scope.enum, ["global", "card"]);
    assert.ok(writeTool.inputSchema.required.includes("expectedRevision"));
  });
});

describe("persona validation and scope enforcement", () => {
  test("every action rejects missing scope with zero host calls and snapshots", async () => {
    const t = await setup();
    const cases = [
      ["read", { action: "list-player" }],
      ["read", { action: "get-player", id: "p1" }],
      ["read", { action: "list-card" }],
      ["read", { action: "get-card", id: "c1" }],
      ["write", { action: "save-player", expectedRevision: null, confirm: true, name: "N", description: "D" }],
      ["write", { action: "delete-player", expectedRevision: playerRevision(t.host), confirm: true, id: "p1" }],
      ["write", { action: "save-card", expectedRevision: null, name: "N" }],
      ["write", { action: "delete-card", expectedRevision: cardRevision(t.host), confirm: true, id: "c1" }],
    ];
    for (const [kind, args] of cases) {
      const invoke = kind === "read" ? t.read : t.write;
      const error = await callError(invoke, args);
      assertHostError(error, "METHOD_NOT_ALLOWED");
      assertZeroSideEffects(t, t.fixture);
    }
  });

  test("scope and action mismatches are rejected before any host RPC", async () => {
    const t = await setup();
    const revP = playerRevision(t.host);
    const revC = cardRevision(t.host);
    const cases = [
      ["read", { action: "list-player", scope: "card", card: "cards/demo.json" }],
      ["read", { action: "get-player", scope: "card", card: "cards/demo.json", id: "p1" }],
      ["read", { action: "list-card", scope: "global" }],
      ["read", { action: "get-card", scope: "global", id: "c1" }],
      ["read", { action: "list-card", scope: "session", sessionId: "s1" }],
      ["read", { action: "list-player", scope: "global", card: "cards/demo.json" }],
      ["read", { action: "list-player", scope: "global", sessionId: "s1" }],
      ["write", { action: "save-player", scope: "card", card: "cards/demo.json", expectedRevision: revP, confirm: true, id: "p1", name: "N", description: "D" }],
      ["write", { action: "delete-player", scope: "card", card: "cards/demo.json", expectedRevision: revP, confirm: true, id: "p1" }],
      ["write", { action: "save-card", scope: "global", expectedRevision: revC, id: "c1", text: "T" }],
      ["write", { action: "delete-card", scope: "global", expectedRevision: revC, confirm: true, id: "c1" }],
      ["write", { action: "save-card", scope: "card", expectedRevision: revC, id: "c1", text: "T" }],
    ];
    for (const [kind, args] of cases) {
      const invoke = kind === "read" ? t.read : t.write;
      const error = await callError(invoke, args);
      assertHostError(error, "METHOD_NOT_ALLOWED");
    }
    assertZeroSideEffects(t, t.fixture);
  });

  test("invalid card paths are rejected for card actions", async () => {
    const t = await setup();
    const rev = cardRevision(t.host);
    const badCards = ["", "cards/../demo.json", "cards\\demo.json", "/cards/demo.json", "cards/sub/demo.json", "cards/demo.txt", "demo.json"];
    for (const card of badCards) {
      for (const [kind, args] of [
        ["read", { action: "list-card", scope: "card", card }],
        ["read", { action: "get-card", scope: "card", card, id: "c1" }],
        ["write", { action: "save-card", scope: "card", card, expectedRevision: rev, id: "c1", text: "T" }],
        ["write", { action: "delete-card", scope: "card", card, expectedRevision: rev, confirm: true, id: "c1" }],
      ]) {
        const invoke = kind === "read" ? t.read : t.write;
        const error = await callError(invoke, args);
        assertHostError(error, "METHOD_NOT_ALLOWED");
      }
    }
    assertZeroSideEffects(t, t.fixture);
  });

  test("unknown actions fail with METHOD_NOT_ALLOWED and zero host calls", async () => {
    const t = await setup();
    for (const action of ["list", "save", "delete", "list-players", undefined]) {
      const readErr = await callError(t.read, { action, scope: "global" });
      assertHostError(readErr, "METHOD_NOT_ALLOWED");
      const writeErr = await callError(t.write, { action, scope: "global", expectedRevision: null, confirm: true });
      assertHostError(writeErr, "METHOD_NOT_ALLOWED");
    }
    assertZeroSideEffects(t, t.fixture);
  });

  test("writes require expectedRevision and reject invalid revision types before host access", async () => {
    const t = await setup();
    const base = { action: "save-player", scope: "global", confirm: true, name: "N", description: "D" };
    for (const value of [undefined, "", 12, {}, []]) {
      const args = { ...base };
      if (value === undefined) delete args.expectedRevision;
      else args.expectedRevision = value;
      const error = await callError(t.write, args);
      assertHostError(error);
      if (value === undefined) {
        assert.equal(error.errorCode, "METHOD_NOT_ALLOWED");
      } else {
        assert.equal(error.errorCode, "INVALID_ARGUMENT");
      }
    }
    assertZeroSideEffects(t, t.fixture);
  });

  test("destructive and global writes require confirm:true with explicit message", async () => {
    const t = await setup();
    const revP = playerRevision(t.host);
    const revC = cardRevision(t.host);
    const cases = [
      { action: "save-player", scope: "global", expectedRevision: revP, id: "p1", name: "N", description: "D" },
      { action: "delete-player", scope: "global", expectedRevision: revP, id: "p1" },
      { action: "delete-card", scope: "card", card: "cards/demo.json", expectedRevision: revC, id: "c1" },
      { action: "save-player", scope: "global", expectedRevision: revP, confirm: false, id: "p1", name: "N", description: "D" },
      { action: "delete-card", scope: "card", card: "cards/demo.json", expectedRevision: revC, confirm: "yes", id: "c1" },
    ];
    for (const args of cases) {
      const error = await callError(t.write, args);
      assertHostError(error, "METHOD_NOT_ALLOWED");
      assert.match(error.message, /pass confirm:true/);
    }
    assertZeroSideEffects(t, t.fixture);
  });

  test("invalid payloads are rejected before host RPC and snapshot", async () => {
    const t = await setup();
    const revP = playerRevision(t.host);
    const revC = cardRevision(t.host);
    const playerBase = { action: "save-player", scope: "global", expectedRevision: revP, confirm: true, description: "D" };
    const cardBase = { action: "save-card", scope: "card", card: "cards/demo.json", expectedRevision: revC };
    const cases = [
      { ...playerBase, name: "" },
      { ...playerBase, name: "   " },
      { ...playerBase, name: "x".repeat(81) },
      { ...playerBase, name: "N", description: "d".repeat(16001) },
      { ...playerBase, name: "N", description: 5 },
      { ...playerBase, name: "N", id: "" },
      { action: "delete-player", scope: "global", expectedRevision: revP, confirm: true },
      { action: "delete-player", scope: "global", expectedRevision: revP, confirm: true, id: "  " },
      { ...cardBase, expectedRevision: null },
      { ...cardBase, expectedRevision: null, name: "x".repeat(81) },
      { ...cardBase, expectedRevision: null, name: "N", text: "t".repeat(100001) },
      { ...cardBase, id: "c1" },
      { ...cardBase, id: "c1", name: "  " },
      { ...cardBase, id: "c1", text: 7 },
      { action: "delete-card", scope: "card", card: "cards/demo.json", expectedRevision: revC, confirm: true },
    ];
    for (const args of cases) {
      const error = await callError(t.write, args);
      assertHostError(error, "INVALID_ARGUMENT");
    }
    assertZeroSideEffects(t, t.fixture);
  });

  test("secret or credential keys in write args are rejected recursively", async () => {
    const t = await setup();
    const cases = [
      { action: "save-player", scope: "global", expectedRevision: null, confirm: true, name: "N", description: "D", apiKey: "secret-value" },
      { action: "save-player", scope: "global", expectedRevision: null, confirm: true, name: "N", description: "D", nested: { authorization: "Bearer abc" } },
      { action: "save-card", scope: "card", card: "cards/demo.json", expectedRevision: null, name: "N", headers: [{ Cookie: "sid=1" }] },
    ];
    for (const args of cases) {
      const error = await callError(t.write, args);
      assertHostError(error, "METHOD_NOT_ALLOWED");
      assert.match(error.message, /secret|credential|field/i);
      assert.ok(!/secret-value|Bearer abc|sid=1/.test(error.message));
    }
    assertZeroSideEffects(t, t.fixture);
  });
});

describe("persona reads", () => {
  test("list-player returns wrapped global library with revision and pagination", async () => {
    const t = await setup();
    const result = await t.read({ action: "list-player", scope: "global" });
    assert.equal(result.ok, true);
    assert.equal(result.action, "list-player");
    assert.equal(result.scope, "global");
    assert.equal(result.revision, playerRevision(t.host));
    assert.equal(result.revisionTracked, false);
    assert.deepEqual(result.items.map((it) => it.id), ["p1", "p2"]);
    assert.equal(result.defaultId, "p1");
    assert.deepEqual(result.cardDefaults, { "cards/demo.json": "p2" });
    assert.equal(result.total, 2);
    assert.equal(result.offset, 0);
    assert.equal(result.limit, 20);
    assert.equal(result.truncated, false);
    assert.equal(result.nextOffset, null);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(t.fixture.calls.map((c) => c.method), ["getPlayerPersonas"]);

    const page1 = await t.read({ action: "list-player", scope: "global", offset: 0, limit: 1 });
    assert.equal(page1.items.length, 1);
    assert.equal(page1.items[0].id, "p1");
    assert.equal(page1.total, 2);
    assert.equal(page1.offset, 0);
    assert.equal(page1.limit, 1);
    assert.equal(page1.truncated, true);
    assert.equal(page1.nextOffset, 1);
    const page2 = await t.read({ action: "list-player", scope: "global", offset: 1, limit: 1 });
    assert.deepEqual(page2.items.map((it) => it.id), ["p2"]);
    assert.equal(page2.nextOffset, null);
    assert.equal(page2.truncated, false);
  });

  test("get-player returns a single item and shares the library revision", async () => {
    const t = await setup();
    const list = await t.read({ action: "list-player", scope: "global" });
    const result = await t.read({ action: "get-player", scope: "global", id: "p2" });
    assert.equal(result.ok, true);
    assert.equal(result.action, "get-player");
    assert.equal(result.scope, "global");
    assert.equal(result.revision, list.revision);
    assert.equal(result.revisionTracked, false);
    assert.deepEqual(result.item, { id: "p2", name: "旅人", description: "四处旅行的设定" });

    const missing = await callError(t.read, { action: "get-player", scope: "global", id: "nope" });
    assertHostError(missing, "NOT_FOUND");
    assert.match(missing.message, /nope/);
    const noId = await callError(t.read, { action: "get-player", scope: "global" });
    assertHostError(noId, "INVALID_ARGUMENT");
  });

  test("list-card and get-card require a valid card scope and wrap card library", async () => {
    const t = await setup();
    const list = await t.read({ action: "list-card", scope: "card", card: "cards/demo.json" });
    assert.equal(list.ok, true);
    assert.equal(list.action, "list-card");
    assert.equal(list.scope, "card");
    assert.equal(list.card, "cards/demo.json");
    assert.equal(list.revision, cardRevision(t.host));
    assert.equal(list.revisionTracked, false);
    assert.equal(list.activeId, "c1");
    assert.deepEqual(list.items.map((it) => it.id), ["c1", "c2"]);
    assert.equal(list.total, 2);
    assert.equal(list.limit, 20);
    assert.equal(list.truncated, false);
    assert.equal(list.nextOffset, null);

    const single = await t.read({ action: "get-card", scope: "card", card: "cards/demo.json", id: "c2" });
    assert.equal(single.ok, true);
    assert.equal(single.scope, "card");
    assert.equal(single.card, "cards/demo.json");
    assert.equal(single.revision, list.revision);
    assert.equal(single.activeId, "c1");
    assert.deepEqual(single.item, { id: "c2", name: "冷静", text: "冷静的说话方式" });

    const missing = await callError(t.read, { action: "get-card", scope: "card", card: "cards/demo.json", id: "missing" });
    assertHostError(missing, "NOT_FOUND");
    const noCard = await callError(t.read, { action: "get-card", scope: "card", id: "c1" });
    assertHostError(noCard, "METHOD_NOT_ALLOWED");
  });

  test("read host errors are wrapped as HostError with redacted messages", async () => {
    const t = await setup();
    const upstream = new HostError("token=RAWSECRETVALUE upstream failed", { errorCode: "UPSTREAM_DOWN", httpStatus: 502 });
    t.host.setGetError(upstream, 1);
    const error = await callError(t.read, { action: "list-player", scope: "global" });
    assertHostError(error, "UPSTREAM_DOWN");
    assert.ok(!error.message.includes("RAWSECRETVALUE"), "secret must not be echoed");
    assert.equal(t.fixture.resourceSnapshotFiles().length, 0);
  });

  test("read results redact secret-looking values", async () => {
    const t = await setup({
      playerPersonas: {
        items: [{ id: "p1", name: "玩家", description: "api_key=RAWSECRET123" }],
        defaultId: "p1",
        cardDefaults: {},
      },
      cardPersonas: { activeId: null, items: [] },
    });
    const result = await t.read({ action: "get-player", scope: "global", id: "p1" });
    assert.ok(!JSON.stringify(result).includes("RAWSECRET123"), "secret must be redacted");
  });
});

describe("player persona writes", () => {
  test("save-player updates an existing persona with snapshot, exact RPC args, and post-write verification", async () => {
    const t = await setup();
    const beforeRev = playerRevision(t.host);
    const result = await t.write({
      action: "save-player",
      scope: "global",
      id: "p1",
      name: " 新名字 ",
      description: " 新描述 ",
      expectedRevision: beforeRev,
      confirm: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.action, "save-player");
    assert.equal(result.scope, "global");
    assert.equal(result.revisionBefore, beforeRev);
    assert.equal(result.revisionAfter, playerRevision(t.host));
    assert.notEqual(result.revisionAfter, beforeRev);
    assert.equal(result.revisionTracked, false);
    assert.equal(result.changed, true);
    assert.equal(result.verified, true);
    assert.equal(result.rawEqual, true);
    assert.equal(result.undoSupported, false);
    assert.equal(typeof result.snapshot, "string");
    assert.ok(result.snapshot.length > 10);
    assert.ok(Array.isArray(result.warnings));
    assert.ok(result.warnings.some((w) => /revision|乐观锁|best-effort/i.test(w)), "receipt should document local revision check");
    assert.ok(!JSON.stringify(result).includes("confirm"));

    assert.deepEqual(t.fixture.calls.map((c) => c.method), ["getPlayerPersonas", "managePlayerPersona", "getPlayerPersonas"]);
    assert.deepEqual(t.fixture.calls[1].args, { action: "save", id: "p1", name: " 新名字 ", description: " 新描述 " });
    assert.deepEqual(t.host.state.playerPersonas.items[0], { id: "p1", name: "新名字", description: "新描述" });

    const files = t.fixture.resourceSnapshotFiles();
    assert.equal(files.length, 1);
    const envelope = t.fixture.resourceSnapshotEnvelope(files[0]);
    assert.equal(envelope.domain, "persona");
    assert.equal(envelope.target, "players");
    assert.equal(envelope.scope, "global");
    assert.equal(envelope.revisionBefore, beforeRev);
    assert.equal(envelope.payload.items[0].name, "默认玩家");
  });

  test("save-player redacts secret-looking values in receipts and snapshots", async () => {
    const t = await setup();
    const beforeRev = playerRevision(t.host);
    const result = await t.write({
      action: "save-player",
      scope: "global",
      id: "p1",
      name: "玩家",
      description: "token=RAWSECRET123",
      expectedRevision: beforeRev,
      confirm: true,
    });
    assert.equal(result.verified, true);
    assert.ok(!JSON.stringify(result).includes("RAWSECRET123"));
    const files = t.fixture.resourceSnapshotFiles();
    assert.equal(files.length, 1);
    const snapshotFileText = JSON.stringify(t.fixture.resourceSnapshotEnvelope(files[0]));
    assert.ok(!snapshotFileText.includes("RAWSECRET123"), "snapshot must be redacted");
    assert.equal(t.host.state.playerPersonas.items[0].description, "token=RAWSECRET123");
  });

  test("save-player creates a new persona only with expectedRevision:null and reports new id", async () => {
    const t = await setup();
    const result = await t.write({
      action: "save-player",
      scope: "global",
      name: "新玩家",
      description: "新描述",
      expectedRevision: null,
      confirm: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.created, true);
    assert.equal(typeof result.id, "string");
    assert.ok(result.id.length > 0);
    assert.equal(result.verified, true);
    assert.equal(result.rawEqual, true);
    assert.equal(result.changed, true);
    assert.equal(result.revisionAfter, playerRevision(t.host));
    assert.deepEqual(t.fixture.calls[1].args, { action: "save", name: "新玩家", description: "新描述" });
    assert.ok(t.host.state.playerPersonas.items.some((it) => it.id === result.id && it.name === "新玩家"));
    assert.equal(t.fixture.resourceSnapshotFiles().length, 1);

    const result2 = await t.write({
      action: "save-player",
      scope: "global",
      name: "新玩家2",
      description: "新描述2",
      expectedRevision: result.revisionAfter,
      confirm: true,
    });
    assert.equal(result2.ok, true);
    assert.equal(result2.verified, true);
  });

  test("save-player with null revision conflicts when the target id already exists", async () => {
    const t = await setup();
    const actual = playerRevision(t.host);
    const error = await callError(t.write, {
      action: "save-player",
      scope: "global",
      id: "p1",
      name: "N",
      description: "D",
      expectedRevision: null,
      confirm: true,
    });
    assertHostError(error, "REVISION_CONFLICT");
    assert.ok(error.message.includes("null"));
    assert.ok(error.message.includes(actual));
    assert.deepEqual(t.fixture.calls.map((c) => c.method), ["getPlayerPersonas"]);
    assert.equal(t.fixture.resourceSnapshotFiles().length, 0);
    assert.equal(t.host.state.playerPersonas.items[0].name, "默认玩家");
  });

  test("save-player stale revision conflicts with zero writes and zero snapshots", async () => {
    const t = await setup();
    const stale = "0".repeat(64);
    const error = await callError(t.write, {
      action: "save-player",
      scope: "global",
      id: "p1",
      name: "N",
      description: "D",
      expectedRevision: stale,
      confirm: true,
    });
    assertHostError(error, "REVISION_CONFLICT");
    assert.ok(error.message.includes(stale));
    assert.ok(error.message.includes(playerRevision(t.host)));
    assert.deepEqual(t.fixture.calls.map((c) => c.method), ["getPlayerPersonas"]);
    assert.equal(t.fixture.resourceSnapshotFiles().length, 0);
  });

  test("save-player write failure removes the snapshot and wraps host error", async () => {
    const t = await setup();
    t.host.failNextManage("token=RAWHOSTERR 写入失败");
    const error = await callError(t.write, {
      action: "save-player",
      scope: "global",
      id: "p1",
      name: "N",
      description: "D",
      expectedRevision: playerRevision(t.host),
      confirm: true,
    });
    assertHostError(error, "HOST_ERROR");
    assert.ok(!error.message.includes("RAWHOSTERR"));
    assert.deepEqual(t.fixture.calls.map((c) => c.method), ["getPlayerPersonas", "managePlayerPersona"]);
    assert.equal(t.fixture.resourceSnapshotFiles().length, 0);
    assert.equal(t.host.state.playerPersonas.items[0].name, "默认玩家");
  });

  test("save-player reports unverified writes, keeps snapshot, and warns honestly", async () => {
    const t = await setup();
    const beforeRev = playerRevision(t.host);
    t.host.setNoopPlayerWrite(true);
    const result = await t.write({
      action: "save-player",
      scope: "global",
      id: "p1",
      name: "未生效",
      description: "未生效",
      expectedRevision: beforeRev,
      confirm: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.verified, false);
    assert.equal(result.rawEqual, false);
    assert.equal(result.changed, false);
    assert.equal(result.revisionBefore, beforeRev);
    assert.equal(result.revisionAfter, beforeRev);
    assert.equal(result.undoSupported, false);
    assert.ok(result.warnings.some((w) => /验证|verify|快照/i.test(w)));
    assert.equal(t.fixture.resourceSnapshotFiles().length, 1, "snapshot must be retained when verification fails");
    assert.equal(t.host.state.playerPersonas.items[0].name, "默认玩家");
  });

  test("delete-player calls host delete with exact args and verifies removal", async () => {
    const t = await setup();
    const beforeRev = playerRevision(t.host);
    const result = await t.write({
      action: "delete-player",
      scope: "global",
      id: "p2",
      expectedRevision: beforeRev,
      confirm: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.action, "delete-player");
    assert.equal(result.scope, "global");
    assert.equal(result.verified, true);
    assert.equal(result.changed, true);
    assert.equal(result.revisionBefore, beforeRev);
    assert.equal(result.revisionAfter, playerRevision(t.host));
    assert.notEqual(result.revisionAfter, beforeRev);
    assert.equal(result.undoSupported, false);
    assert.deepEqual(t.fixture.calls.map((c) => c.method), ["getPlayerPersonas", "managePlayerPersona", "getPlayerPersonas"]);
    assert.deepEqual(t.fixture.calls[1].args, { action: "delete", id: "p2" });
    assert.deepEqual(t.host.state.playerPersonas.items.map((it) => it.id), ["p1"]);
    assert.equal(t.fixture.resourceSnapshotFiles().length, 1);
    const envelope = t.fixture.resourceSnapshotEnvelope(t.fixture.resourceSnapshotFiles()[0]);
    assert.equal(envelope.payload.items.length, 2);
  });

  test("delete-player conflicts on missing target or stale revision with zero write and snapshot", async () => {
    const t = await setup();
    const rev = playerRevision(t.host);
    for (const args of [
      { id: "ghost", expectedRevision: rev },
      { id: "p1", expectedRevision: "f".repeat(64) },
    ]) {
      const error = await callError(t.write, { action: "delete-player", scope: "global", confirm: true, ...args });
      assertHostError(error, "REVISION_CONFLICT");
      assert.ok(error.message.includes(args.expectedRevision));
    }
    assert.deepEqual(t.fixture.calls.map((c) => c.method), ["getPlayerPersonas", "getPlayerPersonas"]);
    assert.equal(t.fixture.resourceSnapshotFiles().length, 0);
    assert.equal(t.host.state.playerPersonas.items.length, 2);
  });

  test("delete-player keeps snapshot and warns when deletion is not verified", async () => {
    const t = await setup();
    t.host.setNoopPlayerWrite(true);
    const result = await t.write({
      action: "delete-player",
      scope: "global",
      id: "p2",
      expectedRevision: playerRevision(t.host),
      confirm: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.verified, false);
    assert.equal(result.changed, false);
    assert.ok(result.warnings.some((w) => /验证|verify|完整|存在/i.test(w)));
    assert.equal(t.fixture.resourceSnapshotFiles().length, 1);
  });
});

describe("card persona writes", () => {
  const CARD = "cards/demo.json";

  test("save-card updates existing text without confirm, passing no card path to host", async () => {
    const t = await setup();
    const beforeRev = cardRevision(t.host);
    const result = await t.write({
      action: "save-card",
      scope: "card",
      card: CARD,
      id: "c1",
      text: " 更新的文本 ",
      expectedRevision: beforeRev,
    });
    assert.equal(result.ok, true);
    assert.equal(result.action, "save-card");
    assert.equal(result.scope, "card");
    assert.equal(result.card, CARD);
    assert.equal(result.verified, true);
    assert.equal(result.rawEqual, true);
    assert.equal(result.changed, true);
    assert.equal(result.revisionBefore, beforeRev);
    assert.equal(result.revisionAfter, cardRevision(t.host));
    assert.equal(result.undoSupported, false);
    assert.deepEqual(t.fixture.calls.map((c) => c.method), ["getCardPersonas", "manageCardPersona", "getCardPersonas"]);
    assert.deepEqual(t.fixture.calls[1].args, { action: "save", id: "c1", text: " 更新的文本 " });
    assert.equal(t.host.state.cardPersonas.items[0].text, "更新的文本");
    const envelope = t.fixture.resourceSnapshotEnvelope(t.fixture.resourceSnapshotFiles()[0]);
    assert.equal(envelope.domain, "persona");
    assert.equal(envelope.target, "cards");
    assert.equal(envelope.scope, "card:" + CARD);
    assert.equal(envelope.payload.items[0].text, "温柔的说话方式");
  });

  test("save-card can rename and save text in sequence using host actions", async () => {
    const t = await setup();
    const result = await t.write({
      action: "save-card",
      scope: "card",
      card: CARD,
      id: "c1",
      name: "新名字",
      text: "新文本",
      expectedRevision: cardRevision(t.host),
    });
    assert.equal(result.ok, true);
    assert.equal(result.verified, true);
    assert.deepEqual(t.fixture.calls.map((c) => c.method), ["getCardPersonas", "manageCardPersona", "manageCardPersona", "getCardPersonas"]);
    assert.deepEqual(t.fixture.calls[1].args, { action: "rename", id: "c1", name: "新名字" });
    assert.deepEqual(t.fixture.calls[2].args, { action: "save", id: "c1", text: "新文本" });
    assert.deepEqual(t.host.state.cardPersonas.items[0], { id: "c1", name: "新名字", text: "新文本" });

    t.fixture.resetCalls();
    const renameOnly = await t.write({
      action: "save-card",
      scope: "card",
      card: CARD,
      id: "c2",
      name: "冷静沉稳",
      expectedRevision: cardRevision(t.host),
    });
    assert.equal(renameOnly.verified, true);
    assert.deepEqual(t.fixture.calls.map((c) => c.method), ["getCardPersonas", "manageCardPersona", "getCardPersonas"]);
    assert.deepEqual(t.fixture.calls[1].args, { action: "rename", id: "c2", name: "冷静沉稳" });
    assert.equal(t.host.state.cardPersonas.items[1].text, "冷静的说话方式");
  });

  test("save-card creates a new card persona with expectedRevision:null and optional text via follow-up save", async () => {
    const t = await setup();
    const result = await t.write({
      action: "save-card",
      scope: "card",
      card: CARD,
      name: "新人设",
      text: " 初始文本 ",
      expectedRevision: null,
    });
    assert.equal(result.ok, true);
    assert.equal(result.created, true);
    assert.equal(typeof result.id, "string");
    assert.equal(result.verified, true);
    assert.equal(result.changed, true);
    assert.equal(result.revisionAfter, cardRevision(t.host));
    assert.equal(t.host.state.cardPersonas.items.length, 3);
    assert.equal(t.host.state.cardPersonas.activeId, result.id);
    assert.deepEqual(t.fixture.calls.map((c) => c.method), ["getCardPersonas", "manageCardPersona", "manageCardPersona", "getCardPersonas"]);
    assert.deepEqual(t.fixture.calls[1].args, { action: "create", name: "新人设" });
    assert.deepEqual(t.fixture.calls[2].args, { action: "save", id: result.id, text: " 初始文本 " });
    const created = t.host.state.cardPersonas.items.find((it) => it.id === result.id);
    assert.deepEqual(created, { id: result.id, name: "新人设", text: "初始文本" });
    assert.equal(t.fixture.resourceSnapshotFiles().length, 1);

    t.fixture.resetCalls();
    const noText = await t.write({
      action: "save-card",
      scope: "card",
      card: CARD,
      name: "空白人设",
      text: "   ",
      expectedRevision: null,
    });
    assert.equal(noText.ok, true);
    assert.equal(noText.created, true);
    assert.equal(noText.verified, true);
    assert.deepEqual(t.fixture.calls.map((c) => c.method), ["getCardPersonas", "manageCardPersona", "getCardPersonas"]);
    assert.deepEqual(t.fixture.calls[1].args, { action: "create", name: "空白人设" });
    const blank = t.host.state.cardPersonas.items.find((it) => it.id === noText.id);
    assert.equal(blank.text, "");
  });

  test("save-card conflicts on stale revision, null revision for existing id, or missing target id", async () => {
    const t = await setup();
    const rev = cardRevision(t.host);
    const cases = [
      { id: "c1", text: "T", expectedRevision: "a".repeat(64) },
      { id: "c1", text: "T", expectedRevision: null },
      { id: "ghost", text: "T", expectedRevision: rev },
    ];
    for (const args of cases) {
      const error = await callError(t.write, { action: "save-card", scope: "card", card: CARD, ...args });
      assertHostError(error, "REVISION_CONFLICT");
      assert.ok(error.message.includes(JSON.stringify(args.expectedRevision)));
    }
    assert.deepEqual(t.fixture.calls.map((c) => c.method), ["getCardPersonas", "getCardPersonas", "getCardPersonas"]);
    assert.equal(t.fixture.resourceSnapshotFiles().length, 0);
    assert.equal(t.host.state.cardPersonas.items[0].text, "温柔的说话方式");
  });

  test("delete-card requires confirm, calls host delete, and verifies removal", async () => {
    const t = await setup();
    const beforeRev = cardRevision(t.host);
    const result = await t.write({
      action: "delete-card",
      scope: "card",
      card: CARD,
      id: "c1",
      expectedRevision: beforeRev,
      confirm: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.action, "delete-card");
    assert.equal(result.scope, "card");
    assert.equal(result.card, CARD);
    assert.equal(result.verified, true);
    assert.equal(result.changed, true);
    assert.equal(result.revisionBefore, beforeRev);
    assert.equal(result.revisionAfter, cardRevision(t.host));
    assert.equal(result.undoSupported, false);
    assert.deepEqual(t.fixture.calls.map((c) => c.method), ["getCardPersonas", "manageCardPersona", "getCardPersonas"]);
    assert.deepEqual(t.fixture.calls[1].args, { action: "delete", id: "c1" });
    assert.deepEqual(t.host.state.cardPersonas.items.map((it) => it.id), ["c2"]);
    assert.equal(t.host.state.cardPersonas.activeId, null);
    assert.equal(t.fixture.resourceSnapshotFiles().length, 1);
  });

  test("delete-card conflicts on stale revision or missing target without snapshot", async () => {
    const t = await setup();
    const rev = cardRevision(t.host);
    for (const args of [
      { id: "c1", expectedRevision: "b".repeat(64) },
      { id: "ghost", expectedRevision: rev },
    ]) {
      const error = await callError(t.write, { action: "delete-card", scope: "card", card: CARD, confirm: true, ...args });
      assertHostError(error, "REVISION_CONFLICT");
      assert.ok(error.message.includes(args.expectedRevision));
    }
    assert.equal(t.fixture.calls.length, 2);
    assert.equal(t.fixture.resourceSnapshotFiles().length, 0);
    assert.equal(t.host.state.cardPersonas.items.length, 2);
  });

  test("card write failure removes snapshot and keeps original state", async () => {
    const t = await setup();
    t.host.failNextManage("宿主错误");
    const error = await callError(t.write, {
      action: "delete-card",
      scope: "card",
      card: CARD,
      id: "c2",
      expectedRevision: cardRevision(t.host),
      confirm: true,
    });
    assertHostError(error, "HOST_ERROR");
    assert.equal(t.fixture.resourceSnapshotFiles().length, 0);
    assert.equal(t.host.state.cardPersonas.items.length, 2);
  });

  test("save-card reports unverified writes and keeps snapshot", async () => {
    const t = await setup();
    const beforeRev = cardRevision(t.host);
    t.host.setNoopCardWrite(true);
    const result = await t.write({
      action: "save-card",
      scope: "card",
      card: CARD,
      id: "c1",
      text: "未写入",
      expectedRevision: beforeRev,
    });
    assert.equal(result.ok, true);
    assert.equal(result.verified, false);
    assert.equal(result.rawEqual, false);
    assert.equal(result.changed, false);
    assert.ok(result.warnings.some((w) => /验证|verify|快照/i.test(w)));
    assert.equal(t.fixture.resourceSnapshotFiles().length, 1);
  });
});

describe("persona response budget and paging", () => {
  test("large player list stays within 30720 bytes and pages via nextOffset", async () => {
    const items = playerItems(300, "描述内容".repeat(200));
    const t = await setup({
      playerPersonas: { items, defaultId: items[0].id, cardDefaults: {} },
      cardPersonas: { activeId: null, items: [] },
    });
    const first = await t.read({ action: "list-player", scope: "global", limit: 500, offset: 0 });
    assertPayloadFits(first);
    assert.equal(first.total, 300);
    assert.equal(first.truncated, true);
    assert.ok(first.items.length > 0 && first.items.length < 300, "should shed trailing items to fit budget");
    assert.equal(first.nextOffset, first.items.length);
    assert.ok(first.warnings.length > 0);
    assert.ok(first.warnings.some((w) => /30720|截断|分页|预算/.test(w)));
    assert.equal(first.items[0].descriptionTruncated, true);
    assert.equal(first.items[0].descriptionLength, "描述内容".repeat(200).length);

    const seen = new Set(first.items.map((it) => it.id));
    let nextOffset = first.nextOffset;
    let guard = 0;
    while (nextOffset !== null) {
      guard += 1;
      assert.ok(guard < 20, "paging must terminate");
      const page = await t.read({ action: "list-player", scope: "global", limit: 500, offset: nextOffset });
      assertPayloadFits(page);
      for (const item of page.items) seen.add(item.id);
      if (page.nextOffset !== null) {
        assert.ok(page.nextOffset > nextOffset, "offset must advance");
      }
      nextOffset = page.nextOffset;
    }
    assert.equal(seen.size, 300, "all items reachable through paging");
  });

  test("small player list paging respects limit without budget truncation", async () => {
    const t = await setup();
    const page = await t.read({ action: "list-player", scope: "global", limit: 1, offset: 0 });
    assertPayloadFits(page);
    assert.equal(page.truncated, true);
    assert.equal(page.nextOffset, 1);
    assert.equal(page.items[0].descriptionTruncated, undefined);
  });

  test("oversized single player description is clipped to the response budget", async () => {
    const long = "长".repeat(20000);
    const t = await setup({
      playerPersonas: { items: [{ id: "p1", name: "大文本", description: long }], defaultId: "p1", cardDefaults: {} },
      cardPersonas: { activeId: null, items: [] },
    });
    const result = await t.read({ action: "get-player", scope: "global", id: "p1" });
    const bytes = assertPayloadFits(result);
    assert.ok(bytes > 20000);
    assert.equal(result.ok, true);
    assert.equal(result.truncated, true);
    assert.equal(result.item.id, "p1");
    assert.equal(result.item.name, "大文本");
    assert.equal(result.item.descriptionTruncated, true);
    assert.equal(result.item.descriptionLength, 20000);
    assert.ok(result.item.description.length < 20000);
    assert.ok(result.warnings.length > 0);
    assert.equal(result.revision, playerRevision(t.host));
  });

  test("large card lists and single card texts are clipped within budget", async () => {
    const text = "性格文本".repeat(30000);
    const cards = cardItems(30, text);
    const t = await setup({
      playerPersonas: { items: [], defaultId: null, cardDefaults: {} },
      cardPersonas: { activeId: cards[0].id, items: cards },
    });
    const list = await t.read({ action: "list-card", scope: "card", card: "cards/demo.json", limit: 50 });
    assertPayloadFits(list);
    assert.equal(list.total, 30);
    assert.equal(list.truncated, true);
    assert.ok(list.items.length > 0 && list.items.length < 30);
    assert.equal(list.items[0].textTruncated, true);
    assert.equal(list.items[0].textLength, text.length);
    assert.ok(list.nextOffset > 0 && list.nextOffset < 30);

    const single = await t.read({ action: "get-card", scope: "card", card: "cards/demo.json", id: cards[0].id });
    assertPayloadFits(single);
    assert.equal(single.truncated, true);
    assert.equal(single.item.textTruncated, true);
    assert.equal(single.item.textLength, text.length);
    assert.ok(single.item.text.length < text.length);
    assert.ok(single.warnings.length > 0);
    assert.equal(single.revision, cardRevision(t.host));
  });

  test("write receipts stay compact even for huge persona text", async () => {
    const long = "长".repeat(50000);
    const t = await setup({
      playerPersonas: { items: [{ id: "p1", name: "默认", description: "短" }], defaultId: "p1", cardDefaults: {} },
      cardPersonas: { activeId: "c1", items: [{ id: "c1", name: "性格", text: "短" }] },
    });
    const result = await t.write({
      action: "save-card",
      scope: "card",
      card: "cards/demo.json",
      id: "c1",
      text: long,
      expectedRevision: cardRevision(t.host),
    });
    assertPayloadFits(result);
    assert.equal(result.verified, true);
    assert.equal(result.changed, true);
  });
});

describe("persona review regressions", () => {
  const CARD = "cards/demo.json";

  test("card scope descriptions and receipts disclose host cardPersonas library is globally shared", async () => {
    const t = await setup();
    const built = tools(t.fixture.ctx);
    const readTool = built.find((tool) => tool.name === "tavern_persona_read");
    const writeTool = built.find((tool) => tool.name === "tavern_persona_write");
    assert.match(readTool.description, /全局共享/);
    assert.match(readTool.description, /不隔离/);
    assert.match(writeTool.description, /全局共享/);
    assert.match(writeTool.description, /不隔离/);
    assert.match(readTool.inputSchema.properties.scope.description, /不隔离/);
    assert.match(writeTool.inputSchema.properties.card.description, /不隔离/);

    const list = await t.read({ action: "list-card", scope: "card", card: CARD });
    assert.ok(list.warnings.some((warning) => /全局共享/.test(warning) && /不隔离/.test(warning)));
    const get = await t.read({ action: "get-card", scope: "card", card: CARD, id: "c1" });
    assert.ok(get.warnings.some((warning) => /全局共享/.test(warning) && /不隔离/.test(warning)));
    const saved = await t.write({
      action: "save-card",
      scope: "card",
      card: CARD,
      id: "c1",
      text: "更新文本",
      expectedRevision: cardRevision(t.host),
    });
    assert.ok(saved.warnings.some((warning) => /全局共享/.test(warning) && /不隔离/.test(warning)));
  });

  test("save-card partial rename failure keeps the pre-write snapshot and reports partial success", async () => {
    const t = await setup();
    t.host.failNextManage("token=RAWHOSTERR 第二步写入失败", 1);
    const error = await callError(t.write, {
      action: "save-card",
      scope: "card",
      card: CARD,
      id: "c1",
      name: "改名",
      text: "新文本",
      expectedRevision: cardRevision(t.host),
    });
    assertHostError(error, "HOST_ERROR");
    assert.match(error.message, /部分写入已生效/);
    assert.match(error.message, /已完成 1 步/);
    assert.match(error.message, /快照 .*已保留/);
    assert.ok(!error.message.includes("RAWHOSTERR"), "host error secret must be redacted");
    assert.equal(t.host.state.cardPersonas.items[0].name, "改名");
    assert.equal(t.host.state.cardPersonas.items[0].text, "温柔的说话方式");
    const files = t.fixture.resourceSnapshotFiles();
    assert.equal(files.length, 1, "snapshot must survive a partially applied write");
    const envelope = t.fixture.resourceSnapshotEnvelope(files[0]);
    assert.equal(envelope.payload.items[0].name, "温柔");
    assert.equal(envelope.payload.items[0].text, "温柔的说话方式");
  });

  test("save-card partial create then save failure keeps snapshot and created entry", async () => {
    const t = await setup();
    t.host.failNextManage("create 后 save 失败", 1);
    const error = await callError(t.write, {
      action: "save-card",
      scope: "card",
      card: CARD,
      name: "新角色",
      text: "新角色文本",
      expectedRevision: null,
    });
    assertHostError(error, "HOST_ERROR");
    assert.match(error.message, /部分写入已生效/);
    assert.match(error.message, /已完成 1 步/);
    assert.match(error.message, /快照 .*已保留/);
    const created = t.host.state.cardPersonas.items.find((item) => item.name === "新角色");
    assert.ok(created, "create step must have persisted");
    assert.equal(created.text, "");
    assert.equal(t.fixture.resourceSnapshotFiles().length, 1, "snapshot must survive partial create+save");
  });

  test("save-card first-step failure with zero completed steps still removes snapshot", async () => {
    const t = await setup();
    t.host.failNextManage("第一步就失败", 0);
    const error = await callError(t.write, {
      action: "save-card",
      scope: "card",
      card: CARD,
      id: "c1",
      name: "改名",
      text: "新文本",
      expectedRevision: cardRevision(t.host),
    });
    assertHostError(error, "HOST_ERROR");
    assert.match(error.message, /第一步就失败/);
    assert.equal(t.fixture.resourceSnapshotFiles().length, 0);
    assert.equal(t.host.state.cardPersonas.items[0].name, "温柔");
  });

  test("duplicate card create and rename verify against host unique-name suffix", async () => {
    const createdHost = await setup();
    const created = await createdHost.write({
      action: "save-card",
      scope: "card",
      card: CARD,
      name: "温柔",
      expectedRevision: null,
    });
    assert.equal(created.ok, true);
    assert.equal(created.verified, true, "host-deduplicated create name must verify");
    assert.equal(created.created, true);
    assert.equal(created.id, "persona-1");
    const createdItem = createdHost.host.state.cardPersonas.items.find((item) => item.id === "persona-1");
    assert.equal(createdItem.name, "温柔 (2)");
    assert.ok(created.warnings.some((warning) => /温柔 \(2\)/.test(warning) && /重名|唯一名称/.test(warning)));

    const renamedHost = await setup();
    const renamed = await renamedHost.write({
      action: "save-card",
      scope: "card",
      card: CARD,
      id: "c2",
      name: "温柔",
      expectedRevision: cardRevision(renamedHost.host),
    });
    assert.equal(renamed.ok, true);
    assert.equal(renamed.verified, true, "host-deduplicated rename name must verify");
    assert.equal(renamedHost.host.state.cardPersonas.items.find((item) => item.id === "c2").name, "温柔 (2)");
    assert.ok(renamed.warnings.some((warning) => /温柔 \(2\)/.test(warning) && /重名|唯一名称/.test(warning)));
  });

  test("list-player redacts before budget fitting so expanded redactions still fit 30720 bytes", async () => {
    const t = await setup({
      playerPersonas: { items: [], defaultId: null, cardDefaults: {} },
      cardPersonas: { activeId: null, items: [] },
    });
    const base = await t.read({ action: "list-player", scope: "global" });
    const baseBytes = Buffer.byteLength(JSON.stringify(base), "utf8");
    const cardDefaults = {};
    for (let i = 0; i < 900; i += 1) {
      const suffix = String(i).padStart(3, "0");
      cardDefaults["carddefaults" + suffix] = "token=" + suffix;
    }
    const fillerLength = 30720 - baseBytes - 27011;
    assert.ok(fillerLength > 0, "fixture math must leave room for filler, got " + fillerLength);
    cardDefaults.filler = "v".repeat(fillerLength);
    const predicted = { ...base, cardDefaults };
    assert.equal(Buffer.byteLength(JSON.stringify(predicted), "utf8"), 30720, "pre-redaction payload lands exactly on budget");
    t.host.state.playerPersonas.cardDefaults = cardDefaults;

    const result = await t.read({ action: "list-player", scope: "global" });
    assertPayloadFits(result);
    assert.equal(result.ok, true);
    assert.deepEqual(result.cardDefaults, {}, "oversized defaults are omitted after redaction");
    assert.ok(result.warnings.some((warning) => /cardDefaults|预算/.test(warning)));
    assert.ok(!JSON.stringify(result).includes("token=000"), "secret values must stay redacted");
    assert.ok(!JSON.stringify(result).includes("token=899"));
  });
});
