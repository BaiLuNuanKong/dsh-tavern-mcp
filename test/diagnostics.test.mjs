import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, existsSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative, resolve, isAbsolute, basename } from "node:path";
import { HostError } from "../lib/host.js";
import { domain, tools as diagnosticsTools } from "../tools/diagnostics.js";
import { tools as observeTools } from "../tools/observe.js";
import { createFixture, cleanupTempDirs, listFilesRecursive } from "./helpers/fixture.mjs";

after(() => cleanupTempDirs());

const RESP_BUDGET = 30720;
const byteLen = (value) => Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function setup(rpc) {
  const fixture = createFixture();
  if (rpc) fixture.setRpc(rpc);
  const list = diagnosticsTools(fixture.ctx);
  const tool = list.find((t) => t.name === "tavern_diagnostics");
  assert.ok(tool, "tavern_diagnostics tool must be registered by tools(ctx)");
  return { fixture, tool };
}

async function callOk(tool, args) {
  const res = await tool.handler(args);
  assert.ok(res?.content?.[0]?.text, "toolResult envelope expected");
  assert.ok(!res.isError, "unexpected tool error: " + res.content[0].text);
  const text = res.content[0].text;
  assert.ok(byteLen(text) <= RESP_BUDGET, "response exceeds 30720 bytes: " + byteLen(text));
  return JSON.parse(text);
}

async function callErr(tool, args) {
  try {
    const res = await tool.handler(args);
    if (res?.isError) return JSON.parse(res.content[0].text);
    assert.fail("expected rejection, got " + JSON.stringify(res));
  } catch (e) {
    assert.ok(e instanceof HostError, "expected HostError, got " + e);
    assert.ok(e.errorCode, "HostError needs errorCode");
    return e;
  }
}

function inventoryFixture() {
  return {
    capturedAt: 1767225600000,
    rows: [
      {
        sessionId: "s1",
        parentSessionId: null,
        loaded: true,
        running: false,
        archived: false,
        eventCount: 3,
        diskBytes: 100,
        references: [],
        meta: { apiKey: "SECRET_API_KEY_VALUE", note: "failed token=INV_SECRET_VALUE" },
      },
      {
        sessionId: "s2",
        parentSessionId: "s1",
        loaded: false,
        running: true,
        archived: false,
        eventCount: null,
        diskBytes: 50,
        references: [{ chatId: "chat-2", title: "第二局", relation: "direct" }],
      },
      { sessionId: "s3", loaded: false, running: false, archived: true, eventCount: null, diskBytes: null, references: [] },
    ],
    memory: { rss: 1024, heapUsed: 512 },
    totals: { sessions: 3, loaded: 1, archived: 1, knownDiskBytes: 150, unknownDiskSize: 1 },
  };
}

describe("tavern_diagnostics registration and validation", () => {
  test("module exports diagnostics domain and lazy tool factory", () => {
    assert.equal(domain, "diagnostics");
    const list = diagnosticsTools({});
    assert.equal(list.length, 1);
    const tool = list[0];
    assert.equal(tool.name, "tavern_diagnostics");
    assert.ok(typeof tool.description === "string" && tool.description.includes("export-logs"));
    assert.ok(tool.description.includes("脱敏"));
    assert.deepEqual([...tool.inputSchema.required].sort(), ["action", "scope"]);
    assert.deepEqual(tool.inputSchema.properties.action.enum, [
      "inventory",
      "compatibility",
      "patch-status",
      "patch-client",
      "export-logs",
    ]);
    assert.deepEqual(tool.inputSchema.properties.scope.enum, ["global", "session"]);
  });

  test("unsupported action or scope is rejected before any host call", async () => {
    const { fixture, tool } = setup(async () => ({ ok: true }));
    for (const args of [
      {},
      { scope: "global" },
      { action: "exportTavernLogs", scope: "session", sessionId: "s1" },
      { action: "export-session-diagnostics", scope: "session", sessionId: "s1" },
      { action: "drop-everything", scope: "global" },
      { action: "inventory" },
      { action: "inventory", scope: "card", card: "cards/a.json" },
      { action: "inventory", scope: "all" },
      { action: "inventory", scope: "global", sessionId: "s1" },
      { action: "inventory", scope: "session" },
      { action: "inventory", scope: "session", sessionId: "   " },
    ]) {
      const err = await callErr(tool, args);
      assert.equal(err.errorCode, "METHOD_NOT_ALLOWED", "args=" + JSON.stringify(args));
    }
    assert.equal(fixture.hostCallCount(), 0);
  });

  test("invalid pagination inputs are rejected before any host call", async () => {
    const { fixture, tool } = setup(async () => ({}));
    for (const args of [
      { action: "inventory", scope: "global", offset: -1 },
      { action: "inventory", scope: "global", offset: 1.5 },
      { action: "inventory", scope: "global", offset: "0" },
      { action: "inventory", scope: "global", limit: 0 },
      { action: "inventory", scope: "global", limit: 101 },
      { action: "inventory", scope: "global", limit: "20" },
      { action: "patch-client", scope: "global", offset: -5 },
      { action: "patch-client", scope: "global", limit: 0 },
      { action: "patch-client", scope: "global", limit: 20000 },
    ]) {
      const err = await callErr(tool, args);
      assert.equal(err.errorCode, "INVALID_ARGUMENT", "args=" + JSON.stringify(args));
    }
    assert.equal(fixture.hostCallCount(), 0);
  });

  test("missing rpc bridge or missing host method yields METHOD_NOT_ALLOWED", async () => {
    const fixture = createFixture();
    const bare = diagnosticsTools({ host: {}, stateDir: fixture.stateDir })[0];
    const err1 = await callErr(bare, { action: "compatibility", scope: "global" });
    assert.equal(err1.errorCode, "METHOD_NOT_ALLOWED");

    const { tool } = setup(async (method) => {
      throw new HostError("unknown method: " + method, { errorCode: "METHOD_NOT_ALLOWED" });
    });
    const err2 = await callErr(tool, { action: "patch-status", scope: "global" });
    assert.equal(err2.errorCode, "METHOD_NOT_ALLOWED");

    const { tool: tool2, fixture: fixture2 } = setup(async (method) => {
      throw new Error("no such method: " + method);
    });
    const err3 = await callErr(tool2, { action: "compatibility", scope: "global" });
    assert.equal(err3.errorCode, "METHOD_NOT_ALLOWED");
    assert.equal(fixture2.calls.length, 1);
  });
});

describe("tavern_diagnostics read actions", () => {
  test("inventory global returns paged, redacted structure without secret leakage", async () => {
    const { fixture, tool } = setup(async (method, args) => {
      assert.equal(method, "getSessionInventory");
      assert.deepEqual(args, {});
      return inventoryFixture();
    });
    const out = await callOk(tool, { action: "inventory", scope: "global" });
    assert.equal(out.ok, true);
    assert.equal(out.action, "inventory");
    assert.equal(out.scope, "global");
    assert.equal(out.capturedAt, 1767225600000);
    assert.equal(out.total, 3);
    assert.equal(out.offset, 0);
    assert.equal(out.limit, 20);
    assert.equal(out.rows.length, 3);
    assert.equal(out.nextOffset, null);
    assert.equal(out.truncated, false);
    assert.deepEqual(out.totals, inventoryFixture().totals);
    assert.deepEqual(out.memory, { rss: 1024, heapUsed: 512 });
    assert.ok(Array.isArray(out.warnings));
    const serialized = JSON.stringify(out);
    assert.ok(!serialized.includes("SECRET_API_KEY_VALUE"), "api key leaked");
    assert.ok(!serialized.includes("INV_SECRET_VALUE"), "token leaked");
    assert.equal(out.rows[0].meta.apiKey, "[redacted]");
    assert.ok(out.rows[0].meta.note.includes("[redacted]"));
    assert.equal(fixture.calls.length, 1);
  });

  test("inventory paginates rows with honest nextOffset/truncated", async () => {
    const { tool } = setup(async (method) => {
      assert.equal(method, "getSessionInventory");
      return inventoryFixture();
    });
    const page1 = await callOk(tool, { action: "inventory", scope: "global", offset: 0, limit: 2 });
    assert.equal(page1.rows.length, 2);
    assert.equal(page1.total, 3);
    assert.equal(page1.nextOffset, 2);
    assert.equal(page1.truncated, true);
    const page2 = await callOk(tool, { action: "inventory", scope: "global", offset: 2, limit: 2 });
    assert.equal(page2.rows.length, 1);
    assert.equal(page2.rows[0].sessionId, "s3");
    assert.equal(page2.nextOffset, null);
    assert.equal(page2.truncated, false);
    const empty = await callOk(tool, { action: "inventory", scope: "global", offset: 10, limit: 2 });
    assert.equal(empty.rows.length, 0);
    assert.equal(empty.nextOffset, null);
    assert.equal(empty.truncated, false);
  });

  test("inventory session scope validates and filters to the requested session", async () => {
    const { fixture, tool } = setup(async (method, args) => {
      assert.equal(method, "getSessionInventory");
      assert.deepEqual(args, {});
      return inventoryFixture();
    });
    const out = await callOk(tool, { action: "inventory", scope: "session", sessionId: "s2" });
    assert.equal(out.scope, "session");
    assert.equal(out.sessionId, "s2");
    assert.equal(out.total, 1);
    assert.equal(out.rows.length, 1);
    assert.equal(out.rows[0].sessionId, "s2");
    assert.equal(out.totals.sessions, 1);
    assert.equal(out.totals.loaded, 0);
    assert.equal(out.totals.archived, 0);
    assert.equal(out.totals.knownDiskBytes, 50);
    assert.equal(fixture.calls.length, 1);
  });

  test("inventory shrinks oversized rows under the 30720 byte budget", async () => {
    const huge = inventoryFixture();
    huge.rows[0].meta.note = "A".repeat(60000);
    huge.rows[0].meta.apiKey = "SECRET_HUGE_KEY";
    const { tool } = setup(async () => huge);
    const out = await callOk(tool, { action: "inventory", scope: "global", limit: 1 });
    assert.equal(out.ok, true);
    assert.equal(out.truncated, true);
    assert.ok(out.warnings.length > 0);
    assert.ok(!JSON.stringify(out).includes("SECRET_HUGE_KEY"));
  });

  test("compatibility returns host compatibility and rejects session scope", async () => {
    const { fixture, tool } = setup(async (method, args) => {
      assert.equal(method, "getHostCompatibility");
      assert.deepEqual(args, {});
      return {
        compatibility: {
          packageName: "@deepseek-ai/dsh-session",
          version: "1.2.3",
          status: "ok",
          allowedRange: "1.0.0 ≤ 版本 < 2.0.0",
          message: "ok",
          token: "COMPAT_SECRET_TOKEN",
        },
      };
    });
    const out = await callOk(tool, { action: "compatibility", scope: "global" });
    assert.equal(out.ok, true);
    assert.equal(out.action, "compatibility");
    assert.equal(out.scope, "global");
    assert.equal(out.compatibility.version, "1.2.3");
    assert.equal(out.compatibility.status, "ok");
    assert.equal(out.compatibility.token, "[redacted]");
    assert.equal(out.truncated, false);
    assert.equal(fixture.calls.length, 1);

    const err = await callErr(tool, { action: "compatibility", scope: "session", sessionId: "s1" });
    assert.equal(err.errorCode, "METHOD_NOT_ALLOWED");
    assert.equal(fixture.calls.length, 1);
  });

  test("compatibility response is shrunk when oversized", async () => {
    const { tool } = setup(async () => ({
      compatibility: { status: "ok", version: "1.0.0", blob: "B".repeat(50000), list: new Array(300).fill("item") },
    }));
    const out = await callOk(tool, { action: "compatibility", scope: "global" });
    assert.equal(out.ok, true);
    assert.equal(out.truncated, true);
    assert.ok(out.warnings.length > 0);
  });

  test("patch-status returns host patch view without touching snapshots", async () => {
    const patch = { status: "installed", installed: true, reason: null, protocol: 3, secretNote: "cookie: PATCH_COOKIE" };
    const { fixture, tool } = setup(async (method, args) => {
      assert.equal(method, "getSessionPatchStatus");
      assert.deepEqual(args, {});
      return { patch };
    });
    const out = await callOk(tool, { action: "patch-status", scope: "global" });
    assert.equal(out.ok, true);
    assert.equal(out.action, "patch-status");
    assert.equal(out.scope, "global");
    assert.equal(out.patch.status, "installed");
    assert.equal(out.patch.installed, true);
    assert.equal(out.patch.protocol, 3);
    const serialized = JSON.stringify(out);
    assert.ok(!serialized.includes("PATCH_COOKIE"));
    assert.equal(fixture.calls.length, 1);
    assert.equal(fixture.resourceSnapshotFiles().length, 0);
  });

  test("patch-client pages and redacts source, and reports skipped state", async () => {
    const source = "function patch(){ return 'token=PATCH_SECRET_VALUE'; }\n" + "x".repeat(50000);
    const { fixture, tool } = setup(async (method, args) => {
      assert.equal(method, "getSessionPatchClient");
      assert.deepEqual(args, {});
      return { source };
    });
    const page1 = await callOk(tool, { action: "patch-client", scope: "global", offset: 0, limit: 100 });
    assert.equal(page1.ok, true);
    assert.equal(page1.action, "patch-client");
    assert.equal(page1.scope, "global");
    assert.equal(page1.source.length, 100);
    assert.equal(page1.offset, 0);
    assert.equal(page1.limit, 100);
    assert.ok(page1.totalChars > 49000);
    assert.equal(page1.nextOffset, 100);
    assert.equal(page1.truncated, true);
    assert.ok(!JSON.stringify(page1).includes("PATCH_SECRET_VALUE"));

    const page2 = await callOk(tool, { action: "patch-client", scope: "global", offset: page1.nextOffset, limit: 100 });
    assert.equal(page2.offset, 100);
    assert.equal(page2.source.length, 100);
    assert.equal(page2.nextOffset, 200);
    assert.equal(fixture.calls.length, 2);

    const full = await callOk(tool, { action: "patch-client", scope: "global", limit: 12000 });
    assert.ok(byteLen(JSON.stringify(full)) <= RESP_BUDGET);
    assert.ok(full.source.length <= 12000);

    const skippedFixture = setup(async () => ({ source: "", skipped: true, reason: "宿主版本不支持补丁" }));
    const skipped = await callOk(skippedFixture.tool, { action: "patch-client", scope: "global" });
    assert.equal(skipped.source, "");
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.reason, "宿主版本不支持补丁");
    assert.equal(skipped.truncated, false);
    assert.equal(skipped.nextOffset, null);
  });
});

describe("tavern_diagnostics export-logs", () => {
  function exportFixture(payload) {
    let received = null;
    const ctx = setup(async (method, args) => {
      assert.equal(method, "exportTavernLogs");
      assert.ok(!Object.hasOwn(args, "delivery"), "must not request url delivery");
      received = { method, args };
      return payload;
    });
    return { ...ctx, receivedArgs: () => received };
  }

  test("export-logs requires scope=session and sessionId before any host call", async () => {
    const { fixture, tool } = setup(async () => ({ filename: "x.json", base64: "" }));
    for (const args of [
      { action: "export-logs", scope: "global" },
      { action: "export-logs", scope: "global", sessionId: "s1" },
      { action: "export-logs", scope: "session" },
      { action: "export-logs", scope: "session", sessionId: "" },
    ]) {
      const err = await callErr(tool, args);
      assert.equal(err.errorCode, "METHOD_NOT_ALLOWED", "args=" + JSON.stringify(args));
    }
    assert.equal(fixture.hostCallCount(), 0);
  });

  test("export-logs writes a redacted JSON log into stateDir/exports/diagnostics and returns metadata", async () => {
    const secretLog = {
      token: "SECRET_TOKEN_123",
      nested: {
        cookie: "COOKIE_ABC",
        authorization: "Bearer BEARER_ABC",
        url: "http://127.0.0.1/api?token=URL_LEAK&x=1",
      },
      message: "request failed api_key=RAW_KEY_999",
      lines: [
        "Cookie: sid=SID_XYZ; other=ONE",
        "Authorization: Bearer LINE_BEARER",
        "token=PLAIN_TOKEN_VALUE",
        "safe diagnostic line",
      ],
      password: "PASS_ABC",
    };
    const raw = Buffer.from(JSON.stringify(secretLog), "utf8");
    const { fixture, tool, receivedArgs } = exportFixture({
      filename: "酒馆日志-abcd1234.json",
      base64: raw.toString("base64"),
    });
    const out = await callOk(tool, { action: "export-logs", scope: "session", sessionId: "s1" });
    assert.equal(out.ok, true);
    assert.equal(out.action, "export-logs");
    assert.equal(out.scope, "session");
    assert.equal(out.sessionId, "s1");
    assert.equal(out.redacted, true);
    assert.equal(out.truncated, false);
    assert.deepEqual(receivedArgs(), { method: "exportTavernLogs", args: { sessionId: "s1" } });

    const exportsDir = join(fixture.stateDir, "exports", "diagnostics");
    const rel = relative(resolve(exportsDir), resolve(out.path));
    assert.ok(rel && !rel.startsWith("..") && !isAbsolute(rel), "export path escaped stateDir exports: " + out.path);
    assert.ok(existsSync(out.path));
    assert.equal(out.filename, basename(out.path));
    assert.ok(out.filename.endsWith(".json"));
    const saved = readFileSync(out.path);
    assert.equal(out.bytes, saved.length);
    assert.equal(out.bytes, statSync(out.path).size);
    assert.equal(out.sha256, sha256(saved));

    const text = saved.toString("utf8");
    for (const needle of [
      "SECRET_TOKEN_123",
      "COOKIE_ABC",
      "BEARER_ABC",
      "URL_LEAK",
      "RAW_KEY_999",
      "SID_XYZ",
      "LINE_BEARER",
      "PLAIN_TOKEN_VALUE",
      "PASS_ABC",
    ]) {
      assert.ok(!text.includes(needle), "secret leaked into export file: " + needle);
      assert.ok(!JSON.stringify(out).includes(needle), "secret leaked into response: " + needle);
    }
    const parsed = JSON.parse(text);
    assert.equal(parsed.token, "[redacted]");
    assert.equal(parsed.nested.cookie, "[redacted]");
    assert.equal(parsed.nested.authorization, "[redacted]");
    assert.equal(parsed.password, "[redacted]");
    assert.ok(parsed.nested.url.includes("x=1"));
    assert.ok(parsed.nested.url.includes("token=[redacted]"));
    assert.ok(parsed.lines.at(-1).includes("safe diagnostic line"));
    assert.equal(fixture.resourceSnapshotFiles().length, 0, "export-logs must not create resource snapshots");
  });

  test("export-logs redacts non-JSON log text line by line", async () => {
    const rawLog = [
      "[info] start",
      "Authorization: Bearer TOPSECRET_BEARER",
      "Cookie: sid=COOKIE_SECRET; a=b",
      "GET /x?token=URL_SECRET&ok=1",
      "api_key=API_SECRET_1",
      "x-api-key: HEADER_SECRET_2",
      "password: PASS_SECRET_3",
      "safe line stays",
    ].join("\n");
    const { tool } = exportFixture({
      filename: "tavern.log",
      base64: Buffer.from(rawLog, "utf8").toString("base64"),
    });
    const out = await callOk(tool, { action: "export-logs", scope: "session", sessionId: "s1" });
    assert.ok(out.path.endsWith(".log"));
    const text = readFileSync(out.path, "utf8");
    for (const needle of [
      "TOPSECRET_BEARER",
      "COOKIE_SECRET",
      "COOKIE_SECRET; a=b",
      "URL_SECRET",
      "API_SECRET_1",
      "HEADER_SECRET_2",
      "PASS_SECRET_3",
    ]) {
      assert.ok(!text.includes(needle), "secret leaked into text log: " + needle);
      assert.ok(!JSON.stringify(out).includes(needle));
    }
    assert.ok(text.includes("safe line stays"));
    assert.ok(text.includes("ok=1"));
    assert.equal(out.redacted, true);
  });

  test("export-logs writes large logs to stateDir with metadata but no body in response", async () => {
    const entries = [];
    for (let i = 0; i < 3000; i++) entries.push({ i, note: "N".repeat(120), token: "BIG_TOKEN_" + i });
    const raw = Buffer.from(JSON.stringify({ entries }), "utf8");
    assert.ok(raw.length > 200000);
    const { fixture, tool } = exportFixture({ filename: "big-logs.json", base64: raw.toString("base64") });
    const out = await callOk(tool, { action: "export-logs", scope: "session", sessionId: "s-big" });
    assert.ok(out.bytes > 100000, "expected sanitized large file, bytes=" + out.bytes);
    assert.equal(out.bytes, statSync(out.path).size);
    assert.equal(out.sha256, sha256(readFileSync(out.path)));
    const text = readFileSync(out.path, "utf8");
    assert.ok(!text.includes("BIG_TOKEN_0"));
    const parsedBig = JSON.parse(text);
    assert.equal(parsedBig.entries.length, 3000);
    assert.equal(parsedBig.entries[0].token, "[redacted]");
    assert.equal(parsedBig.entries[2999].token, "[redacted]");
    assert.ok(!JSON.stringify(out).includes("N".repeat(500)));
    assert.ok(relative(resolve(fixture.stateDir), resolve(out.path)).startsWith("exports"));
    const exportsDir = join(fixture.stateDir, "exports", "diagnostics");
    assert.ok(existsSync(out.path));
    assert.ok(readFileSync(out.path).length === out.bytes);
    assert.ok(listFilesRecursive(exportsDir).length >= 1);
  });

  test("export-logs sanitizes hostile filenames and keeps files inside exports/diagnostics", async () => {
    const { fixture, tool } = exportFixture({
      filename: "..\\..\\outside\\evil token=NAME_SECRET.json",
      base64: Buffer.from(JSON.stringify({ ok: true }), "utf8").toString("base64"),
    });
    const out = await callOk(tool, { action: "export-logs", scope: "session", sessionId: "s1" });
    const exportsDir = resolve(fixture.stateDir, "exports", "diagnostics");
    const rel = relative(exportsDir, resolve(out.path));
    assert.ok(rel && !rel.startsWith("..") && !isAbsolute(rel), "path escaped: " + out.path);
    assert.ok(!out.path.includes(".."));
    assert.ok(!out.filename.includes(".."));
    assert.ok(!out.filename.includes("/") && !out.filename.includes("\\"));
    assert.ok(!JSON.stringify(out).includes("NAME_SECRET"));
    const files = listFilesRecursive(fixture.stateDir);
    assert.ok(files.length >= 1);
    for (const f of files) assert.ok(f.startsWith("exports/diagnostics/"), "unexpected file outside exports: " + f);
    assert.ok(!existsSync(join(fixture.stateDir, "outside")) && !existsSync(join(fixture.root, "outside")));
  });

  test("export-logs host errors are redacted and never echo secrets", async () => {
    const { tool } = setup(async () => {
      throw new Error("exportTavernLogs failed: token=ERR_TOKEN_SECRET Cookie: ERR_COOKIE=abc");
    });
    const err = await callErr(tool, { action: "export-logs", scope: "session", sessionId: "s1" });
    assert.equal(err.errorCode, "HOST_ERROR");
    assert.ok(!String(err.message).includes("ERR_TOKEN_SECRET"));
    assert.ok(!String(err.message).includes("ERR_COOKIE"));
  });

  test("export-logs rejects host payload without readable content and writes nothing", async () => {
    const { fixture, tool } = exportFixture({ filename: "empty.json" });
    const err = await callErr(tool, { action: "export-logs", scope: "session", sessionId: "s1" });
    assert.equal(err.errorCode, "HOST_ERROR");
    assert.ok(!existsSync(join(fixture.stateDir, "exports", "diagnostics")));
  });
});

describe("tavern_diagnostics compatibility with existing tools", () => {
  test("existing tavern_session_diagnostics behavior is unchanged", async () => {
    const fixture = createFixture();
    fixture.setRpc(async (method, args) => {
      assert.equal(method, "exportSessionDiagnostics");
      assert.deepEqual(args, { sessionId: "s1" });
      return { filename: "diag.json", text: "0123456789" };
    });
    const obs = observeTools(fixture.ctx).find((t) => t.name === "tavern_session_diagnostics");
    assert.ok(obs);
    const res = await obs.handler({ sessionId: "s1", offset: 2, limit: 4 });
    assert.ok(!res.isError);
    const out = JSON.parse(res.content[0].text);
    assert.equal(out.filename, "diag.json");
    assert.equal(out.text, "2345");
    assert.equal(out.from, 2);
    assert.equal(out.to, 6);
    assert.equal(out.totalChars, 10);
    assert.equal(out.done, false);
  });
});


describe("diagnostics regression hardening", () => {
  function hasLoneSurrogate(text) {
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(i + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
        i += 1;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        return true;
      }
    }
    return false;
  }

  test("export-logs redacts cookie/header secrets in JSONL and quoted/embedded JSON", async () => {
    const { fixture, tool } = setup(async (method, args) => {
      assert.equal(method, "exportTavernLogs");
      assert.deepEqual(args, { sessionId: "sess-1" });
      return {
        filename: "logs.jsonl",
        text: [
          JSON.stringify({ cookie: "sid=COOKIE_SECRET_1; theme=dark", keep: "visible-context" }),
          JSON.stringify({ "set-cookie": "a=1; auth=LEAKME_2", authorization: "Basic AUTH_LEAK_3", nested: { apiKey: "sk-LEAK_4" } }),
        ].join("\n") + "\n",
      };
    });
    const out = await callOk(tool, { action: "export-logs", scope: "session", sessionId: "sess-1" });
    const written = readFileSync(out.path, "utf8");
    const responseText = JSON.stringify(out);
    for (const text of [written, responseText]) {
      for (const secret of ["COOKIE_SECRET_1", "theme=dark", "LEAKME_2", "AUTH_LEAK_3", "sk-LEAK_4"]) {
        assert.ok(!text.includes(secret), "secret leaked: " + secret);
      }
    }
    const rows = written.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(rows[0].cookie, "[redacted]");
    assert.equal(rows[0].keep, "visible-context");
    assert.equal(rows[1]["set-cookie"], "[redacted]");
    assert.equal(rows[1].authorization, "[redacted]");
    assert.equal(rows[1].nested.apiKey, "[redacted]");
    assert.equal(out.redacted, true);
    assert.equal(out.verified, true);

    fixture.setRpc(async () => ({
      filename: "mixed.txt",
      text: 'prefix {"cookie":"sid=COOKIE_SECRET_5; theme=light","safe":"ok"} suffix\nAuthorization: Basic AUTH_LEAK_6',
    }));
    const mixed = await callOk(tool, { action: "export-logs", scope: "session", sessionId: "sess-1" });
    const mixedWritten = readFileSync(mixed.path, "utf8");
    for (const secret of ["COOKIE_SECRET_5", "theme=light", "AUTH_LEAK_6"]) {
      assert.ok(!mixedWritten.includes(secret), "embedded secret leaked: " + secret);
    }
    assert.ok(mixedWritten.includes("prefix"));
    assert.ok(mixedWritten.includes("suffix"));
  });

  test("patch-client redacts quoted JSON cookie/authorization while preserving valid JSON", async () => {
    const { tool } = setup(async (method) => {
      assert.equal(method, "getSessionPatchClient");
      return { source: '{"cookie":"sid=COOKIE_PATCH; theme=dark","authorization":"Bearer PATCH_BEARER","safe":"ok"}' };
    });
    const out = await callOk(tool, { action: "patch-client", scope: "global" });
    assert.ok(!out.source.includes("COOKIE_PATCH"));
    assert.ok(!out.source.includes("theme=dark"));
    assert.ok(!out.source.includes("PATCH_BEARER"));
    const parsed = JSON.parse(out.source);
    assert.equal(parsed.cookie, "[redacted]");
    assert.equal(parsed.authorization, "[redacted]");
    assert.equal(parsed.safe, "ok");
  });

  test("patch-client clipping and reason truncation never split UTF-16 surrogate pairs", async () => {
    const source = "😀".repeat(20);
    const { tool } = setup(async (method) => {
      assert.equal(method, "getSessionPatchClient");
      return { source, reason: "𝐀".repeat(700) };
    });
    const page = await callOk(tool, { action: "patch-client", scope: "global", offset: 0, limit: 1 });
    assert.equal(page.source, "😀");
    assert.equal(page.nextOffset, 2);
    assert.equal(page.reason.length, 1000);
    assert.equal(hasLoneSurrogate(page.source), false);
    assert.equal(hasLoneSurrogate(page.reason), false);

    const mid = await callOk(tool, { action: "patch-client", scope: "global", offset: 1, limit: 2 });
    assert.equal(mid.source, "😀");
    assert.equal(mid.offset, 2, "offset must advance past a split surrogate");
    assert.equal(hasLoneSurrogate(mid.source), false);
    assert.ok(mid.nextOffset > 1);
  });

  test("export filename truncation keeps surrogate pairs intact", async () => {
    const { tool } = setup(async () => ({
      filename: "𝐀".repeat(40) + ".txt",
      text: "plain-log-content",
    }));
    const out = await callOk(tool, { action: "export-logs", scope: "session", sessionId: "sess-1" });
    assert.equal(hasLoneSurrogate(out.filename), false);
    assert.equal(existsSync(out.path), true);
    assert.equal(readFileSync(out.path, "utf8"), "plain-log-content");
  });

  test("export-logs rejects a symlink/junction export directory escape", async () => {
    const fixture = createFixture();
    const tool = diagnosticsTools(fixture.ctx).find((t) => t.name === "tavern_diagnostics");
    const outside = join(fixture.stateDir, "outside-diagnostics");
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(fixture.stateDir, "exports"), { recursive: true });
    symlinkSync(outside, join(fixture.stateDir, "exports", "diagnostics"), "junction");
    fixture.setRpc(async () => ({ filename: "safe.log", text: "log-line" }));
    const err = await callErr(tool, { action: "export-logs", scope: "session", sessionId: "sess-1" });
    assert.equal(err.errorCode, "INVALID_ARGUMENT");
    assert.deepEqual(listFilesRecursive(outside), []);
  });
});
