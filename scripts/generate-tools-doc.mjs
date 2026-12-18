#!/usr/bin/env node
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { toolGroups } from "../tools/registry.js";

const ROOT = join(import.meta.dirname, "..");
const START = "<!-- TOOLS:START -->";
const END = "<!-- TOOLS:END -->";

const LEGACY = [
  ["replace_card_text", "tavern_update_card", "局部字段 / rawOperations 编辑，写入前自动快照"],
  ["validate_card", "tavern_validate_card", "只读结构校验（issues/summary）"],
  ["restore_card", "tavern_undo_card", "按 stamp 恢复写前快照；必须 confirm:true"],
  ["copy_card", "tavern_export_card", "将 raw 或 shell 卡片字节复制到 stateDir/exports"],
];

// Display labels for registry group ids. Unknown groups stay as the raw id so a
// newly discovered domain is not given an invented Chinese name.
const GROUP_LABELS = {
  status: "状态",
  cards: "卡片",
  resources: "资源",
  observe: "观察",
  rpc: "RPC",
  regex: "正则",
  "card-lifecycle": "卡片生命周期",
  "card-script": "卡片脚本",
  clues: "线索",
  "conversation-settings": "对话设置",
  diagnostics: "诊断",
  guide: "指导方案",
  memory: "记忆",
  persona: "人设",
  plugin: "插件",
  preset: "预设",
  script: "剧本",
  sidechat: "侧边对话",
  skill: "Skill",
  stage: "舞台",
  transfer: "迁移",
  workspace: "工作区",
  worldbook: "世界书",
};

const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

function groupTitle(group, count) {
  const label = GROUP_LABELS[group];
  if (count === undefined) return label ? label + "（" + group + "）" : group;
  if (label) return label + "（" + group + "，" + count + "）";
  return group + "（" + count + "）";
}

export function renderToolsMarkdown(groups) {
  const total = groups.reduce((n, g) => n + g.tools.length, 0);
  const lines = ["# dsh-tavern-mcp 工具（" + total + "）", "", "由 \`scripts/generate-tools-doc.mjs\` 生成，请勿手工编辑。修改工具后请运行 \`npm run docs:write\`。", ""];
  for (const g of groups) {
    if (!g.tools.length) continue;
    lines.push("## " + groupTitle(g.group, g.tools.length), "");
    for (const t of g.tools) {
      lines.push("- **\`" + t.name + "\`** — " + clean(t.description));
    }
    lines.push("");
  }
  lines.push("## 旧版 skill 名称对照", "", "旧版 skill 说明使用下列名称，请映射到当前 MCP 工具：", "", "| 旧名称 | 当前工具 | 说明 |", "| --- | --- | --- |");
  for (const [oldName, now, note] of LEGACY) lines.push("| \`" + oldName + "\` | \`" + now + "\` | " + note + " |");
  lines.push("", "## 修订契约", "", "- 读取返回 \`revision\`（整数或 null）与 \`revisionTracked\`（布尔值）。", "- 写入必须提供 \`expectedRevision\`：已跟踪卡片传当前整数；仅未跟踪卡片（\`revision\` 为 null / \`revisionTracked:false\`）传 \`null\`。", "- 不匹配（包括对未跟踪卡片传 0，或对已跟踪卡片传 null）会在本地以 \`REVISION_CONFLICT\` 失败，宿主调用次数为零，也不写入快照。", "- \`tavern_update_card\` 在内部先本地校验 \`expectedRevision:null\`，再向宿主发送基线 \`0\`，因为宿主把未跟踪的投影修订计算为 0 并拒绝 null。写入成功后宿主会记录投影修订，此后读取返回整数。", "");
  return lines.join("\n");
}

export function renderReadmeToolsSection(groups) {
  const total = groups.reduce((n, g) => n + g.tools.length, 0);
  const lines = ["## 工具（" + total + "）", "", "完整描述与输入 JSON Schema 见 [TOOLS.md](TOOLS.md)（由当前工具注册表生成；\`npm run docs:check\` 校验其与注册表保持同步）。经 magpie hub 提供时，工具名均带前缀 \`dsh-tavern__\`。", ""];
  for (const g of groups) {
    if (!g.tools.length) continue;
    lines.push("- **" + groupTitle(g.group) + "：** " + g.tools.map((t) => "\`" + t.name + "\`").join(", "));
  }
  lines.push("", "### 旧版 skill 名称对照", "", "| 旧名称 | 当前 MCP 工具 |", "| --- | --- |");
  for (const [oldName, now] of LEGACY) lines.push("| \`" + oldName + "\` | \`" + now + "\` |");
  return lines.join("\n");
}

function sync(write) {
  const groups = toolGroups({});
  const toolsText = renderToolsMarkdown(groups);
  const toolsPath = join(ROOT, "TOOLS.md");
  const beforeTools = existsSync(toolsPath) ? readFileSync(toolsPath, "utf8") : null;
  const docsChanged = beforeTools !== toolsText;

  const readmePath = join(ROOT, "README.md");
  const readme = readFileSync(readmePath, "utf8");
  const a = readme.indexOf(START);
  const b = readme.indexOf(END);
  if (a < 0 || b < 0 || b < a) {
    console.error("README.md is missing " + START + " / " + END + " markers");
    process.exit(2);
  }
  const nextReadme = readme.slice(0, a + START.length) + "\n" + renderReadmeToolsSection(groups) + "\n" + readme.slice(b);
  const readmeChanged = nextReadme !== readme;

  if (write) {
    if (docsChanged) writeFileSync(toolsPath, toolsText, "utf8");
    if (readmeChanged) writeFileSync(readmePath, nextReadme, "utf8");
    console.log("docs written: TOOLS.md=" + (docsChanged ? "updated" : "unchanged") + " README.md=" + (readmeChanged ? "updated" : "unchanged"));
    return;
  }
  if (docsChanged || readmeChanged) {
    console.error("generated tool docs are out of date: " + [docsChanged ? "TOOLS.md" : null, readmeChanged ? "README.md" : null].filter(Boolean).join(", ") + " — run node scripts/generate-tools-doc.mjs --write");
    process.exit(1);
  }
  console.log("tool docs in sync (" + groups.reduce((n, g) => n + g.tools.length, 0) + " tools)");
}

sync(process.argv.includes("--write"));
