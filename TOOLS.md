# dsh-tavern-mcp 工具（55）

由 `scripts/generate-tools-doc.mjs` 生成，请勿手工编辑。修改工具后请运行 `npm run docs:write`。

## 状态（status，1）

- **`tavern_status`** — 酒馆宿主运行状态：pid/port、版本、runtimeGeneration、认证状态

## 卡片（cards，12）

- **`tavern_list_cards`** — 列出酒馆卡片目录（path/name/revision/revisionTracked），按 offset/limit 分页，单页不超 32KB。revision 为 null 表示该卡未被 revision 跟踪；写卡须传 expectedRevision:null。
- **`tavern_card_outline`** — 卡片字段目录：9 个文本字段字符数、alternate_greetings、character_book 条目、extensions 键、meta 摘要与当前修订号/revisionTracked；不返回正文。指针基准随卡布局：chara_card_v2/v3 为 /raw/data/...，旧式为 /raw/...。大卡按 32KB 预算分页，返回 totalFields 与 nextOffset。
- **`tavern_read_card`** — 按字段/JSON Pointer 分页读取卡内容；limit 默认 6000、上限 12000 字符，按字节预算二次收缩。默认 pointer 随卡布局：chara_card_v2/v3 为 /raw/data/description，旧式为 /raw/description。回执含 revision 与 revisionTracked。
- **`tavern_search_card`** — 在卡 JSON 的字符串叶子中搜索，返回 pointer 与命中前后片段（默认上限 20 条），超预算截断。回执含 revision 与 revisionTracked。
- **`tavern_update_card`** — 更新卡片字段；必须带 expectedRevision（整数；未被修订跟踪的卡 revision:null 时只能传 null）。先读后改、本地与宿主双重校验，写前自动快照，失败时回滚快照。返回写后回执：bytesBefore/After、rawEqual（与预期 raw 的深度比对）、metaReset、metaBefore/After、summaryBefore/After、validation 与 warnings。patch/rawOperations 指针以卡根为基准（rawOperations 用 /data/...）。注意 patch.character_book 是整本替换（需完整 entries 数组）；误传 {operations:[…]} 会被拒绝；条目数下降须显式 allowBookShrink:true。返回的 snapshot 可传给 tavern_undo_card 的 stamp 作精确还原点。
- **`tavern_replace_card`** — 整卡替换（经宿主 importCard replacePath，宿主会重建 meta：revisionHistory 清空、importedAt 重置）；必须 confirm:true 且带 expectedRevision（整型，未跟踪卡为 null），写前自动快照，失败时回滚快照。返回 bytesBefore/After、rawEqual、metaReset、metaBefore/After、summaryBefore/After、validation 与 warnings。仅用于快照恢复/整卡重写。
- **`tavern_list_snapshots`** — 列出某张卡的本地写前快照（stamp、字节数，不返回卡正文），并给出 keep 上限、count 与 totalBytes；stamp 可传给 tavern_undo_card 作精确还原点。仅 MCP 写入会产生本地快照，直接改盘不在保护范围内。也可用 resource:{domain,target} 列出领域快照的元数据（不返回 payload 正文）。
- **`tavern_undo_card`** — 取自有快照经宿主 replacePath 通道恢复卡片；必须 confirm:true，可带 expectedRevision 防并发覆盖（未跟踪卡用 null）。默认最近一份，可用 stamp 指定更早的快照（update/replace 返回的 snapshot 字段）。返回 byteEqual/rawEqual/metaReset、metaBefore/After、summaryBefore/After、validation 与 warnings。已知限制：宿主重建 meta（revisionHistory 清空、importedAt 重置），仅内容级还原；metaReset 标明 meta 变更。
- **`tavern_validate_card`** — 只读校验卡片结构与常见内容损坏（v2/v3 内容根、危险键、世界书条目 id/keys/content、character_book 误放于顶层、regex_scripts 与 tavern_helper 形状），返回 valid/errorCount/warningCount/issues/summary。不调用宿主 RPC、不写文件。
- **`tavern_export_card`** — 只读导出卡片副本到本地 MCP stateDir 下的 exports/ 目录（不写酒馆数据目录、不调用宿主 RPC）。format: raw（默认，仅卡片 raw 内容）或 shell（工作区外壳）。返回绝对路径、bytes、sha256、revision/revisionTracked。
- **`tavern_diff_card`** — 只读比较当前卡与本地旧快照（默认最近一份，可用 stamp 指定）；对照字段、世界书条目（按 id 或索引匹配）、extensions 键、regex_scripts 与 tavern_helper 的变化，摘要超 32KB 预算会截断明细但保留计数。无快照返回 ok:false。不调用宿主 RPC。
- **`tavern_diff_card_payload`** — 只读比较当前卡与候选 payload（原始 ST 卡对象、工作区外壳或 {kind:"text",text} JSON），预览写入前变化：字段、世界书条目（按 id 或索引匹配）、extensions 键、regex_scripts、tavern_helper 与计数。png/charx 不能静态比较（METHOD_NOT_ALLOWED）。超 32KB 预算截断明细保留计数。不调用宿主 RPC。

## 资源（resources，7）

- **`tavern_list_worldbooks`** — 列出世界书目录（source/name/revision/条目数），单页不超 32KB。
- **`tavern_get_worldbook`** — 读取世界书。source=路径或 {kind:'standalone',path}/{kind:'card',cardPath}；ifRevision 相同返回 unchanged:true；条目按 entryOffset/entryLimit 分页（默认 10，最大 50）。
- **`tavern_update_worldbook`** — 修改世界书（updateWorldBook，lean 响应）。update={name?,description?,scanDepth?,tokenBudget?,recursiveScanning?,channel?,operations?}；operations: add/update/delete，ref='entry:N'，≤20 条。写前自动全量快照到 .state。宿主无乐观锁参数，改前请先 get_worldbook 确认 revision。
- **`tavern_list_presets`** — 列出预设目录（path/name/revision/条目数），单页不超 32KB。
- **`tavern_get_preset`** — 读取预设。小预设全量返回；大预设返回条目摘要窗口（entryOffset/entryLimit，默认 20，最大 100），用 entryKey+offset/limit 读单条全文（clipText 分页）。revision 为预设文件 sha256，move_preset_entry 需要它。
- **`tavern_update_preset_entry`** — 修改预设条目内容（updatePresetEntry）。patch 白名单：name/role/content（宿主另支持 enabled，本工具按任务书禁用；id/phase/regex 一律拒绝）。ifMatch=条目内容 sha256 可选乐观锁。写前自动全量快照。
- **`tavern_move_preset_entry`** — 移动预设条目（movePresetEntry）。phase=front|middle|back；beforeEntryKey='' 表示段尾；revision 必填（get_preset 返回的 sha256）。写前自动全量快照。

## 观察（observe，5）

- **`tavern_list_sessions`** — 列出酒馆会话（id/卡名/模式/更新时间），offset/limit 分页，单页不超 32KB。
- **`tavern_transcript`** — 读取会话剧情记录（getStoryTranscript）。from=historyFrom 起点；服务端窗口固定 120 条，超预算自动截断并给 nextFrom。
- **`tavern_session_diagnostics`** — 导出会话诊断报告（exportSessionDiagnostics）。text 为 JSON 字符串，offset/limit 分页读取。
- **`tavern_request_context`** — 读取会话最近一次模型请求上下文（getLatestRequestContext）。scope=foreground|background；超预算自动裁剪。
- **`tavern_recall_log`** — 读取世界书召回日志（getWorldBookRecallLog）。limit 截断日志条数；超预算自动裁剪。

## RPC（rpc，1）

- **`tavern_rpc`** — 只读逃生口：转发白名单内的只读宿主 RPC 方法；默认拒绝未知方法、所有写方法与破坏性方法（写操作请用 tavern_update_* / tavern_replace_card / tavern_undo_card）。超 32KB 会裁剪并提示改用专用分页工具。

## 正则（regex，2）

- **`tavern_regex_read`** — 读取正则库/预览正则（宿主只读 RPC）。动作：get 读取 global 或 session 作用域的全局/预设/卡正则与覆盖层，按 offset/limit 分页并受 32KB 预算约束，条目截断会标记 truncated/warnings；preview 预览文本替换结果，不写入、不建快照。必须显式传 scope（global 或 session；session 还需 sessionId）。敏感字段和凭据型文本会脱敏。
- **`tavern_regex_write`** — 写入正则库/会话覆盖开关（宿主 RPC 薄包装）。动作：write-global 整表写入全局正则；import-global 导入全局正则；set-override 设置会话单条正则覆盖；set-overrides 批量设置覆盖（bulk）。所有动作必须显式 scope 与 expectedRevision（64 位小写 sha256，来自 tavern_regex_read）；global 写及 bulk 覆盖必须 confirm:true。写前校验 revision 并在 stateDir/resource-snapshots 下保存脱敏快照，失败会删除快照；写后重读校验，未通过时返回 verified:false 与 warnings 并保留快照。宿主不支持的自动撤销返回 undoSupported:false。禁止写入密钥/凭据字段，禁止直接写 Tavern 目录。

## 卡片生命周期（card-lifecycle，2）

- **`tavern_card_import`** — 人物卡导入生命周期（仅 global）。action=preview：预览文本/JSON payload 或本地 PNG/CHARX 文件，解析人物卡摘要并签发绑定内容、名称与有效期的 previewToken，不写资源、不建快照、不调用宿主；action=apply：必须 confirm:true、expectedRevision:null 与未过期的 previewToken，先由宿主快照再经宿主 RPC importCard 写入并回读验证。PNG/CHARX 不接受远程 URL 或内联二进制 payload，只接受本地路径。
- **`tavern_card_admin`** — 人物卡管理动作（仅 global，全部需要 confirm:true 与匹配目标状态的 expectedRevision）：duplicate 复制人物卡（不修改源卡，写前快照源卡）；delete 删除人物卡并校验已移除；organize 整理卡片标签/星标/显示名（写前快照标签与修订，写后重读校验）；set-cover 设置 PNG 封面（卡 JSON 不变，写前快照，写后回读校验）。所有写入仅通过宿主 RPC，不直接写 Tavern 资源目录。

## 卡片脚本（card-script，2）

- **`tavern_card_script_read`** — 只读查看人物卡的 Tavern 卡片脚本（helper scripts）。action=list 分页列出脚本元数据（不返回源码，包含 muted 等状态）；action=source 按 ref+id 分页读取脚本源文本。仅支持 scope=card，且 sessionId 解析到的人物卡必须与 card 一致；列表与源文均按 30720 字节响应预算分页/截断（nextOffset/truncated）。
- **`tavern_card_script_write`** — 写入人物卡脚本相关状态。action=replace 用完整 SillyTavern 人物卡对象 payload 整体替换宿主卡片（对应宿主 replaceScriptCard；必须 confirm:true、expectedRevision 与写前卡片快照，写后重读校验并报告 rawEqual/verified/warnings）；action=set-muted 开关某脚本在宿主本机的 muted 偏好（不修改卡片文本；同样需要 expectedRevision 与写前快照并写后重读验证）。仅支持 scope=card，sessionId 必须解析到同一 card；不支持 rawOperations/patch 旁路，宿主写入失败会删除本次快照。readback 校验按语义比较核心字段（宿主托管的 character_book/dsh_tavern 规范化会以 warning 说明并保持 verified:true，rawEqual 仍报告严格相等）；注意宿主 replaceScriptCard/setCardScriptMuted 当前忽略 expectedRevision，因此 expectedRevision 仅为本地准入检查，不能防止写前检查和宿主写入之间的并发修改。

## 对话设置（conversation-settings，2）

- **`tavern_conversation_settings_read`** — 读取本局/全局对话设置（仅宿主只读 RPC，不写入、不触发候选或游玩回合）。动作：get-background-model（scope=session 且传 sessionId）读取当前会话后台模型、后台任务、联网/候选 Tab/剧情工具调用开关、禁用前台工具及可选大数组；get-candidate-prefs（scope=global）读取候选挑选/关闭/自动生成偏好；get-guidance-shortcuts（scope=global）读取故事/剧本快捷指令。必须显式传 scope 且按动作匹配作用域。大数组默认按 offset/limit 裁剪（也可用 field 单独分页读取某个数组），响应限制在 30720 字节；返回 stateRevision 计算的 revision（best-effort）并脱敏敏感字段。
- **`tavern_conversation_settings_write`** — 修改对话设置（经宿主 RPC；写前保存资源快照，写后重读校验，失败如实报告 verified/warnings）。动作：set-background-model（scope=session 且传 sessionId）修改本局背景模型、后台任务或非密钥开关，至少提供一个可写字段，需 expectedRevision，不启动候选或游玩回合；save-guidance-shortcuts（scope=global 且 confirm:true）保存故事或剧本快捷指令，参数为 mode、items（字符串数组；null 重置该模式为默认）、expected（该模式当前列表 CAS 期望），需 expectedRevision。宿主没有原子 revision 锁，revision 为 MCP best-effort 状态修订号；密钥/凭据字段禁止写入，非法参数在调用宿主前拒绝。

## 诊断（diagnostics，1）

- **`tavern_diagnostics`** — 诊断与日志导出（只读宿主 RPC，日志导出会脱敏写入 MCP 状态目录）：action=inventory 读取会话清单（可加 scope=session + sessionId 筛选），compatibility 查看宿主兼容性，patch-status 查看会话补丁状态，patch-client 分页读取补丁客户端源码，export-logs 导出脱敏日志（必须 scope=session + sessionId，返回路径、字节数与 sha256，不返回日志正文）。必须显式指定 action 与 scope；不会修改 Tavern 数据或资源。

## 指导方案（guide，2）

- **`tavern_guide_read`** — 读取 Tavern Guide 指导方案库或当前会话的本局指导（宿主只读 RPC）。动作：list 读取指导方案列表或本局指导列表，按 offset/limit 分页并受 30720 字节响应预算约束，条目/文本截断会标记 truncated、guidesTruncated 与 warnings；get 读取指定方案或本局指定指导（scope=global 用 id；scope=session 用 id 或 index）。必须显式传 scope（global 或 session；session 还需 sessionId）。返回的 revision 由服务端基于读取状态计算（宿主 Guide RPC 不提供原生 revision），用于写操作 expectedRevision；敏感字段与凭据型文本会脱敏。
- **`tavern_guide_write`** — 写入 Tavern Guide 指导方案库或当前会话本局指导（仅经宿主 RPC，不直接写盘）。动作：save（scope=global 修改现有方案名称/内容；scope=session 把本局指导另存为全局新方案）、delete（scope=global 删除方案）、load-session（把全局方案载入当前会话，合并去重）、add-session（向当前会话追加一条指导）、remove-session（从当前会话删除一条指导，按 id 或 index）。必须显式传 scope（global 或 session；session 还需 sessionId），并传 expectedRevision（来自 tavern_guide_read 的 revision；宿主无原生 revision，写前校验）。save、delete、load-session、remove-session 需 confirm:true；add-session 为非破坏性追加。写入前保存写前快照（失败自动清理，写后重读校验失败则保留），写后重读校验并如实返回 verified/warnings；宿主无自动回滚 RPC（undoSupported:false）。响应受 30720 字节预算约束。

## 记忆（memory，2）

- **`tavern_memory_read`** — 读取改卡记忆（宿主只读 RPC getCardMemory）：返回当前卡片会话的偏好列表与经验分页，并附带 revision/revisionTracked。必须显式传 scope=card、合法卡片路径 cards/<name>.json 与必填 sessionId；调用前先用 getScriptCard 校验该 sessionId 确实绑定到所请求的卡片，不匹配返回 METHOD_NOT_ALLOWED。经验按 offset/limit 分页，整体响应受 32KB 预算约束，截断会标记 truncated/warnings；敏感字段名和凭据型文本会脱敏，不写入、不建快照。
- **`tavern_memory_write`** — 写入改卡记忆（宿主 RPC changeCardMemoryPreference / changeCardMemoryExperience）。动作：set-preference 需显式 operation=add/replace/remove 及 content/oldText；record-experience 需显式 operation=save/archive 及 title 等值（archive 需 id）。破坏性操作 set-preference(remove) 与 record-experience(archive) 必须显式传 confirm:true，否则在所有宿主调用前返回 METHOD_NOT_ALLOWED。必须显式传 scope=card、合法 card、绑定该卡片的 sessionId（getScriptCard 校验）与 expectedRevision；写前保存资源快照，写后重读校验并如实返回 verified/warnings；undoSupported 为 false（快照不是自动撤销）。拒绝写入密钥类字段，错误与回执会脱敏。

## 人设（persona，2）

- **`tavern_persona_read`** — 读取玩家设定（玩家扮演的人设，global）与卡片性格（宿主全局共享的 cardPersonas 角色性格库；scope=card 的 card 路径仅用于 MCP 快照作用域，不隔离读写数据，不同 card 路径可能看到同一库）。action=list-player/get-player 必须 scope=global；list-card/get-card 必须 scope=card 且 card 为合法 cards/<name>.json 路径。列表支持 offset/limit 分页；响应超过 30720 字节时截断超长文本并附带 *Truncated/*Length 标记与 nextOffset。revision 来自 stateRevision（sha256），宿主读接口不追踪版本，仅用于后续写前 best-effort 校验。
- **`tavern_persona_write`** — 保存/删除玩家设定与卡片性格。save-player/delete-player 必须 scope=global 且 confirm:true；save-card 必须 scope=card 与合法 cards/<name>.json 路径（更新已有条目无需 confirm，按 name/text 调用宿主 rename/save，例如新建条目仅发送 name）；delete-card 属于破坏性删除，必须 scope=card 且 confirm:true。卡片性格读写作用于宿主全局共享的 cardPersonas 库；card 路径仅用于 MCP 快照作用域，不隔离数据且不同 card 路径不共享快照。所有写操作必须携带 expectedRevision（来自 tavern_persona_read；仅新建条目用 null，目标已存在则 REVISION_CONFLICT）。宿主 managePlayerPersona/manageCardPersona 不接收 revision，因此按 stateRevision 做写前本地 best-effort 校验；写前在资源快照保存完整库，写后重读校验，校验失败保留快照并在 warnings 中说明；宿主写失败且零步写入生效时移除快照，若多步写入已有部分生效则保留快照并在错误中说明供人工恢复。persona 快照不自动回滚（undoSupported:false）。

## 插件（plugin，2）

- **`tavern_plugin_read`** — 只读查询已白名单化的酒馆插件（narrative-damper、fate-dice、plot-compass、side-director）与会话消息滑条变量（variables）。必须显式指定 scope（global/session/card），card 需合法 cards/<name>.json 路径。动作：list=列出白名单插件（零宿主调用）；state/config=按插件白名单 handler 只读（narrative-damper 走核心设置 RPC）；variables 仅支持 scope=session：经 getSession 投影读取目标消息滑条的 variables 对象并分页（默认最新消息及当前滑条，可用 messageId/swipeId 指定）。宿主未暴露 global/card 变量值，getCardVariableBindings 只是卡片资源绑定元数据，因此 variables 拒绝 global/card。密钥字段一律脱敏为 {set:boolean}；不安装/启用/禁用/移除插件，不掷骰、不推进回合、不触发演出或生成。
- **`tavern_plugin_write`** — 修改白名单插件已有非密钥配置（update-config）或整对象替换会话消息滑条变量（set-variables）。必须显式 scope（global/session/card）、expectedRevision；scope=global、全局配置类插件写入（narrative-damper、fate-dice 全局设置）以及所有 set-variables 都必须 confirm:true。set-variables 仅支持 scope=session，向 updateMvuPanelVariables 传 option.type=message 及目标 messageId/swipeId，variables 是整对象替换（省略的旧键会删除），宿主未暴露 global/card 变量写入路径。严禁写入任何密钥/令牌字段；不支持安装/启用/禁用/移除插件、发送消息、掷骰或触发回合/生成。写前保存快照，写后只重读声明的目标路径/整个目标对象校验并如实报告 verified/warnings（宿主归一化时报告 false 并保留快照）；快照不会自动撤销（undoSupported:false）。

## 预设（preset，1）

- **`tavern_preset_admin`** — 预设生命周期管理（action: import/export/delete/rename/select/apply-session/preview-conversion）。必须显式 scope：global 操作预设库文件，session 仅用于 apply-session 并需 sessionId。仅通过宿主 RPC；宿主缺失方法返回 METHOD_NOT_ALLOWED，不做磁盘直写兜底。import 新建要求 expectedRevision:null 且 confirm:true；删除/重命名/选择及应用到会话要求 confirm:true 与 expectedRevision；export 只写入 MCP stateDir/exports/presets 且不建快照；preview-conversion 只读、无需 confirm/revision。写入前保存资源快照，写后重读校验并如实返回 verified/warnings；响应不超过 30720 字节。

## 剧本（script，2）

- **`tavern_script_read`** — 读取酒馆剧本库（作用域 global 或 session；session 仍在全局资源库并透传 sessionId）。action=list 分页列出 materials/ 下可读剧本摘要（过滤二进制/非剧本资源）；action=info 按 path（materials/... 或 scripts/...）或 cardPath（cards/*.json 已绑定剧本）读取剧本摘要与 revision；action=source 按 path（materials/...）读取剧本文本并支持 offset/limit 字符分页，优先宿主 getResource RPC，无该能力时回退只读资源文件分页并标记 sourceOrigin=resource-file。响应通常包含 total/nextOffset/done/truncated 与 revision；revision 为本地 stateRevision（revisionTracked:false）。单页响应对齐 30720 字节预算。
- **`tavern_script_write`** — 写入酒馆剧本库（必须显式 scope、confirm:true 与 expectedRevision；所有写入仅经宿主 RPC，不直接写磁盘）。action=import 从 payload {name,text} 导入剧本文本（通用库走 importSource；提供 cardPath 时走 importScript 导入到该角色卡，expectedRevision:null 仅用于新建/未绑定）；action=bind 将 cardPath 绑定到 path（materials/... 或 scripts/...；session 必须提供 sessionId）；action=unbind 通过宿主 deleteScript 解除 cardPath 当前绑定；action=delete 通过宿主 deleteResource 删除 materials/... 剧本资源。写前保存资源快照（失败自动移除），写后重读校验并返回 verified/changed；宿主无原生 revision，使用本地 stateRevision（revisionTracked:false，best-effort）并在 warnings 说明未验证项；undoSupported:false。

## Skill（skill，2）

- **`tavern_skill_read`** — 读取酒馆 Skill 库（只读）：支持 action=list 列出全局 Skill 摘要（宿主 listSkills），action=get 读取单个 Skill 内容与参考文件清单（宿主 getSkill，支持大文本分页与 referencePath），action=defaults 读取写作默认启用设置（global=getDefaultWritingSkills，session=getConversationWritingSkills），action=assignments 读取全局角色分配（从 listSkills 摘要派生）。每个动作必须显式传 scope；宿主不提供卡片/会话范围的库查询时必须 METHOD_NOT_ALLOWED；宿主不返回 revision 时使用 stateRevision 本地计算并标记 revisionTracked:false；响应控制在 30720 字节内，超限时截断/分页并给出 warnings。
- **`tavern_skill_write`** — 写入酒馆 Skill 库（高风险写操作）：action=edit 编辑已有 Skill 内容/参考文件（editSkill）；action=import 导入 SKILL.md 文本或 zip base64（importSkill，冲突需 overwrite:true）；action=delete 删除 Skill（deleteSkill）；action=assign 设置卡片/前台/后台角色分配（assignSkill）；action=set-default 切换写作默认启用（global=setDefaultWritingSkill，session=setConversationWritingSkill）。所有写动作必须显式传 scope 和 expectedRevision（仅新建/import 目标不存在时用 null）；scope=global 以及 delete/import 必须 confirm:true；所有写前保存资源快照、失败回滚清除快照、写后回读校验并如实返回 verified/changed/revisionTracked:false/warnings/undoSupported:false；宿主不支持的动作或作用域返回 METHOD_NOT_ALLOWED，不接受任何密钥字段。

## 舞台（stage，2）

- **`tavern_stage_read`** — 只读查询舞台状态、自动选角/演出设置、CG 素材列表、舞台引擎配置与历史回合记录。必须显式指定 scope（global 或 session；history 仅支持 session）。密钥类字段（apiKey/token/secret 等）会脱敏为 {set:boolean}，不返回明文；大响应会按 30720 字节预算裁剪并标记 truncated。不生成素材、不触发演出或回合推进。
- **`tavern_stage_write`** — 修改舞台已有非密钥配置：update-settings 改自动选角全局设置（enabled/level/sprites/voices/music），update-engine-config 改舞台引擎非密钥配置（stageToggles/dialogue/dialogueTheme/dialogueThemes/directorModel/dimensions/actionCaps/judge 等）。底层均为宿主的全局设置，scope=session 只标注会话上下文、不隔离数据，因此必须显式 scope（global 或 session）、expectedRevision 与 confirm:true；只接受 schema 声明的 patch 字段。不写入任何密钥字段，不启停生成、不上传素材、不触发回合。写前保存快照，写后重读校验；快照不会自动撤销（undoSupported:false）。

## 迁移（transfer，3）

- **`tavern_transfer_read`** — 读取导出/导入迁移目录与进度（仅 global 作用域）。action=catalog 返回迁移目录并按 items 分页（offset/limit，可选 kind 过滤）；export-progress 需 exportId；import-progress 需宿主 token 或 previewToken。所有读取都只走宿主 RPC，超预算自动截断。
- **`tavern_transfer_export`** — 导出迁移包、SillyTavern 迁移脚本或设置包（仅 global 作用域，必须 confirm:true）。只写入 MCP 状态目录 stateDir/exports/transfer/ 下，返回绝对路径、bytes、sha256，不回传大正文；设置包导出前会脱敏疑似密钥字段。
- **`tavern_transfer_import`** — 预览、应用或撤销导入（仅 global 作用域）。preview 绑定内容 hash、expectedRevision 与 15 分钟有效期返回 previewToken，零快照零写入；contentHash 绑定宿主预览摘要而非压缩包原始字节；apply 必须 confirm:true、匹配 previewToken + expectedRevision，写前保存脱敏资源快照（不含旧资源完整内容，不可独立还原完整旧状态），经宿主 RPC 写入并重读验证；undo 仅 transfer-bundle 宿主支持，响应标注 undoSupported。

## 工作区（workspace，1）

- **`tavern_workspace_read`** — 只读查看资源工作区（resources 目录）内的文件与目录，不写入、不调用写接口。动作：list 列出目录（分页）；read 读取文件内容（文本按字节分页并受 30720 字节响应预算约束；二进制文件需显式 encoding=base64 且单页最大 16KB 原始字节）；stat 查看条目大小/类型/sha256。必须显式传 scope=global。拒绝绝对路径、反斜杠、.. 路径段与符号链接逃逸。

## 世界书（worldbook，1）

- **`tavern_worldbook_admin`** — 世界书生命周期管理（按宿主 RPC 适配）：import 新建独立世界书（global，仅创建 expectedRevision:null 且必须 confirm:true）；export 只读导出到 MCP stateDir/exports/worldbooks（global/session/card，不写酒馆目录、不建快照）；delete 删除独立或内嵌世界书；rename 重命名独立世界书；bindings/bind/unbind 替换、添加或解除会话/人物卡世界书绑定；set-global 切换独立世界书的全局启用。所有操作必须显式传 scope（global|session|card）；写入需要 expectedRevision，删除/全局写入等破坏性动作还必须 confirm:true。绑定无宿主 revision，使用 stateRevision 虚拟修订并如实标记 revisionTracked:false。写前保存资源快照，写后重读校验并返回 verified/warnings；宿主缺少对应方法时返回 METHOD_NOT_ALLOWED，绝不直接写盘。

## 旧版 skill 名称对照

旧版 skill 说明使用下列名称，请映射到当前 MCP 工具：

| 旧名称 | 当前工具 | 说明 |
| --- | --- | --- |
| `replace_card_text` | `tavern_update_card` | 局部字段 / rawOperations 编辑，写入前自动快照 |
| `validate_card` | `tavern_validate_card` | 只读结构校验（issues/summary） |
| `restore_card` | `tavern_undo_card` | 按 stamp 恢复写前快照；必须 confirm:true |
| `copy_card` | `tavern_export_card` | 将 raw 或 shell 卡片字节复制到 stateDir/exports |

## 修订契约

- 读取返回 `revision`（整数或 null）与 `revisionTracked`（布尔值）。
- 写入必须提供 `expectedRevision`：已跟踪卡片传当前整数；仅未跟踪卡片（`revision` 为 null / `revisionTracked:false`）传 `null`。
- 不匹配（包括对未跟踪卡片传 0，或对已跟踪卡片传 null）会在本地以 `REVISION_CONFLICT` 失败，宿主调用次数为零，也不写入快照。
- `tavern_update_card` 在内部先本地校验 `expectedRevision:null`，再向宿主发送基线 `0`，因为宿主把未跟踪的投影修订计算为 0 并拒绝 null。写入成功后宿主会记录投影修订，此后读取返回整数。
