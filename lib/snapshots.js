import { mkdirSync, readFileSync, writeFileSync, readdirSync, unlinkSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

const STAMP_RE = /^\d{4}-\d{2}-\d{2}T[\d-]+Z$/;
const STAMP_FILE_RE = /^\d{4}-\d{2}-\d{2}T[\d-]+Z\.json$/;
const DEFAULT_KEEP = 10;
// Shared across stores in this process. Date.now() can stay flat for several
// writes, and pruning then deletes the oldest name, so the next save must not
// start over at that same millisecond.
let lastIssuedMs = 0;

function stampName(ms) {
  return new Date(ms).toISOString().replace(/[:.]/g, "-");
}

export function createSnapshots(stateDir, options = {}) {
  const envKeep = Number(process.env.DSH_TAVERN_MCP_SNAPSHOT_KEEP);
  const keep = Number.isInteger(options.keep) && options.keep > 0
    ? options.keep
    : Number.isInteger(envKeep) && envKeep > 0
      ? envKeep
      : DEFAULT_KEEP;
  const dirFor = (cardPath) => join(stateDir, "snapshots", createHash("sha1").update(cardPath).digest("hex").slice(0, 16));

  function snapshotFiles(cardPath) {
    const dir = dirFor(cardPath);
    if (!existsSync(dir)) return { dir, files: [] };
    return { dir, files: readdirSync(dir).filter((f) => STAMP_FILE_RE.test(f)).sort() };
  }

  function save(cardPath, fileText) {
    const dir = dirFor(cardPath);
    mkdirSync(dir, { recursive: true });
    // Keep stamps strictly increasing (and unique) even when two writes land in
    // the same millisecond: sortable names are how latest()/list() order them.
    // Advance past the last stamp this process issued, not only past a file
    // that still exists — keep-limit pruning removes the oldest name while
    // Date.now() is still inside that millisecond.
    let ms = Date.now();
    if (ms <= lastIssuedMs) ms = lastIssuedMs + 1;
    let stamp = stampName(ms);
    while (existsSync(join(dir, `${stamp}.json`))) {
      ms += 1;
      stamp = stampName(ms);
    }
    lastIssuedMs = ms;
    writeFileSync(join(dir, `${stamp}.json`), fileText, { mode: 0o600 });
    const { files } = snapshotFiles(cardPath);
    while (files.length > keep) unlinkSync(join(dir, files.shift()));
    return stamp;
  }

  function list(cardPath) {
    const { dir, files } = snapshotFiles(cardPath);
    return files.map((name) => ({
      stamp: name.slice(0, -".json".length),
      bytes: statSync(join(dir, name)).size,
    }));
  }

  function latest(cardPath) {
    const { dir, files } = snapshotFiles(cardPath);
    if (!files.length) return null;
    const name = files.at(-1);
    return { stamp: name.slice(0, -".json".length), text: readFileSync(join(dir, name), "utf8") };
  }

  function get(cardPath, stamp) {
    if (typeof stamp !== "string" || !STAMP_RE.test(stamp)) return null;
    const { dir } = snapshotFiles(cardPath);
    const p = join(dir, `${stamp}.json`);
    if (!existsSync(p)) return null;
    return { stamp, text: readFileSync(p, "utf8") };
  }

  function remove(cardPath, stamp) {
    if (typeof stamp !== "string" || !STAMP_RE.test(stamp)) return false;
    const { dir } = snapshotFiles(cardPath);
    const p = join(dir, `${stamp}.json`);
    if (!existsSync(p)) return false;
    unlinkSync(p);
    return true;
  }

  return { save, latest, get, list, remove, keep };
}