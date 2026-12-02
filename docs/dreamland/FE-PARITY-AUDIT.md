# 心动梦境 · 前端现状与挂载点审计（FE-PARITY-AUDIT）

> 作者：dl-fe-scout（team `aigx-st-card-parity`）
> 任务：为「补齐 SillyTavern 角色卡能力」摸清现有前端代码挂载点。**只读审计，未改任何 `frontend/src`。**
> 行号基于 2026-12-02 工作区快照（`main` 分支，HEAD + 他人未提交改动）。
> 上游格式侦察见同目录 `SCOUT.md`（ST v2/v3/PNG 规格），本文件只做**本仓现状**定位。
>
> 读者：dl-architect（蓝图）、dl-core / dl-rust（实现）、dl-verifier（验收）、lead（拍板）。

---

## 0. 一页纸结论

| 维度 | 现状 | 对本轮补齐的含义 |
|---|---|---|
| 卡片格式 | 只认 **JSON**（v2 `data` 包裹 / v1 顶层平铺 / AIGX 自身导出），**不支持 PNG tEXt、不支持 v3 `assets`** | PNG 导入导出、v3 都是**新增**，无现有挂载点 |
| 导入入口 | 单文件 `<input type=file accept="application/json,.json">`（隐藏）→ `FileReader.readAsText` → `JSON.parse` → 单卡/数组逐张 `fromCharacterCard` | PNG 需改为读 ArrayBuffer + 扫 chunk；拖拽目前**完全没有** |
| 导出入口 | 每张卡一个按钮 → `Blob(JSON)` → `<a download>.json` | PNG 导出需改为「带图卡」写 chunk；无批量导出 |
| 字段保真 | `toCharacterCardV2` 写死 `post_history_instructions:''`、`creator:'AIGX 心动梦境'`、`character_version:'1.0'`；`fromCharacterCard` **完全不读** `post_history_instructions / creator_notes / creator / character_version / group_only_greetings / depth_prompt / talkativeness / fav / assets` | 字段丢失点集中在这两个函数 + `CardV2Data` 接口 |
| 服务端 schema | `DreamCharacterCard` 有 16 个固定字段 + `character_book: Option<Value>`；**无** post_history/creator_notes/depth_prompt/talkativeness/fav 等 | **需扩 schema**（或加 `extensions: Option<Value>` 兜底） |
| 卡片管理 | 有「新建/编辑/删除/恢复示例/组队/重开/搜索/标签」；**无收藏、无复制、无批量导入 UI（导入已支持数组但无多选/拖拽）** | 收藏/复制/批量都是新增 UI |
| Personas | **全仓无 persona 概念**（grep 无命中）；`{{user}}` 宏在 `composeSystemPrompt` 中未替换 | Personas 是全新能力，需新模块 |
| 测试基线 | `lib/dreamland.test.ts` = **22 个 describe / 72 个 it**；`pages/Chat.test.tsx` = 9 个 it（含 3 个 dreamland 相关）；**无 Dreamland 页面单测、无 e2e** | 新能力需扩单测；PNG/v3 需新测试文件 |

**最关键的两个隐性事实（容易踩）：**
1. **世界书注入在生产里没接线**：`selectLoreEntries` / `composeSystemPrompt(opts.loreEntries)` 有实现也有单测，但 `Dreamland.tsx` 调 `composeSystemPrompt(c)` **不传 opts**（:220），Chat 发送时也只读会话级 `systemPrompt` 字符串（Chat.tsx:743-747）——**运行时 lore 永远不会被选中注入**。要补「运行时按最近消息触发世界书」，挂载点在 Chat 发送路径，不在 Dreamland。
2. **服务端 `default_id` 与 `setDefaultOnServer` 前端未消费**：`loadCharactersFromServer` 返回 `defaultId`，但 `Dreamland.tsx:92` 只解构 `{available, items}`，丢弃 `defaultId`；`setDefaultOnServer` 全仓**无调用方**。即「默认开场角色」后端能力前端是死的。

---

## 1. `frontend/src/lib/dreamland.ts` 全部导出 API 清单（936 行）

> 文件头注释（:1-15）明确设计取向：对齐 ST **卡片格式**与**提示词装配顺序**；世界书「先留字段不消费，免得导入丢数据」。

### 1.1 常量 / 类型

| 导出 | 位置 | 值 / 结构 | 行为要点 |
|---|---|---|---|
| `DREAMLAND_KEY` | :18 | `'aigx_dreamland_characters'` | localStorage 卡库键（本机，不做账号同步） |
| `DREAMLAND_PROMPT_KEY` | :26 | `'aigx_dreamland_prompt'` | Dreamland→Chat 一次性交接键（R6 收敛） |
| `ACTIVE_SESSION_KEY` | :28 | `'aigx_playground_active'` | Chat 活动会话键 |
| `SESSION_BINDING_PREFIX` | :407 | `'aigx_dreamland_session:'` | 会话绑定键前缀，键 = `前缀+sessionId` |
| `LoreEntry` (interface) | :37-60 | `keys/secondary_keys/content/enabled/insertion_order/case_sensitive/constant/selective/position('before_char'\|'after_char')/comment?/extensions?` | v2 直字段子集；ST 私有高级字段收进 `extensions` 保真 |
| `CharacterBook` (interface) | :69-72 | `{ entries: LoreEntry[]; [key: string]: unknown }` | v2 `character_book`；顶层其余字段（scan_depth/extensions…）保真 |
| `DreamCharacter` (interface) | :75-96 | 见 §1.4 | AIGX 侧形态（v2 子集 + 展示元数据） |
| `EMPTY_CHARACTER` | :99-111 | `Omit<DreamCharacter,'id'\|'createdAt'\|'updatedAt'>` | 新建弹窗默认值 |
| `SAMPLE_CHARACTERS` | :116-293 | 8 张内置卡（温言/沈砚/艾莉丝/陆见川/NOVA-7/阿棠/江雪/林知夏） | 覆盖 8 题材；3 张带备用开场白、1 张带世界书 |
| `DreamlandApiLike` (interface) | :337-342 | 4 个可选方法（list/upsert/delete/setDefault） | lib 零依赖：页面传 `api`、单测传桩 |
| `SessionCharacterBinding` (interface) | :410-417 | `sessionId/characters[{id,name,avatar}]/systemPrompt/updatedAt` | 会话级绑定（切会话不串味） |
| `REVERSE_CARD_PROMPT` | :873-877 | 字符串常量 | 反推卡的 system prompt |

### 1.2 存储函数

| 导出 | 位置 | 签名 | 行为 |
|---|---|---|---|
| `loadCharacters` | :304-314 | `() => DreamCharacter[]` | 读 localStorage；坏 JSON/非数组→`[]`；`filter(isCharacter).map(normalizeCharacter)`（坏记录逐条跳过） |
| `saveCharacters` | :316-322 | `(items) => void` | 整表 `JSON.stringify` 写入；异常静默（配额/隐私模式） |
| `loadCharactersFromServer` | :349-364 | `(apiLike) => Promise<{available, items, defaultId}>` | 端点可用→覆盖写缓存并返回；不可用/抛错→`{available:false, items:[], defaultId:''}`，缓存保留 |
| `pushCharacterToServer` | :367-375 | `(apiLike, card) => Promise<void>` | fire-and-forget，端点缺/抛错静默 |
| `deleteCharacterOnServer` | :378-386 | `(apiLike, id) => Promise<void>` | fire-and-forget |
| `setDefaultOnServer` | :389-397 | `(apiLike, id) => Promise<void>` | fire-and-forget；**全仓无调用方**（见 §0 事实 2） |
| `loadSessionBinding` | :424-450 | `(sessionId) => SessionCharacterBinding \| null` | 坏 JSON/形状非法→`null` |
| `saveSessionBinding` | :453-459 | `(binding) => void` | 隐私模式静默 |
| `clearSessionBinding` | :462-469 | `(sessionId) => void` | 删会话时清绑定 |
| `resolveSessionSystemPrompt` | :476-483 | `(sessionId, fallback{enabled,prompt}) => string` | 优先会话级 binding；无则回退全局 config |

### 1.3 归一 / 筛选函数

| 导出 | 位置 | 签名 | 行为 |
|---|---|---|---|
| `normalizeLoreEntry` | :498-546 | `(raw) => LoreEntry` | 兼容 v2 直字段与 ST UI 形态（`disable`/`order`/数字 `position`/`key`/`keysecondary`）；绝不 throw，缺省按 v2 默认值 |
| `normalizeCharacterBook` | :555-572 | `(raw) => CharacterBook \| undefined` | `entries` 数组或对象 map 都转数组；空 book→`undefined` |
| `normalizeCharacter` | :575-599 | `(input) => DreamCharacter` | 字符串字段兜底 `''`；`tags` 过滤；`alternateGreetings`/`characterBook` 内部归一；**注意**：`characterBook` 之外的未知字段全部丢弃 |
| `filterCharacters` | :911-921 | `(items, query, tag) => DreamCharacter[]` | query 匹配 name/tagline/description/personality/tags（小写 includes）；tag 精确匹配 |
| `collectTags` | :924-936 | `(items) => string[]` | 去重、保持首次出现顺序 |

### 1.4 `DreamCharacter` 字段（:75-96）—— 与 ST v2 的对应

| AIGX 字段 | ST v2 来源 | 备注 |
|---|---|---|
| `id` | 无（AIGX 私有） | 同 id 导入=覆盖 |
| `name` | `data.name` | 必填（无 name 视为认不出） |
| `avatar` | `extensions.dreamland_avatar` | emoji 或图片 URL |
| `tagline` | `extensions.dreamland_tagline` | AIGX 私有（一句话人设） |
| `description` | `data.description` | |
| `personality` | `data.personality` | |
| `scenario` | `data.scenario` | |
| `firstMessage` | `data.first_mes` | |
| `exampleDialogue` | `data.mes_example` | |
| `systemPrompt` | `data.system_prompt` | |
| `tags` | `data.tags` | |
| `alternateGreetings` | `data.alternate_greetings` | 备用开场白 |
| `characterBook?` | `data.character_book` | 世界书 |
| `createdAt/updatedAt` | 无（AIGX 私有） | ms 时间戳 |

**缺失字段（v2 有、DreamCharacter 无）**：`post_history_instructions`、`creator_notes`、`creator`、`character_version`、`group_only_greetings`、`assets`(v3)、`extensions.{talkativeness,fav,world,depth_prompt,nickname}`。详见 §5。

### 1.5 提示词装配

| 导出 | 位置 | 签名 | 行为 |
|---|---|---|---|
| `selectLoreEntries` | :614-637 | `(c, recentMessages, scanDepth=6) => LoreEntry[]` | 停用跳过；`constant` 恒注入；否则主键 OR 子串命中；按 `insertion_order` 升序。**有意分叉：默认 scanDepth=6（ST 默认 2）** |
| `composeSystemPrompt` | :646-676 | `(c, opts?{loreEntries?}) => string` | 段序：角色设定→性格→场景→示例对话→附加要求；`before_char` 在最前、`after_char` 在收口句前；**不传 opts 输出与旧基线逐字节一致**（R2 硬约束）；全空返回 `''`；末段固定收口句 |
| `buildGreeting` | :679-682 | `(c) => string` | `firstMessage.trim()`，空则 `（${name}看了你一眼，等你先开口。）` |
| `composeGroupSystemPrompt` | :691-704 | `(characters) => string` | 每角色一段 `【角色：名】`，末尾群聊规则收口（「以【角色名】开头」） |
| `buildGroupGreeting` | :707-714 | `(characters) => string` | 每角色一段 `【名】${buildGreeting}` |
| `pickGreeting` | :720-726 | `(c, index) => string` | 0=firstMessage；1..n=备用；越界回退 firstMessage |
| `restartLinePlan` | :734-751 | `(c, sessionId, greetingIndex) => {messages, binding}` | 重开计划（纯函数）：恰好 1 条 assistant 开场白 + 对应 binding |

### 1.6 群聊归属 / v2 互转 / 反推

| 导出 | 位置 | 签名 | 行为 |
|---|---|---|---|
| `matchSpeakingCharacter` | :760-773 | `(content, roster) => {id,name,avatar} \| null` | 正文以 `【名】` 或 `名：`/`名:` 开头才命中，否则 `null`（不猜） |
| `toCharacterCardV2` | :809-830 | `(c) => CardV2` | 导出 v2（字段硬编码见 §5） |
| `fromCharacterCard` | :837-868 | `(raw) => DreamCharacter \| null` | 认 v2/v1/AIGX 自身；无 name→`null`；沿用卡内 `id`；**不读高级字段**（§5） |
| `parseReverseEngineeredCard` | :886-906 | `(raw: string) => DreamCharacter \| null` | 剥 ``` 围栏、截大括号内、parse 后 `fromCharacterCard`；失败→`null` |

**内部（未导出）**：`isCharacter`（:297）、`bindingKey`（:419）、`CardV2Data`/`CardV2`（:778-806，**只声明读写字段**）。

---

## 2. `frontend/src/pages/Dreamland.tsx` 结构地图（807 行）

### 2.1 导入 & 常量

- 依赖：`lib/dreamland` 大量具名导入（:26-50）、`api`（:20）、`useToast`、`ConfirmDialog`、`ui`（Button/Input/Textarea/Badge/EmptyState/Modal）、`PageHeader`、`newId`。
- `FormState = Omit<DreamCharacter,'id'|'createdAt'|'updatedAt'>`（:56）；`EMPTY_FORM = {...EMPTY_CHARACTER}`（:58）。
- 组件末尾再导出 `DREAMLAND_STORAGE_KEY`（:807）供测试/复用。

### 2.2 状态（:65-77）

| 状态 | 用途 |
|---|---|
| `characters` | 卡列表 |
| `query` / `activeTag` | 搜索 / 标签过滤 |
| `editing` | 正在编辑的卡（null=新建） |
| `form` | 编辑弹窗表单 |
| `modalOpen` | 编辑弹窗开关 |
| `confirmState` | 确认框（删除/恢复） |
| `startingId` | 正在进入对话的卡 id（防连点） |
| `greetingPick` | 多开场白选择弹窗（非 null 显示） |
| `pickedIds` | 组队多选 |
| `fileRef` | 隐藏 file input 引用 |

### 2.3 生命周期 / 派生

| 段落 | 行 | 内容 |
|---|---|---|
| 首启 effect | :80-97 | 先读缓存渲染；空则塞 `SAMPLE_CHARACTERS`；再 `loadCharactersFromServer(api)` 对齐（**丢弃 defaultId**） |
| `persist` | :99-102 | setState + `saveCharacters` |
| `tags` / `visible` | :104-105 | `collectTags` / `filterCharacters` memo |

### 2.4 新建 / 编辑（:107-198）

| 函数 | 行 | 行为 |
|---|---|---|
| `openCreate` | :108-112 | 清 editing、重置 form、开弹窗 |
| `openEdit` | :114-131 | 逐字段拷入 form（**注意：不含任何 ST 高级字段**） |
| `loreEntries` / `setLoreEntries` | :134-138 | 编辑世界书条目 |
| `addLore` / `patchLore` / `removeLore` | :139-160 | 条目增改删 |
| `submit` | :162-183 | 校验 name → `normalizeCharacter` → 覆盖或前插 → `persist` + `pushCharacterToServer` → toast |
| `remove` | :185-198 | 确认框 → `persist` 过滤 + `deleteCharacterOnServer` |

### 2.5 开始对话 / 组队 / 重开（:200-278）

| 函数 | 行 | 行为 |
|---|---|---|
| `togglePick` | :202-204 | 勾选/取消组队 |
| `beginChat` | :208-214 | 有备用开场白或 `forcePicker` → 弹 `greetingPick`；否则 `startChat(c,0)` |
| `startChat` | :216-221 | `launchChat([c], composeSystemPrompt(c), pickGreeting(c,index), c.name)`（**composeSystemPrompt 不传 lore**） |
| `startGroupChat` | :224-231 | ≥2 → `composeGroupSystemPrompt` + `buildGroupGreeting` → `launchChat` |
| `launchChat` | :234-278 | `createChatSession` → `replaceChatMessages`（1 条开场白）→ `saveSessionBinding` + `ACTIVE_SESSION_KEY` + `DREAMLAND_PROMPT_KEY`（JSON）→ `navigate('/chat')` |

> **重开一条线**：UI 上就是「开始对话」旁 `RotateCcw` 按钮调 `beginChat(c, true)`（:477-484），强制弹开场白选择；实际重开逻辑是新建会话（`launchChat`），**并非** `restartLinePlan`（该纯函数只在单测里用，页面未调用）。

### 2.6 导入 / 导出（:280-335）—— 详见 §3

| 函数 | 行 |
|---|---|
| `exportCard(c)` | :281-294 |
| `importCards(event)` | :296-320 |
| `resetAll()` | :322-335 |

### 2.7 渲染树（:337-803）

| 区块 | 行 | 说明 |
|---|---|---|
| `PageHeader` actions | :339-352 | 导入按钮（触发 `fileRef.click()`）+ 新建按钮 |
| 隐藏 file input | :353 | `<input accept="application/json,.json">` |
| 工具栏 | :355-384 | 搜索框 + 标签按钮组 |
| 组队多选条 | :387-401 | `pickedIds>0` 时出现，≥2 可「组队开聊」 |
| 空态 / 网格 | :403-498 | `EmptyState`（含「恢复示例角色」入口）/ 卡片网格 |
| 卡片 | :433-496 | 勾选按钮、头像（URL→`<img>`，否则 emoji/首字）、标题、描述、标签、footer（开始/重开/编辑/导出/删除） |
| 编辑 Modal | :500-767 | 表单字段（名字/头像/一句话/设定/性格/场景/开场白/备用开场白列表/示例对话/附加要求/标签/**世界书折叠区**） |
| 开场白选择 Modal | :770-799 | 主开场白 + 各备用，点选进对话 |
| `ConfirmDialog` | :801 | 删除/恢复确认 |

---

## 3. 导入 / 导出现状

### 3.1 支持格式

- **仅 JSON**。`fromCharacterCard` 认三种形态（:837-868）：
  1. v2：`{ spec:'chara_card_v2', data:{…} }`（读 `obj.data`）
  2. v1：字段直接平铺在顶层（`obj.data` 不存在时读 `obj`）
  3. AIGX 自身导出（`DreamCharacter`，也走 v1 平铺分支）
- **单卡与数组都支持**：`importCards` 里 `const list = Array.isArray(raw) ? raw : [raw]`（:305）。
- **不支持**：PNG tEXt（`chara`/`ccv3` 块）、v3 `assets`、CharX(zip)、YAML。

### 3.2 文件选择 / 拖拽接线

- **只有文件选择，无拖拽**。入口是隐藏 `<input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={importCards} />`（:353）；两个按钮（PageHeader :344、空态 :418）都只是 `fileRef.current?.click()`。
- **全仓 Dreamland 页无 `onDrop`/`onDragOver`**（`grep` 确认）。可复用的拖拽范式在 `components/chat/AsstComposer.tsx:227-242`（`onDragOver`+`onDrop`+`dataTransfer.files`）。

### 3.3 导入失败提示

- 全部走 `addToast(..., 'error')`：
  - 非 JSON 文件：`文件不是合法的 JSON`（:316，`JSON.parse` 抛错）
  - 认不出格式（parsed 为空）：`没认出角色卡格式（需 character card v2 或本页导出的 JSON）`（:308）
  - 成功：`已导入 {{n}} 个角色`（:314）
- 合并策略：`Map(characters.map(id→c))` 后逐张 `set`，**同 id 覆盖**（:311-313）。

### 3.4 导出通道

- **Blob + `<a download>`**（:281-294）：`new Blob([JSON.stringify(toCharacterCardV2(c), null, 2)], {type:'application/json'})` → `URL.createObjectURL` → `a.click()` → `revokeObjectURL`。
- 文件名 `${c.name || 'character'}.json`。
- **单张导出**：每张卡一个 `Download` 按钮（:488）。**无批量导出、无「导出全部」**。
- 注意：`exportCard` 里 `a` 未挂进 DOM 直接 `click()`（:288）——现代浏览器可用，但 `lib/format.ts:downloadText` 有更稳的「挂 DOM + 延迟 revoke」范式可复用。

### 3.5 与 ST 生态的差距（来自 SCOUT §5.6）

- ST 主流卡是 **PNG tEXt**（`chara` base64 JSON，`ccv3` 优先）。AIGX 只导/导 JSON → **「别人的卡能进来」这一自述目标（dreamland.ts:7）实际未达成**。PNG 解析纯前端可做（FileReader→ArrayBuffer→手扫 PNG chunk，不引 ST 依赖）。

---

## 4. 服务端存储字段容量（`src/dreamland/mod.rs`）

### 4.1 存储机制

- 键：`dreamland_char:{user_id}:{id}`（单卡整份 JSON）+ `dreamland_default:{user_id}`（默认 id 字符串）（:30-31, :87-97）。
- 4 种存储后端零分叉，业务层只碰 `FileStore`；`verify_user` 私域鉴权 + `user_id` 进键（:155 注释）。
- 接口：GET list / POST upsert / DELETE / PUT default（`main.rs:2045-2056`）。

### 4.2 `DreamCharacterCard` 字段（:37-74，`#[serde(rename_all="camelCase")]`，全 `#[serde(default)]`）

`id, user_id, name, avatar, tagline, description, personality, scenario, first_message, example_dialogue, system_prompt, tags:Vec<String>, alternate_greetings:Vec<String>, character_book:Option<Value>, created_at:i64, updated_at:i64`

### 4.3 能否容纳新字段？

| 新字段 | 能否直接容纳 | 结论 |
|---|---|---|
| `post_history_instructions` | ❌ 无字段 | **需扩** |
| `creator_notes` | ❌ | **需扩** |
| `creator` / `character_version` | ❌ | 需扩（或存 extensions） |
| `depth_prompt`（`{prompt,depth,role}`） | ❌ | 需扩（对象，用 `Option<Value>`） |
| `group_only_greetings: string[]` | ❌ | 需扩（`Vec<String>`） |
| `talkativeness`（数字） | ❌ | 需扩（或 `extensions: Option<Value>`） |
| `fav` / `favorite`（布尔） | ❌ | 需扩（`bool` 或 extensions） |
| `assets`（v3 数组） | ❌ | 需扩（`Option<Value>`） |
| 任意 ST `extensions.*` 私有 | ❌（仅 `character_book` 有 `Option<Value>`） | **建议加 `extensions: Option<Value>` 兜底** |
| `alternate_greetings` | ✅ 有 | 已支持 |

**推荐两种扩 schema 方案（供 dl-rust/architect 拍板）：**
- **方案 A（强类型）**：逐字段加 `#[serde(default)] pub post_history_instructions: String` 等。类型安全、OpenAPI 可描述；但每加一个 ST 字段都要动 Rust + 前端 + 迁移。
- **方案 B（`extensions: Option<Value>` 兜底）**：加一个 `pub extensions: Option<Value>`，把 ST 私有/未来字段全塞进去。改动小、向前兼容；但弱类型、前端仍要逐字段读。**推荐 A+B 混合**：高频可编辑字段（talkativeness/fav/creator_notes/post_history/group_only_greetings/depth_prompt）用 A 强类型，其余（v3 `assets`、未知 ST 私有）走 B 的 `extensions`。

> **后端兼容性**：现有 `#[serde(default)]` 保证旧卡（无新字段）能读；新字段默认值要选对（`talkativeness` 默认 `0.5`、`fav` 默认 `false`、字符串默认 `""`、数组默认 `[]`）。`list_for_user` 单条坏 JSON 跳过（:114-126），新增字段类型不匹配会被当坏卡跳过——扩 schema 时务必 `#[serde(default)]` + 宽松类型（`Value`）避免误杀。

### 4.4 前端契约同步点

- `frontend/src/api/endpoints/dreamland.ts:15-32` `DreamlandCardWire` 与后端 camelCase 一一对应，**零映射收发**。扩后端字段后此接口需同步加字段，否则前端 push 时新字段被 TS 拒（或运行时被后端 `serde` 忽略——取决于是否 `deny_unknown_fields`，当前**未设**，未知字段会被丢弃）。
- `lib/dreamland.ts:337-342` `DreamlandApiLike` 入参用 `DreamCharacter`，扩 `DreamCharacter` 后自动兼容。

---

## 5. 字段丢失点定位（`fromCharacterCard` / `toCharacterCardV2`）

### 5.1 写侧 `toCharacterCardV2`（:809-830）—— 硬编码 / 不写

| v2 字段 | 现状 | 行 |
|---|---|---|
| `spec` | 写死 `'chara_card_v2'` | :811 |
| `spec_version` | 写死 `'2.0'` | :812 |
| `data.name/description/personality/scenario/first_mes/mes_example/system_prompt` | 从卡读 | :814-820 |
| `data.post_history_instructions` | **写死 `''`** | :821 |
| `data.alternate_greetings` | 从卡读 | :822 |
| `data.character_book` | 从卡读 | :823 |
| `data.tags` | 从卡读 | :824 |
| `data.creator` | **写死 `'AIGX 心动梦境'`** | :825 |
| `data.character_version` | **写死 `'1.0'`** | :826 |
| `data.extensions` | 只写 `{dreamland_tagline, dreamland_avatar}` | :827 |
| `data.creator_notes` | **完全不写** | — |
| `data.group_only_greetings` | **完全不写** | — |
| `data.extensions.{talkativeness,fav,depth_prompt,...}` | **不写**（只写 2 个私有键） | — |
| v3 `data.assets` | 不写（也不支持 v3） | — |

### 5.2 读侧 `fromCharacterCard`（:837-868）—— 只读核心字段

读：`name, description, personality, scenario, first_mes, mes_example, system_prompt, tags, alternate_greetings, character_book`，`avatar/tagline` 从 `extensions.dreamland_*` 读（:854-855）。

**完全不读（导入即丢失）**：
- `post_history_instructions`（ST 卡常见，用于「历史消息后注入」）
- `creator_notes`（ST 作者备注，**v2 validator 必填项**）
- `creator` / `character_version`
- `group_only_greetings`（群聊专用开场白）
- `depth_prompt`（`{prompt, depth, role}` 深度注入）
- `extensions.talkativeness`（群聊发言倾向）
- `extensions.fav`（收藏）
- `extensions.world`（绑定的独立世界书名）
- `extensions.nickname` 等
- v3 `assets`

### 5.3 `CardV2Data` 接口（:778-793）声明了但未使用的字段

`post_history_instructions?: string`（:786）**已声明却从不读写**；`creator?`/`character_version?`（:790-791）已声明但 `fromCharacterCard` 不读、`toCharacterCardV2` 写死。→ 接口层面「预留」，实现层面「丢失」。

### 5.4 修复落点

- **`CardV2Data`（:778-793）**：补齐 `creator_notes?`、`group_only_greetings?`、`depth_prompt?`、`assets?`、`nickname?`、`extensions` 已存在。
- **`DreamCharacter`（:75-96）**：加 `creatorNotes`、`creator`、`characterVersion`、`postHistoryInstructions`、`groupOnlyGreetings`、`talkativeness`、`favorite`、`depthPrompt`、`assets`、`extensions`（保真兜底）。
- **`toCharacterCardV2`**：从卡写真实值而非硬编码；保留 `dreamland_*` 私有键。
- **`fromCharacterCard`**：读上述字段 + `extensions` 透传。
- **`normalizeCharacter`**：为新字段加兜底默认值。
- **`api/endpoints/dreamland.ts` `DreamlandCardWire`** + **`src/dreamland/mod.rs` `DreamCharacterCard`**：同步扩字段（见 §4.3）。

---

## 6. 新能力挂载点（改哪些文件 / 新增哪些文件）

> 约定：`改` = 改现有文件；`新` = 建议新增文件。所有改动都需同步 `zh.json` + `en.json`（`i18n:check` 强制 key 集合一致；en 值不得残留中文，见 `scripts/i18n-no-chinese-in-page.mjs`）。

### 6.1 PNG 卡导入导出（读/写 tEXt `chara`/`ccv3`）

| 类型 | 文件 | 改动点 |
|---|---|---|
| 新 | `frontend/src/lib/png-card.ts`（建议） | 纯函数：`readCardFromPng(ArrayBuffer): unknown \| null`（扫 PNG chunk，`tEXt` 中 `ccv3` 优先、`chara` 次之，base64→utf8→JSON）；`writeCardToPng(ArrayBuffer, cardV2): Uint8Array`（删旧 `chara`/`ccv3`，IEND 前插块）。**不引 ST 依赖**，手写 chunk CRC。 |
| 改 | `frontend/src/pages/Dreamland.tsx` | `importCards` 改为按文件类型分流（`file.type==='image/png'` → `readAsArrayBuffer` → `readCardFromPng`；否则 `readAsText`→JSON）；`<input accept>` 加 `image/png`（:353）；`exportCard` 增加「导出 PNG」分支（需先有图：用 `avatar` 若是 data:URL 或允许选图；无图时回落 JSON）。 |
| 改 | `frontend/src/lib/dreamland.ts` | 若 PNG 读出的 v3/v2 JSON 走 `fromCharacterCard`，需先补 §5 字段读取。 |
| 新 | `frontend/src/lib/png-card.test.ts` | 构造最小 PNG（含/不含 tEXt 块）测读；往返测写。 |
| 依赖 | — | 无需新增 npm 依赖（手写 chunk 扫描 + `atob`/`btoa`；CRC32 可内联或用 `crypto`）。 |

> **注意 PNG 导出需要一张底图**：ST 导出是把卡嵌进角色头像 PNG。AIGX 当前 `avatar` 可为 emoji/URL，**没有本地图片字节**。导出 PNG 需：①用户选一张图（新 UI），或 ②仅当 avatar 是 `data:image/png;base64,…` 时可用。此点需 lead 拍板（见 §8）。

### 6.2 v3 spec 支持（`chara_card_v3` / `3.0` + `data.assets`）

| 类型 | 文件 | 改动点 |
|---|---|---|
| 改 | `frontend/src/lib/dreamland.ts` | `CardV2`/`CardV2Data` 加 `assets?`；`fromCharacterCard` 认 `spec_version==='3.0'`（骨架同 v2，多 `assets`）；`toCharacterCardV2` 增加 v3 导出选项或新 `toCharacterCardV3`。 |
| 改 | `frontend/src/pages/Dreamland.tsx` | 导出菜单增加「v2 / v3」选择（可选）。 |
| 改 | `frontend/src/lib/dreamland.test.ts` | 加 v3 往返用例。 |

> v3 与 v2 骨架相同，主要差 `data.assets`（背景图/表情等二进制资产）。首批可「认 v3 但 assets 只存不消费」。

### 6.3 收藏（fav / favorite）

| 类型 | 文件 | 改动点 |
|---|---|---|
| 改 | `frontend/src/lib/dreamland.ts` | `DreamCharacter` 加 `favorite?: boolean`；`normalizeCharacter` 兜底 `false`；`toCharacterCardV2` 写 `extensions.fav`、`fromCharacterCard` 读 `extensions.fav`；可选新增 `toggleFavorite(items,id)` 纯函数。 |
| 改 | `frontend/src/pages/Dreamland.tsx` | 卡片头部/工具栏加星标按钮；工具栏加「只看收藏」筛选（与 `activeTag` 并列，或扩展 `filterCharacters`）。 |
| 改 | `frontend/src/lib/dreamland.test.ts` | 收藏筛选/往返用例。 |
| 改 | `src/dreamland/mod.rs` + `api/endpoints/dreamland.ts` | 加 `favorite: bool` 字段（若走服务端持久化）。 |

### 6.4 复制（duplicate）

| 类型 | 文件 | 改动点 |
|---|---|---|
| 改 | `frontend/src/lib/dreamland.ts` | 新增 `duplicateCharacter(c): DreamCharacter`（新 id、名字加「副本」、`createdAt/updatedAt` 刷新）。 |
| 改 | `frontend/src/pages/Dreamland.tsx` | 卡片 footer 加「复制」按钮 → `persist([copy, ...characters])` + `pushCharacterToServer`。 |
| 改 | `frontend/src/lib/dreamland.test.ts` | 复制生成新 id / 内容一致用例。 |

### 6.5 批量（批量导入 / 批量导出 / 批量删除）

| 类型 | 文件 | 改动点 |
|---|---|---|
| 改 | `frontend/src/pages/Dreamland.tsx` | 导入：`<input multiple>` + 拖拽区（复用 AsstComposer 范式）+ 逐文件解析；导出：勾选模式（复用 `pickedIds` 或新增 `selectedIds`）→ 逐个触发下载或打包；删除：勾选后批量确认删除。 |
| 改 | `frontend/src/pages/Dreamland.css` | 拖拽高亮、批量工具栏样式。 |
| 改 | `frontend/src/lib/dreamland.ts` | 可选 `mergeCharacters(existing, incoming)` 纯函数（同 id 覆盖）。 |
| 新 | 可选 `frontend/src/pages/dreamland-import.ts` | 若导入逻辑复杂化（多文件 + PNG/JSON 分流），抽纯函数便于测试。 |

> 现有 `pickedIds` 已用于组队多选；批量导出/删除可复用或另开 `selectedIds` 以免与组队语义冲突。

### 6.6 `depth_prompt`（深度注入 `{prompt, depth, role}`）

| 类型 | 文件 | 改动点 |
|---|---|---|
| 改 | `frontend/src/lib/dreamland.ts` | `DreamCharacter` 加 `depthPrompt?: {prompt:string; depth:number; role:'system'\|'user'\|'assistant'}`；读写 `data.extensions.depth_prompt`（ST 存 extensions）或 `data.depth_prompt`（v3）；**运行时注入点**在 Chat 发送：把 depth_prompt 按 depth 插进 `history`（Chat.tsx:689-705 构造 `wireHistory` 处）。 |
| 改 | `frontend/src/pages/Chat.tsx` | 发送路径读会话绑定的角色（需 binding 里带 depthPrompt，或按 roster 反查卡）→ 注入 history。**当前 binding 只存 systemPrompt 字符串，不含 depth/世界书**——需扩 `SessionCharacterBinding` 或在发送时按 `characters[].id` 从 `loadCharacters()` 反查。 |
| 改 | `frontend/src/pages/Dreamland.tsx` | 编辑弹窗加 depth_prompt 字段（prompt/深度/角色）。 |
| 改 | `src/dreamland/mod.rs` + `api/endpoints/dreamland.ts` | 加字段（`Option<Value>`）。 |

> **架构关键点**：AIGX 现在的「会话级绑定」只存**已装配好的 systemPrompt 字符串**（`SessionCharacterBinding.systemPrompt`），**不存原始卡数据**。凡是要「运行时按消息动态注入」（世界书触发、depth_prompt、talkativeness）的能力，都面临同一个问题：**Chat 发送时需要拿到原始卡**。可选方案：①binding 存 `characterIds`，发送时 `loadCharacters()` 反查；②binding 直接存完整卡快照。需 architect 决策（见 §8）。

### 6.7 `group_only_greetings`

| 类型 | 文件 | 改动点 |
|---|---|---|
| 改 | `frontend/src/lib/dreamland.ts` | `DreamCharacter` 加 `groupOnlyGreetings: string[]`；`toCharacterCardV2` 写 `data.group_only_greetings`；`fromCharacterCard` 读；`normalizeCharacter` 兜底 `[]`。 |
| 改 | `frontend/src/pages/Dreamland.tsx` | 编辑弹窗加「群聊专用开场白」列表（仿备用开场白 UI :581-619）。 |
| 改 | `frontend/src/lib/dreamland.ts` `composeGroupSystemPrompt`/`buildGroupGreeting` | 群聊开场白优先用 `groupOnlyGreetings`（ST 语义）。 |
| 改 | `src/dreamland/mod.rs` | 加 `group_only_greetings: Vec<String>`。 |

### 6.8 `talkativeness`（群聊发言倾向 0..1）

| 类型 | 文件 | 改动点 |
|---|---|---|
| 改 | `frontend/src/lib/dreamland.ts` | `DreamCharacter` 加 `talkativeness?: number`（默认 0.5）；读写 `extensions.talkativeness`；`composeGroupSystemPrompt` 把数值写进每个角色段落（如「发言倾向：0.8（更主动）」）供模型参考。 |
| 改 | `frontend/src/pages/Dreamland.tsx` | 编辑弹窗加滑杆/数字输入。 |
| 改 | `frontend/src/lib/dreamland.test.ts` | 群聊 prompt 含 talkativeness 用例。 |
| 改 | `src/dreamland/mod.rs` | 加 `talkativeness: f64`（默认 0.5）。 |

### 6.9 Personas（用户人设）

> **全仓无任何 persona 概念**（`grep -ri persona src` 仅 SCOUT 文档命中）。这是**全新子系统**。

| 类型 | 文件 | 改动点 |
|---|---|---|
| 新 | `frontend/src/lib/personas.ts`（建议） | `Persona` 类型（`id,name,description,avatar?,position`）；存储 `loadPersonas/savePersonas`（localStorage 键，建议走 `storage-keys.ts` 注册）；`composePersonaPrompt` 拼装用户人设段。 |
| 新 | `frontend/src/pages/Personas.tsx` + `.css`（建议） | 人设管理页（列表/新建/编辑/删除/选默认）。或先做在 Dreamland 页内的小面板。 |
| 改 | `frontend/src/App.tsx` | 注册路由（若独立页）。 |
| 改 | `frontend/src/lib/dreamland.ts` `composeSystemPrompt` | 把 persona 段拼进 system prompt（ST 顺序：personaDescription 在 charDescription 之后，见 SCOUT §5.5）；`{{user}}` 宏替换为 persona.name（当前**完全不替换**）。 |
| 改 | `frontend/src/pages/Chat.tsx` | 发送时取当前 persona 参与 system prompt 装配；`{{user}}` 替换。 |
| 改 | `frontend/src/lib/storage-keys.ts` | 注册 persona 键（当前 dreamland 键也没注册，见 §7 附注）。 |
| 改 | `frontend/src/i18n/zh.json` + `en.json` | 全部新文案。 |
| 改 | `src/dreamland/mod.rs` 或新 `src/persona/mod.rs` | 若服务端持久化：新键空间 + 端点 + 登记（`main.rs`/`state.rs`/`openapi.rs`/`registry/tests.rs`）。 |

> **`{{user}}` 宏**：SCOUT R5 指出 ST 卡普遍用 `{{char}}/{{user}}`，AIGX `composeSystemPrompt` 原样拼接、不替换。Personas 落地时顺带解决宏替换（否则 persona 名字进不了 prompt）。

---

## 7. 测试基线

### 7.1 单元测试

| 文件 | 规模 | 覆盖 |
|---|---|---|
| `frontend/src/lib/dreamland.test.ts` | **22 个 `describe` / 72 个 `it`**（720 行） | composeSystemPrompt、buildGreeting、v2 互转（含 v1/无 name/同 id）、filter/collectTags、localStorage 往返、normalizeLoreEntry/Book/Character、selectLoreEntries、lore 注入、SessionBinding、resolveSessionSystemPrompt、群聊 prompt/greeting、alternateGreetings、pickGreeting、restartLinePlan、matchSpeakingCharacter、parseReverseEngineeredCard、loadCharactersFromServer、push/delete/setDefault |
| `frontend/src/pages/Chat.test.tsx` | 9 个 `it` | 其中 3 个 dreamland 相关：群聊名册展示（:165）、反推卡成功/失败（:195/:229）、交接写会话级 binding 不改全局（:256） |
| **`Dreamland.tsx` 页面测试** | **无** | 页面级交互（导入/导出/组队/重开）**无单测覆盖** |
| `chat-session.test.ts`（extra.character 双侧） | 存在（PLAN 提及） | 需确认本轮是否已覆盖（`chat-session.ts:124-182`） |

**新增测试建议**：PNG 读写（新 `png-card.test.ts`）、v3 往返、favorite/duplicate/merge 纯函数、批量导入合并、persona 拼装、宏替换、depth_prompt 注入位置。**Dreamland 页面级导入/导出交互**建议补 Testing Library 测试（当前空白）。

### 7.2 E2E

| 位置 | 现状 |
|---|---|
| `frontend/e2e/*.spec.ts` | **无 dreamland 相关 spec**（`grep -rln dreamland e2e` 无命中） |
| `tests/e2e/`（Rust 侧） | **无 dreamland 引用**（`grep -rln` 无命中）；仅 `mock-upstream.mjs` 等基础设施 |
| `frontend/playwright.config.ts` | testDir=`./e2e`，跑在 `static/` 产物上，desktop+mobile 两套 |

**新增 e2e 建议**：PNG 导入（上传含 `chara` 块的 PNG → 卡片出现）、批量导入、收藏筛选、组队开聊、重开选开场白。注意 e2e 跑构建产物，需 `npm run build` + `sync:static`。

### 7.3 i18n 基线

- `zh.json` 与 `en.json` 各 **7439 行**，key 集合由 `i18n:check` 强制一致。
- `Dreamland.tsx` 的 `t()` 字面量 key 共 **87 个**（自动抽取，排除 1 个正则误报 `a`）：
  - **zh 缺失 0、en 缺失 0、en 值残留中文 0**（en 全部已翻译）。
  - **`zh-Hant.json` 缺 77 / 87**——繁体几乎未同步（仅约 10 个 key 有繁体）。`i18n-fill-missing.mjs` 的 `--check` **只校验 zh/en**，不校验 zh-Hant，所以 CI 不会红；但繁体界面会大量回退显示中文。
- **结论**：本轮新文案必须同步 `zh.json` + `en.json`（CI 硬门槛）；`zh-Hant.json` 是否需要补是**产品决策**（现状已大面积缺失，非本轮引入）。en 值不得残留中文（`i18n-no-chinese-in-page.mjs`）。

---

## 8. 需要 lead 拍板的点

1. **PNG 导出底图从哪来**：ST 是把卡嵌进角色头像 PNG。AIGX `avatar` 可为 emoji/URL，无本地图字节。选项：①新 UI 让用户选底图；②仅当 `avatar` 是 `data:image/png` 时支持；③PNG 导出首期不做、只做 PNG **导入**。**建议首期「PNG 导入优先、导出后置」。**
2. **服务端 schema 扩法**：方案 A 强类型 vs 方案 B `extensions: Option<Value>` 兜底 vs A+B 混合（§4.3 推荐混合）。影响 dl-rust 工作量与 OpenAPI 描述精度。
3. **运行时动态注入的架构**：世界书触发 / depth_prompt / talkativeness 都需要 Chat 发送时拿到**原始卡**，而当前 `SessionCharacterBinding` 只存装配好的 `systemPrompt` 字符串。选项：①binding 存 `characterIds`，发送时反查 `loadCharacters()`；②binding 存完整卡快照。**建议 ①（避免快照膨胀 + 卡更新后自动生效）**。这决定 dl-core 在 Chat.tsx 的改动形态。
4. **Personas 是否本轮做、做成独立页还是 Dreamland 内面板**：全仓无基础，工作量最大。若要服务端持久化还需新 Rust 模块 + 4 处登记。
5. **世界书运行时注入是否本轮接**（§0 事实 1：现在生产未接线）：这是「已有实现但没挂上」的缺口，接起来比新做 PNG 更划算，但需改 Chat 发送路径。
6. **`{{user}}/{{char}}` 宏替换**：ST 卡普遍用宏，AIGX 不替换。是否本轮解决（依赖 persona 名字来源）。

---

## 附：其它关键事实与风险

- **`zh-Hant.json` 大面积缺失 dreamland key**：`Dreamland.tsx` 87 个 `t()` key 中 77 个繁体缺失（zh/en 都齐全）。`i18n-fill-missing.mjs --check` **只校验 zh/en**，不校验 zh-Hant，CI 不会因此红——但繁体用户会看到中文回退。新增文案建议顺带补 zh-Hant（或明确接受缺失）。
- **localStorage 键未注册**：`aigx_dreamland_*` 键（`DREAMLAND_KEY`/`DREAMLAND_PROMPT_KEY`/`ACTIVE_SESSION_KEY`/`SESSION_BINDING_PREFIX`，:18/:26/:28/:407）**未**登记进 `frontend/src/lib/storage-keys.ts`（该文件要求「新代码一律引用」中央注册表，但 dreamland 键缺失）。新增 persona 键时建议一并补登记。
- **`fromPersistedMessage` 白名单**：`chat-session.ts:152-182` 对 `extra` 逐字段防御式读取，`extra.character` 已双侧对齐（:135/:172）。若未来角色归属要带更多字段（如 avatar 之外），需同步改这个白名单，否则刷新即丢。
- **`normalizeCharacter` 会丢弃未知字段**：它只挑 16 个已知字段重建对象（:575-599），任何未声明的字段（含未来加的 ST 字段）在**读缓存时**会被静默丢弃——扩 `DreamCharacter` 时必须同步扩 `normalizeCharacter`，否则服务端有、前端读出即丢。
- **静态产物闸门**：改了 `frontend/src/**` 必须 `npm run build` + `sync:static`，否则 CI 的 static 漂移校验红（`scripts/sync-static.mjs`）。本审计**未改源码**，不涉及。
- **工作区现状**：`git status` 显示 6 个他人未提交改动（ModelDrawer/pricingUnits/ModelPricePage/pricing.rs/billing.rs/price_sync.rs），与 dreamland 无关；本审计**未 commit**。
