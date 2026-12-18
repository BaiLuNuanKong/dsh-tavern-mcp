import { createHash } from "node:crypto";
import { HostError } from "./host.js";

// Card paths use the same single-segment containment rule as lib/cardfile.js
// ("cards/<name>.json"): no traversal, no backslashes, no drive/absolute paths.
const CARD_PATH_RE = /^cards\/[^/\\:]+\.json$/;
const SCOPES = ["global", "session", "card"];
const SECRET_KEY_RE = /api[-_]?key|secret|token|cookie|authorization|password/i;
const SECRET_TEXT_RE = /(?:api[-_]?key|secret|token|cookie|authorization|password)["']?\s*[=:]\s*["']?[^\s"',;}&\]]+/i;
const BEARER_RE = /^Bearer\s+\S+/i;

const methodNotAllowed = (message) => new HostError(message, { errorCode: "METHOD_NOT_ALLOWED" });
const conflict = (message) => new HostError(message, { errorCode: "REVISION_CONFLICT" });
const invalidArgument = (message) => new HostError(message, { errorCode: "INVALID_ARGUMENT" });

function scopeList(allowed) {
  return Array.isArray(allowed) ? allowed : [];
}

function isPresent(value) {
  return value !== undefined && value !== null && value !== "";
}

function assertValidCardPath(card) {
  if (typeof card !== "string" || card.length === 0 || card.includes("\0") || !CARD_PATH_RE.test(card)) {
    throw methodNotAllowed("scope=card requires a valid card path (expected cards/<name>.json)");
  }
  return card;
}

// parseScope(args, {allowed}) enforces the explicit-scope contract shared by all
// multi-scope domain tools. It never guesses a default scope, requires
// sessionId for session scope, validates card paths for card scope, and rejects
// other-scope parameters on global writes. Returns {scope, sessionId, card}.
export function parseScope(args, { allowed } = {}) {
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const allowedList = scopeList(allowed);
  if (typeof a.scope !== "string" || a.scope.length === 0) {
    throw methodNotAllowed("scope is required; pass one of: " + (allowedList.join(", ") || "(none)"));
  }
  if (!SCOPES.includes(a.scope) || !allowedList.includes(a.scope)) {
    throw methodNotAllowed("scope is not allowed for this tool; allowed: " + (allowedList.join(", ") || "(none)"));
  }
  if (a.scope === "session") {
    if (typeof a.sessionId !== "string" || a.sessionId.trim().length === 0) {
      throw methodNotAllowed("sessionId is required and must be a non-empty string when scope=session");
    }
    return { scope: "session", sessionId: a.sessionId, card: null };
}
  if (a.scope === "card") {
    const card = assertValidCardPath(a.card ?? a.path);
    return { scope: "card", sessionId: null, card };
  }
  if (isPresent(a.sessionId)) throw methodNotAllowed("scope=global must not include sessionId");
  if (isPresent(a.card) || isPresent(a.path)) throw methodNotAllowed("scope=global must not include card/path");
  return { scope: "global", sessionId: null, card: null };
}

// Destructive actions and every write with scope=global must be confirmed with
// confirm:true. The error message always names the required flag.
export function requireConfirm(args, reason) {
  const a = args && typeof args === "object" ? args : {};
  if (a.confirm !== true) {
    const why = typeof reason === "string" && reason.length > 0 ? reason + "; " : "";
    throw methodNotAllowed("confirmation required: " + why + "pass confirm:true to proceed");
  }
  return true;
}

// assertRevision(current, expectedRevision, {allowCreate, label}) implements
// the optimistic-lock contract:
// - expectedRevision is mandatory (missing -> METHOD_NOT_ALLOWED)
// - current non-null must match exactly (strict equality, types matter)
// - expectedRevision:null means "only if absent" when allowCreate is true, and
//   only matches an untracked/null current revision otherwise.
// Conflicts include both expected and actual revision values.
export function assertRevision(current, expected, { allowCreate = false, label } = {}) {
  const prefix = typeof label === "string" && label.length > 0 ? label + ": " : "";
  if (expected === undefined) {
    throw methodNotAllowed(prefix + "expectedRevision is required; pass the revision shown by reads, or null only when creating");
  }
  const missing = current === null || current === undefined;
  if (expected === null) {
    if (allowCreate) {
      if (missing) return true;
      throw conflict(prefix + "revision mismatch: expected null (create only if absent), actual " + JSON.stringify(current));
    }
    if (current === null) return true;
    throw conflict(prefix + "revision mismatch: expected null, actual " + JSON.stringify(current));
  }
  if (missing || current !== expected) {
    throw conflict(prefix + "revision mismatch: expected " + JSON.stringify(expected) + ", actual " + JSON.stringify(current === undefined ? null : current));
  }
  return true;
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) return JSON.stringify(String(value));
    if (typeof value === "bigint") return JSON.stringify(String(value));
    const encoded = JSON.stringify(value);
    return encoded === undefined ? "null" : encoded;
  }
  if (typeof value.toJSON === "function") {
    try {
      return stableStringify(value.toJSON());
    } catch {
      // fall through to plain object serialization
    }
  }
  if (Array.isArray(value)) return "[" + value.map((item) => stableStringify(item)).join(",") + "]";
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  return "{" + keys.map((key) => JSON.stringify(key) + ":" + stableStringify(value[key])).join(",") + "}";
}

// Deterministic revision for domains whose host does not expose one:
// sha256 over stable JSON (object keys recursively sorted, array order kept).
export function stateRevision(value) {
  return "sha256:" + createHash("sha256").update(stableStringify(value), "utf8").digest("hex");
}

export function isSecretKey(key) {
  return typeof key === "string" && SECRET_KEY_RE.test(key);
}

function redactValue(value, stack) {
  if (typeof value === "string") {
    return SECRET_TEXT_RE.test(value) || BEARER_RE.test(value) ? "[redacted]" : value;
  }
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value.toISOString();
  if (stack.has(value)) return "[circular]";
  stack.add(value);
  let out;
  if (Array.isArray(value)) {
    out = value.map((item) => redactValue(item, stack));
  } else {
    out = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, isSecretKey(key) ? "[redacted]" : redactValue(item, stack)]),
    );
  }
  stack.delete(value);
  return out;
}

// Returns a deep copy with secret-keyed fields and credential-looking string
// contents replaced by "[redacted]". Input is never mutated.
export function redactSecrets(value) {
  return redactValue(value, new WeakSet());
}

export { invalidArgument };
