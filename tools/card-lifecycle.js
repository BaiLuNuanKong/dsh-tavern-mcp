import { createHash, randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import { isDeepStrictEqual } from "node:util";
import { BUDGET, clipText, toolError, toolResult } from "../lib/budget.js";
import { assertRevision, invalidArgument, parseScope, redactSecrets, requireConfirm } from "../lib/guards.js";
import { HostError } from "../lib/host.js";

export const domain = "card-lifecycle";

const RESP_BUDGET = BUDGET - 2048;
const MAX_IMPORT_BYTES = 32 * 1024 * 1024;
const MAX_COVER_BYTES = 30 * 1024 * 1024;
const PREVIEW_TTL_MS = 10 * 60 * 1000;
const CARD_PATH_RE = /^cards\/[^/\\:]+\.json$/;
const IMPORT_ACTIONS = ["preview", "apply"];
const ADMIN_ACTIONS = ["duplicate", "delete", "organize", "set-cover"];
const ORGANIZE_OPS = ["create", "rename", "delete", "cards"];

function fail(message, code) {
  return new HostError(message, { errorCode: code });
}
function methodNotAllowed(message) {
  return fail(message, "METHOD_NOT_ALLOWED");
}
function conflict(message, expected, actual) {
  return fail(message + ": expected " + JSON.stringify(expected) + ", actual " + JSON.stringify(actual), "REVISION_CONFLICT");
}
function redactMessage(message) {
  return String(message ?? "unknown error")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]")
    .replace(/\b(api[-_]?key|previewtoken|token|secret|cookie|authorization|password)\b(\s*[=:]\s*)([^\s,;}"']+)/gi, "$1$2[redacted]");
}
function hostFailure(method, error) {
  const original = error instanceof Error ? error.message : String(error);
  const message = "host " + method + " failed: " + redactMessage(original);
  const errorCode = (error && typeof error.errorCode === "string" && error.errorCode) || "HOST_ERROR";
  return new HostError(message, { errorCode });
}
function sanitizeError(error) {
  if (error && typeof error === "object") {
    return {
      message: redactMessage(error.message ?? error),
      errorCode: typeof error.errorCode === "string" && error.errorCode ? error.errorCode : "ERROR",
    };
  }
  return { message: redactMessage(error), errorCode: "ERROR" };
}
function redactReceipt(receipt) {
  if (!receipt || typeof receipt !== "object") return receipt;
  const { previewToken, ...rest } = receipt;
  const clean = redactSecrets(rest);
  if (previewToken !== undefined) clean.previewToken = previewToken;
  return clean;
}
function receiptBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}
function safeClipBytes(value, maxBytes) {
  const text = String(value);
  let out = "";
  let used = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(JSON.stringify(ch), "utf8") - 2;
    if (used + size > maxBytes) return out + "…";
    out += ch;
    used += size;
  }
  return out;
}
function trimStringArray(value, limit, maxBytes) {
  if (!Array.isArray(value)) return { value, changed: false };
  let changed = value.length > limit;
  const items = value.slice(0, limit).map((item) => {
    if (typeof item !== "string") return item;
    const clipped = safeClipBytes(item, maxBytes);
    if (clipped !== item) changed = true;
    return clipped;
  });
  return { value: items, changed };
}
function fitReceipt(receipt) {
  if (receiptBytes(receipt) <= RESP_BUDGET) return receipt;
  const out = { ...receipt };
  const mark = (key) => { out[key] = true; };
  if (Array.isArray(out.warnings)) {
    const trimmed = trimStringArray(out.warnings, 5, 320);
    out.warnings = trimmed.value;
    if (trimmed.changed) mark("warningsTruncated");
  }
  for (const key of ["summary", "summaryBefore", "summaryAfter"]) {
    const summary = out[key];
    if (!summary || typeof summary !== "object" || Array.isArray(summary)) continue;
    const copy = { ...summary, summaryTruncated: true };
    if (Array.isArray(copy.tags)) {
      const tags = trimStringArray(copy.tags, 10, 120);
      copy.tags = tags.value;
      if (tags.changed) mark("tagsTruncated");
    }
    for (const field of ["name", "description", "creator", "character_version"]) {
      if (typeof copy[field] === "string") copy[field] = safeClipBytes(copy[field], 300);
    }
    out[key] = copy;
  }
  if (out.request && typeof out.request === "object" && !Array.isArray(out.request)) {
    const request = { ...out.request };
    let changed = false;
    for (const [field, value] of Object.entries(request)) {
      if (Array.isArray(value)) {
        const limit = field === "paths" ? 20 : 50;
        const trimmed = trimStringArray(value, limit, field === "paths" ? 200 : 120);
        request[field] = trimmed.value;
        if (trimmed.changed) changed = true;
      } else if (typeof value === "string") {
        const clipped = safeClipBytes(value, 300);
        if (clipped !== value) { request[field] = clipped; changed = true; }
      }
    }
    out.request = request;
    if (changed) mark("requestTruncated");
  }
  for (const key of ["tags", "beforeTags", "afterTags"]) {
    if (!Array.isArray(out[key])) continue;
    const trimmed = trimStringArray(out[key], 20, 120);
    out[key] = trimmed.value;
    if (trimmed.changed) mark("tagsTruncated");
  }
  if (receiptBytes(out) > RESP_BUDGET) {
    if (Array.isArray(out.warnings)) out.warnings = trimStringArray(out.warnings, 2, 200).value;
    if (out.request && typeof out.request === "object" && !Array.isArray(out.request)) {
      for (const [field, value] of Object.entries(out.request)) {
        if (Array.isArray(value)) out.request[field] = trimStringArray(value, 5, 100).value;
      }
    }
    for (const key of ["tags", "beforeTags", "afterTags"]) {
      if (Array.isArray(out[key])) out[key] = trimStringArray(out[key], 5, 80).value;
    }
    for (const key of ["summary", "summaryBefore", "summaryAfter"]) {
      if (out[key] && Array.isArray(out[key].tags)) out[key] = { ...out[key], tags: trimStringArray(out[key].tags, 5, 80).value };
    }
    mark("truncated");
  }
  if (receiptBytes(out) > RESP_BUDGET) {
    delete out.summaryBefore;
    delete out.summaryAfter;
    delete out.summary;
    mark("summariesOmitted");
  }
  if (receiptBytes(out) > RESP_BUDGET) {
    delete out.request;
    delete out.tags;
    delete out.beforeTags;
    delete out.afterTags;
    mark("detailsOmitted");
  }
  if (receiptBytes(out) > RESP_BUDGET && Array.isArray(out.warnings)) {
    out.warnings = out.warnings.slice(0, 1);
    mark("warningsTruncated");
  }
  if (receiptBytes(out) > RESP_BUDGET) {
    const keep = {};
    for (const key of ["ok", "action", "scope", "operation", "kind", "name", "path", "card", "cardPath", "newCardPath", "verified", "changed", "revisionBefore", "revisionAfter", "revisionTracked"]) {
      if (Object.hasOwn(out, key)) keep[key] = out[key];
    }
    keep.truncated = true;
    keep.warnings = [];
    if (Array.isArray(out.warnings)) {
      for (const warning of out.warnings) {
        const next = { ...keep, warnings: [...keep.warnings, safeClipBytes(warning, 200)] };
        if (receiptBytes(next) > RESP_BUDGET) break;
        keep.warnings = next.warnings;
      }
    }
    return keep;
  }
  return out;
}
function isNotFoundError(error) {
  const code = error && typeof error === "object" ? error.code : null;
  if (code === "ENOENT" || code === "NOT_FOUND") return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /\bENOENT\b|no such file|not found/i.test(message);
}
function semanticCardEqualForReplace(expected, actual) {
  const normalize = (value) => {
    const copy = JSON.parse(JSON.stringify(value));
    if (copy && typeof copy === "object" && !Array.isArray(copy)) {
      if (copy.data && typeof copy.data === "object" && !Array.isArray(copy.data)) {
        delete copy.data.character_book;
        if (copy.data.extensions && typeof copy.data.extensions === "object" && !Array.isArray(copy.data.extensions)) {
          delete copy.data.extensions.dsh_tavern;
          if (Object.keys(copy.data.extensions).length === 0) delete copy.data.extensions;
        }
      }
      delete copy.character_book;
      if (copy.extensions && typeof copy.extensions === "object" && !Array.isArray(copy.extensions)) {
        delete copy.extensions.dsh_tavern;
        if (Object.keys(copy.extensions).length === 0) delete copy.extensions;
      }
    }
    return copy;
  };
  try { return isDeepStrictEqual(normalize(expected), normalize(actual)); } catch { return false; }
}
function normalizeDuplicatedCard(value) {
  const copy = JSON.parse(JSON.stringify(value));
  if (!copy || typeof copy !== "object" || Array.isArray(copy)) return copy;
  delete copy.id;
  delete copy.path;
  if (copy.meta && typeof copy.meta === "object") delete copy.meta.id;
  const holders = [copy, copy.data, copy.raw, copy.raw && copy.raw.data];
  for (const holder of holders) {
    if (holder && typeof holder === "object" && !Array.isArray(holder) && typeof holder.name === "string") holder.name = "<name>";
  }
  return copy;
}
function normalizeImportedCard(value) {
  const copy = JSON.parse(JSON.stringify(value));
  if (copy && typeof copy === "object" && !Array.isArray(copy)) {
    delete copy.id;
    delete copy.path;
    if (copy.meta && typeof copy.meta === "object") delete copy.meta.id;
  }
  return copy;
}

function guarded(ctx, fn) {
  return async (rawArgs) => {
    try {
      const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
      const receipt = await fn(args);
      return toolResult(fitReceipt(redactReceipt(receipt)));
    } catch (error) {
      return toolError(sanitizeError(error));
    }
  };
}

function optionalName(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw invalidArgument("name must be a non-empty string");
  const name = value.trim();
  if (!name || name.length > 120 || /[\\/\0\r\n]/.test(name)) throw invalidArgument("name must be 1-120 characters without path separators or control characters");
  return name;
}
function validateCardPath(value) {
  if (typeof value !== "string" || !CARD_PATH_RE.test(value)) throw invalidArgument("invalid card path; expected cards/<name>.json (no subdirectories or traversal)");
  return value;
}
function cardData(card) {
  return card && typeof card === "object" && card.data && typeof card.data === "object" && !Array.isArray(card.data) ? card.data : card;
}
function cardName(card) {
  const data = cardData(card);
  return data && typeof data.name === "string" && data.name.trim() ? data.name.trim() : null;
}
function summarizeCard(card, fallbackName, bytes) {
  const data = cardData(card) && typeof cardData(card) === "object" ? cardData(card) : {};
  const book = data.character_book && Array.isArray(data.character_book.entries) ? data.character_book.entries : [];
  const name = cardName(card) ?? fallbackName ?? "未命名";
  return {
    name: clipText(String(name), 0, 120, 400).text,
    spec: clipText(String(card && card.spec ? card.spec : "—"), 0, 60, 200).text,
    specVersion: clipText(String(card && card.spec_version ? card.spec_version : "—"), 0, 30, 100).text,
    descriptionChars: typeof data.description === "string" ? data.description.length : 0,
    firstMessageChars: typeof data.first_mes === "string" ? data.first_mes.length : 0,
    alternateGreetings: Array.isArray(data.alternate_greetings) ? data.alternate_greetings.length : 0,
    lorebookEntries: book.length,
    bytes: typeof bytes === "number" ? bytes : null,
  };
}
function summaryFromText(text, bytes) {
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { name: null, bytes: bytes ?? null };
    return summarizeCard(parsed, null, bytes ?? Buffer.byteLength(text, "utf8"));
  } catch {
    return { name: null, bytes: bytes ?? null };
  }
}

function validateLocalFile(filePath, { pngOnly = false, maxBytes = MAX_IMPORT_BYTES, label = "filePath" } = {}) {
  if (typeof filePath !== "string" || !filePath.trim()) throw invalidArgument(label + " must be a non-empty local path string");
  const raw = filePath.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) || /^(file:|data:)/i.test(raw)) throw invalidArgument(label + " must be a local file path, not a URL");
  if (/^[\\/]{2}/.test(raw)) throw invalidArgument(label + " must be a local file path, not a network path");
  if (raw.includes("\0")) throw invalidArgument(label + " contains invalid characters");
  const abs = resolve(raw);
  const wantExt = pngOnly ? [".png"] : [".png", ".charx"];
  const ext = extname(abs).toLowerCase();
  if (!wantExt.includes(ext)) throw invalidArgument(label + " must point to a local " + wantExt.join(" or ") + " file");
  let stat;
  try { stat = statSync(abs); } catch { throw invalidArgument("file not found: " + raw); }
  if (!stat.isFile()) throw invalidArgument(label + " must point to a regular file: " + raw);
  if (stat.size <= 0) throw invalidArgument("file is empty: " + raw);
  const limitMiB = Math.floor(maxBytes / (1024 * 1024));
  if (stat.size > maxBytes) throw invalidArgument("file is too large (max " + limitMiB + " MiB): " + raw);
  let buffer;
  try { buffer = readFileSync(abs); } catch { throw invalidArgument("cannot read file: " + raw); }
  if (buffer.length > maxBytes) throw invalidArgument("file is too large (max " + limitMiB + " MiB): " + raw);
  return { abs, buffer, ext };
}

function isPng(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
}
function parsePngCard(buffer) {
  if (!isPng(buffer)) throw invalidArgument("invalid PNG character card: PNG signature mismatch");
  let offset = 8;
  let card = null;
  let charaCard = null;
  let ccv3Card = null;
  let sawEnd = false;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (length > MAX_IMPORT_BYTES || dataEnd + 4 > buffer.length) throw invalidArgument("invalid PNG character card: malformed chunk structure");
    if (type === "tEXt") {
      const data = buffer.subarray(dataStart, dataEnd);
      const zero = data.indexOf(0);
      if (zero > 0) {
        const keyword = data.toString("latin1", 0, zero);
        if (keyword === "chara" || keyword === "ccv3") {
          try {
            const json = Buffer.from(data.toString("latin1", zero + 1), "base64").toString("utf8");
            const parsed = JSON.parse(json);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              if (keyword === "ccv3") ccv3Card = parsed;
              else charaCard = parsed;
              card = ccv3Card ?? charaCard;
            }
          } catch { /* try another chunk */ }
        }
      }
    }
    offset = dataEnd + 4;
    if (type === "IEND") { sawEnd = true; break; }
  }
  if (!card) throw invalidArgument("PNG character card is missing a valid chara/ccv3 tEXt card payload");
  if (!sawEnd) throw invalidArgument("invalid PNG character card: missing IEND chunk");
  return card;
}
function parseCharxCard(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw invalidArgument("invalid CHARX archive: file too short");
  let eocd = -1;
  const min = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= min; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw invalidArgument("invalid CHARX archive: end of central directory not found");
  const count = buffer.readUInt16LE(eocd + 10);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  let cursor = cdOffset;
  let exact = null;
  let nested = null;
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) throw invalidArgument("invalid CHARX archive: bad central directory entry");
    const method = buffer.readUInt16LE(cursor + 10);
    const compSize = buffer.readUInt32LE(cursor + 20);
    const uncompSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    if (cursor + 46 + nameLen > buffer.length) throw invalidArgument("invalid CHARX archive: truncated entry name");
    const name = buffer.toString("utf8", cursor + 46, cursor + 46 + nameLen);
    if (name === "card.json" || /(^|\/)card\.json$/i.test(name)) {
      const entry = { method, compSize, uncompSize, localOffset, name };
      if (name === "card.json") exact = entry;
      else if (!nested) nested = entry;
    }
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  const entry = exact ?? nested;
  if (!entry) throw invalidArgument("invalid CHARX archive: card.json not found");
  if (entry.uncompSize > MAX_IMPORT_BYTES || entry.compSize > MAX_IMPORT_BYTES) throw invalidArgument("CHARX card.json is too large");
  if (entry.localOffset + 30 > buffer.length || buffer.readUInt32LE(entry.localOffset) !== 0x04034b50) throw invalidArgument("invalid CHARX archive: bad local header");
  const nameLen = buffer.readUInt16LE(entry.localOffset + 26);
  const extraLen = buffer.readUInt16LE(entry.localOffset + 28);
  const dataStart = entry.localOffset + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compSize;
  if (dataEnd > buffer.length) throw invalidArgument("invalid CHARX archive: truncated card.json data");
  let raw;
  if (entry.method === 0) raw = buffer.subarray(dataStart, dataEnd);
  else if (entry.method === 8) {
    try { raw = inflateRawSync(buffer.subarray(dataStart, dataEnd), { maxOutputLength: MAX_IMPORT_BYTES }); }
    catch { throw invalidArgument("invalid CHARX archive: cannot inflate card.json"); }
  } else throw invalidArgument("invalid CHARX archive: unsupported compression method");
  let parsed;
  try { parsed = JSON.parse(raw.toString("utf8")); } catch { throw invalidArgument("invalid CHARX card.json: not valid JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw invalidArgument("invalid CHARX card.json: expected a JSON object");
  return parsed;
}

function resolveImportInput(args) {
  const hasPayload = args.payload !== undefined && args.payload !== null;
  const hasPath = args.filePath !== undefined && args.filePath !== null;
  if (hasPayload && hasPath) throw invalidArgument("provide either payload or filePath, not both");
  if (!hasPayload && !hasPath) throw invalidArgument("payload (text/JSON) or filePath (local PNG/CHARX) is required");
  const explicitName = optionalName(args.name);
  if (hasPayload) {
    const payload = args.payload;
    let text;
    if (typeof payload === "string") text = payload;
    else if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      if (payload.kind === "png" || payload.kind === "charx" || payload.kind === "dshcard" || payload.kind === "zip") {
        throw invalidArgument("binary payload kinds must be supplied as a local filePath, not payload");
      }
      if (payload.kind === "text") {
        if (typeof payload.text !== "string") throw invalidArgument("payload.text must be a JSON string for kind=text");
        text = payload.text;
      } else if (payload.kind !== undefined && payload.fileB64 !== undefined) {
        throw invalidArgument("binary payload kinds must be supplied as a local filePath, not payload");
      } else text = JSON.stringify(payload);
    } else throw invalidArgument("payload must be a JSON object or JSON text string");
    if (!text.trim()) throw invalidArgument("payload text is empty");
    const raw = Buffer.from(text, "utf8");
    if (raw.length > MAX_IMPORT_BYTES) throw invalidArgument("payload is too large (max 32 MiB)");
    let card;
    try { card = JSON.parse(text); } catch { throw invalidArgument("payload must be valid JSON character card data"); }
    if (!card || typeof card !== "object" || Array.isArray(card)) throw invalidArgument("payload must be a JSON object");
    const name = explicitName ?? cardName(card) ?? "未命名";
    const sha256 = createHash("sha256").update(raw).digest("hex");
    return {
      kind: "text", bytes: raw.length, sha256, name,
      summary: summarizeCard(card, name, raw.length),
      payloadForHost: { kind: "text", name, text },
    card,
    };
  }
  const file = validateLocalFile(args.filePath, { maxBytes: MAX_IMPORT_BYTES, label: "filePath" });
  let kind, card, hostName;
  if (file.ext === ".png") {
    kind = "png";
    card = parsePngCard(file.buffer);
    hostName = explicitName ?? basename(file.abs);
  } else {
    kind = "charx";
    card = parseCharxCard(file.buffer);
    hostName = explicitName ?? basename(file.abs);
  }
  const name = explicitName ?? cardName(card) ?? hostName;
  const sha256 = createHash("sha256").update(file.buffer).digest("hex");
  return {
    kind, bytes: file.buffer.length, sha256, name,
    summary: summarizeCard(card, name, file.buffer.length),
    payloadForHost: { kind, name: hostName, fileB64: file.buffer.toString("base64") },
    card,
  };
}

function nowMs(ctx) {
  return typeof ctx.now === "function" ? Number(ctx.now()) : Date.now();
}
function readCardOrThrow(ctx, card) {
  let text;
  try { text = ctx.cardFile.readText(card); }
  catch { throw fail("card not found or unreadable: " + card, "NOT_FOUND"); }
  return { text, revision: ctx.cardFile.revision(card) };
}
function revisionTracked(rev) {
  return typeof rev === "number" || (typeof rev === "string" && rev.length > 0);
}
function importReceiptBase(action, scope, extra) {
  return {
    ok: true, action, scope,
    snapshot: null, revisionBefore: null, revisionAfter: null, revisionTracked: false,
    changed: false, verified: false, undoSupported: false,
    summaryBefore: null, summaryAfter: null, warnings: [], ...extra,
  };
}

async function runImport(ctx, previewTokens, args) {
  const action = args.action;
  if (!IMPORT_ACTIONS.includes(action)) throw invalidArgument("action must be one of: " + IMPORT_ACTIONS.join(", "));
  const { scope } = parseScope(args, { allowed: ["global"] });
  const now = nowMs(ctx);
  for (const [key, record] of previewTokens) {
    if (record.used || now > record.expiresAt) previewTokens.delete(key);
  }
  if (previewTokens.size > 64) {
    const oldest = [...previewTokens.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt)[0];
    if (oldest) previewTokens.delete(oldest[0]);
  }

  if (action === "preview") {
    const resolved = resolveImportInput(args);
    const token = randomBytes(24).toString("base64url");
    const expiresAt = now + PREVIEW_TTL_MS;
    previewTokens.set(token, {
      sha256: resolved.sha256, kind: resolved.kind, bytes: resolved.bytes, name: resolved.name,
      expiresAt, used: false,
    });
    const summary = redactSecrets(resolved.summary);
    const receipt = importReceiptBase("preview", scope, {
      kind: resolved.kind, name: redactSecrets(resolved.name), bytes: resolved.bytes, sha256: resolved.sha256,
      summary: typeof summary === "object" && summary ? summary : resolved.summary,
      expectedRevision: null, revision: null, revisionTracked: false, writes: 0, snapshots: 0,
      requiresConfirm: true, nextAction: "apply", previewToken: token, expiresAt: new Date(expiresAt).toISOString(),
    });
    return receipt;
  }

  // apply
  requireConfirm(args, "importing a card into the global library");
  if (args.expectedRevision === undefined) throw methodNotAllowed("expectedRevision is required; a new card import must pass expectedRevision:null");
  if (args.expectedRevision !== null) throw conflict("revision conflict: a new card import only accepts expectedRevision:null", null, args.expectedRevision);
  if (typeof args.previewToken !== "string" || !args.previewToken.trim()) throw methodNotAllowed("previewToken is required; run action=preview first");
  const token = args.previewToken.trim();
  const record = previewTokens.get(token);
  if (!record || record.used) throw methodNotAllowed("previewToken is invalid or already used; run action=preview again");
  if (now > record.expiresAt) {
    previewTokens.delete(token);
    throw methodNotAllowed("previewToken expired; run action=preview again");
  }
  const resolved = resolveImportInput(args);
  if (record.sha256 !== resolved.sha256 || record.kind !== resolved.kind || record.bytes !== resolved.bytes || record.name !== resolved.name) {
    throw conflict("previewToken does not match current import content/name; run action=preview again", record.sha256, resolved.sha256);
  }
  // Claim the single-use token before any await so concurrent applies cannot both import.
  record.used = true;
  previewTokens.delete(token);

  const selector = { domain: "card-lifecycle", target: "import", scope };
  const snapshot = ctx.resourceSnapshots.save({
    ...selector, revisionBefore: null,
    payload: {
      operation: "import", kind: resolved.kind, name: resolved.name, bytes: resolved.bytes,
      sha256: resolved.sha256, expectedRevision: null, existed: false,
    },
  });
  let result;
  try {
    result = await ctx.host.rpc("importCard", { payload: resolved.payloadForHost });
  } catch (error) {
    try { ctx.resourceSnapshots.remove(selector, snapshot); } catch { /* best effort */ }
    throw hostFailure("importCard", error);
  }

  const warnings = [];
  const card = result && result.card && typeof result.card === "object" ? result.card : result;
  const newPath = card && typeof card.path === "string" ? card.path : null;
  let verified = false;
  let changed = false;
  let revisionAfter = null;
  let summaryAfter = null;
  if (!newPath || !CARD_PATH_RE.test(newPath)) {
    warnings.push("宿主未返回可验证的新人物卡路径（cards/<name>.json）");
  } else {
    try {
      const text = ctx.cardFile.readText(newPath);
      changed = true;
      revisionAfter = ctx.cardFile.revision(newPath);
      summaryAfter = summaryFromText(text, Buffer.byteLength(text, "utf8"));
      try {
        const readback = JSON.parse(text);
        if (isDeepStrictEqual(normalizeImportedCard(resolved.card), normalizeImportedCard(readback))) verified = true;
        else warnings.push("写后重读验证失败：导入的人物卡内容与预览卡面不一致");
      } catch {
        warnings.push("写后重读验证失败：导入的人物卡不是有效 JSON");
      }
    } catch {
      warnings.push("写入后无法读取新人物卡: " + newPath);
    }
  }
  return importReceiptBase("apply", scope, {
    kind: resolved.kind, name: resolved.name, bytes: resolved.bytes, sha256: resolved.sha256,
    cardPath: newPath, snapshot, revisionBefore: null, revisionAfter,
    revisionTracked: revisionTracked(revisionAfter), changed, verified,
    summaryBefore: null, summaryAfter, warnings, expectedRevision: null,
  });
}

async function runAdmin(ctx, args) {
  const action = args.action;
  if (!ADMIN_ACTIONS.includes(action)) throw invalidArgument("action must be one of: " + ADMIN_ACTIONS.join(", "));
  const scopeArgs = { ...args };
  delete scopeArgs.path;
  delete scopeArgs.card;
  delete scopeArgs.cardPath;
  delete scopeArgs.target;
  const { scope } = parseScope(scopeArgs, { allowed: ["global"] });
  requireConfirm(args, "global card administration (" + action + ")");

  if (action === "organize") return runOrganize(ctx, args, scope);
  const rawTarget = args.path ?? args.card ?? args.cardPath ?? args.target;
  const card = validateCardPath(rawTarget);

  if (action === "delete") {
    const before = readCardOrThrow(ctx, card);
    assertRevision(before.revision, args.expectedRevision, { label: "card " + card });
    const selector = { domain: "card-lifecycle", target: card, scope };
    const snapshot = ctx.resourceSnapshots.save({
      ...selector, revisionBefore: before.revision,
      payload: { operation: "delete", path: card, text: before.text, revisionBefore: before.revision },
    });
    try { await ctx.host.rpc("deleteCard", { path: card }); }
    catch (error) {
      try { ctx.resourceSnapshots.remove(selector, snapshot); } catch { /* best effort */ }
      throw hostFailure("deleteCard", error);
    }
    const warnings = [];
    let confirmedAbsent = false;
    let revisionAfter = null;
    try {
      const afterText = ctx.cardFile.readText(card);
      revisionAfter = ctx.cardFile.revision(card);
      warnings.push("宿主返回删除成功，但人物卡文件仍可读取: " + card);
      void afterText;
    } catch (error) {
      revisionAfter = null;
      if (isNotFoundError(error)) confirmedAbsent = true;
      else warnings.push("删除后无法确认人物卡状态（读取失败）: " + redactMessage(error && error.message ? error.message : error));
    }
    return importReceiptBase("delete", scope, {
      path: card, snapshot, revisionBefore: before.revision, revisionAfter,
      revisionTracked: revisionTracked(revisionAfter) || revisionTracked(before.revision),
      changed: confirmedAbsent, verified: confirmedAbsent, summaryBefore: summaryFromText(before.text, Buffer.byteLength(before.text, "utf8")),
      summaryAfter: null, warnings,
    });
  }

  if (action === "duplicate") {
    const name = optionalName(args.name);
    const before = readCardOrThrow(ctx, card);
    assertRevision(before.revision, args.expectedRevision, { label: "card " + card });
    const selector = { domain: "card-lifecycle", target: card, scope };
    const snapshot = ctx.resourceSnapshots.save({
      ...selector, revisionBefore: before.revision,
      payload: { operation: "duplicate", sourcePath: card, sourceText: before.text, revisionBefore: before.revision, name: name ?? null },
    });
    const rpcArgs = { path: card };
    if (name) rpcArgs.name = name;
    let result;
    try { result = await ctx.host.rpc("duplicateCard", rpcArgs); }
    catch (error) {
      try { ctx.resourceSnapshots.remove(selector, snapshot); } catch { /* best effort */ }
      throw hostFailure("duplicateCard", error);
    }
    const payload = result && result.card && typeof result.card === "object" ? result.card : result && typeof result === "object" ? result : {};
    const newPath = typeof payload.path === "string" ? payload.path : null;
    const sourcePath = typeof payload.sourcePath === "string" ? payload.sourcePath : card;
    const warnings = [];
    let sourceUnchanged = false;
    let sourceAfterText = null;
    try {
      sourceAfterText = ctx.cardFile.readText(card);
      sourceUnchanged = sourceAfterText === before.text;
    } catch { sourceUnchanged = false; }
    if (!sourceUnchanged) warnings.push("源人物卡在复制后发生读取失败或内容变化");
    if (sourcePath !== card) warnings.push("宿主返回的 sourcePath 与请求路径不一致: " + sourcePath);
    let verified = false;
    let contentMatches = false;
    let changed = false;
    let revisionAfter = null;
    let summaryAfter = null;
    if (!newPath || !CARD_PATH_RE.test(newPath) || newPath === card) {
      warnings.push("宿主未返回可验证的新人物卡路径（cards/<name>.json）");
    } else {
      try {
        const newText = ctx.cardFile.readText(newPath);
        changed = true;
        revisionAfter = ctx.cardFile.revision(newPath);
        summaryAfter = summaryFromText(newText, Buffer.byteLength(newText, "utf8"));
        if (sourceAfterText !== null) {
          try {
            contentMatches = isDeepStrictEqual(
              normalizeDuplicatedCard(JSON.parse(sourceAfterText)),
              normalizeDuplicatedCard(JSON.parse(newText)),
            );
            if (!contentMatches) warnings.push("复制后重读验证失败：副本人物卡内容与源人物卡不一致");
          } catch {
            contentMatches = false;
            warnings.push("复制后重读验证失败：源人物卡或副本不是有效 JSON");
          }
        }
        verified = sourceUnchanged && sourcePath === card && contentMatches;
      } catch { warnings.push("复制后无法读取新人物卡: " + newPath); }
    }
    return importReceiptBase("duplicate", scope, {
      path: card, newCardPath: newPath, sourcePath, imageCopied: Boolean(payload.imageCopied),
      sourceUnchanged, contentMatches, snapshot, revisionBefore: before.revision, revisionAfter,
      revisionTracked: revisionTracked(revisionAfter), changed, verified,
      summaryBefore: summaryFromText(before.text, Buffer.byteLength(before.text, "utf8")), summaryAfter, warnings,
    });
  }

  // set-cover
  const cover = resolveCover(args);
  const before = readCardOrThrow(ctx, card);
  assertRevision(before.revision, args.expectedRevision, { label: "card " + card });
  const selector = { domain: "card-cover", target: card, scope };
  const snapshot = ctx.resourceSnapshots.save({
    ...selector, revisionBefore: before.revision,
    payload: {
      operation: "set-cover", path: card, cardText: before.text, revisionBefore: before.revision,
      imageSha256: cover.sha256, imageBytes: cover.bytes,
    },
  });
  let result;
  try { result = await ctx.host.rpc("setCardCover", { path: card, image: cover.b64 }); }
  catch (error) {
    try { ctx.resourceSnapshots.remove(selector, snapshot); } catch { /* best effort */ }
    throw hostFailure("setCardCover", error);
  }
  const warnings = [];
  const returnedPath = result && typeof result.path === "string" ? result.path : null;
  if (returnedPath !== card) warnings.push("宿主返回的封面目标路径与请求不一致: " + String(returnedPath));
  let existsAfter = false;
  let rawEqual = false;
  let revisionAfter = null;
  let afterText = null;
  try {
    afterText = ctx.cardFile.readText(card);
    existsAfter = true;
    rawEqual = afterText === before.text;
    revisionAfter = ctx.cardFile.revision(card);
    if (!rawEqual) warnings.push("设置封面后人物卡 JSON 发生变化；未回滚，请人工核对");
  } catch { warnings.push("设置封面后无法读取人物卡: " + card); }
  const verified = existsAfter && returnedPath === card && rawEqual;
  return importReceiptBase("set-cover", scope, {
    path: card, imageSha256: cover.sha256, imageBytes: cover.bytes, rawEqual, snapshot,
    revisionBefore: before.revision, revisionAfter, revisionTracked: revisionTracked(revisionAfter) || revisionTracked(before.revision),
    changed: existsAfter ? !rawEqual : false, verified,
    summaryBefore: summaryFromText(before.text, Buffer.byteLength(before.text, "utf8")),
    summaryAfter: existsAfter ? summaryFromText(afterText, Buffer.byteLength(afterText, "utf8")) : null, warnings,
  });
}

function resolveCover(args) {
  const hasImage = args.image !== undefined && args.image !== null;
  const hasPath = args.imagePath !== undefined && args.imagePath !== null;
  if (hasImage && hasPath) throw invalidArgument("provide either image (base64 PNG) or imagePath (local .png), not both");
  if (!hasImage && !hasPath) throw invalidArgument("image (base64 PNG) or imagePath (local .png) is required");
  let buffer;
  if (hasPath) {
    const file = validateLocalFile(args.imagePath, { pngOnly: true, maxBytes: MAX_COVER_BYTES, label: "imagePath" });
    buffer = file.buffer;
  } else {
    if (typeof args.image !== "string") throw invalidArgument("image must be a base64-encoded PNG string");
    let text = args.image.trim();
    if (/^data:/i.test(text)) {
      const match = /^data:image\/png;base64,([\s\S]+)$/i.exec(text);
      if (!match) throw invalidArgument("image data URI must be data:image/png;base64,...");
      text = match[1];
    }
    text = text.replace(/\s+/g, "");
    if (!text || text.length > Math.ceil(MAX_COVER_BYTES / 3) * 4 + 16 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length % 4 !== 0) {
      throw invalidArgument("image must be valid base64-encoded PNG data");
    }
    try { buffer = Buffer.from(text, "base64"); } catch { throw invalidArgument("image must be valid base64-encoded PNG data"); }
    if (buffer.length <= 0) throw invalidArgument("image is empty");
    if (buffer.length > MAX_COVER_BYTES) throw invalidArgument("image is too large (max 30 MiB)");
  }
  if (!isPng(buffer)) throw invalidArgument("image must be a valid PNG file (signature mismatch)");
  return { b64: hasPath ? buffer.toString("base64") : args.image.trim().replace(/^data:image\/png;base64,/i, "").replace(/\s+/g, ""), bytes: buffer.length, sha256: createHash("sha256").update(buffer).digest("hex") };
}

function validateStringField(value, label, maxLen = 40) {
  if (typeof value !== "string" || !value.trim()) throw invalidArgument(label + " must be a non-empty string");
  const out = value.trim();
  if (maxLen && out.length > maxLen) throw invalidArgument(label + " must be at most " + maxLen + " characters");
  return out;
}
function validateStringArray(value, label, { nonEmpty = false, cardPaths = false, maxLen = 0 } = {}) {
  if (!Array.isArray(value)) throw invalidArgument(label + " must be an array of strings");
  if (nonEmpty && value.length === 0) throw invalidArgument(label + " must be a non-empty array");
  return value.map((item) => {
    if (typeof item !== "string" || !item.trim()) throw invalidArgument(label + " must contain non-empty strings");
    const trimmed = item.trim();
    if (maxLen && trimmed.length > maxLen) throw invalidArgument(label + " entries must be at most " + maxLen + " characters");
    return cardPaths ? validateCardPath(item) : trimmed;
  });
}

async function runOrganize(ctx, args, scope) {
  const operation = args.operation ?? args.op;
  if (!ORGANIZE_OPS.includes(operation)) throw invalidArgument("operation must be one of: " + ORGANIZE_OPS.join(", "));
  if (args.expectedRevision === undefined) throw methodNotAllowed("expectedRevision is required for organize");

  const request = { action: operation };
  let targetPaths = [];
  if (operation === "cards") {
    targetPaths = validateStringArray(args.paths, "paths", { nonEmpty: true, cardPaths: true });
    request.paths = targetPaths;
    if (args.tags !== undefined) request.tags = validateStringArray(args.tags, "tags", { maxLen: 40 });
    if (args.addTags !== undefined) request.addTags = validateStringArray(args.addTags, "addTags", { maxLen: 40 });
    if (args.removeTags !== undefined) request.removeTags = validateStringArray(args.removeTags, "removeTags", { maxLen: 40 });
    if (args.starred !== undefined) {
      if (typeof args.starred !== "boolean") throw invalidArgument("starred must be a boolean");
      request.starred = args.starred;
    }
    if (args.displayName !== undefined) {
      if (typeof args.displayName !== "string" || args.displayName.trim().length > 120) throw invalidArgument("displayName must be a string of at most 120 characters");
      request.displayName = args.displayName;
    }
  } else if (operation === "create") {
    request.name = validateStringField(args.name, "name");
  } else if (operation === "rename") {
    request.tag = validateStringField(args.tag, "tag");
    request.name = validateStringField(args.name, "name");
  } else {
    request.tag = validateStringField(args.tag, "tag");
  }

  const revisionBefore = {};
  const expected = args.expectedRevision;
  if (operation === "cards") {
    const perPath = expected !== null && typeof expected === "object" && !Array.isArray(expected);
    for (const card of targetPaths) {
      const before = readCardOrThrow(ctx, card);
      const expectedForCard = perPath ? expected[card] : expected;
      if (perPath && expectedForCard === undefined) throw methodNotAllowed("expectedRevision for " + card + " is required");
      assertRevision(before.revision, expectedForCard, { label: "card " + card });
      revisionBefore[card] = before.revision;
    }
  } else {
    assertRevision(null, expected, { label: "card organization tags" });
  }

  const selector = { domain: "card-organization", target: "global", scope };
  let beforeOrg;
  try { beforeOrg = await ctx.host.rpc("getCardOrganization", {}); }
  catch (error) { throw hostFailure("getCardOrganization", error); }
  const beforeTags = beforeOrg && Array.isArray(beforeOrg.tags) ? beforeOrg.tags : [];
  const snapshot = ctx.resourceSnapshots.save({
    ...selector, revisionBefore: operation === "cards" ? revisionBefore : null,
    payload: {
      operation, request, before: { tags: beforeTags }, revisions: revisionBefore,
      expectedRevision: expected === null || typeof expected !== "object" ? expected : { ...expected },
    },
  });
  let result;
  try { result = await ctx.host.rpc("organizeCards", request); }
  catch (error) {
    try { ctx.resourceSnapshots.remove(selector, snapshot); } catch { /* best effort */ }
    throw hostFailure("organizeCards", error);
  }
  const warnings = [];
  const resTags = result && Array.isArray(result.tags) ? result.tags : null;
  let afterTags = null;
  let verified = false;
  try {
    const afterOrg = await ctx.host.rpc("getCardOrganization", {});
    afterTags = afterOrg && Array.isArray(afterOrg.tags) ? afterOrg.tags : null;
    if (resTags && afterTags && isDeepStrictEqual(resTags, afterTags)) verified = true;
    else warnings.push("重新读取的标签列表与宿主写入响应不一致");
  } catch (error) {
    warnings.push("重新读取卡片分组失败: " + redactMessage(error && error.message ? error.message : error));
  }
  if (operation === "cards" && verified) {
    try {
      const listed = await ctx.host.rpc("listCards", {});
      const cards = listed && Array.isArray(listed.cards) ? listed.cards : null;
      if (!cards) warnings.push("listCards 未返回 cards 数组，无法校验卡片分组字段");
      else {
        for (const target of targetPaths) {
          const found = cards.find((c) => c && c.path === target);
          if (!found) { verified = false; warnings.push("listCards 中未找到目标人物卡: " + target); continue; }
          if (request.starred !== undefined && found.starred !== request.starred) { verified = false; warnings.push("星标状态未按预期写入: " + target); }
          if (request.displayName !== undefined && (found.displayName ?? "") !== (request.displayName ?? "").trim()) { verified = false; warnings.push("显示名称未按预期写入: " + target); }
        }
      }
    } catch (error) {
      warnings.push("listCards 校验不可用（仅校验了标签列表）: " + redactMessage(error && error.message ? error.message : error));
    }
  }
  const selectedRevision = operation === "cards"
    ? (expected !== null && typeof expected === "object" ? { ...expected } : expected)
    : null;
  return importReceiptBase("organize", scope, {
    operation, request, tags: resTags ?? afterTags ?? [], snapshot,
    revisionBefore: selectedRevision, revisionAfter: null, revisionTracked: false,
    changed: true, verified,
    summaryBefore: { tags: beforeTags }, summaryAfter: { tags: afterTags ?? resTags ?? [] }, warnings,
  });
}

export const tools = (ctx) => {
  const previewTokens = new Map();
  return [
    {
      name: "tavern_card_import",
      description: "人物卡导入生命周期（仅 global）。action=preview：预览文本/JSON payload 或本地 PNG/CHARX 文件，解析人物卡摘要并签发绑定内容、名称与有效期的 previewToken，不写资源、不建快照、不调用宿主；action=apply：必须 confirm:true、expectedRevision:null 与未过期的 previewToken，先由宿主快照再经宿主 RPC importCard 写入并回读验证。PNG/CHARX 不接受远程 URL 或内联二进制 payload，只接受本地路径。",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: IMPORT_ACTIONS, description: "preview 预览；apply 执行导入（需 confirm:true）" },
          scope: { type: "string", enum: ["global"], description: "作用域，仅支持 global" },
          payload: { description: "文本/JSON 人物卡：对象、JSON 字符串或 {kind:'text',text}；PNG/CHARX 请改用 filePath" },
          filePath: { type: "string", description: "本地 PNG/CHARX 人物卡文件路径（仅本地路径，拒绝 URL；经读取校验后以 importCard 写入）" },
          name: { type: "string", description: "可选人物卡文件名/标题（1–120 字符，不含路径分隔符）" },
          previewToken: { type: "string", description: "preview 返回的一次性令牌，绑定内容摘要、类型、名称与 10 分钟有效期" },
          expectedRevision: { type: ["integer", "null"], description: "新建导入必须显式传 null" },
          confirm: { type: "boolean", description: "apply 必填 confirm:true，确认向全局人物卡库导入" },
        },
        required: ["action", "scope"],
      },
      handler: guarded(ctx, (args) => runImport(ctx, previewTokens, args)),
    },
    {
      name: "tavern_card_admin",
      description: "人物卡管理动作（仅 global，全部需要 confirm:true 与匹配目标状态的 expectedRevision）：duplicate 复制人物卡（不修改源卡，写前快照源卡）；delete 删除人物卡并校验已移除；organize 整理卡片标签/星标/显示名（写前快照标签与修订，写后重读校验）；set-cover 设置 PNG 封面（卡 JSON 不变，写前快照，写后回读校验）。所有写入仅通过宿主 RPC，不直接写 Tavern 资源目录。",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ADMIN_ACTIONS, description: "duplicate 复制；delete 删除；organize 整理；set-cover 设置封面" },
          scope: { type: "string", enum: ["global"], description: "作用域，仅支持 global" },
          path: { type: "string", description: "目标人物卡路径 cards/<name>.json（delete/duplicate/set-cover 必填）" },
          name: { type: "string", description: "duplicate 的新卡名称，或 organize 的标签名称" },
          expectedRevision: { type: ["integer", "null", "object"], description: "目标人物卡修订号（organize 的 cards 动作也支持 {path: revision} 映射；标签级操作传 null）" },
          confirm: { type: "boolean", description: "必须为 true，确认执行有副作用的管理动作" },
          operation: { type: "string", enum: ORGANIZE_OPS, description: "organize 子操作：create/rename/delete 标签，cards 调整卡片分组" },
          tag: { type: "string", description: "organize rename/delete 的目标标签" },
          tags: { type: "array", items: { type: "string" }, description: "organize cards：替换为这些标签" },
          addTags: { type: "array", items: { type: "string" }, description: "organize cards：追加标签" },
          removeTags: { type: "array", items: { type: "string" }, description: "organize cards：移除标签" },
          paths: { type: "array", items: { type: "string" }, description: "organize cards：目标人物卡路径列表" },
          starred: { type: "boolean", description: "organize cards：星标状态" },
          displayName: { type: "string", description: "organize cards：显示名称（最多 120 字符）" },
          image: { type: "string", description: "set-cover：PNG 的 base64（可带 data:image/png;base64, 前缀，最大 30 MiB）" },
          imagePath: { type: "string", description: "set-cover：本地 PNG 封面路径（与 image 二选一）" },
        },
        required: ["action", "scope"],
      },
      handler: guarded(ctx, (args) => runAdmin(ctx, args)),
    },
  ];
};
