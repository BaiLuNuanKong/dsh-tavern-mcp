import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const DEFAULT_TIMEOUT_MS = 30000;

export class HostError extends Error {
  constructor(message, { errorCode, httpStatus } = {}) {
    super(message);
    this.errorCode = errorCode;
    this.httpStatus = httpStatus;
  }
}

function failureText(e) {
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return "request timed out";
  return e?.message ?? String(e);
}

export function createHost(options = {}) {
  const home = options.home ?? process.env.DSH_HOME;
  if (typeof home !== "string" || home.trim() === "") {
    throw new HostError("DSH_HOME is not set — point it at the DeepSeek Harness home directory (the one containing logs/tavern.pid.json)", {
      errorCode: "CONFIG_ERROR",
    });
  }
  const envTimeout = Number(process.env.DSH_TAVERN_MCP_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : Number.isFinite(envTimeout) && envTimeout > 0
        ? envTimeout
        : DEFAULT_TIMEOUT_MS;

  let cookie = null;
  let base = null;

  function discover() {
    const pidPath = join(home, "logs", "tavern.pid.json");
    if (!existsSync(pidPath)) {
      throw new HostError("tavern.pid.json not found — tavern host not running?", { errorCode: "TAVERN_UNREACHABLE" });
    }
    let pid;
    try {
      pid = JSON.parse(readFileSync(pidPath, "utf8"));
    } catch (e) {
      throw new HostError(`invalid tavern.pid.json: ${e.message}`, { errorCode: "TAVERN_UNREACHABLE" });
    }
    if (!Number.isInteger(pid?.pid) || !Number.isInteger(pid?.port)) {
      throw new HostError("invalid tavern.pid.json: pid/port missing", { errorCode: "TAVERN_UNREACHABLE" });
    }
    try {
      process.kill(pid.pid, 0);
    } catch {
      throw new HostError(`pid ${pid.pid} not alive`, { errorCode: "TAVERN_UNREACHABLE" });
    }
    // logOffset is a BYTE offset (recon Q7). Slicing the decoded UTF-8 string by
    // that number is wrong when non-ASCII chars precede it.
    let logBuf;
    try {
      logBuf = readFileSync(join(home, "logs", "tavern.log"));
    } catch (e) {
      throw new HostError(`cannot read tavern.log: ${e.message}`, { errorCode: "TAVERN_UNREACHABLE" });
    }
    const log = logBuf.subarray(pid.logOffset ?? 0).toString("utf8");
    const tokens = [...log.matchAll(/token=([A-Za-z0-9_-]{20,})/g)];
    if (!tokens.length) {
      throw new HostError("no launch token after logOffset in tavern.log", { errorCode: "AUTH_FAILED" });
    }
    return { base: `http://${pid.bindHost || "127.0.0.1"}:${pid.port}`, token: tokens.at(-1)[1] };
  }

  async function timedFetch(url, init = {}) {
    let res;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new HostError(`tavern host unreachable: ${failureText(e)}`, { errorCode: "TAVERN_UNREACHABLE" });
    }
    return res;
  }

  async function login() {
    const d = discover();
    const res = await timedFetch(`${d.base}/connect?token=${encodeURIComponent(d.token)}`, { redirect: "manual" });
    const setCookie = res.headers.get("set-cookie");
    if (res.status !== 302 || !setCookie) {
      throw new HostError(`/connect gave status ${res.status}, no cookie`, { errorCode: "AUTH_FAILED", httpStatus: res.status });
    }
    cookie = setCookie.split(";")[0];
    base = d.base;
  }

  async function send(kind, target, args) {
    if (!cookie) await login();
    let networkRetried = false;
    let authRetried = false;
    for (;;) {
      let res;
      try {
        res =
          kind === "rpc"
            ? await timedFetch(`${base}/api/dsh-tavern/${target}`, {
                method: "POST",
                headers: { "content-type": "application/json", cookie },
                body: JSON.stringify(args),
              })
            : await timedFetch(`${base}${target}`, { headers: { cookie } });
      } catch (e) {
        // A host restart changes the port (and invalidates cookies in memory):
        // re-discover once instead of staying pinned to a dead base URL.
        if (!networkRetried) {
          networkRetried = true;
          await login();
          continue;
        }
        throw e;
      }
      if (res.status === 401) {
        if (!authRetried) {
          authRetried = true;
          await login();
          continue;
        }
        throw new HostError("auth failed after re-login", { errorCode: "AUTH_FAILED", httpStatus: 401 });
      }
      const body = await res.json().catch(() => null);
      if (!body) {
        throw new HostError(`non-JSON response (status ${res.status})`, { errorCode: "TAVERN_UNREACHABLE", httpStatus: res.status });
      }
      if (body.ok === false) {
        throw new HostError(body.error ?? "host error", { errorCode: body.errorCode, httpStatus: res.status });
      }
      return body;
    }
  }

  const rpc = (method, args = {}) => send("rpc", method, args);
  // Recon Q8: runtime-generation is a GET endpoint, not a POST RPC method.
  const get = (path) => send("get", path, undefined);

  return {
    rpc,
    get,
    get base() {
      return base;
    },
    get home() {
      return home;
    },
  };
}