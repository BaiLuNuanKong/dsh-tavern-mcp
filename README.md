# dsh-tavern-mcp

独立的 stdio MCP 服务器。供支持 MCP 的编码代理（OpenCode、Codex、Cursor 等）通过正在运行的 DSH Tavern 宿主 RPC，查看并安全编辑卡片、世界书与预设，并只读观察会话与日志。

0.4.0 在原有卡片与观察能力之外，增加正则、指导方案库、人设、记忆、Skill、剧本、卡片生命周期与卡片脚本、世界书管理、预设管理、迁移包、诊断、对话设置、舞台配置，以及白名单插件配置等域工具。它不是游玩客户端，也不替代 Tavern 界面：每一次写入都走同一套经过校验的、正在运行的宿主 RPC。

## 环境要求

- Node.js **>= 22**（使用原生 `fetch`、`AbortSignal.timeout`、ESM，以及官方 `@modelcontextprotocol/sdk` 传输）。
- 正在运行的 DSH Tavern 宿主（插件 `dsh-tavern`，例如 `pkgVersion 1.12.14`），数据目录为 `<DSH_HOME>/profile-data/tavern`。
- 通过环境变量 `DSH_HOME` 提供 DeepSeek Harness 主目录。

## 配置

| 变量 | 必填 | 默认值 | 用途 |
| --- | --- | --- | --- |
| `DSH_HOME` | 是 | — | DeepSeek Harness 主目录。服务器读取 `<DSH_HOME>/logs/tavern.pid.json`、`<DSH_HOME>/logs/tavern.log`，以及其下的 Tavern 配置数据。未设置时进程以 `CONFIG_ERROR` 退出，并打印明确说明。 |
| `DSH_TAVERN_MCP_STATE_DIR` | 否 | Windows：`%LOCALAPPDATA%\dsh-tavern-mcp\state`（未设置 `LOCALAPPDATA` 时回退到用户主目录下的 `AppData\Local\dsh-tavern-mcp\state`）；POSIX：`${XDG_STATE_HOME:-~/.local/state}/dsh-tavern-mcp` | 存放写前卡片/资源快照，以及只读导出包。不会使用安装目录或 Tavern 数据目录。 |
| `DSH_TAVERN_MCP_TIMEOUT_MS` | 否 | `30000` | 每次宿主 HTTP 调用的超时（毫秒）。仅当值为有限且大于 0 的数字时生效。 |
| `DSH_TAVERN_MCP_SNAPSHOT_KEEP` | 否 | `10` | 每张卡片保留的写前快照份数，超出后删除最旧的。仅当值为大于 0 的整数时生效。 |
| `DSH_TAVERN_MCP_RESOURCE_SNAPSHOT_KEEP` | 否 | `10` | 每个领域资源目标保留的资源快照份数，超出后删除最旧的。与卡片快照的保留份数相互独立。仅当值为大于 0 的整数时生效。 |
| `DSH_TAVERN_MCP_RESOURCE_SNAPSHOT_MAX_BYTES` | 否 | `4194304`（4 MiB） | 单份资源快照 payload 的 UTF-8 字节上限。超出时保存失败，错误码为 `SNAPSHOT_FAILED`，该份快照不会写入。 |
| `DSH_TAVERN_LIVE` | 否 | 未设置 | 设为 `1` 时，测试会额外运行只读的在线冒烟用例。 |

宿主发现从 `logs/tavern.pid.json` 读取 `pid` 与端口，并从 `logs/tavern.log` 中自记录的字节偏移 `logOffset` 起提取启动 token。token 与会话 cookie 只留在内存中，不会写入磁盘，也不会由任何工具返回。收到 401 时服务器重新认证一次；网络失败后重新发现宿主一次（宿主可能在新端口上重启，内存中的 cookie 同时失效）。

## 运行

```sh
npm ci
DSH_HOME="/path/to/DeepSeek Harness/home" npm start
# 或：node index.js
```

在客户端或共享 hub 中，把它注册为标准 stdio MCP 服务器。hub 配置示例：

```json
{
  "name": "dsh-tavern",
  "transport": "stdio",
  "command": "node",
  "args": ["/absolute/path/to/dsh-tavern-mcp/index.js"],
  "agents": ["opencode", "codex", "cursor"]
}
```

用 `npm run probe` 做协议自检（打印服务器信息、工具数量和 `tavern_status`）。

## 从代理框架调用

共享 MCP hub 只注册本服务器一次，并以 `dsh-tavern__` 前缀暴露给代理时，两层的调用形式不同：

- **外层（宿主代理可见的 hub 工具）：** 使用 hub 的通用调用工具。示例（Magpie hub）：`await tools.magpie.call_tool({ name: "dsh-tavern__tavern_status", arguments: {} })`（部分框架不带 `tools.` 前缀，写作 `magpie.call_tool({name, arguments})`）。
- **沙箱 / 框架内、服务器工具已直接挂载时：** 把带前缀的工具当函数调用，例如 `await tools["dsh-tavern__tavern_status"]({})`。

工具名与数量由 `tools/registry.js` 生成。本 README、`TOOLS.md` 与注册表不一致时，`npm run docs:check` 失败。

<!-- TOOLS:START -->
## 工具（55）

完整描述与输入 JSON Schema 见 [TOOLS.md](TOOLS.md)（由当前工具注册表生成；`npm run docs:check` 校验其与注册表保持同步）。经 magpie hub 提供时，工具名均带前缀 `dsh-tavern__`。

- **状态（status）：** `tavern_status`
- **卡片（cards）：** `tavern_list_cards`, `tavern_card_outline`, `tavern_read_card`, `tavern_search_card`, `tavern_update_card`, `tavern_replace_card`, `tavern_list_snapshots`, `tavern_undo_card`, `tavern_validate_card`, `tavern_export_card`, `tavern_diff_card`, `tavern_diff_card_payload`
- **资源（resources）：** `tavern_list_worldbooks`, `tavern_get_worldbook`, `tavern_update_worldbook`, `tavern_list_presets`, `tavern_get_preset`, `tavern_update_preset_entry`, `tavern_move_preset_entry`
- **观察（observe）：** `tavern_list_sessions`, `tavern_transcript`, `tavern_session_diagnostics`, `tavern_request_context`, `tavern_recall_log`
- **RPC（rpc）：** `tavern_rpc`
- **正则（regex）：** `tavern_regex_read`, `tavern_regex_write`
- **卡片生命周期（card-lifecycle）：** `tavern_card_import`, `tavern_card_admin`
- **卡片脚本（card-script）：** `tavern_card_script_read`, `tavern_card_script_write`
- **对话设置（conversation-settings）：** `tavern_conversation_settings_read`, `tavern_conversation_settings_write`
- **诊断（diagnostics）：** `tavern_diagnostics`
- **指导方案（guide）：** `tavern_guide_read`, `tavern_guide_write`
- **记忆（memory）：** `tavern_memory_read`, `tavern_memory_write`
- **人设（persona）：** `tavern_persona_read`, `tavern_persona_write`
- **插件（plugin）：** `tavern_plugin_read`, `tavern_plugin_write`
- **预设（preset）：** `tavern_preset_admin`
- **剧本（script）：** `tavern_script_read`, `tavern_script_write`
- **Skill（skill）：** `tavern_skill_read`, `tavern_skill_write`
- **舞台（stage）：** `tavern_stage_read`, `tavern_stage_write`
- **迁移（transfer）：** `tavern_transfer_read`, `tavern_transfer_export`, `tavern_transfer_import`
- **工作区（workspace）：** `tavern_workspace_read`
- **世界书（worldbook）：** `tavern_worldbook_admin`

### 旧版 skill 名称对照

| 旧名称 | 当前 MCP 工具 |
| --- | --- |
| `replace_card_text` | `tavern_update_card` |
| `validate_card` | `tavern_validate_card` |
| `restore_card` | `tavern_undo_card` |
| `copy_card` | `tavern_export_card` |
<!-- TOOLS:END -->

## 0.4.0 扩展域契约（scope / revision / confirm / 条件注册）

- **作用域 `scope` 必填**：所有新增域工具（包括读和新增的写）都必须显式传 `scope`: `global` | `session` | `card`。缺失或非法值会在宿主 RPC 与快照前以 `INVALID_ARGUMENT`/`METHOD_NOT_ALLOWED` 拒绝；`session` 必须带非空 `sessionId`，`card` 必须带合法的单段 `cards/<name>.json` 路径，`global` 不允许附带 `sessionId`/`card`。
- **确认门禁**：`global` 作用域的写入，以及删除、覆盖、整库/整卡导入、应用预设到会话、撤销导入等破坏性动作，都必须 `confirm: true`；否则在宿主调用前拒绝。批量导入走 `preview` → `apply`，`preview` 不写入、不建快照。
- **乐观锁 `expectedRevision` 必填**：读返回 `revision`（整数或 null）与 `revisionTracked`。已有卡片严格沿用卡片契约（整数严格匹配；未跟踪卡片 `null` 在内部映射为宿主基线 0）。新增域资源优先用宿主 revision；没有宿主 revision 的资源（如 preset、persona、sidechat、部分绑定/设置）使用 `stateRevision`（内容 SHA-256）作 best-effort 锁，并如实返回 `revisionTracked: false` 与告警。任何冲突在本地以 `REVISION_CONFLICT` 拒绝（附带 expected/actual），零宿主调用、零快照。
- **写入流程**：守卫通过 → 写前快照（失败即中止）→ 仅通过宿主 `/api/dsh-tavern` RPC 写入 → 写后重读校验。宿主写入 RPC 失败会删除刚建快照；重读无法确认时保留快照并返回 `verified: false` 与 warnings。若宿主不提供真实 undo，写入回执如实标记 `undoSupported: false`。
- **脱敏与预算**：疑似密钥/凭证字段的写入会在宿主与快照前被拒绝；读取、错误和告警中的 token/cookie/key 统一脱敏为 `[redacted]` 或 `{set:true}`。所有响应受 30720 字节预算限制，列表/搜索/诊断自动分页或截断，并返回 `nextOffset`/`truncated`/warnings；导出和日志只回传路径、字节数与 sha256，不回传大正文。
- **只走宿主**：宿主缺少对应 RPC 方法时返回 `METHOD_NOT_ALLOWED`，不会直接读写 Tavern 数据、程序或 resources 目录作为兜底。`tavern_plugin_read`/`tavern_plugin_write` 只覆盖白名单插件配置与变量，禁止安装/卸载/启停插件、cast、模型生成、roll 或游玩回合；`tavern_stage_*` 只管理已存在配置，不接管素材生成。

### 条件注册的工具（最多 60 个）

工具总数硬上限为 **60**。当前宿主（`pkgVersion 1.12.14`）未声明 sidechat/clue 读取能力与 workspace/sidechat/clue 写入能力，故 live `tools/list` 与文档生成显示 **55** 个工具（26 个原有工具 + 29 个新增已注册工具）；若宿主声明以下 5 项能力与对应方法，最多再增加 5 个，合计 60：

| 条件工具 | 注册条件（能力 + 宿主方法） | 动作 |
| --- | --- | --- |
| `tavern_clue_read` | `clue.read` + `listClues`/`getClue` | `list`, `get` |
| `tavern_sidechat_read` | `sidechat.read` + `listSidechatThreads`/`getSidechatThread`/`searchSidechat` | `list`, `get`, `search` |
| `tavern_clue_write` | `clue.write` + `addClue`/`updateClue`/`deleteClue` | `add`, `update`, `delete` |
| `tavern_sidechat_write` | `sidechat.write` + `createSidechatThread`/`renameSidechatThread`/`deleteSidechatThread` | `create-thread`, `rename-thread`, `delete-thread` |
| `tavern_workspace_write` | `workspace.write` + `writeWorkspaceText`/`createWorkspaceDirectory`/`deleteWorkspacePath` | `write-text`, `create-dir`, `delete` |

`tavern_workspace_read` 始终注册，只读访问 Tavern 数据目录下的 workspace 资源。其余条件工具在宿主缺少对应能力或方法时不注册；若运行期能力撤回，调用仍会返回 `METHOD_NOT_ALLOWED`。

### 扩展域工具与宿主 RPC 方法

| 域 / 工具 | 动作 | 宿主 RPC 方法 |
| --- | --- | --- |
| 正则 `tavern_regex_read` / `tavern_regex_write` | get, preview / write-global, import-global, set-override, set-overrides | `getRegexManager`, `previewRegexScripts`, `writeGlobalRegexes`, `importRegexes`, `setRegexOverride`, `setRegexOverrides` |
| 指导方案 `tavern_guide_read` / `tavern_guide_write` | list, get / save, delete, load-session, add-session, remove-session | `listGuideLibrary`, `getSession`, `updateGuideLibrary`, `saveGuideLibrary`, `deleteGuideLibrary`, `loadGuideLibrary`, `addGuide`, `deleteGuide` |
| 人设 `tavern_persona_read` / `tavern_persona_write` | list-player, get-player, list-card, get-card / save-player, delete-player, save-card, delete-card | `getPlayerPersonas`, `managePlayerPersona`, `getCardPersonas`, `manageCardPersona` |
| 记忆 `tavern_memory_read` / `tavern_memory_write` | get / set-preference, record-experience | `getCardMemory`, `changeCardMemoryPreference`, `changeCardMemoryExperience` |
| Skill `tavern_skill_read` / `tavern_skill_write` | list, get, defaults, assignments / edit, import, delete, assign, set-default | `listSkills`, `getSkill`, `getDefaultWritingSkills`, `getConversationWritingSkills`, `editSkill`, `importSkill`, `deleteSkill`, `assignSkill`, `setDefaultWritingSkill`, `setConversationWritingSkill` |
| 剧本 `tavern_script_read` / `tavern_script_write` | list, info, source / import, bind, unbind, delete | `listResources`, `getScriptInfo`, `getResource`, `importSource`, `importScript`, `bindScript`, `deleteScript`, `deleteResource` |
| 卡片脚本 `tavern_card_script_read` / `tavern_card_script_write` | list, source / replace, set-muted | `getScriptCard`, `getCardScripts`, `getCardScriptSource`, `replaceScriptCard`, `setCardScriptMuted` |
| 卡片生命周期 `tavern_card_import` / `tavern_card_admin` | preview, apply / duplicate, delete, organize, set-cover | `listCards`, `getCard`, `importCard`, `deleteCard`, `duplicateCard`, `getCardOrganization`, `organizeCards`, `setCardCover` |
| 世界书 `tavern_worldbook_admin` | import, export, delete, rename, bindings, bind, unbind, set-global | `listWorldBooks`, `getWorldBook`, `importWorldBook`, `exportWorldBook`, `deleteWorldBook`, `renameResource`, `setGlobalWorldBook`, `getWorldBookBinding`, `setWorldBookBindings`, `bindWorldBook`, `unbindWorldBook` |
| 预设 `tavern_preset_admin` | import, export, delete, rename, select, apply-session, preview-conversion | `listPresets`, `getPreset`, `importPreset`, `exportPreset`, `deletePreset`, `renameResource`, `selectPreset`, `applyConversationPreset`, `previewPresetConversion` |
| 迁移 `tavern_transfer_read` / `tavern_transfer_export` / `tavern_transfer_import` | catalog, export-progress, import-progress / create, migration-script, settings-bundle / preview, apply, undo | `getTransferCatalog`, `getTransferExportProgress`, `getTransferImportProgress`, `createTransferExport`, `exportSillyTavernMigrationScript`, `exportSettingsBundle`, `previewTransferBundle`, `applyTransferBundle`, `importSettingsBundle`, `undoTransferImport` |
| 诊断 `tavern_diagnostics` | inventory, compatibility, patch-status, patch-client, export-logs | `getSessionInventory`, `getHostCompatibility`, `getSessionPatchStatus`, `getSessionPatchClient`, `exportTavernLogs` |
| 对话设置 `tavern_conversation_settings_read` / `tavern_conversation_settings_write` | get-background-model, get-candidate-prefs, get-guidance-shortcuts / set-background-model, save-guidance-shortcuts | `getConversationBackgroundModel`, `getCandidatePreferences`, `getCandidateGuidanceShortcuts`, `setConversationBackgroundModel`, `saveCandidateGuidanceShortcuts` |
| 舞台 `tavern_stage_read` / `tavern_stage_write` | state, settings, assets, engine, history / update-settings, update-engine-config | `getStageRuntimeStatus`, `getAutoCastSettings`, `getCgGallery`, `getAssetEngineSettings`, `getStageModHistory`, `saveAutoCastSettings`, `saveAssetEngineSettings` |
| 插件 `tavern_plugin_read` / `tavern_plugin_write` | list, state, config, variables / update-config, set-variables | `getNarrativeDamperSettings`, `updateNarrativeDamperSettings`, `updateMvuPanelVariables`, `getSession`, `getCardVariableBindings`, whitelisted `callPluginHandler` handlers |

### 指针约定

- `raw.spec` 为 `chara_card_v2` 或 `chara_card_v3` 的卡片，正文位于 `raw.data`。因此 `tavern_card_outline` 与 `tavern_read_card` 使用 `/raw/data/…`（例如 `/raw/data/description` 或 `/raw/data/character_book/entries/0/content`），`tavern_read_card` 的默认指针为 `/raw/data/description`。旧式卡片仍使用 `/raw/…`（默认 `/raw/description`）。
- `tavern_update_card` 接受卡片字段的局部 `patch`（例如 `{ "creator_notes": "…" }`、`{ "character_book": { "name": "…", "entries": [...] } }`），也可以同时传入 `rawOperations`。`rawOperations` 的路径是宿主卡片路径，例如 `/data/extensions/regex_scripts/17/replaceString`。
- `patch.character_book` 是**整本替换**。这条 RPC 路径上宿主会忽略 `worldBookOperations`，因此不含 `entries` 数组的 `{ "operations": [...] }` 会在任何宿主调用或快照之前以 `METHOD_NOT_ALLOWED` 拒绝。条目数量减少（或设为 `null`）会被拒绝，除非显式传入 `allowBookShrink: true`；条目增加或数量不变的替换允许执行。

## 写入安全

- 所有写入都经正在运行的宿主 RPC（`updateCard`、带 `replacePath` 的 `importCard`，以及世界书/预设更新方法）。没有任何工具直接写 `data/**`。
- `tavern_update_card` 与 `tavern_replace_card` 必须带 `expectedRevision`（`tavern_undo_card` 可选）。读取返回 `revision`（整数或 null）以及 `revisionTracked`：已跟踪卡片传当前整数；仅未跟踪卡片传 `expectedRevision: null`。服务器在接触宿主之前，对照 `data/card-projection-revisions.json` 做本地检查，并以 `REVISION_CONFLICT` 拒绝过期或类型错误的写入，因此被拒绝的写入不产生宿主调用，也不占用快照名额。未跟踪卡片（`revision: null`，`revisionTracked: false`）传 `expectedRevision: null`；服务器在本地校验后，向宿主转发基线 `0`（宿主的 `cardRevision()` 对缺失条目返回 0，并拒绝 null）。写入成功后宿主记录投影修订，此后读取得到整数，后续写入必须使用该整数。每次写入回执包含前后字节数与摘要、`rawEqual`、`metaReset`、校验结果与 warnings。`tavern_validate_card`、`tavern_export_card`、`tavern_diff_card`、`tavern_diff_card_payload` 用于校验、导出与预览。
- 每次宿主写入之前，会在状态目录保存完整卡片快照，文件模式为 `0600`。宿主调用失败时，刚创建的快照会被删除。
- `tavern_replace_card` 与 `tavern_undo_card` 必须 `confirm: true`；二者都接受 `expectedRevision` 并在本地检查。`tavern_undo_card` 用快照 `stamp`（来自 `tavern_update_card` 返回的 `snapshot`，或 `tavern_list_snapshots` 的列表）指定某一次较早状态；不传则使用最新快照。
- 已知宿主限制：撤销/整卡替换使用 `importCard { replacePath }`，会重建卡片元数据（`revisionHistory` 清空，`importedAt` 重置）。它恢复的是 raw 内容（`byteEqual` 可能为 `false`），不是原始元数据字节。
- 快照是明文的完整卡片 JSON（卡片域快照保持同一契约），位于用户状态目录，并按配置的份数裁剪。领域资源使用 `<stateDir>/resource-snapshots/` 下的脱敏快照封套；即使同一毫秒内多次保存，时间戳也严格递增。
- 扩展域写入使用同一套守卫顺序：本地的 scope / confirm / revision / 密钥检查在任何宿主调用或快照之前拒绝；快照失败会在宿主写入前中止；RPC 失败会删除刚创建的快照；写后重读校验失败则保留快照，并返回 `verified: false` 与 warnings。没有宿主 revision 的资源以 best-effort 的 SHA-256 `stateRevision` 跟踪，并报告 `revisionTracked: false`。

## 开发与测试

```sh
npm test                   # 不依赖外部宿主的单元测试
npm run docs:check         # 校验 TOOLS.md 与 README 工具列表是否与 tools/registry.js 一致
npm run docs:write         # 重新生成 TOOLS.md 与 README 工具段落
DSH_TAVERN_LIVE=1 npm test # 额外对正在运行的宿主执行只读在线冒烟测试
npm run probe              # stdio initialize / tools/list / tavern_status
```

`test/fixes.test.mjs` 覆盖 v2/v3 内容根与默认指针、路径校验、character_book 守卫、修订预检查、回滚时的快照清理、只读 RPC 白名单、撤销守卫、快照库行为，以及针对本地假 HTTP 服务器的宿主认证、401、重启后重新发现与超时。

目录：

```text
index.js                  stdio MCP 服务器，配置与状态目录解析，工具分发
lib/host.js               宿主发现、认证 cookie、超时、重试与重新发现
lib/cardfile.js           卡片外壳缓存、路径校验、内容根、JSON Pointer
lib/snapshots.js          按卡片保存的写前快照（list/get/remove/prune）
lib/budget.js             响应预算辅助（BUDGET = 32 * 1024；工具常用 BUDGET - 2048 = 30720）
lib/cardops.js            校验、预期写入与 diff 辅助
tools/status.js           宿主状态工具
tools/registry.js         工具注册与文档的唯一来源
tools/cards.js            卡片读取/大纲/搜索/更新/替换/撤销/快照/校验/导出/diff
tools/resources.js        世界书与预设工具
tools/observe.js          会话/剧情记录/诊断/上下文/召回工具
tools/rpc.js              只读白名单 RPC 逃生口
tools/<domain>.js         域模块（card-lifecycle、card-script、clues、conversation-settings、diagnostics、guide、memory、persona、plugins、preset-admin、regex、script、sidechat、skill、stage、transfer、workspace、worldbook-admin）
lib/plugin-adapters.js    舞台/插件白名单与宿主适配
lib/guards.js             域工具共用的 scope、confirm、revision（含 SHA-256 stateRevision 回退）与密钥守卫
lib/resource-snapshots.js 脱敏的资源快照存储
probe.mjs                 stdio 自检
scripts/                  工具文档生成器（仅开发时使用）
test/                     不依赖外部宿主的单元测试，以及可选的在线冒烟测试
```

## 快照与导出

快照与导出只放在用户级状态目录（见 `DSH_TAVERN_MCP_STATE_DIR`），绝不放入 Tavern 目录。只有 MCP 写入会创建快照；直接改文件不在这层保护之内。

- 卡片快照：`<stateDir>/snapshots/<sha1(cardPath)[:16]>/<stamp>.json`（模式 `0600`）。`tavern_list_snapshots` 报告 `keep`、`count` 与 `totalBytes`，不返回卡片正文，因此可以管理较大的卡片（例如 5 MB × 10）。
- 资源快照：`<stateDir>/resource-snapshots/<sha1(domain:target:scope)[:16]>/<stamp>.json`，封套为 `{ version, stamp, createdAt, domain, target, scope, revisionBefore, bytes, payload }`（模式 `0600`，payload 已脱敏，按目标保留）。`tavern_list_snapshots` 也接受 `resource: { domain, target }`，只返回元数据。
- 导出：卡片在 `<stateDir>/exports/`，预设在 `<stateDir>/exports/presets/`，世界书在 `<stateDir>/exports/worldbooks/`，迁移包在 `<stateDir>/exports/transfer/`，诊断在 `<stateDir>/exports/diagnostics/`。导出是带哈希文件名或摘要的只读副本，不创建快照。

## 许可证

MIT © 2026 BaiLuNuanKong。见 [LICENSE](LICENSE)。

这是独立的 MCP 客户端：不包含上游 AGPL-3.0 `dsh-tavern` 项目的复制或再分发源码，只通过本地 HTTP RPC 与正在运行的 Tavern 宿主通信。
