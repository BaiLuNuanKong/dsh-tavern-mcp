import { readFileSync, statSync, existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { HostError } from "./host.js";

const CARD_PATH_RE = /^cards\/[^/\\:]+\.json$/;

export function contentRoot(shell) {
  const raw = shell?.raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const spec = raw.spec;
    if ((spec === "chara_card_v2" || spec === "chara_card_v3") && raw.data && typeof raw.data === "object" && !Array.isArray(raw.data)) {
      return { root: raw.data, prefix: "/raw/data" };
    }
    return { root: raw, prefix: "/raw" };
  }
  return { root: {}, prefix: "/raw" };
}

export function createCardFile(dataDir) {
  // listCards returns host-relative paths like "cards/<name>.json".
  // Card files live at <dataDir>/data/resources/<cardPath>; revisions at
  // <dataDir>/data/card-projection-revisions.json (recon Q5).
  const resourcesRoot = resolve(dataDir, "data", "resources");
  const revFile = join(dataDir, "data", "card-projection-revisions.json");
  const cache = new Map();

  function resolvePath(cardPath) {
    if (typeof cardPath !== "string" || !CARD_PATH_RE.test(cardPath)) {
      throw new HostError("invalid card path (expected cards/<name>.json): " + String(cardPath), { errorCode: "METHOD_NOT_ALLOWED" });
    }
    const file = resolve(resourcesRoot, cardPath);
    if (file !== resourcesRoot && !file.startsWith(resourcesRoot + sep)) {
      throw new HostError("card path escapes resources root: " + cardPath, { errorCode: "METHOD_NOT_ALLOWED" });
    }
    return file;
  }

  function revision(cardPath) {
    if (!existsSync(revFile)) return null;
    try {
      const rev = JSON.parse(readFileSync(revFile, "utf8"));
      return rev?.cards?.[cardPath] ?? null;
    } catch {
      return null;
    }
  }

  function readShell(cardPath) {
    const file = resolvePath(cardPath);
    const st = statSync(file);
    const key = `${file}|${st.mtimeMs}|${st.size}|${revision(cardPath)}`;
    if (cache.has(key)) return cache.get(key);
    const shell = JSON.parse(readFileSync(file, "utf8"));
    cache.clear();
    cache.set(key, shell);
    return shell;
  }

  function readText(cardPath) {
    return readFileSync(resolvePath(cardPath), "utf8");
  }

  const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);

  function project(raw, pointer) {
    if (pointer === "" || pointer === undefined || pointer === null) return raw;
    if (typeof pointer !== "string" || !pointer.startsWith("/")) {
      throw new HostError("invalid JSON Pointer", { errorCode: "METHOD_NOT_ALLOWED" });
    }
    let cur = raw;
    for (const rawSeg of pointer.slice(1).split("/")) {
      const seg = rawSeg.replace(/~1/g, "/").replace(/~0/g, "~");
      if (FORBIDDEN.has(seg)) {
        throw new HostError(`forbidden JSON Pointer segment: ${seg}`, { errorCode: "METHOD_NOT_ALLOWED" });
      }
      if (cur === null || typeof cur !== "object") return undefined;
      if (Array.isArray(cur)) {
        const idx = Number(seg);
        if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
        cur = cur[idx];
      } else {
        if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
        cur = cur[seg];
      }
    }
    return cur;
  }

  return { readShell, readText, resolvePath, contentRoot, project, revision };
}