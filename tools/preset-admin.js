import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, parse as parsePath } from "node:path";
import { HostError } from "../lib/host.js";
import {
  assertRevision,
  invalidArgument,
  isSecretKey,
  parseScope,
  redactSecrets,
  requireConfirm,
  stateRevision,
} from "../lib/guards.js";
import { toolResult } from "../lib/budget.js";
import { fitBudget } from "./observe.js";

export const domain = "preset";

const RESP_BUDGET = 30720;
const PRESET_PATH_RE = /^presets\/[^/\\:\u0000-\u001f]+\.json$/;
const INVALID_NAME_RE = /[<>:"|?*\u0000-\u001f]/;
const RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

const DEFAULT_NAME = "未命名预设.json";

const ACTIONS = {
  import: { scopes: ["global"] },
  export: { scopes: ["global"] },
  delete: { scopes: ["global"] },
  rename: { scopes: ["global"] },
  select: { scopes: ["global"] },
  "apply-session": { scopes: ["session"] },
  "preview-conversion": { scopes: ["global"] },
};

const methodNotAllowed = (message) => new HostError(message, { errorCode: "METHOD_NOT_ALLOWED" });
const hostError = (message, errorCode = "HOST_ERROR") => new HostError(message, { errorCode });

function isPlain(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function redacted(value) {
  return String(redactSecrets(String(value ?? "")));
}

function wrapHostError(error, fallbackCode = "HOST_ERROR") {
  const raw = String(error?.message ?? error ?? "host error");
  const clean = redacted(raw);
  const httpStatus = error instanceof HostError ? error.httpStatus : undefined;
  if (/未知方法|unknown method|method not found|no such method|method not supported/i.test(raw)) {
    return new HostError("宿主不支持该方法（METHOD_NOT_ALLOWED）: " + clean, { errorCode: "METHOD_NOT_ALLOWED", httpStatus });
  }
  if (/文件已存在|已被其他窗口修改|刷新后重试|当前游戏已变化/i.test(raw)) {
    return new HostError("修订冲突: " + clean, { errorCode: "REVISION_CONFLICT", httpStatus });
  }
  if (error instanceof HostError && error.errorCode) {
    return new HostError(clean, { errorCode: error.errorCode, httpStatus });
  }
  return new HostError(clean, { errorCode: fallbackCode, httpStatus });
}

async function rpc(ctx, method, args) {
  if (!ctx || !ctx.host || typeof ctx.host.rpc !== "function") {
    throw hostError("host rpc is not configured", "CONFIG_ERROR");
  }
  try {
    return await ctx.host.rpc(method, args);
  } catch (error) {
    throw wrapHostError(error);
  }
}

function assertNoSecretKeys(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertNoSecretKeys(item, seen);
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    if (isSecretKey(key)) {
      throw methodNotAllowed("secret or credential fields are not writable (field: " + key + ")");
    }
    assertNoSecretKeys(nested, seen);
  }
}

function requireResourceSnapshots(ctx) {
  if (!ctx || !ctx.resourceSnapshots || typeof ctx.resourceSnapshots.save !== "function") {
    throw hostError("resource snapshot store is not configured", "CONFIG_ERROR");
  }
  return ctx.resourceSnapshots;
}

function removeSnapshotSafe(snapshots, selector, stamp) {
  try {
    snapshots.remove(selector, stamp);
  } catch {
    // Best-effort cleanup; never write to Tavern directly.
  }
}

function requireExpectedRevision(args, label) {
  if (!Object.hasOwn(args, "expectedRevision") || args.expectedRevision === undefined) {
    throw methodNotAllowed("expectedRevision is required for preset " + label + "; read the current revision first");
  }
  return args.expectedRevision;
}

function requireImportRevision(args) {
  if (!Object.hasOwn(args, "expectedRevision") || args.expectedRevision === undefined) {
    throw methodNotAllowed("expectedRevision is required for preset import; pass expectedRevision:null for create-only import");
  }
  if (args.expectedRevision !== null) {
    throw new HostError("preset import creates a new file and requires expectedRevision:null; actual " + JSON.stringify(args.expectedRevision), {
      errorCode: "REVISION_CONFLICT",
    });
  }
  return null;
}

function validateName(raw, field = "name") {
  if (typeof raw !== "string") throw invalidArgument(field + " must be a non-empty string");
  const name = raw.trim();
  if (!name) throw invalidArgument(field + " must be a non-empty string");
  if (name === "." || name === "..") throw invalidArgument(field + " is invalid: " + name);
  if (/[\\/]/.test(name) || INVALID_NAME_RE.test(name)) throw invalidArgument(field + " is invalid: " + name);
  if (/[. ]$/.test(name)) throw invalidArgument(field + " is invalid: " + name);
  if (RESERVED_NAME_RE.test(name)) throw invalidArgument(field + " is invalid reserved filename: " + name);
  return name;
}

function normalizeRenameName(raw, field = "name") {
  const name = validateName(raw, field);
  const parsed = parsePath(name);
  const stem = parsed.ext.toLowerCase() === ".json" ? parsed.name : (parsed.ext ? parsed.name : name);
  if (!stem || stem === "." || stem === "..") throw invalidArgument(field + " must contain a usable file stem");
  return validateName(stem + ".json", field);
}

function derivedPresetPath(name) {
  const stem = parsePath(name).name;
  const safeStem = stem || "未命名预设";
  return "presets/" + safeStem + ".json";
}

function requirePresetPath(args, { allowEmpty = false } = {}) {
  if (!Object.hasOwn(args, "presetPath") || typeof args.presetPath !== "string") {
    throw invalidArgument("presetPath must be a preset path under presets/");
  }
  const value = args.presetPath;
  if (allowEmpty && value === "") return "";
  if (/[\u0000-\u001f]/.test(value) || !PRESET_PATH_RE.test(value)) {
    throw invalidArgument("presetPath is invalid: " + value);
  }
  return value;
}

function validateImportPayload(args) {
  const payload = args.payload;
  if (!isPlain(payload)) throw invalidArgument("payload must be an object {name,text}");
  let name = DEFAULT_NAME;
  if (payload.name !== undefined) {
    if (typeof payload.name !== "string") throw invalidArgument("payload.name must be a non-empty string");
    name = validateName(payload.name, "payload.name");
  }
  if (typeof payload.text !== "string") throw invalidArgument("payload.text must be a non-empty string");
  const trimmed = payload.text.trim();
  if (trimmed === "") throw invalidArgument("payload.text must be non-empty");
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw invalidArgument("payload.text is not valid JSON: " + String(error?.message ?? "parse error"));
  }
  if (!isPlain(parsed)) throw invalidArgument("payload.text JSON must be an object");
  return { payload, name, target: derivedPresetPath(name) };
}

function catalogPaths(resp) {
  const list = Array.isArray(resp) ? resp : Array.isArray(resp?.presets) ? resp.presets : [];
  return list.map((item) => (typeof item === "string" ? item : item?.path)).filter((item) => typeof item === "string");
}

function activePathOf(resp) {
  const value = resp && isPlain(resp) ? resp.activePresetPath : null;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function detailOf(resp) {
  return resp && isPlain(resp.preset) ? resp.preset : resp && isPlain(resp) ? resp : null;
}

function revisionOf(resp) {
  const detail = detailOf(resp);
  return detail && typeof detail.revision === "string" && detail.revision.length > 0 ? detail.revision : null;
}

function summaryOf(resp, presetPath) {
  const detail = detailOf(resp) ?? {};
  return {
    path: typeof detail.path === "string" ? detail.path : presetPath,
    name: detail.name ?? detail.title ?? null,
    revision: typeof detail.revision === "string" ? detail.revision : null,
  };
}

function isNotFound(error) {
  return /不存在|not found|no such|missing/i.test(String(error?.message ?? error ?? ""));
}

function safeExportBase(value) {
  const raw = String(value ?? "preset").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim();
  return (raw || "preset").slice(0, 120);
}

function writeExportArtifact(ctx, bytes, name) {
  if (!ctx || typeof ctx.stateDir !== "string" || !ctx.stateDir) {
    throw hostError("stateDir is not configured", "CONFIG_ERROR");
  }
  const dir = join(ctx.stateDir, "exports", "presets");
  mkdirSync(dir, { recursive: true });
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const path = join(dir, safeExportBase(name) + "." + sha256.slice(0, 12) + ".json");
  writeFileSync(path, bytes);
  return { path, sha256, bytes: bytes.length };
}

async function runImport(ctx, args, sc) {
  requireConfirm(args, "preset import writes to the global preset library");
  const expected = requireImportRevision(args);
  const { payload, target } = validateImportPayload(args);

  const listed = await rpc(ctx, "listPresets", {});
  const existing = catalogPaths(listed);
  if (existing.includes(target)) {
    throw new HostError("preset import conflict: expected null (create only if absent), actual existing " + JSON.stringify(target), {
      errorCode: "REVISION_CONFLICT",
    });
  }

  const snapshots = requireResourceSnapshots(ctx);
  const selector = { domain: "preset", target, scope: "global" };
  const snapshot = snapshots.save({
    ...selector,
    revisionBefore: expected,
    payload: null,
  });

  let imported;
  try {
    imported = await rpc(ctx, "importPreset", { payload });
  } catch (error) {
    removeSnapshotSafe(snapshots, selector, snapshot);
    throw error;
  }

  const warnings = ["创建前无宿主 native revision；revisionTracked:false，仅校验创建后重读"];
  const problems = [];
  let importedPath = target;
  const importedDetail = imported && isPlain(imported.preset) ? imported.preset : null;
  if (!importedDetail || typeof importedDetail !== "object") {
    problems.push("宿主 importPreset 响应缺少 preset 详情");
  } else if (typeof importedDetail.path === "string" && importedDetail.path !== target) {
    importedPath = importedDetail.path;
    warnings.push("宿主返回的 preset.path 与推导目标不一致: " + importedDetail.path);
  }
  const hostRevision = importedDetail && typeof importedDetail.revision === "string" ? importedDetail.revision : null;

  let after = null;
  try {
    after = await rpc(ctx, "getPreset", { path: importedPath });
  } catch (error) {
    problems.push("写后重读失败: " + redacted(error?.message ?? error));
  }
  const detail = detailOf(after);
  const revisionAfter = revisionOf(after) ?? hostRevision;
  if (!detail) {
    problems.push("写后重读未返回预设详情");
  } else {
    if (typeof detail.path === "string" && detail.path !== importedPath) {
      problems.push("写后重读路径不一致: " + detail.path);
    }
    if (hostRevision && revisionAfter && revisionOf(after) && hostRevision !== revisionOf(after)) {
      problems.push("宿主返回 revision 与写后重读 revision 不一致");
    }
  }
  const verified = problems.length === 0;
  if (!verified) warnings.push(...problems.map((p) => "写后验证失败：" + p));

  return {
    ok: true,
    action: "import",
    scope: sc.scope,
    path: importedPath,
    snapshot,
    revisionBefore: null,
    revisionAfter: revisionAfter ?? null,
    revisionTracked: false,
    changed: true,
    verified,
    undoSupported: false,
    summaryBefore: null,
    summaryAfter: summaryOf(after, importedPath),
    warnings,
  };
}

async function runExport(ctx, args, sc) {
  const presetPath = requirePresetPath(args);
  const exported = await rpc(ctx, "exportPreset", { path: presetPath });
  if (!isPlain(exported) || typeof exported.text !== "string") {
    throw hostError("宿主 exportPreset 返回缺少文本内容", "HOST_ERROR");
  }
  const name = typeof exported.name === "string" && exported.name ? exported.name : parsePath(presetPath).name;
  const bytes = Buffer.from(exported.text, "utf8");
  const artifact = writeExportArtifact(ctx, bytes, name);
  return {
    ok: true,
    action: "export",
    scope: sc.scope,
    presetPath,
    name,
    path: artifact.path,
    bytes: artifact.bytes,
    sha256: artifact.sha256,
    revisionTracked: false,
    warnings: ["导出产物仅写入 MCP stateDir/exports/presets；未读取宿主 revision"],
  };
}

async function runDelete(ctx, args, sc) {
  const presetPath = requirePresetPath(args);
  requireConfirm(args, "preset delete is destructive");
  const expected = requireExpectedRevision(args, "delete");
  const snapshots = requireResourceSnapshots(ctx);

  const before = await rpc(ctx, "getPreset", { path: presetPath });
  const beforeRevision = revisionOf(before);
  assertRevision(beforeRevision, expected, { label: "preset delete " + presetPath });

  const selector = { domain: "preset", target: presetPath, scope: "global" };
  const snapshot = snapshots.save({
    ...selector,
    revisionBefore: beforeRevision,
    payload: before,
  });

  let deleted;
  try {
    deleted = await rpc(ctx, "deletePreset", { path: presetPath });
  } catch (error) {
    removeSnapshotSafe(snapshots, selector, snapshot);
    throw error;
  }

  const warnings = ["删除后无宿主 native revision；revisionTracked:false"];
  const problems = [];
  let after = null;
  try {
    after = await rpc(ctx, "getPreset", { path: presetPath });
    problems.push("删除预设后仍可读取: " + presetPath);
  } catch (error) {
    if (!isNotFound(error)) problems.push("写后重读失败: " + redacted(error?.message ?? error));
  }
  const verified = problems.length === 0;
  if (!verified) warnings.push(...problems.map((p) => "写后验证失败：" + p));

  return {
    ok: true,
    action: "delete",
    scope: sc.scope,
    presetPath,
    snapshot,
    removed: isPlain(deleted) && deleted.removed !== undefined ? deleted.removed : presetPath,
    revisionBefore: beforeRevision,
    revisionAfter: null,
    revisionTracked: false,
    changed: true,
    verified,
    undoSupported: false,
    summaryBefore: summaryOf(before, presetPath),
    summaryAfter: null,
    warnings,
  };
}

async function runRename(ctx, args, sc) {
  const oldPath = requirePresetPath(args);
  if (!Object.hasOwn(args, "name")) throw invalidArgument("name must be a non-empty string");
  const newName = normalizeRenameName(args.name, "name");
  requireConfirm(args, "preset rename is a global write");
  const expected = requireExpectedRevision(args, "rename");

  const before = await rpc(ctx, "getPreset", { path: oldPath });
  const beforeRevision = revisionOf(before);
  assertRevision(beforeRevision, expected, { label: "preset rename " + oldPath });

  const snapshots = requireResourceSnapshots(ctx);
  const selector = { domain: "preset", target: oldPath, scope: "global" };
  const snapshot = snapshots.save({
    ...selector,
    revisionBefore: beforeRevision,
    payload: before,
  });

  let renamed;
  try {
    renamed = await rpc(ctx, "renameResource", { path: oldPath, name: newName });
  } catch (error) {
    removeSnapshotSafe(snapshots, selector, snapshot);
    throw error;
  }

  const warnings = ["重命名后使用写后重读 revision；revisionTracked:false"];
  const problems = [];
  const resource = renamed && isPlain(renamed.resource) ? renamed.resource : null;
  const returnedOld = resource && typeof resource.oldPath === "string" ? resource.oldPath : oldPath;
  const newPath = resource && typeof resource.path === "string" && PRESET_PATH_RE.test(resource.path) ? resource.path : null;
  if (!newPath) problems.push("宿主 renameResource 响应缺少合法的新 path");

  let after = null;
  if (newPath) {
    try {
      after = await rpc(ctx, "getPreset", { path: newPath });
      if (!detailOf(after)) problems.push("重命名后重读新路径未返回预设详情");
    } catch (error) {
      problems.push("写后重读新路径失败: " + redacted(error?.message ?? error));
    }
  }
  if (newPath && newPath !== returnedOld) {
    try {
      await rpc(ctx, "getPreset", { path: returnedOld });
      problems.push("重命名后旧路径仍可读取: " + returnedOld);
    } catch (error) {
      if (!isNotFound(error)) problems.push("写后重读旧路径失败: " + redacted(error?.message ?? error));
    }
  }

  const verified = problems.length === 0;
  if (!verified) warnings.push(...problems.map((p) => "写后验证失败：" + p));
  const afterRevision = revisionOf(after);
  return {
    ok: true,
    action: "rename",
    scope: sc.scope,
    oldPath: returnedOld,
    path: newPath ?? resource?.path ?? null,
    snapshot,
    revisionBefore: beforeRevision,
    revisionAfter: afterRevision,
    revisionTracked: false,
    changed: newPath !== null && newPath !== returnedOld,
    verified,
    undoSupported: false,
    summaryBefore: summaryOf(before, oldPath),
    summaryAfter: after ? summaryOf(after, newPath) : null,
    warnings,
  };
}

async function runSelect(ctx, args, sc) {
  const presetPath = requirePresetPath(args, { allowEmpty: true });
  requireConfirm(args, "preset select changes the global active preset");
  const expected = requireExpectedRevision(args, "select");
  const snapshots = requireResourceSnapshots(ctx);

  const beforeCatalog = await rpc(ctx, "listPresets", {});
  const beforeActive = activePathOf(beforeCatalog);
  const beforeRevision = stateRevision({ activePresetPath: beforeActive });
  assertRevision(beforeRevision, expected, { label: "preset select active pointer" });

  const selector = { domain: "preset", target: "active-preset", scope: "global" };
  const snapshot = snapshots.save({
    ...selector,
    revisionBefore: beforeRevision,
    payload: { activePresetPath: beforeActive },
  });

  let selected;
  try {
    selected = await rpc(ctx, "selectPreset", { path: presetPath });
  } catch (error) {
    removeSnapshotSafe(snapshots, selector, snapshot);
    throw error;
  }

  const warnings = ["活动预设指针无宿主 native revision，使用 stateRevision 虚拟修订；revisionTracked:false"];
  const problems = [];
  let afterCatalog = null;
  try {
    afterCatalog = await rpc(ctx, "listPresets", {});
  } catch (error) {
    problems.push("写后重读失败: " + redacted(error?.message ?? error));
  }
  const afterActive = activePathOf(afterCatalog);
  const expectedActive = presetPath === "" ? null : presetPath;
  if (afterCatalog && afterActive !== expectedActive) {
    problems.push("写后验证失败：活动预设为 " + JSON.stringify(afterActive) + "，期望 " + JSON.stringify(expectedActive));
  }
  if (isPlain(selected) && Object.hasOwn(selected, "activePresetPath")) {
    const returned = selected.activePresetPath === "" ? null : selected.activePresetPath ?? null;
    if (returned !== expectedActive) problems.push("宿主返回 activePresetPath 与请求不一致: " + JSON.stringify(returned));
  }
  const verified = problems.length === 0;
  if (!verified) warnings.push(...problems.map((p) => (p.startsWith("写后验证失败") ? p : "写后验证失败：" + p)));
  const revisionAfter = stateRevision({ activePresetPath: afterActive });
  return {
    ok: true,
    action: "select",
    scope: sc.scope,
    presetPath,
    snapshot,
    activePresetPath: afterActive,
    revisionBefore: beforeRevision,
    revisionAfter,
    revisionTracked: false,
    changed: beforeActive !== afterActive,
    verified,
    undoSupported: false,
    summaryBefore: { activePresetPath: beforeActive },
    summaryAfter: { activePresetPath: afterActive },
    warnings,
  };
}

async function runApplySession(ctx, args, sc) {
  const presetPath = requirePresetPath(args);
  requireConfirm(args, "applying a preset to a session changes live runtime state");
  const expected = requireExpectedRevision(args, "apply-session");
  const sessionId = sc.sessionId;

  const before = await rpc(ctx, "getPreset", { path: presetPath });
  const beforeRevision = revisionOf(before);
  assertRevision(beforeRevision, expected, { label: "preset apply-session " + presetPath });

  const snapshots = requireResourceSnapshots(ctx);
  const selector = { domain: "preset", target: presetPath, scope: "session:" + sessionId };
  const snapshot = snapshots.save({
    ...selector,
    revisionBefore: beforeRevision,
    payload: { sessionId, presetPath, preset: before },
  });

  let applied;
  try {
    applied = await rpc(ctx, "applyConversationPreset", { sessionId, path: presetPath });
  } catch (error) {
    removeSnapshotSafe(snapshots, selector, snapshot);
    throw error;
  }

  const warnings = ["宿主未提供会话 runtimePreset 读取 RPC；仅依据 applyConversationPreset 返回与预设重读校验"];
  const problems = [];
  const runtime = applied && isPlain(applied.runtimePreset) ? applied.runtimePreset : null;
  if (!runtime) {
    problems.push("宿主返回 runtimePreset 为空或缺失，无法确认会话已应用预设");
  } else {
    if (runtime.id !== presetPath) problems.push("宿主返回 runtimePreset.id 与请求 presetPath 不一致: " + JSON.stringify(runtime.id));
    if (typeof runtime.name !== "string" || runtime.name.trim() === "") problems.push("宿主返回 runtimePreset.name 缺失");
  }

  let after = null;
  try {
    after = await rpc(ctx, "getPreset", { path: presetPath });
  } catch (error) {
    problems.push("写后重读失败: " + redacted(error?.message ?? error));
  }
  const afterRevision = revisionOf(after);
  if (after && beforeRevision && afterRevision && afterRevision !== beforeRevision) {
    problems.push("应用会话后预设 revision 发生变化: " + afterRevision);
  }
  if (after && !detailOf(after)) problems.push("写后重读未返回预设详情");

  const verified = problems.length === 0;
  if (!verified) warnings.push(...problems.map((p) => "写后验证失败：" + p));
  const revisionTracked = typeof beforeRevision === "string" && typeof afterRevision === "string";
  if (!revisionTracked) warnings.push("宿主未完整提供预设 revision；revisionTracked:false");
  return {
    ok: true,
    action: "apply-session",
    scope: sc.scope,
    sessionId,
    presetPath,
    runtimePreset: runtime,
    snapshot,
    revisionBefore: beforeRevision,
    revisionAfter: afterRevision,
    revisionTracked,
    changed: true,
    verified,
    undoSupported: false,
    summaryBefore: summaryOf(before, presetPath),
    summaryAfter: after ? summaryOf(after, presetPath) : null,
    warnings,
  };
}

async function runPreviewConversion(ctx, args, sc) {
  const presetPath = requirePresetPath(args);
  let orderGroupIndex = 0;
  if (args.orderGroupIndex !== undefined) {
    if (!Number.isInteger(args.orderGroupIndex) || args.orderGroupIndex < 0) {
      throw invalidArgument("orderGroupIndex must be a non-negative integer");
    }
    orderGroupIndex = args.orderGroupIndex;
  }
  const response = await rpc(ctx, "previewPresetConversion", { path: presetPath, orderGroupIndex });
  if (!isPlain(response) || !Object.hasOwn(response, "preview")) {
    throw hostError("宿主 previewPresetConversion 返回缺少 preview", "HOST_ERROR");
  }
  return {
    ok: true,
    action: "preview-conversion",
    scope: sc.scope,
    presetPath,
    orderGroupIndex,
    preview: response.preview,
    warnings: [],
  };
}

export function tools(ctx) {
  return [
    {
      name: "tavern_preset_admin",
      description:
        "预设生命周期管理（action: import/export/delete/rename/select/apply-session/preview-conversion）。必须显式 scope：global 操作预设库文件，session 仅用于 apply-session 并需 sessionId。仅通过宿主 RPC；宿主缺失方法返回 METHOD_NOT_ALLOWED，不做磁盘直写兜底。import 新建要求 expectedRevision:null 且 confirm:true；删除/重命名/选择及应用到会话要求 confirm:true 与 expectedRevision；export 只写入 MCP stateDir/exports/presets 且不建快照；preview-conversion 只读、无需 confirm/revision。写入前保存资源快照，写后重读校验并如实返回 verified/warnings；响应不超过 30720 字节。",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["import", "export", "delete", "rename", "select", "apply-session", "preview-conversion"],
          },
          scope: { type: "string", enum: ["global", "session"] },
          sessionId: { type: "string", description: "scope=session 必填，仅 apply-session 使用" },
          presetPath: { type: "string", description: "presets/<file>.json；select 允许空字符串清除活动预设" },
          name: { type: "string", description: "rename 的新文件名" },
          payload: { type: "object", description: "{name,text}，text 为预设 JSON 文本；仅 import" },
          enabled: { type: "boolean", description: "保留字段，预设无此动作" },
          expectedRevision: { description: "写操作必填；新建 import 必须为 null" },
          confirm: { type: "boolean", description: "破坏性/全局写入/应用到会话必须为 true" },
          orderGroupIndex: { type: "integer", minimum: 0, description: "preview-conversion 可选顺序组索引" },
        },
        required: ["action", "scope"],
      },
      async handler(args) {
        if (!isPlain(args)) throw methodNotAllowed("arguments must be an object with action and scope");
        const action = args.action;
        if (typeof action !== "string" || !Object.hasOwn(ACTIONS, action)) {
          throw methodNotAllowed("unknown preset action: " + String(action));
        }
        const sc = parseScope(args, { allowed: ACTIONS[action].scopes });
        assertNoSecretKeys(args);
        let payload;
        switch (action) {
          case "import":
            payload = await runImport(ctx, args, sc);
            break;
          case "export":
            payload = await runExport(ctx, args, sc);
            break;
          case "delete":
            payload = await runDelete(ctx, args, sc);
            break;
          case "rename":
            payload = await runRename(ctx, args, sc);
            break;
          case "select":
            payload = await runSelect(ctx, args, sc);
            break;
          case "apply-session":
            payload = await runApplySession(ctx, args, sc);
            break;
          case "preview-conversion":
            payload = await runPreviewConversion(ctx, args, sc);
            break;
          default:
            throw methodNotAllowed("unknown preset action: " + action);
        }
        return toolResult(fitBudget(redactSecrets(payload), RESP_BUDGET));
      },
    },
  ];
}
