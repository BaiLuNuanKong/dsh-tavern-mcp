import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createResourceSnapshots } from "../lib/resource-snapshots.js";
import { domain as skillDomain, tools as skillTools } from "../tools/skill.js";

const RESP_BUDGET = 30720;
const tempDirs = [];
after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

function snapshotFiles(dir) {
  const root = join(dir, "state", "resource-snapshots");
  const out = [];
  const walk = (current) => {
    let entries;
    try { entries = readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const target = join(current, entry.name);
      if (entry.isDirectory()) walk(target);
      else out.push(target);
    }
  };
  walk(root);
  return out;
}

function readSnapshotEnvelopes(dir) {
  return snapshotFiles(dir).map((file) => ({ file, env: JSON.parse(readFileSync(file, "utf8")) }));
}

function fixtureSkill(name, overrides = {}) {
  return {
    skill: {
      name,
      source: "user",
      content: `---\nname: ${name}\ndescription: ${name} description\n---\n\n${name} body`,
      description: `${name} description`,
      purpose: "writing",
      agents: ["foreground"],
      modelInvocable: true,
      userInvocable: false,
      path: `/private/host/${name}/SKILL.md`,
      ...(overrides.skill ?? {}),
    },
    references: overrides.references ? clone(overrides.references) : [],
  };
}

function createHarness() {
  const root = mkdtempSync(join(tmpdir(), "dsh-skill-tool-"));
  tempDirs.push(root);
  const stateDir = join(root, "state");
  const calls = [];
  const store = new Map();
  store.set("alpha-skill", fixtureSkill("alpha-skill", {
    references: [{ path: "references/notes.md", content: "alpha reference body" }],
  }));
  store.set("beta-skill", fixtureSkill("beta-skill", { skill: { agents: ["card"], purpose: "card" } }));
  const defaultSkills = [
    { name: "alpha-skill", description: "alpha-skill description", enabled: true },
    { name: "beta-skill", description: "beta-skill description", enabled: false },
  ];
  const conversations = new Map();
  const overrides = {};
  let failNext = null;

  const conversation = (sessionId) => {
    if (!conversations.has(sessionId)) {
      conversations.set(sessionId, [
        { name: "alpha-skill", description: "alpha-skill description", enabled: true },
        { name: "beta-skill", description: "beta-skill description", enabled: false },
      ]);
    }
    return conversations.get(sessionId);
  };
  const descriptionOf = (content) => {
    const m = String(content).match(/^description:\s*(.+)$/m);
    return m ? m[1].trim() : "";
  };
  const parseImported = (content) => {
    const clean = String(content).replace(/^\uFEFF/, "");
    const doc = clean.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!doc) throw new Error("SKILL.md 开头缺少 --- 包围的 name 与 description");
    const nm = doc[1].match(/^name:\s*["']?([a-z0-9-]+)["']?\s*$/m);
    if (!nm) throw new Error("SKILL.md 开头缺少 name");
    return { name: nm[1], content: clean, description: descriptionOf(clean) };
  };

  const baseHandlers = {
    async listSkills() {
      return {
        skills: [...store.values()].map(({ skill }) => ({
          name: skill.name,
          source: skill.source,
          description: skill.description,
          purpose: skill.purpose,
          agents: [...skill.agents],
          modelInvocable: skill.modelInvocable,
          userInvocable: skill.userInvocable,
        })),
      };
    },
    async getSkill({ name }) {
      const entry = store.get(name);
      if (!entry) throw new Error("Skill 不存在");
      return { skill: clone(entry.skill), references: clone(entry.references) };
    },
    async editSkill(args) {
      const entry = store.get(args.name);
      if (!entry) throw new Error("Skill 不存在");
      const content = String(args.content).replace(/^\uFEFF/, "");
      entry.skill = { ...entry.skill, content, description: descriptionOf(content) };
      if (args.references !== undefined) entry.references = clone(args.references);
      return { skill: clone(entry.skill) };
    },
    async assignSkill({ name, agents }) {
      const entry = store.get(name);
      if (!entry) throw new Error("Skill 不存在");
      entry.skill = { ...entry.skill, agents: [...new Set(agents)] };
      return { skill: clone(entry.skill) };
    },
    async deleteSkill({ name }) {
      const entry = store.get(name);
      if (!entry) throw new Error("Skill 不存在");
      store.delete(name);
      return { deleted: true };
    },
    async importSkill(args) {
      let parsed;
      if (typeof args.text === "string") parsed = parseImported(args.text);
      else if (typeof args.fileB64 === "string") parsed = parseImported(Buffer.from(args.fileB64, "base64").toString("utf8"));
      else throw new Error("请选择 SKILL.md 或 Skill 文件夹的 .zip 压缩包");
      const existed = store.has(parsed.name);
      if (existed && args.overwrite !== true) return { conflict: true, name: parsed.name };
      store.set(parsed.name, {
        skill: {
          name: parsed.name,
          source: "user",
          content: parsed.content,
          description: parsed.description || "imported",
          purpose: "writing",
          agents: ["foreground"],
          modelInvocable: true,
          userInvocable: true,
          path: `/private/host/${parsed.name}/SKILL.md`,
        },
        references: [],
      });
      return {
        skill: { name: parsed.name, source: "user", content: parsed.content, chars: parsed.content.length, overwritten: existed },
        skipped: [],
      };
    },
    async getDefaultWritingSkills() {
      return { skills: clone(defaultSkills) };
    },
    async setDefaultWritingSkill({ name, enabled }) {
      const entry = defaultSkills.find((item) => item.name === name);
      if (!entry || typeof enabled !== "boolean") throw new Error("无效的写作 Skill 配置");
      entry.enabled = enabled;
      return { saved: true };
    },
    async getConversationWritingSkills({ sessionId }) {
      return { skills: clone(conversation(sessionId)) };
    },
    async setConversationWritingSkill({ sessionId, name, enabled }) {
      const entry = conversation(sessionId).find((item) => item.name === name);
      if (!entry || typeof enabled !== "boolean") throw new Error("无效的写作 Skill 配置");
      entry.enabled = enabled;
      return { saved: true };
    },
  };

  const host = {
    async rpc(method, args = {}) {
      calls.push({ method, args: clone(args) });
      if (failNext && failNext.method === method) {
        const failure = failNext;
        failNext = null;
        const error = new Error(failure.message);
        if (failure.errorCode) error.errorCode = failure.errorCode;
        throw error;
      }
      if (Object.hasOwn(overrides, method)) return await overrides[method](args);
      const handler = baseHandlers[method];
      if (!handler) {
        const error = new Error(`未知 RPC 方法: ${method}`);
        error.errorCode = "METHOD_NOT_ALLOWED";
        throw error;
      }
      return await handler(args);
    },
  };
  const ctx = { host, stateDir, resourceSnapshots: createResourceSnapshots(stateDir) };
  const tools = skillTools(ctx);
  const byName = (name) => tools.find((tool) => tool.name === name);
  const readTool = byName("tavern_skill_read");
  const writeTool = byName("tavern_skill_write");
  return {
    root, stateDir, calls, store, defaultSkills, conversations, overrides, ctx, tools, readTool, writeTool,
    failNextOn(method, message, errorCode) { failNext = { method, message, errorCode }; },
    snapshotFiles: () => snapshotFiles(root),
    snapshotEnvelopes: () => readSnapshotEnvelopes(root),
    resetCalls: () => { calls.length = 0; },
  };
}

async function callRaw(tool, args) {
  const res = await tool.handler(args);
  assert.equal(typeof res?.content?.[0]?.text, "string", "tool must return a text result");
  const bytes = Buffer.byteLength(res.content[0].text, "utf8");
  assert.ok(bytes <= RESP_BUDGET, `response ${bytes} bytes exceeds ${RESP_BUDGET}`);
  return { res, parsed: JSON.parse(res.content[0].text), bytes };
}

async function callOk(tool, args) {
  const { res, parsed, bytes } = await callRaw(tool, args);
  assert.notEqual(res.isError, true, `expected success, got ${JSON.stringify(parsed)}`);
  assert.equal(parsed.ok, true);
  return { ...parsed, _bytes: bytes };
}

async function callErr(tool, args, errorCode) {
  let failure = null;
  try {
    const { res, parsed } = await callRaw(tool, args);
    if (res.isError === true) {
      failure = Object.assign(new Error(parsed.error), { errorCode: parsed.errorCode });
    } else {
      assert.fail(`expected error ${errorCode}, got success: ${JSON.stringify(parsed).slice(0, 400)}`);
    }
  } catch (error) {
    if (!failure) failure = error;
  }
  assert.equal(failure.errorCode, errorCode, `expected ${errorCode}, got ${failure.errorCode}: ${failure.message}`);
  assert.equal(typeof failure.message, "string");
  assert.ok(failure.message.length > 0);
  return failure;
}

test("module exports skill domain and lazy tool definitions", () => {
  assert.equal(skillDomain, "skill");
  const listed = skillTools({});
  assert.equal(Array.isArray(listed), true);
  assert.deepEqual(listed.map((tool) => tool.name), ["tavern_skill_read", "tavern_skill_write"]);
  for (const tool of listed) {
    assert.equal(typeof tool.description, "string");
    assert.ok(/[\u4e00-\u9fff]/.test(tool.description), "descriptions should be in Chinese");
    assert.equal(tool.inputSchema.type, "object");
    assert.ok(tool.inputSchema.properties.action.enum.length > 0);
    assert.ok(tool.inputSchema.properties.scope.enum.includes("global"));
  }
  assert.equal(typeof listed[0].handler, "function");
  assert.equal(typeof listed[1].handler, "function");
});

test("tavern_skill_read requires explicit allowed scope with no host calls", async () => {
  const h = createHarness();
  await callErr(h.readTool, { action: "list" }, "METHOD_NOT_ALLOWED");
  await callErr(h.readTool, { action: "list", scope: "bogus" }, "METHOD_NOT_ALLOWED");
  await callErr(h.readTool, { action: "list", scope: "global", sessionId: "s1" }, "METHOD_NOT_ALLOWED");
  await callErr(h.readTool, { action: "list", scope: "global", card: "cards/a.json" }, "METHOD_NOT_ALLOWED");
  await callErr(h.readTool, { action: "list", scope: "session" }, "METHOD_NOT_ALLOWED");
  await callErr(h.readTool, { action: "list", scope: "card", card: "../escape.json" }, "METHOD_NOT_ALLOWED");
  await callErr(h.readTool, { action: "unknown", scope: "global" }, "METHOD_NOT_ALLOWED");
  assert.equal(h.calls.length, 0);
  assert.equal(h.snapshotFiles().length, 0);
});

test("read list/get/defaults/assignments route globally and assignments derive from host summaries", async () => {
  const h = createHarness();
  const list = await callOk(h.readTool, { action: "list", scope: "global" });
  assert.equal(h.calls[0].method, "listSkills");
  assert.equal(list.action, "list");
  assert.equal(list.scope, "global");
  assert.deepEqual(list.skills.map((s) => s.name), ["alpha-skill", "beta-skill"]);
  assert.equal(list.total, 2);
  assert.equal(list.revisionTracked, false);
  assert.match(list.revision, /^sha256:[0-9a-f]{64}$/);
  assert.ok(list.warnings.some((w) => /revisionTracked:false|本地计算/.test(w)));
  assert.equal(JSON.stringify(list).includes("/private/host"), false);
  assert.equal("content" in list.skills[0], false);

  const get = await callOk(h.readTool, { action: "get", scope: "global", name: "alpha-skill" });
  assert.equal(h.calls[1].method, "getSkill");
  assert.deepEqual(h.calls[1].args, { name: "alpha-skill" });
  assert.equal(get.found, true);
  assert.equal(get.skill.name, "alpha-skill");
  assert.equal(get.skill.source, "user");
  assert.equal(get.skill.path, undefined);
  assert.match(get.content, /alpha-skill body/);
  assert.deepEqual(get.references, [{ path: "references/notes.md", chars: "alpha reference body".length }]);
  assert.equal(get.done, true);
  assert.equal(get.truncated, false);
  assert.equal(get.nextOffset, null);
  assert.equal(get.revisionTracked, false);
  assert.match(get.revision, /^sha256:[0-9a-f]{64}$/);

  const defaults = await callOk(h.readTool, { action: "defaults", scope: "global" });
  assert.equal(h.calls[2].method, "getDefaultWritingSkills");
  assert.deepEqual(defaults.skills, [
    { name: "alpha-skill", description: "alpha-skill description", enabled: true },
    { name: "beta-skill", description: "beta-skill description", enabled: false },
  ]);
  assert.equal(defaults.revisionTracked, false);

  const assignments = await callOk(h.readTool, { action: "assignments", scope: "global" });
  assert.equal(h.calls[3].method, "listSkills");
  assert.deepEqual(assignments.assignments, [
    { name: "alpha-skill", agents: ["foreground"] },
    { name: "beta-skill", agents: ["card"] },
  ]);
  assert.equal(assignments.total, 2);
});

test("read actions reject scopes without host APIs or out-of-scope parameters before RPC", async () => {
  const h = createHarness();
  await callErr(h.readTool, { action: "list", scope: "session", sessionId: "s1" }, "METHOD_NOT_ALLOWED");
  await callErr(h.readTool, { action: "list", scope: "card", card: "cards/a.json" }, "METHOD_NOT_ALLOWED");
  await callErr(h.readTool, { action: "get", scope: "session", sessionId: "s1", name: "alpha-skill" }, "METHOD_NOT_ALLOWED");
  await callErr(h.readTool, { action: "get", scope: "card", card: "cards/a.json", name: "alpha-skill" }, "METHOD_NOT_ALLOWED");
  await callErr(h.readTool, { action: "assignments", scope: "session", sessionId: "s1" }, "METHOD_NOT_ALLOWED");
  await callErr(h.readTool, { action: "assignments", scope: "card", card: "cards/a.json" }, "METHOD_NOT_ALLOWED");
  await callErr(h.readTool, { action: "defaults", scope: "card", card: "cards/a.json" }, "METHOD_NOT_ALLOWED");
  await callErr(h.readTool, { action: "defaults", scope: "session", sessionId: "s1", card: "cards/a.json" }, "METHOD_NOT_ALLOWED");
  assert.equal(h.calls.length, 0);

  const sessionDefaults = await callOk(h.readTool, { action: "defaults", scope: "session", sessionId: "sess-9" });
  assert.equal(h.calls[0].method, "getConversationWritingSkills");
  assert.deepEqual(h.calls[0].args, { sessionId: "sess-9" });
  assert.equal(sessionDefaults.scope, "session");
  assert.equal(sessionDefaults.sessionId, "sess-9");
  assert.deepEqual(sessionDefaults.skills.map((s) => [s.name, s.enabled]), [["alpha-skill", true], ["beta-skill", false]]);
});

test("read get reports missing skill honestly without exposing host paths", async () => {
  const h = createHarness();
  const missing = await callOk(h.readTool, { action: "get", scope: "global", name: "missing-skill" });
  assert.equal(missing.found, false);
  assert.equal(missing.skill, null);
  assert.equal(missing.content, "");
  assert.deepEqual(missing.references, []);
  assert.equal(missing.revision, null);
  assert.equal(missing.done, true);
  assert.equal(missing.nextOffset, null);
});

test("read paging clips large content across UTF-8 safe pages and reconstructs exactly", async () => {
  const h = createHarness();
  const big = Array.from({ length: 18000 }, (_, i) => (i % 3 === 0 ? "汉" : "a")).join("");
  h.store.set("huge-skill", fixtureSkill("huge-skill", { skill: { content: big } }));
  const first = await callOk(h.readTool, { action: "get", scope: "global", name: "huge-skill", maxChars: 4000 });
  assert.equal(first.found, true);
  assert.equal(first.contentFrom, 0);
  assert.equal(first.contentTotalChars, big.length);
  assert.equal(first.done, false);
  assert.equal(first.truncated, true);
  assert.equal(typeof first.nextOffset, "number");
  assert.ok(first.warnings.some((w) => /截断|分页|预算/.test(w)));
  let text = first.content;
  let offset = first.nextOffset;
  let guard = 0;
  while (offset !== null && guard < 40) {
    const page = await callOk(h.readTool, { action: "get", scope: "global", name: "huge-skill", maxChars: 4000, offset });
    assert.equal(page.contentFrom, offset);
    assert.equal(page.contentTotalChars, big.length);
    text += page.content;
    offset = page.nextOffset;
    guard += 1;
  }
  assert.equal(guard < 40, true);
  assert.equal(text, big);

  const defaultPage = await callOk(h.readTool, { action: "get", scope: "global", name: "huge-skill" });
  assert.equal(defaultPage.done, false);
  assert.ok(Buffer.byteLength(defaultPage.content, "utf8") > 0);
  assert.equal(defaultPage.nextOffset, defaultPage.contentTo);
  await callErr(h.readTool, { action: "get", scope: "global", name: "alpha-skill", offset: -1 }, "INVALID_ARGUMENT");
  await callErr(h.readTool, { action: "get", scope: "global", name: "alpha-skill", maxChars: 0 }, "INVALID_ARGUMENT");
});

test("read referencePath returns a paginated reference body", async () => {
  const h = createHarness();
  const ref = await callOk(h.readTool, {
    action: "get", scope: "global", name: "alpha-skill", referencePath: "references/notes.md",
  });
  assert.equal(ref.referencePath, "references/notes.md");
  assert.equal(ref.content, "alpha reference body");
  assert.equal(ref.done, true);
  assert.equal(ref.revisionTracked, false);
  await callErr(h.readTool, {
    action: "get", scope: "global", name: "alpha-skill", referencePath: "references/../escape.md",
  }, "INVALID_ARGUMENT");
});

test("read lists paginate by limit/offset and shrink oversized pages under budget, redacting secrets", async () => {
  const h = createHarness();
  for (let i = 0; i < 70; i += 1) {
    const name = `bulk-skill-${String(i).padStart(2, "0")}`;
    const description = `${name} ${"x".repeat(380)}`;
    h.store.set(name, fixtureSkill(name, { skill: { description } }));
  }
  h.store.get("beta-skill").skill.description = "uses api_key=leak-alpha-9988 for tests";
  const first = await callOk(h.readTool, { action: "list", scope: "global", limit: 100 });
  assert.equal(first.total, 72);
  assert.ok(first.skills.length > 0 && first.skills.length < 72, "oversized first page should shrink");
  assert.equal(first.truncated, true);
  assert.equal(typeof first.nextOffset, "number");
  assert.equal(first.nextOffset, first.offset + first.skills.length);
  assert.equal(first.skills.length, first.count);
  assert.ok(first.warnings.some((w) => /截断|分页|预算/.test(w)));
  assert.equal(JSON.stringify(first).includes("leak-alpha-9988"), false);
  const names = new Set(first.skills.map((s) => s.name));
  let offset = first.nextOffset;
  let pages = 1;
  while (offset !== null) {
    const page = await callOk(h.readTool, { action: "list", scope: "global", limit: 100, offset });
    for (const skill of page.skills) names.add(skill.name);
    offset = page.nextOffset;
    pages += 1;
    assert.ok(pages < 20);
  }
  assert.equal(names.size, 72);
  assert.ok(pages >= 2);

  const limited = await callOk(h.readTool, { action: "list", scope: "global", limit: 2 });
  assert.equal(limited.skills.length, 2);
  assert.equal(limited.nextOffset, 2);
  assert.equal(limited.truncated, true);
  const pageTwo = await callOk(h.readTool, { action: "list", scope: "global", limit: 2, offset: 2 });
  assert.equal(pageTwo.skills.length, 2);
  assert.equal(pageTwo.offset, 2);
  await callErr(h.readTool, { action: "list", scope: "global", limit: 0 }, "INVALID_ARGUMENT");
  await callErr(h.readTool, { action: "list", scope: "global", limit: 101 }, "INVALID_ARGUMENT");
  await callErr(h.readTool, { action: "list", scope: "global", offset: -3 }, "INVALID_ARGUMENT");
});

test("read host errors are wrapped as HostError with redaction, and METHOD_NOT_ALLOWED is preserved", async () => {
  const h = createHarness();
  h.failNextOn("listSkills", "backend failed with token=SECRET-LIST-TOKEN");
  const err = await callErr(h.readTool, { action: "list", scope: "global" }, "HOST_ERROR");
  assert.equal(err.message.includes("SECRET-LIST-TOKEN"), false);
  assert.match(err.message, /\[redacted\]/);

  h.ctx.host = { rpc: async () => { const e = new Error("missing method"); e.errorCode = "METHOD_NOT_ALLOWED"; throw e; } };
  const callsBefore = h.calls.length;
  await callErr(h.readTool, { action: "list", scope: "global" }, "METHOD_NOT_ALLOWED");
  assert.equal(h.calls.length, callsBefore);

  // Real host missing-handler shape: Error("未知方法: ...") without errorCode.
  h.ctx.host = { rpc: async (method) => { throw new Error("未知方法: " + method); } };
  const unknown = await callErr(h.readTool, { action: "list", scope: "global" }, "METHOD_NOT_ALLOWED");
  assert.match(unknown.message, /未知方法/);
  const unknownGet = await callErr(h.readTool, { action: "get", scope: "global", name: "alpha-skill" }, "METHOD_NOT_ALLOWED");
  assert.match(unknownGet.message, /未知方法/);
});

test("skill get content pagination does not split UTF-16 surrogate pairs", async () => {
  const h = createHarness();
  const raw = "a😀b🚀c";
  h.store.set("emoji-skill", fixtureSkill("emoji-skill", { skill: { content: raw } }));
  let offset = 0;
  let joined = "";
  for (let guard = 0; guard < 20; guard += 1) {
    const page = await callOk(h.readTool, { action: "get", scope: "global", name: "emoji-skill", offset, maxChars: 1 });
    assert.equal(page.content.isWellFormed(), true, "page must not contain lone surrogates");
    assert.ok(page.content.length > 0, "pagination must make progress");
    assert.equal(page.contentFrom, offset);
    joined += page.content;
    if (page.done) {
      assert.equal(page.nextOffset, null);
      break;
    }
    assert.ok(page.nextOffset !== null && page.nextOffset > offset);
    offset = page.nextOffset;
  }
  assert.equal(joined, raw);
});

test("global skill writes require confirm:true before any host call or snapshot", async () => {
  const h = createHarness();
  const rev = "sha256:" + "0".repeat(64);
  const attempts = [
    ["edit", { name: "alpha-skill", content: "---\nname: alpha-skill\ndescription: x\n---\n\nbody", expectedRevision: rev }],
    ["assign", { name: "alpha-skill", agents: ["card"], expectedRevision: rev }],
    ["delete", { name: "alpha-skill", expectedRevision: rev }],
    ["import", { text: "---\nname: new-skill\ndescription: x\n---\n\nbody", expectedRevision: null }],
    ["set-default", { name: "beta-skill", enabled: true, expectedRevision: rev }],
  ];
  for (const [action, extra] of attempts) {
    const err = await callErr(h.writeTool, { action, scope: "global", ...extra, confirm: false }, "METHOD_NOT_ALLOWED");
    assert.match(err.message, /pass confirm:true/);
    const err2 = await callErr(h.writeTool, { action, scope: "global", ...extra }, "METHOD_NOT_ALLOWED");
    assert.match(err2.message, /pass confirm:true/);
  }
  assert.equal(h.calls.length, 0);
  assert.equal(h.snapshotFiles().length, 0);
});

test("write inputs are validated before RPC and snapshot", async () => {
  const h = createHarness();
  const rev = "sha256:" + "0".repeat(64);
  await callErr(h.writeTool, { action: "edit", scope: "global", confirm: true, name: "alpha-skill", content: "x" }, "METHOD_NOT_ALLOWED");
  await callErr(h.writeTool, { action: "edit", scope: "global", confirm: true, expectedRevision: "stale", name: "alpha-skill", content: "x" }, "INVALID_ARGUMENT");
  await callErr(h.writeTool, { action: "edit", scope: "global", confirm: true, expectedRevision: 7, name: "alpha-skill", content: "x" }, "INVALID_ARGUMENT");
  await callErr(h.writeTool, { action: "edit", scope: "global", confirm: true, expectedRevision: rev, name: "Bad Name", content: "x" }, "INVALID_ARGUMENT");
  await callErr(h.writeTool, { action: "edit", scope: "global", confirm: true, expectedRevision: rev, name: "alpha-skill", content: "" }, "INVALID_ARGUMENT");
  await callErr(h.writeTool, { action: "edit", scope: "global", confirm: true, expectedRevision: rev, name: "alpha-skill", content: "x".repeat(100001) }, "INVALID_ARGUMENT");
  await callErr(h.writeTool, { action: "edit", scope: "global", confirm: true, expectedRevision: rev, name: "alpha-skill", content: "ok", references: [{ path: "references/../x.md", content: "x" }] }, "INVALID_ARGUMENT");
  await callErr(h.writeTool, { action: "assign", scope: "global", confirm: true, expectedRevision: rev, name: "alpha-skill", agents: ["image"] }, "INVALID_ARGUMENT");
  await callErr(h.writeTool, { action: "assign", scope: "global", confirm: true, expectedRevision: rev, name: "alpha-skill", agents: "card" }, "INVALID_ARGUMENT");
  await callErr(h.writeTool, { action: "delete", scope: "global", confirm: true, expectedRevision: rev }, "INVALID_ARGUMENT");
  await callErr(h.writeTool, { action: "set-default", scope: "global", confirm: true, expectedRevision: rev, name: "beta-skill", enabled: "yes" }, "INVALID_ARGUMENT");
  await callErr(h.writeTool, { action: "import", scope: "global", confirm: true, expectedRevision: null }, "INVALID_ARGUMENT");
  await callErr(h.writeTool, { action: "import", scope: "global", confirm: true, expectedRevision: null, text: "x", fileB64: "eA==" }, "INVALID_ARGUMENT");
  await callErr(h.writeTool, { action: "import", scope: "global", confirm: true, expectedRevision: null, fileB64: "not base64 !!" }, "INVALID_ARGUMENT");
  await callErr(h.writeTool, { action: "import", scope: "global", confirm: true, expectedRevision: null, text: "---\nname: new-skill\ndescription: x\n---\n\nbody", overwrite: "yes" }, "INVALID_ARGUMENT");
  await callErr(h.writeTool, { action: "nope", scope: "global", confirm: true, expectedRevision: rev }, "METHOD_NOT_ALLOWED");
  assert.equal(h.calls.length, 0);
  assert.equal(h.snapshotFiles().length, 0);
});

test("write secret fields are rejected before RPC without echoing values", async () => {
  const h = createHarness();
  const rev = "sha256:" + "0".repeat(64);
  const err = await callErr(h.writeTool, {
    action: "assign", scope: "global", confirm: true, expectedRevision: rev,
    name: "alpha-skill", agents: ["card"], apiKey: "TOP-SECRET-VALUE-42",
  }, "METHOD_NOT_ALLOWED");
  assert.equal(err.message.includes("TOP-SECRET-VALUE-42"), false);
  const nested = await callErr(h.writeTool, {
    action: "edit", scope: "global", confirm: true, expectedRevision: rev,
    name: "alpha-skill", content: "---\nname: alpha-skill\ndescription: x\n---\n\nbody",
    references: [{ path: "references/a.md", content: "notes", authorization: "Bearer NESTED-SECRET-99" }],
  }, "METHOD_NOT_ALLOWED");
  assert.equal(nested.message.includes("NESTED-SECRET-99"), false);
  assert.equal(h.calls.length, 0);
  assert.equal(h.snapshotFiles().length, 0);
});

test("write scope routing rejects unsupported scopes and conflicting parameters before RPC", async () => {
  const h = createHarness();
  const rev = "sha256:" + "0".repeat(64);
  const content = "---\nname: alpha-skill\ndescription: x\n---\n\nbody";
  await callErr(h.writeTool, { action: "edit", scope: "session", sessionId: "s1", confirm: true, expectedRevision: rev, name: "alpha-skill", content }, "METHOD_NOT_ALLOWED");
  await callErr(h.writeTool, { action: "edit", scope: "card", card: "cards/a.json", confirm: true, expectedRevision: rev, name: "alpha-skill", content }, "METHOD_NOT_ALLOWED");
  await callErr(h.writeTool, { action: "assign", scope: "session", sessionId: "s1", confirm: true, expectedRevision: rev, name: "alpha-skill", agents: ["card"] }, "METHOD_NOT_ALLOWED");
  await callErr(h.writeTool, { action: "import", scope: "card", card: "cards/a.json", confirm: true, expectedRevision: null, text: "x" }, "METHOD_NOT_ALLOWED");
  await callErr(h.writeTool, { action: "set-default", scope: "card", card: "cards/a.json", confirm: true, expectedRevision: rev, name: "beta-skill", enabled: true }, "METHOD_NOT_ALLOWED");
  await callErr(h.writeTool, { action: "set-default", scope: "session", confirm: true, expectedRevision: rev, name: "beta-skill", enabled: true }, "METHOD_NOT_ALLOWED");
  await callErr(h.writeTool, { action: "edit", scope: "global", sessionId: "s1", confirm: true, expectedRevision: rev, name: "alpha-skill", content }, "METHOD_NOT_ALLOWED");
  await callErr(h.writeTool, { action: "edit", scope: "global", card: "cards/a.json", confirm: true, expectedRevision: rev, name: "alpha-skill", content }, "METHOD_NOT_ALLOWED");
  await callErr(h.writeTool, { action: "edit", confirm: true, expectedRevision: rev, name: "alpha-skill", content }, "METHOD_NOT_ALLOWED");
  assert.equal(h.calls.length, 0);
  assert.equal(h.snapshotFiles().length, 0);
});

test("edit writes snapshot, verifies by re-reading, and stale revisions conflict with no side effects", async () => {
  const h = createHarness();
  const before = await callOk(h.readTool, { action: "get", scope: "global", name: "alpha-skill" });
  const oldContent = before.content;
  const newContent = "---\nname: alpha-skill\ndescription: Alpha updated\n---\n\nUpdated alpha body";
  h.resetCalls();
  const result = await callOk(h.writeTool, {
    action: "edit", scope: "global", confirm: true, expectedRevision: before.revision,
    name: "alpha-skill", content: newContent,
  });
  assert.equal(result.action, "edit");
  assert.equal(result.scope, "global");
  assert.equal(result.revisionBefore, before.revision);
  assert.match(result.revisionAfter, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(result.revisionAfter, result.revisionBefore);
  assert.equal(result.revisionTracked, false);
  assert.equal(result.changed, true);
  assert.equal(result.verified, true);
  assert.equal(result.undoSupported, false);
  assert.deepEqual(result.summaryBefore, { exists: true, name: "alpha-skill", source: "user", agents: ["foreground"], contentChars: oldContent.length, references: 1 });
  assert.deepEqual(result.summaryAfter, { exists: true, name: "alpha-skill", source: "user", agents: ["foreground"], contentChars: newContent.length, references: 1 });
  assert.equal(result.bytesBefore, oldContent.length);
  assert.equal(result.bytesAfter, Buffer.byteLength(newContent, "utf8"));
  assert.equal(typeof result.snapshot, "string");
  assert.ok(result.warnings.some((w) => /revisionTracked:false/.test(w)));
  assert.deepEqual(h.calls.map((c) => c.method), ["getSkill", "editSkill", "getSkill"]);
  assert.equal(h.calls[1].args.content, newContent);

  const files = h.snapshotEnvelopes();
  assert.equal(files.length, 1);
  assert.equal(files[0].env.domain, "skill");
  assert.equal(files[0].env.target, "skill:alpha-skill");
  assert.equal(files[0].env.scope, "global");
  assert.equal(files[0].env.revisionBefore, before.revision);
  assert.match(files[0].env.payload.skill.content, /alpha-skill body/);

  const after = await callOk(h.readTool, { action: "get", scope: "global", name: "alpha-skill" });
  assert.equal(after.content, newContent);
  assert.equal(after.revision, result.revisionAfter);

  h.resetCalls();
  const beforeSnapshots = h.snapshotFiles().length;
  const conflict = await callErr(h.writeTool, {
    action: "edit", scope: "global", confirm: true, expectedRevision: before.revision,
    name: "alpha-skill", content: newContent + "\nmore",
  }, "REVISION_CONFLICT");
  assert.equal(conflict.message.includes(before.revision), true);
  assert.equal(conflict.message.includes(result.revisionAfter), true);
  assert.deepEqual(h.calls.map((c) => c.method), ["getSkill"]);
  assert.equal(h.snapshotFiles().length, beforeSnapshots);
});

test("assign writes role assignments, verifies after re-read, and supports duplicate role input", async () => {
  const h = createHarness();
  const before = await callOk(h.readTool, { action: "get", scope: "global", name: "alpha-skill" });
  h.resetCalls();
  const result = await callOk(h.writeTool, {
    action: "assign", scope: "global", confirm: true, expectedRevision: before.revision,
    name: "alpha-skill", agents: ["foreground", "card", "foreground"],
  });
  assert.equal(result.verified, true);
  assert.equal(result.changed, true);
  assert.equal(result.revisionTracked, false);
  assert.equal(result.revisionBefore, before.revision);
  assert.equal(result.summaryBefore.agents.join(","), "foreground");
  assert.deepEqual(result.summaryAfter.agents, ["foreground", "card"]);
  assert.deepEqual(h.store.get("alpha-skill").skill.agents, ["foreground", "card"]);
  assert.deepEqual(h.calls.map((c) => c.method), ["getSkill", "assignSkill", "getSkill"]);
  assert.deepEqual(h.calls[1].args.agents, ["foreground", "card"]);
  const after = await callOk(h.readTool, { action: "get", scope: "global", name: "alpha-skill" });
  assert.equal(after.revision, result.revisionAfter);
  const snap = h.snapshotEnvelopes();
  assert.equal(snap.length, 1);
  assert.equal(snap[0].env.target, "skill:alpha-skill");
  assert.deepEqual(snap[0].env.payload.skill.agents, ["foreground"]);
});

test("set-default global writes default writing settings and verifies revision on re-read", async () => {
  const h = createHarness();
  const before = await callOk(h.readTool, { action: "defaults", scope: "global" });
  h.resetCalls();
  const result = await callOk(h.writeTool, {
    action: "set-default", scope: "global", confirm: true, expectedRevision: before.revision,
    name: "beta-skill", enabled: true,
  });
  assert.equal(result.verified, true);
  assert.equal(result.changed, true);
  assert.equal(result.revisionBefore, before.revision);
  assert.equal(result.scope, "global");
  assert.equal(result.sessionId, undefined);
  assert.deepEqual(h.calls.map((c) => c.method), ["getDefaultWritingSkills", "setDefaultWritingSkill", "getDefaultWritingSkills"]);
  assert.deepEqual(h.calls[1].args, { name: "beta-skill", enabled: true });
  const snap = h.snapshotEnvelopes();
  assert.equal(snap.length, 1);
  assert.equal(snap[0].env.target, "default-writing");
  assert.equal(snap[0].env.scope, "global");
  const after = await callOk(h.readTool, { action: "defaults", scope: "global" });
  assert.equal(after.skills.find((s) => s.name === "beta-skill").enabled, true);
  assert.equal(after.revision, result.revisionAfter);
});

test("set-default session writes conversation writing settings without confirm and scopes snapshot to session", async () => {
  const h = createHarness();
  const before = await callOk(h.readTool, { action: "defaults", scope: "session", sessionId: "sess-1" });
  h.resetCalls();
  const result = await callOk(h.writeTool, {
    action: "set-default", scope: "session", sessionId: "sess-1", expectedRevision: before.revision,
    name: "beta-skill", enabled: true,
  });
  assert.equal(result.scope, "session");
  assert.equal(result.sessionId, "sess-1");
  assert.equal(result.verified, true);
  assert.equal(result.changed, true);
  assert.deepEqual(h.calls.map((c) => c.method), ["getConversationWritingSkills", "setConversationWritingSkill", "getConversationWritingSkills"]);
  assert.deepEqual(h.calls[1].args, { sessionId: "sess-1", name: "beta-skill", enabled: true });
  const snap = h.snapshotEnvelopes();
  assert.equal(snap.length, 1);
  assert.equal(snap[0].env.target, "conversation-writing");
  assert.equal(snap[0].env.scope, "session:sess-1");
  const after = await callOk(h.readTool, { action: "defaults", scope: "session", sessionId: "sess-1" });
  assert.equal(after.skills.find((s) => s.name === "beta-skill").enabled, true);
  assert.equal(after.revision, result.revisionAfter);
});

test("failed host write removes its snapshot, leaves state untouched, and redacts error secrets", async () => {
  const h = createHarness();
  const before = await callOk(h.readTool, { action: "get", scope: "global", name: "alpha-skill" });
  h.resetCalls();
  h.failNextOn("assignSkill", "write exploded api_key=WRITE-SECRET-7788");
  const err = await callErr(h.writeTool, {
    action: "assign", scope: "global", confirm: true, expectedRevision: before.revision,
    name: "alpha-skill", agents: ["card"],
  }, "HOST_ERROR");
  assert.equal(err.message.includes("WRITE-SECRET-7788"), false);
  assert.match(err.message, /\[redacted\]/);
  assert.deepEqual(h.calls.map((c) => c.method), ["getSkill", "assignSkill"]);
  assert.equal(h.snapshotFiles().length, 0);
  assert.deepEqual(h.store.get("alpha-skill").skill.agents, ["foreground"]);
});

test("post-write verification failure keeps snapshot, reports verified:false and explicit warnings", async () => {
  const h = createHarness();
  const before = await callOk(h.readTool, { action: "get", scope: "global", name: "alpha-skill" });
  h.overrides.editSkill = async (args) => ({ skill: clone(h.store.get(args.name).skill) });
  const result = await callOk(h.writeTool, {
    action: "edit", scope: "global", confirm: true, expectedRevision: before.revision,
    name: "alpha-skill", content: "---\nname: alpha-skill\ndescription: New\n---\n\nNew body",
  });
  assert.equal(result.ok, true);
  assert.equal(result.verified, false);
  assert.equal(result.changed, false);
  assert.equal(result.warnings.some((w) => /不一致|校验失败|未验证/.test(w)), true);
  assert.equal(h.snapshotFiles().length, 1, "snapshot must be kept on verification failure");
  const current = await callOk(h.readTool, { action: "get", scope: "global", name: "alpha-skill" });
  assert.equal(current.content, before.content);
});

test("import creates a skill with expectedRevision:null, snapshots absence, and verifies by re-read", async () => {
  const h = createHarness();
  const empty = await callOk(h.readTool, { action: "get", scope: "global", name: "new-skill" });
  assert.equal(empty.found, false);
  assert.equal(empty.revision, null);
  const text = "---\nname: new-skill\ndescription: Imported skill\n---\n\nImported body";
  h.resetCalls();
  const result = await callOk(h.writeTool, {
    action: "import", scope: "global", confirm: true, expectedRevision: null, text,
  });
  assert.equal(result.verified, true);
  assert.equal(result.changed, true);
  assert.equal(result.revisionBefore, null);
  assert.match(result.revisionAfter, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(result.summaryBefore, { exists: false });
  assert.equal(result.summaryAfter.name, "new-skill");
  assert.equal(h.calls.some((c) => c.method === "importSkill"), true);
  assert.equal(h.calls.find((c) => c.method === "importSkill").args.text, text);
  const snap = h.snapshotEnvelopes();
  assert.equal(snap.length, 1);
  assert.equal(snap[0].env.target, "skill:new-skill");
  assert.equal(snap[0].env.revisionBefore, null);
  const after = await callOk(h.readTool, { action: "get", scope: "global", name: "new-skill" });
  assert.equal(after.found, true);
  assert.equal(after.content, text);
  assert.equal(after.revision, result.revisionAfter);

  const conflictBefore = await callOk(h.readTool, { action: "get", scope: "global", name: "new-skill" });
  h.resetCalls();
  const conflict = await callErr(h.writeTool, {
    action: "import", scope: "global", confirm: true, expectedRevision: conflictBefore.revision,
    text: "---\nname: new-skill\ndescription: Imported skill\n---\n\nDifferent body",
  }, "REVISION_CONFLICT");
  assert.match(conflict.message, /overwrite/i);
  assert.deepEqual(h.calls.map((c) => c.method), ["getSkill"]);
  assert.equal(h.snapshotFiles().length, 1);

  h.resetCalls();
  const overwriteText = "---\nname: new-skill\ndescription: Imported skill\n---\n\nOverwritten body";
  const overwrite = await callOk(h.writeTool, {
    action: "import", scope: "global", confirm: true, expectedRevision: conflictBefore.revision,
    text: overwriteText, overwrite: true,
  });
  assert.equal(overwrite.verified, true);
  assert.equal(overwrite.changed, true);
  assert.equal(overwrite.revisionBefore, conflictBefore.revision);
  assert.equal(h.calls.find((c) => c.method === "importSkill").args.overwrite, true);
  const snapshotsAfter = h.snapshotEnvelopes();
  assert.equal(snapshotsAfter.length, 2);
  assert.equal(snapshotsAfter.some((s) => /Imported body/.test(JSON.stringify(s.env.payload))), true);
  const finalRead = await callOk(h.readTool, { action: "get", scope: "global", name: "new-skill" });
  assert.equal(finalRead.content, overwriteText);
  assert.equal(finalRead.revision, overwrite.revisionAfter);
});

test("import of a zip payload without a name locks against library revision and verifies the host result name", async () => {
  const h = createHarness();
  const listBefore = await callOk(h.readTool, { action: "list", scope: "global" });
  const text = "---\nname: zip-skill\ndescription: Zip imported\n---\n\nZip body";
  const fileB64 = Buffer.from(text, "utf8").toString("base64");
  h.resetCalls();
  const result = await callOk(h.writeTool, {
    action: "import", scope: "global", confirm: true, expectedRevision: listBefore.revision, fileB64,
  });
  assert.equal(result.verified, true);
  assert.equal(result.changed, true);
  assert.equal(result.revisionBefore, listBefore.revision);
  assert.equal(result.target, "skill-library");
  assert.deepEqual(h.calls.map((c) => c.method), ["listSkills", "importSkill", "getSkill"]);
  const after = await callOk(h.readTool, { action: "get", scope: "global", name: "zip-skill" });
  assert.equal(after.found, true);
  assert.equal(after.revision, result.revisionAfter);
  const snap = h.snapshotEnvelopes();
  assert.equal(snap.length, 1);
  assert.equal(snap[0].env.target, "skill-library");
  assert.equal(snap[0].env.payload.skills.length, 2);
});

test("import removes snapshot and surfaces REVISION_CONFLICT when host reports a race conflict", async () => {
  const h = createHarness();
  const empty = await callOk(h.readTool, { action: "get", scope: "global", name: "race-skill" });
  assert.equal(empty.revision, null);
  h.overrides.importSkill = async () => ({ conflict: true, name: "race-skill" });
  await callErr(h.writeTool, {
    action: "import", scope: "global", confirm: true, expectedRevision: null,
    text: "---\nname: race-skill\ndescription: Race\n---\n\nRace body",
  }, "REVISION_CONFLICT");
  assert.equal(h.snapshotFiles().length, 0);
});

test("delete removes a skill with confirm, snapshots the old bundle, and verifies absence", async () => {
  const h = createHarness();
  const before = await callOk(h.readTool, { action: "get", scope: "global", name: "alpha-skill" });
  h.resetCalls();
  const result = await callOk(h.writeTool, {
    action: "delete", scope: "global", confirm: true, expectedRevision: before.revision, name: "alpha-skill",
  });
  assert.equal(result.verified, true);
  assert.equal(result.changed, true);
  assert.equal(result.revisionBefore, before.revision);
  assert.equal(result.revisionAfter, null);
  assert.deepEqual(result.summaryBefore, { exists: true, name: "alpha-skill", source: "user", agents: ["foreground"], contentChars: before.content.length, references: 1 });
  assert.deepEqual(result.summaryAfter, { exists: false });
  assert.deepEqual(h.calls.map((c) => c.method), ["getSkill", "deleteSkill", "getSkill"]);
  const snap = h.snapshotEnvelopes();
  assert.equal(snap.length, 1);
  assert.match(snap[0].env.payload.skill.content, /alpha-skill body/);
  const after = await callOk(h.readTool, { action: "get", scope: "global", name: "alpha-skill" });
  assert.equal(after.found, false);
  assert.equal(after.revision, null);
});

test("large edit write receipts stay within the 30720 byte response budget", async () => {
  const h = createHarness();
  const big = "x".repeat(95000);
  h.store.set("large-skill", fixtureSkill("large-skill", { skill: { content: big } }));
  const before = await callOk(h.readTool, { action: "get", scope: "global", name: "large-skill" });
  assert.equal(before.done, false);
  const newContent = "y".repeat(99000);
  const result = await callOk(h.writeTool, {
    action: "edit", scope: "global", confirm: true, expectedRevision: before.revision,
    name: "large-skill", content: newContent,
  });
  assert.equal(result.verified, true);
  assert.equal(result.changed, true);
  assert.equal(result.summaryBefore.contentChars, 95000);
  assert.equal(result.summaryAfter.contentChars, 99000);
  assert.ok(result._bytes <= RESP_BUDGET);
});
