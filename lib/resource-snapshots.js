import { mkdirSync, readFileSync, writeFileSync, readdirSync, unlinkSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { HostError } from "./host.js";
import { redactSecrets } from "./guards.js";

const ROOT_NAME = "resource-snapshots";
const STAMP_RE = /^\d{4}-\d{2}-\d{2}T[\d-]+Z$/;
const STAMP_FILE_RE = /^\d{4}-\d{2}-\d{2}T[\d-]+Z\.json$/;
const DEFAULT_KEEP = 10;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
// Shared across resource stores in this process. Different scopes use different
// directories, so a per-directory exists() check cannot order them. latest()
// sorts by stamp, which only matches write order when stamps stay increasing.
let lastIssuedMs = 0;

function stampName(ms) {
  return new Date(ms).toISOString().replace(/[:.]/g, "-");
}

function positiveInt(value) {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function invalidArgument(message) {
  return new HostError(message, { errorCode: "INVALID_ARGUMENT" });
}

function snapshotFailure(message) {
  return new HostError(message, { errorCode: "SNAPSHOT_FAILED" });
}

function normalizeSelector(selector) {
  if (!selector || typeof selector !== "object" || Array.isArray(selector)) {
    throw invalidArgument("resource snapshot selector must be an object with domain and target");
  }
  const { domain, target, scope } = selector;
  if (typeof domain !== "string" || domain.trim().length === 0) throw invalidArgument("resource snapshot selector requires a non-empty domain");
  if (typeof target !== "string" || target.trim().length === 0) throw invalidArgument("resource snapshot selector requires a non-empty target");
  if (scope !== undefined && scope !== null && (typeof scope !== "string" || scope.trim().length === 0)) {
    throw invalidArgument("resource snapshot selector scope must be a non-empty string when provided");
  }
  return { domain, target, scope: scope === undefined || scope === null ? undefined : scope };
}

// Domain snapshots live beside card snapshots but remain a separate store:
//   stateDir/resource-snapshots/<sha1(domain:target:scope).slice(0,16)>/<stamp>.json
// Envelope: {version:1, stamp, createdAt, domain, target, scope, revisionBefore,
//            bytes, payload}. Payloads are redacted before saving and never
//            contain tokens/cookies/secrets; list() returns metadata only.
// Selectors are {domain, target, scope}; scope may be omitted for list/latest/
// get/remove to match snapshots across scopes sharing the same domain/target.
export function createResourceSnapshots(stateDir, options = {}) {
  const rootDir = resolve(stateDir, ROOT_NAME);
  const keep = positiveInt(options.keep) ?? positiveInt(process.env.DSH_TAVERN_MCP_RESOURCE_SNAPSHOT_KEEP) ?? DEFAULT_KEEP;
  const maxBytes = positiveInt(options.maxBytes) ?? positiveInt(process.env.DSH_TAVERN_MCP_RESOURCE_SNAPSHOT_MAX_BYTES) ?? DEFAULT_MAX_BYTES;

  const hashPart = (domain, target, scope) =>
    createHash("sha1").update(domain + ":" + target + ":" + scope).digest("hex").slice(0, 16);
  const dirFor = (domain, target, scope) => join(rootDir, hashPart(domain, target, scope));

  function filesIn(dir) {
    if (!existsSync(dir)) return [];
    try {
      return readdirSync(dir).filter((name) => STAMP_FILE_RE.test(name)).sort();
    } catch {
      return [];
    }
  }

  function readEnvelope(file) {
    try {
      const env = JSON.parse(readFileSync(file, "utf8"));
      return env && typeof env === "object" && !Array.isArray(env) ? env : null;
    } catch {
      return null;
    }
  }

  function allDirs() {
    if (!existsSync(rootDir)) return [];
    try {
      return readdirSync(rootDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(rootDir, d.name));
    } catch {
      return [];
    }
  }

  function collect(selector) {
    const sel = normalizeSelector(selector);
    const dirs = sel.scope !== undefined ? [dirFor(sel.domain, sel.target, sel.scope)] : allDirs();
    const entries = [];
    for (const dir of dirs) {
      for (const name of filesIn(dir)) {
        const file = join(dir, name);
        const env = readEnvelope(file);
        if (!env) continue;
        if (env.domain !== sel.domain || env.target !== sel.target) continue;
        if (sel.scope !== undefined && env.scope !== sel.scope) continue;
        if (typeof env.stamp !== "string" || !STAMP_RE.test(env.stamp)) continue;
        entries.push({ file, env });
      }
    }
    entries.sort((a, b) => (a.env.stamp < b.env.stamp ? -1 : a.env.stamp > b.env.stamp ? 1 : a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    return entries;
  }

  function save(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw invalidArgument("resource snapshot save requires an object");
    const { domain, target, scope } = input;
    if (typeof domain !== "string" || domain.trim().length === 0) throw invalidArgument("resource snapshot requires a non-empty domain");
    if (typeof target !== "string" || target.trim().length === 0) throw invalidArgument("resource snapshot requires a non-empty target");
    if (typeof scope !== "string" || scope.trim().length === 0) throw invalidArgument("resource snapshot requires a non-empty scope");
    if (!Object.hasOwn(input, "payload") || input.payload === undefined) throw invalidArgument("resource snapshot payload is required");

    let safePayload;
    let payloadText;
    try {
      safePayload = redactSecrets(input.payload);
      payloadText = typeof safePayload === "string" ? safePayload : JSON.stringify(safePayload);
    } catch (e) {
      throw snapshotFailure("failed to serialize resource snapshot payload: " + (e?.message ?? String(e)));
    }
    if (typeof payloadText !== "string") throw invalidArgument("resource snapshot payload must be JSON-serializable");
    const bytes = Buffer.byteLength(payloadText, "utf8");
    if (bytes > maxBytes) {
      throw snapshotFailure("resource snapshot payload exceeds maxBytes (" + bytes + " > " + maxBytes + ")");
    }

    const dir = dirFor(domain, target, scope);
    try {
      mkdirSync(dir, { recursive: true });
      // Strictly increasing stamps keep ordering stable and filenames unique
      // when multiple writes land in the same millisecond, including writes to
      // different scope directories and writes after the oldest file was pruned.
      let ms = Date.now();
      if (ms <= lastIssuedMs) ms = lastIssuedMs + 1;
      let stamp = stampName(ms);
      while (existsSync(join(dir, stamp + ".json"))) {
        ms += 1;
        stamp = stampName(ms);
      }
      lastIssuedMs = ms;
      const revisionBefore = input.revisionBefore === undefined ? null : input.revisionBefore;
      const envelope = {
        version: 1,
        stamp,
        createdAt: new Date(ms).toISOString(),
        domain,
        target,
        scope,
        revisionBefore,
        bytes,
        payload: safePayload,
      };
      writeFileSync(join(dir, stamp + ".json"), JSON.stringify(envelope), { mode: 0o600 });
      const files = filesIn(dir);
      while (files.length > keep) unlinkSync(join(dir, files.shift()));
      return stamp;
    } catch (e) {
      if (e instanceof HostError && e.errorCode === "SNAPSHOT_FAILED") throw e;
      throw snapshotFailure("failed to save resource snapshot: " + (e?.message ?? String(e)));
    }
  }

  function list(selector) {
    return collect(selector).map(({ env }) => ({
      stamp: env.stamp,
      bytes: typeof env.bytes === "number" ? env.bytes : 0,
      createdAt: env.createdAt ?? null,
      domain: env.domain,
      target: env.target,
      scope: env.scope,
      revisionBefore: env.revisionBefore ?? null,
    }));
  }

  function latest(selector) {
    const entries = collect(selector);
    return entries.length > 0 ? entries[entries.length - 1].env : null;
  }

  function get(selector, stamp) {
    const sel = normalizeSelector(selector);
    if (typeof stamp !== "string" || !STAMP_RE.test(stamp)) return null;
    if (sel.scope !== undefined) {
      const file = join(dirFor(sel.domain, sel.target, sel.scope), stamp + ".json");
      if (!existsSync(file)) return null;
      const env = readEnvelope(file);
      if (!env || env.domain !== sel.domain || env.target !== sel.target || env.scope !== sel.scope || env.stamp !== stamp) return null;
      return env;
    }
    const entry = collect(sel).find(({ env }) => env.stamp === stamp);
    return entry ? entry.env : null;
  }

  function remove(selector, stamp) {
    const sel = normalizeSelector(selector);
    if (typeof stamp !== "string" || !STAMP_RE.test(stamp)) return false;
    if (sel.scope !== undefined) {
      const file = join(dirFor(sel.domain, sel.target, sel.scope), stamp + ".json");
      if (!existsSync(file)) return false;
      unlinkSync(file);
      return true;
    }
    const matches = collect(sel).filter(({ env }) => env.stamp === stamp);
    if (matches.length === 0) return false;
    unlinkSync(matches[matches.length - 1].file);
    return true;
  }

  return { save, latest, get, list, remove, keep };
}
