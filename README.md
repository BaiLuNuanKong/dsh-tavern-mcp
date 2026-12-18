# dsh-tavern-mcp

A standalone stdio MCP server that lets MCP-capable coding agents (OpenCode, Codex, Cursor, …) inspect and safely edit DSH Tavern cards, world books and presets through the running DSH Tavern host RPC, plus read-only observation of sessions and logs.

Version 0.4.0 expands the original card/observation surface with domain tools for regex, guide library, persona, memory, skill, script, card lifecycle/scripts, world book, preset administration, transfer bundles, diagnostics, conversation settings, stage configuration, and whitelisted plugin configuration. It is not a gameplay client and does not replace the Tavern UI: every write goes through the same validated running-host RPC paths.

## Requirements

- Node.js **>= 22** (uses native `fetch`, `AbortSignal.timeout`, ESM, and the official `@modelcontextprotocol/sdk` transport).
- A running DSH Tavern host (plugin `dsh-tavern`, e.g. `pkgVersion 1.12.14`) with its data directory at `<DSH_HOME>/profile-data/tavern`.
- The DeepSeek Harness home directory, provided via `DSH_HOME`.

## Configuration

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `DSH_HOME` | yes | — | DeepSeek Harness home directory. The server reads `<DSH_HOME>/logs/tavern.pid.json`, `<DSH_HOME>/logs/tavern.log` and the Tavern profile data below it. If unset, the process exits with a `CONFIG_ERROR` and a clear message. |
| `DSH_TAVERN_MCP_STATE_DIR` | no | Windows: `%LOCALAPPDATA%\dsh-tavern-mcp\state`; POSIX: `${XDG_STATE_HOME:-~/.local/state}/dsh-tavern-mcp` | Where pre-write card/resource snapshots and read-only export bundles are stored. Never the install directory or Tavern data directories. |
| `DSH_TAVERN_MCP_TIMEOUT_MS` | no | `30000` | Per-request timeout for host HTTP calls. |
| `DSH_TAVERN_MCP_SNAPSHOT_KEEP` | no | `10` | Number of snapshots kept per card or resource target before oldest are pruned. |
| `DSH_TAVERN_LIVE` | no | unset | Set to `1` to run the live read-only smoke tests. |

Host discovery reads the `pid` and port from `logs/tavern.pid.json` and extracts the launch token from `logs/tavern.log` starting at the recorded byte `logOffset`. The token and session cookie stay in memory and are never written to disk or returned by any tool. On a 401 the server re-authenticates once; after a network failure it re-discovers the host once (the host can restart on a new port, with in-memory cookies invalidated).

## Run

```sh
npm ci
DSH_HOME="/path/to/DeepSeek Harness/home" npm start
# or: node index.js
```

Register it as a standard stdio MCP server in your client or shared hub. For example, a hub config entry:

```json
{
  "name": "dsh-tavern",
  "transport": "stdio",
  "command": "node",
  "args": ["/absolute/path/to/dsh-tavern-mcp/index.js"],
  "agents": ["opencode", "codex", "cursor"]
}
```

Run the protocol self-check with `npm run probe` (prints server info, tool count and `tavern_status`).

## Calling from agent harnesses

When a shared MCP hub registers this server once and exposes it to agents with the `dsh-tavern__` prefix, the two layers use different call shapes:

- **Outer (hub tool available to the host agent):** use the hub's generic call tool. Example (Magpie hub): `await tools.magpie.call_tool({ name: "dsh-tavern__tavern_status", arguments: {} })` (some harnesses expose the same API without the `tools.` prefix, as `magpie.call_tool({name, arguments})`).
- **Inside the sandbox / harness where server tools are mounted directly:** call the prefixed tool as a function, e.g. `await tools["dsh-tavern__tavern_status"]({})`.

Tool names and counts are generated from `tools/registry.js`: `npm run docs:check` fails if this README, `TOOLS.md`, or the registry drift apart.

<!-- TOOLS:START -->
## Tools (55)

Full descriptions and input JSON Schemas: [TOOLS.md](TOOLS.md) (generated from the live tool registry; `npm run docs:check` verifies it stays in sync). All names are prefixed `dsh-tavern__` when served through a magpie hub.

- **Status:** `tavern_status`
- **Cards:** `tavern_list_cards`, `tavern_card_outline`, `tavern_read_card`, `tavern_search_card`, `tavern_update_card`, `tavern_replace_card`, `tavern_list_snapshots`, `tavern_undo_card`, `tavern_validate_card`, `tavern_export_card`, `tavern_diff_card`, `tavern_diff_card_payload`
- **Resources:** `tavern_list_worldbooks`, `tavern_get_worldbook`, `tavern_update_worldbook`, `tavern_list_presets`, `tavern_get_preset`, `tavern_update_preset_entry`, `tavern_move_preset_entry`
- **Observe:** `tavern_list_sessions`, `tavern_transcript`, `tavern_session_diagnostics`, `tavern_request_context`, `tavern_recall_log`
- **Rpc:** `tavern_rpc`
- **Regex:** `tavern_regex_read`, `tavern_regex_write`
- **Card-lifecycle:** `tavern_card_import`, `tavern_card_admin`
- **Card-script:** `tavern_card_script_read`, `tavern_card_script_write`
- **Conversation-settings:** `tavern_conversation_settings_read`, `tavern_conversation_settings_write`
- **Diagnostics:** `tavern_diagnostics`
- **Guide:** `tavern_guide_read`, `tavern_guide_write`
- **Memory:** `tavern_memory_read`, `tavern_memory_write`
- **Persona:** `tavern_persona_read`, `tavern_persona_write`
- **Plugin:** `tavern_plugin_read`, `tavern_plugin_write`
- **Preset:** `tavern_preset_admin`
- **Script:** `tavern_script_read`, `tavern_script_write`
- **Skill:** `tavern_skill_read`, `tavern_skill_write`
- **Stage:** `tavern_stage_read`, `tavern_stage_write`
- **Transfer:** `tavern_transfer_read`, `tavern_transfer_export`, `tavern_transfer_import`
- **Workspace:** `tavern_workspace_read`
- **Worldbook:** `tavern_worldbook_admin`

### Legacy skill-name mapping

| Legacy name | Current MCP tool |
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
| Regex `tavern_regex_read` / `tavern_regex_write` | get, preview / write-global, import-global, set-override, set-overrides | `getRegexManager`, `previewRegexScripts`, `writeGlobalRegexes`, `importRegexes`, `setRegexOverride`, `setRegexOverrides` |
| Guide `tavern_guide_read` / `tavern_guide_write` | list, get / save, delete, load-session, add-session, remove-session | `listGuideLibrary`, `getSession`, `updateGuideLibrary`, `saveGuideLibrary`, `deleteGuideLibrary`, `loadGuideLibrary`, `addGuide`, `deleteGuide` |
| Persona `tavern_persona_read` / `tavern_persona_write` | list-player, get-player, list-card, get-card / save-player, delete-player, save-card, delete-card | `getPlayerPersonas`, `managePlayerPersona`, `getCardPersonas`, `manageCardPersona` |
| Memory `tavern_memory_read` / `tavern_memory_write` | get / set-preference, record-experience | `getCardMemory`, `changeCardMemoryPreference`, `changeCardMemoryExperience` |
| Skill `tavern_skill_read` / `tavern_skill_write` | list, get, defaults, assignments / edit, import, delete, assign, set-default | `listSkills`, `getSkill`, `getDefaultWritingSkills`, `getConversationWritingSkills`, `editSkill`, `importSkill`, `deleteSkill`, `assignSkill`, `setDefaultWritingSkill`, `setConversationWritingSkill` |
| Script `tavern_script_read` / `tavern_script_write` | list, info, source / import, bind, unbind, delete | `listResources`, `getScriptInfo`, `getResource`, `importSource`, `importScript`, `bindScript`, `deleteScript`, `deleteResource` |
| Card script `tavern_card_script_read` / `tavern_card_script_write` | list, source / replace, set-muted | `getScriptCard`, `getCardScripts`, `getCardScriptSource`, `replaceScriptCard`, `setCardScriptMuted` |
| Card lifecycle `tavern_card_import` / `tavern_card_admin` | preview, apply / duplicate, delete, organize, set-cover | `listCards`, `getCard`, `importCard`, `deleteCard`, `duplicateCard`, `getCardOrganization`, `organizeCards`, `setCardCover` |
| Worldbook `tavern_worldbook_admin` | import, export, delete, rename, bindings, bind, unbind, set-global | `listWorldBooks`, `getWorldBook`, `importWorldBook`, `exportWorldBook`, `deleteWorldBook`, `renameResource`, `setGlobalWorldBook`, `getWorldBookBinding`, `setWorldBookBindings`, `bindWorldBook`, `unbindWorldBook` |
| Preset `tavern_preset_admin` | import, export, delete, rename, select, apply-session, preview-conversion | `listPresets`, `getPreset`, `importPreset`, `exportPreset`, `deletePreset`, `renameResource`, `selectPreset`, `applyConversationPreset`, `previewPresetConversion` |
| Transfer `tavern_transfer_read` / `tavern_transfer_export` / `tavern_transfer_import` | catalog, export-progress, import-progress / create, migration-script, settings-bundle / preview, apply, undo | `getTransferCatalog`, `getTransferExportProgress`, `getTransferImportProgress`, `createTransferExport`, `exportSillyTavernMigrationScript`, `exportSettingsBundle`, `previewTransferBundle`, `applyTransferBundle`, `importSettingsBundle`, `undoTransferImport` |
| Diagnostics `tavern_diagnostics` | inventory, compatibility, patch-status, patch-client, export-logs | `getSessionInventory`, `getHostCompatibility`, `getSessionPatchStatus`, `getSessionPatchClient`, `exportTavernLogs` |
| Conversation settings `tavern_conversation_settings_read` / `tavern_conversation_settings_write` | get-background-model, get-candidate-prefs, get-guidance-shortcuts / set-background-model, save-guidance-shortcuts | `getConversationBackgroundModel`, `getCandidatePreferences`, `getCandidateGuidanceShortcuts`, `setConversationBackgroundModel`, `saveCandidateGuidanceShortcuts` |
| Stage `tavern_stage_read` / `tavern_stage_write` | state, settings, assets, engine, history / update-settings, update-engine-config | `getStageRuntimeStatus`, `getAutoCastSettings`, `getCgGallery`, `getAssetEngineSettings`, `getStageModHistory`, `saveAutoCastSettings`, `saveAssetEngineSettings` |
| Plugin `tavern_plugin_read` / `tavern_plugin_write` | list, state, config, variables / update-config, set-variables | `getNarrativeDamperSettings`, `updateNarrativeDamperSettings`, `updateMvuPanelVariables`, `getSession`, `getCardVariableBindings`, whitelisted `callPluginHandler` handlers |

### Pointer conventions

- For cards whose `raw.spec` is `chara_card_v2` or `chara_card_v3`, content lives under `raw.data`. `tavern_card_outline` and `tavern_read_card` therefore address it as `/raw/data/…` (for example `/raw/data/description` or `/raw/data/character_book/entries/0/content`), and `tavern_read_card` defaults to `/raw/data/description`. Legacy cards stay at `/raw/…` (default `/raw/description`).
- `tavern_update_card` accepts a partial `patch` of card fields (for example `{ "creator_notes": "…" }`, `{ "character_book": { "name": "…", "entries": [...] } }`) and/or `rawOperations` whose paths are host-card paths such as `/data/extensions/regex_scripts/17/replaceString`.
- `patch.character_book` is a **whole-book replacement**. The host ignores `worldBookOperations` on this RPC path, so `{ "operations": [...] }` (without an `entries` array) is rejected with `METHOD_NOT_ALLOWED` before any host call or snapshot. Shrinking entry count (or setting it to `null`) is rejected unless `allowBookShrink: true` is passed explicitly; growth or same-size replacement is allowed.

## Write safety

- All writes go through the running host RPC (`updateCard`, `importCard` with `replacePath`, world-book/preset update methods). No tool writes `data/**` directly.
- `tavern_update_card` and `tavern_replace_card` require `expectedRevision` (and `tavern_undo_card` accepts it optionally). Reads return `revision` (integer or null) plus `revisionTracked`: pass the current integer for tracked cards, or `expectedRevision: null` only when the card is untracked. The server checks it locally against `data/card-projection-revisions.json` before touching the host and rejects stale or wrong-type writes with `REVISION_CONFLICT`, so rejected writes consume no host call and no snapshot slot. For an untracked card (`revision: null`, `revisionTracked: false`) pass `expectedRevision: null`; the server validates that locally and forwards the host baseline `0` (the host's `cardRevision()` returns 0 for missing entries and rejects null). After a successful write the host records a projection revision, so later reads show an integer and subsequent writes must use it. Every write receipt includes before/after bytes and summaries, `rawEqual`, `metaReset`, validation and warnings; `tavern_validate_card`, `tavern_export_card`, `tavern_diff_card`, `tavern_diff_card_payload` support verification, export and preview.
- Before every host write a full card snapshot is saved under the state directory with mode `0600`. If the host call fails, the just-created snapshot is removed.
- `tavern_replace_card` and `tavern_undo_card` require `confirm: true`; both accept `expectedRevision` and check it locally. `tavern_undo_card` takes a snapshot `stamp` (from `tavern_update_card`'s `snapshot`, or listed by `tavern_list_snapshots`) to pick an exact earlier state; otherwise it uses the latest snapshot.
- Known host limitation: undo/replace uses `importCard { replacePath }`, which rebuilds card metadata (`revisionHistory` cleared, `importedAt` reset). It restores raw content (`byteEqual` may be `false`), not original metadata bytes.
- Snapshots are full card JSON in plaintext (card-domain snapshots keep the same contract); they live in the user state directory and are pruned to the configured number per card. Domain resources use redacted snapshot envelopes under `<stateDir>/resource-snapshots/`; timestamps are strictly increasing even for same-millisecond saves.
- Expanded domain writes use the same guarded sequence: local scope/confirm/revision/secret checks reject before any host call or snapshot; snapshot failure aborts before the host write; RPC failure removes the just-created snapshot; post-write read-back verification failures keep the snapshot and return `verified: false` with warnings. Host resources without a host revision are tracked with a best-effort SHA-256 `stateRevision` and reported as `revisionTracked: false`.

## Development and tests

```sh
npm test                 # hermetic unit tests
npm run docs:check       # verify TOOLS.md + README tool list match tools/registry.js
npm run docs:write       # regenerate TOOLS.md + README tool section
DSH_TAVERN_LIVE=1 npm test # additionally runs read-only live smoke against the running host
npm run probe            # stdio initialize / tools-list / status
```

`test/fixes.test.mjs` covers v2/v3 content root and default pointers, path validation, the character_book guard, revision pre-checks, rollback snapshot cleanup, read-only RPC allowlist, undo guards, snapshot library behavior, and host auth/401/restart-rediscovery/timeout behavior against a local fake HTTP server.

Layout:

```text
index.js            stdio MCP server, config/state-dir resolution, tool dispatch
lib/host.js         discovery, auth cookie, timeout, retry/re-discover
lib/cardfile.js     card shell cache, path validation, content root, JSON Pointer
lib/snapshots.js    per-card pre-write snapshots (list/get/remove/prune)
lib/budget.js       32 KB response budget helpers
lib/cardops.js       validate/expected-write/diff helpers
tools/status.js     host status tool
tools/registry.js   single source of truth for tool registration + docs
tools/cards.js      card read/outline/search/update/replace/undo/snapshots/validate/export/diff
tools/resources.js  world book and preset tools
tools/observe.js    sessions/transcript/diagnostics/context/recall tools
tools/rpc.js        read-only allowlisted RPC escape hatch
tools/<domain>.js    domain modules (card-lifecycle, card-script, clues, conversation-settings, diagnostics, guide, memory, persona, plugins, preset-admin, regex, script, sidechat, skill, stage, transfer, workspace, worldbook-admin)
lib/plugin-adapters.js  stage/plugin allowlists and host adapters
lib/guards.js       scope, confirm, revision (incl. SHA-256 stateRevision fallback) and secret guards shared by domain tools
lib/resource-snapshots.js  redacted resource snapshot store
probe.mjs           stdio self-check
scripts/            tool docs generator (development only)
test/               hermetic unit tests and opt-in live smoke
```

## Snapshots and exports

Snapshots and exports live only in the user-level state directory (see `DSH_TAVERN_MCP_STATE_DIR`), never in Tavern directories. Only MCP writes create snapshots; direct file edits are outside this protection.

- Card snapshots: `<stateDir>/snapshots/<sha1(cardPath)[:16]>/<stamp>.json` (mode `0600`). `tavern_list_snapshots` reports `keep`, `count` and `totalBytes` without card contents so large cards (for example 5 MB x 10) can be managed.
- Resource snapshots: `<stateDir>/resource-snapshots/<sha1(domain:target:scope)[:16]>/<stamp>.json` with envelope `{ version, stamp, createdAt, domain, target, scope, revisionBefore, bytes, payload }` (mode `0600`, redacted payload, kept per target). `tavern_list_snapshots` also accepts `resource: { domain, target }` and returns metadata only.
- Exports: cards `<stateDir>/exports/`, presets `<stateDir>/exports/presets/`, world books `<stateDir>/exports/worldbooks/`, transfer bundles `<stateDir>/exports/transfer/`, diagnostics `<stateDir>/exports/diagnostics/`. Exports are read-only copies with hash-bearing names/summaries and do not create snapshots.

## License

MIT © 2026 BaiLuNuanKong. See [LICENSE](LICENSE).

This is an independent MCP client: it contains no copied or vendored source code from the upstream AGPL-3.0 `dsh-tavern` project and communicates with a running Tavern host only through its local HTTP RPC interface.