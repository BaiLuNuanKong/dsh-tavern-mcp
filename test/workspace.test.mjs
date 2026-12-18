import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tools as workspaceTools, domain } from "../tools/workspace.js";
import { createFixture, cleanupTempDirs } from "./helpers/fixture.mjs";

after(() => cleanupTempDirs());

const RESP_BUDGET = 30720;
const byName = (tools, name) => tools.find((t) => t.name === name);
const byteLen = (v) => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v), "utf8");
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

async function callOk(tool, args) {
  const res = await tool.handler(args);
  assert.ok(res?.content?.[0]?.text, "toolResult envelope");
  assert.ok(!res.isError, "unexpected tool error: " + res.content[0].text);
  assert.ok(byteLen(res.content[0].text) <= RESP_BUDGET, "response exceeds 30720 bytes: " + byteLen(res.content[0].text));
  return JSON.parse(res.content[0].text);
}

async function callErr(tool, args) {
  try {
    const res = await tool.handler(args);
    if (res?.isError) return JSON.parse(res.content[0].text);
    assert.fail("expected error, got " + JSON.stringify(res));
  } catch (e) {
    return { message: String(e?.message ?? e), errorCode: e?.errorCode ?? "ERROR" };
  }
}

describe("tavern_workspace_read", () => {
  test("module exports domain and docs-generation tools({}) is safe; read registered, write omitted without capability", () => {
    assert.equal(domain, "workspace");
    const docs = workspaceTools({});
    assert.ok(byName(docs, "tavern_workspace_read"));
    assert.equal(byName(docs, "tavern_workspace_write"), undefined);
    const fx = createFixture();
    assert.ok(byName(workspaceTools(fx.ctx), "tavern_workspace_read"));
    assert.equal(byName(workspaceTools(fx.ctx), "tavern_workspace_write"), undefined);
    fx.host.capabilities = new Set(["workspace.write"]);
    assert.ok(byName(workspaceTools(fx.ctx), "tavern_workspace_write"));
  });

  test("list/stat/read basic and explicit scope validation with zero host calls", async () => {
    const fx = createFixture({ cards: { "notes/hello.txt": "hello world\n" } });
    writeFileSync(join(fx.resourcesDir, "root.txt"), "root content", "utf8");
    const tool = byName(workspaceTools(fx.ctx), "tavern_workspace_read");
    const listed = await callOk(tool, { action: "list", scope: "global", path: "notes" });
    assert.equal(listed.ok, true);
    assert.equal(listed.scope, "global");
    assert.equal(listed.revisionTracked, false);
    assert.ok(listed.entries.some((e) => e.name === "hello.txt"));
    assert.ok(listed.revision);
    const stat = await callOk(tool, { action: "stat", scope: "global", path: "notes/hello.txt" });
    assert.equal(stat.size, 12);
    assert.equal(stat.type, "file");
    assert.equal(stat.sha256, sha256("hello world\n"));
    const read = await callOk(tool, { action: "read", scope: "global", path: "notes/hello.txt" });
    assert.equal(read.text, "hello world\n");
    assert.equal(read.nextOffset, null);
    assert.equal(read.truncated, false);

    for (const bad of [
      { action: "list" },
      { action: "list", scope: "session", sessionId: "s1" },
      { action: "list", scope: "global", sessionId: "s1" },
      { action: "list", scope: "global", card: "cards/demo.json" },
      { action: "nope", scope: "global" },
    ]) {
      const err = await callErr(tool, bad);
      assert.equal(err.errorCode, "METHOD_NOT_ALLOWED");
    }
    assert.equal(fx.hostCallCount(), 0);
  });

  test("rejects traversal, absolute paths, symlink escapes and binary default with zero host calls", async (t) => {
    const fx = createFixture();
    writeFileSync(join(fx.root, "outside-secret.txt"), "TOPSECRET", "utf8");
    writeFileSync(join(fx.resourcesDir, "bin.dat"), Buffer.from([0, 1, 2, 3, 255, 0, 7]));
    const tool = byName(workspaceTools(fx.ctx), "tavern_workspace_read");
    for (const path of ["../outside-secret.txt", "/outside-secret.txt", "notes/../../outside-secret.txt", "a\\b", "C:/x", "notes//hello.txt"]) {
      const err = await callErr(tool, { action: "read", scope: "global", path });
      assert.equal(err.errorCode, "INVALID_ARGUMENT", path);
      assert.ok(!err.message.includes("TOPSECRET"));
    }
    const binErr = await callErr(tool, { action: "read", scope: "global", path: "bin.dat" });
    assert.equal(binErr.errorCode, "INVALID_ARGUMENT");
    assert.match(binErr.message, /binary|base64/i);
    const b64 = await callOk(tool, { action: "read", scope: "global", path: "bin.dat", encoding: "base64" });
    assert.equal(b64.encoding, "base64");
    assert.deepEqual(Buffer.from(b64.data, "base64"), Buffer.from([0, 1, 2, 3, 255, 0, 7]));

    let linked = false;
    try {
      symlinkSync(join(fx.root, "outside-secret.txt"), join(fx.resourcesDir, "link.txt"));
      linked = true;
    } catch { /* symlink creation may require privileges on Windows */ }
    if (linked) {
      const err = await callErr(tool, { action: "read", scope: "global", path: "link.txt" });
      assert.equal(err.errorCode, "INVALID_ARGUMENT");
      assert.ok(!err.message.includes("TOPSECRET"));
      const listed = await callOk(tool, { action: "list", scope: "global" });
      assert.ok(!listed.entries.some((e) => e.name === "link.txt"));
    } else {
      t.diagnostic("symlink creation unavailable; escape case skipped");
    }
    assert.equal(fx.hostCallCount(), 0);
  });

  test("large text and base64 reads paginate under budget and big directories paginate", async () => {
    const fx = createFixture();
    const text = "行".repeat(30000) + "END-标记";
    writeFileSync(join(fx.resourcesDir, "big.txt"), text, "utf8");
    writeFileSync(join(fx.resourcesDir, "big.bin"), Buffer.alloc(60000, 7));
    const dir = join(fx.resourcesDir, "many");
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 70; i++) writeFileSync(join(dir, "f" + String(i).padStart(3, "0") + ".txt"), "x");
    const tool = byName(workspaceTools(fx.ctx), "tavern_workspace_read");

    let offset = 0;
    let collected = "";
    let pages = 0;
    while (offset !== null) {
      const page = await callOk(tool, { action: "read", scope: "global", path: "big.txt", offset, limit: 20000 });
      assert.ok(byteLen(JSON.stringify(page)) <= RESP_BUDGET);
      collected += page.text;
      offset = page.nextOffset;
      pages++;
      assert.ok(pages < 30);
    }
    assert.equal(collected, text);
    assert.ok(pages > 1);

    const b1 = await callOk(tool, { action: "read", scope: "global", path: "big.bin", encoding: "base64", offset: 0, limit: 24000 });
    assert.equal(b1.truncated, true);
    assert.ok(Buffer.from(b1.data, "base64").length <= 16384);
    let bo = b1.nextOffset;
    let total = Buffer.from(b1.data, "base64").length;
    let bpages = 1;
    while (bo !== null) {
      const b = await callOk(tool, { action: "read", scope: "global", path: "big.bin", encoding: "base64", offset: bo, limit: 24000 });
      total += Buffer.from(b.data, "base64").length;
      bo = b.nextOffset;
      bpages++;
      assert.ok(bpages < 10);
    }
    assert.equal(total, 60000);

    const p1 = await callOk(tool, { action: "list", scope: "global", path: "many", offset: 0, limit: 10 });
    assert.equal(p1.total, 70);
    assert.equal(p1.entries.length, 10);
    assert.equal(p1.nextOffset, 10);
    assert.equal(p1.truncated, true);
    const p2 = await callOk(tool, { action: "list", scope: "global", path: "many", offset: 60, limit: 20 });
    assert.equal(p2.entries.length, 10);
    assert.equal(p2.nextOffset, null);
    const pBudget = await callOk(tool, { action: "list", scope: "global", path: "many", offset: 0, limit: 100 });
    assert.ok(pBudget.entries.length <= 70);
    assert.ok(byteLen(JSON.stringify(pBudget)) <= RESP_BUDGET);
    // oversized limit rejected before anything else
    const badLimit = await callErr(tool, { action: "list", scope: "global", path: "many", limit: 500 });
    assert.ok(["INVALID_ARGUMENT", "METHOD_NOT_ALLOWED"].includes(badLimit.errorCode));
  });
});

describe("tavern_workspace_write (capability gated)", () => {
  function writeFixture() {
    const fx = createFixture({ cards: { "notes/old.txt": "old content" } });
    fx.host.capabilities = new Set(["workspace.write"]);
    const calls = fx.calls;
    fx.setRpc(async (method, args) => {
      const root = fx.resourcesDir;
      if (method === "writeWorkspaceText") {
        const file = join(root, ...args.path.split("/"));
        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, args.text, "utf8");
        return { ok: true, bytes: Buffer.byteLength(args.text, "utf8") };
      }
      if (method === "createWorkspaceDirectory") {
        mkdirSync(join(root, ...args.path.split("/")), { recursive: true });
        return { ok: true };
      }
      if (method === "deleteWorkspacePath") {
        rmSync(join(root, ...args.path.split("/")), { recursive: true, force: true });
        return { ok: true };
      }
      throw new Error("unexpected host rpc: " + method);
    });
    return fx;
  }

  test("invalid input rejected before RPC or snapshot", async () => {
    const fx = writeFixture();
    const tool = byName(workspaceTools(fx.ctx), "tavern_workspace_write");
    const baseArgs = { action: "write-text", scope: "global", path: "notes/new.txt", text: "hi", expectedRevision: null, confirm: true };
    const cases = [
      [{ ...baseArgs, confirm: false }, "METHOD_NOT_ALLOWED"],
      [{ ...baseArgs, confirm: undefined }, "METHOD_NOT_ALLOWED"],
      [{ ...baseArgs, expectedRevision: undefined }, "METHOD_NOT_ALLOWED"],
      [{ ...baseArgs, scope: "session", sessionId: "s1" }, "METHOD_NOT_ALLOWED"],
      [{ ...baseArgs, scope: "card", card: "cards/demo.json" }, "METHOD_NOT_ALLOWED"],
      [{ ...baseArgs, action: "delete", path: "notes/old.txt", expectedRevision: null }, "METHOD_NOT_ALLOWED"],
      [{ ...baseArgs, path: "../escape.txt" }, "INVALID_ARGUMENT"],
      [{ ...baseArgs, path: "/abs.txt" }, "INVALID_ARGUMENT"],
      [{ ...baseArgs, apiKey: "secret-value" }, "METHOD_NOT_ALLOWED"],
      [{ ...baseArgs, action: "mkdir" }, "METHOD_NOT_ALLOWED"],
      [{ ...baseArgs, action: "write-text", path: "notes/old.txt", expectedRevision: null }, "REVISION_CONFLICT"],
    ];
    for (const [args, code] of cases) {
      const err = await callErr(tool, args);
      assert.equal(err.errorCode, code, JSON.stringify(args));
      assert.ok(!err.message.includes("secret-value"));
    }
    // invalid new path does not touch snapshots
    assert.equal(fx.resourceSnapshotFiles().length, 0);
    assert.equal(fx.calls.length, 0);
  });

  test("create, verified overwrite, create-dir and delete use whitelisted RPCs with snapshots", async () => {
    const fx = writeFixture();
    const tool = byName(workspaceTools(fx.ctx), "tavern_workspace_write");
    const created = await callOk(tool, {
      action: "write-text", scope: "global", path: "notes/new.txt", text: "hello 新文件", expectedRevision: null, confirm: true,
    });
    assert.equal(created.ok, true);
    assert.equal(created.verified, true);
    assert.equal(created.rawEqual, true);
    assert.equal(created.changed, true);
    assert.equal(created.revisionBefore, null);
    assert.ok(created.revisionAfter);
    assert.equal(created.revisionTracked, false);
    assert.equal(created.undoSupported, false);
    assert.equal(typeof created.snapshot, "string");
    assert.ok(created.warnings.length > 0);
    assert.equal(readFileSync(join(fx.resourcesDir, "notes/new.txt"), "utf8"), "hello 新文件");
    assert.equal(fx.calls[0].method, "writeWorkspaceText");
    assert.equal(fx.calls[0].args.expectedRevision, null);
    assert.equal(fx.resourceSnapshotFiles().length, 1);

    const stale = await callErr(tool, {
      action: "write-text", scope: "global", path: "notes/old.txt", text: "changed", expectedRevision: "wrong", confirm: true,
    });
    assert.equal(stale.errorCode, "REVISION_CONFLICT");
    assert.equal(fx.calls.length, 1);
    assert.equal(fx.resourceSnapshotFiles().length, 1);

    const beforeRev = (await callOk(byName(workspaceTools(fx.ctx), "tavern_workspace_read"), { action: "stat", scope: "global", path: "notes/old.txt" })).revision;
    const overwritten = await callOk(tool, {
      action: "write-text", scope: "global", path: "notes/old.txt", text: "new content", expectedRevision: beforeRev, confirm: true,
    });
    assert.equal(overwritten.verified, true);
    assert.equal(overwritten.rawEqual, true);
    assert.equal(overwritten.changed, true);
    assert.equal(overwritten.revisionBefore, beforeRev);
    assert.equal(readFileSync(join(fx.resourcesDir, "notes/old.txt"), "utf8"), "new content");
    assert.equal(fx.calls[1].method, "writeWorkspaceText");
    assert.equal(fx.calls[1].args.expectedRevision, beforeRev);

    const dirCreated = await callOk(tool, { action: "create-dir", scope: "global", path: "newdir/sub", expectedRevision: null, confirm: true });
    assert.equal(dirCreated.verified, true);
    assert.equal(dirCreated.changed, true);
    assert.ok(existsSync(join(fx.resourcesDir, "newdir/sub")));
    assert.equal(fx.calls[2].method, "createWorkspaceDirectory");

    const del = await callOk(tool, { action: "delete", scope: "global", path: "notes/new.txt", expectedRevision: created.revisionAfter, confirm: true });
    assert.equal(del.verified, true);
    assert.equal(del.changed, true);
    assert.equal(del.rawEqual, undefined);
    assert.equal(del.revisionAfter, null);
    assert.equal(existsSync(join(fx.resourcesDir, "notes/new.txt")), false);
    assert.equal(fx.calls[3].method, "deleteWorkspacePath");
    assert.ok(["writeWorkspaceText", "createWorkspaceDirectory", "deleteWorkspacePath"].includes(fx.calls[3].method));

    for (const c of fx.calls) {
      assert.ok(["writeWorkspaceText", "createWorkspaceDirectory", "deleteWorkspacePath"].includes(c.method));
    }
    assert.ok(fx.resourceSnapshotFiles().length >= 4);
  });

  test("RPC failure removes snapshot; unverified post-read keeps snapshot and reports warning", async () => {
    const fx = writeFixture();
    const tool = byName(workspaceTools(fx.ctx), "tavern_workspace_write");
    fx.setRpc(async () => { throw new Error("disk busy for token=abc123"); });
    const err = await callErr(tool, {
      action: "write-text", scope: "global", path: "notes/fail.txt", text: "x", expectedRevision: null, confirm: true,
    });
    assert.ok(!err.message.includes("abc123"));
    assert.equal(fx.resourceSnapshotFiles().length, 0);
    assert.equal(existsSync(join(fx.resourcesDir, "notes/fail.txt")), false);

    fx.setRpc(async () => ({ ok: true })); // claims success but does not write
    fx.resetCalls();
    const res = await callOk(tool, {
      action: "write-text", scope: "global", path: "notes/ghost.txt", text: "not persisted", expectedRevision: null, confirm: true,
    });
    assert.equal(res.verified, false);
    assert.equal(res.rawEqual, false);
    assert.equal(res.changed, false);
    assert.ok(res.warnings.some((w) => /校验|验证|保留|不一致/.test(w)));
    assert.equal(fx.resourceSnapshotFiles().length, 1);
    assert.equal(fx.calls.length, 1);
  });

  test("snapshot captures full prior content over 1 MiB and rejects overwrite when snapshot exceeds cap", async () => {
    const fx = writeFixture();
    const tool = byName(workspaceTools(fx.ctx), "tavern_workspace_write");
    const readTool = byName(workspaceTools(fx.ctx), "tavern_workspace_read");
    const rel = "notes/large.txt";
    const oldText = "a".repeat(1024 * 1024 + 123);
    fx.writeResource(rel, oldText);
    const stat = await callOk(readTool, { action: "stat", scope: "global", path: rel });
    const res = await callOk(tool, {
      action: "write-text", scope: "global", path: rel, text: "small replacement", expectedRevision: stat.revision, confirm: true,
    });
    assert.equal(res.verified, true);
    assert.equal(fx.readResource(rel), "small replacement");
    const files = fx.resourceSnapshotFiles();
    assert.equal(files.length, 1);
    const env = fx.resourceSnapshotEnvelope(files[0]);
    assert.equal(env.payload.beforeText, oldText);

    const fx2 = writeFixture();
    const tool2 = byName(workspaceTools(fx2.ctx), "tavern_workspace_write");
    const readTool2 = byName(workspaceTools(fx2.ctx), "tavern_workspace_read");
    const hugeRel = "notes/huge.txt";
    const hugeOld = "b".repeat(4 * 1024 * 1024 + 1024);
    fx2.writeResource(hugeRel, hugeOld);
    const hugeStat = await callOk(readTool2, { action: "stat", scope: "global", path: hugeRel });
    const err = await callErr(tool2, {
      action: "write-text", scope: "global", path: hugeRel, text: "must not write", expectedRevision: hugeStat.revision, confirm: true,
    });
    assert.equal(err.errorCode, "SNAPSHOT_FAILED");
    assert.equal(fx2.calls.length, 0);
    assert.equal(fx2.resourceSnapshotFiles().length, 0);
    assert.equal(fx2.readResource(hugeRel), hugeOld);
  });

  test("workspace RPC revision conflict is classified and removes snapshot", async () => {
    const fx = writeFixture();
    const tool = byName(workspaceTools(fx.ctx), "tavern_workspace_write");
    fx.setRpc(async (method) => {
      if (method === "writeWorkspaceText") throw new Error("revision conflict: stale expectedRevision");
      throw new Error("unexpected host rpc: " + method);
    });
    const err = await callErr(tool, {
      action: "write-text", scope: "global", path: "notes/new.txt", text: "x", expectedRevision: null, confirm: true,
    });
    assert.equal(err.errorCode, "REVISION_CONFLICT");
    assert.match(err.message, /revision|conflict|冲突|版本/i);
    assert.equal(fx.resourceSnapshotFiles().length, 0);
  });

  test("handler refuses RPC when capability is withdrawn at runtime", async () => {
    const fx = writeFixture();
    const toolsWithWrite = workspaceTools(fx.ctx);
    const tool = byName(toolsWithWrite, "tavern_workspace_write");
    fx.host.capabilities = new Set();
    const err = await callErr(tool, {
      action: "write-text", scope: "global", path: "notes/x.txt", text: "x", expectedRevision: null, confirm: true,
    });
    assert.equal(err.errorCode, "METHOD_NOT_ALLOWED");
    assert.equal(fx.calls.length, 0);
    assert.equal(fx.resourceSnapshotFiles().length, 0);
  });
});
