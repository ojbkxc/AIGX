# 心动梦境 · 前端数据层与 SillyTavern 格式侦察（SCOUT）

> 只读侦察，未改任何产品代码。行号基于 2026-12-02 工作区快照。
> 目标读者：dl-architect（逐批文件所有权计划）、dl-core（前端实现）、dl-verifier。
> 后端存储侧已另行侦察：见同目录 `BACKEND-SCOUT.md`（batch 5 用）。

---

## 0. 一句话摘要

现状 = 「单角色卡（v2 子集）+ localStorage + 一次性 system prompt 交接」。
六批任务要加的：世界书注入、多角色、多开场白/重开、消息级角色归属（`extra`）、服务端持久化、
从对话反推卡。**最大的两个隐性风险**：① 消息 `extra` 在前端 `fromPersistedMessage`
是**白名单防御式读取**——新加的 `extra.character` 不改那段代码就会被静默丢弃；
② 角色提示词目前落在**全局** assistant 配置（跨会话共享），不是会话级绑定——多角色批次必须换挂载点。

---

## 1. `frontend/src/lib/dreamland.ts` 导出 API 清单（291 行）

| 导出 | 签名 | 行为 |
|---|---|---|
| `DREAMLAND_KEY` | `const = 'aigx_dreamland_characters'` | localStorage 存储键（:18） |
| `DreamCharacter` | `interface`（:21-40） | 字段见下 |
| `EMPTY_CHARACTER` | `Omit<DreamCharacter,'id'\|'createdAt'\|'updatedAt'>`（:43-54） | 新建表单默认值 |
| `SAMPLE_CHARACTERS` | `DreamCharacter[]`（:57-90） | 内置示例卡「温言」「沈砚」 |
| `loadCharacters()` | `(): DreamCharacter[]`（:101-111） | 读 localStorage；坏 JSON/非数组→[]；坏记录逐条 `isCharacter` 过滤后 `normalizeCharacter` |
| `saveCharacters(items)` | `(items) => void`（:113-119） | 整表写入；异常静默（隐私模式） |
| `normalizeCharacter(input)` | `(input) => DreamCharacter`（:122-140） | 字符串字段兜底为 `''`，`tags` 过滤非字符串，`characterBook` 原样透传（不校验） |
| `composeSystemPrompt(c)` | `(c) => string`（:145-160） | 见 §2，**逐字格式** |
| `buildGreeting(c)` | `(c) => string`（:163-166） | `firstMessage.trim()`；空则 `（${name}看了你一眼，等你先开口。）` |
| `toCharacterCardV2(c)` | `(c) => CardV2`（:202-223） | 导出 v2 卡（字段见 §6） |
| `fromCharacterCard(raw)` | `(raw: unknown) => DreamCharacter \| null`（:230-260） | 认 v2（`data` 包裹）/v1（顶层平铺）/AIGX 自身导出形态；无 name→null（不造空卡）；**沿用卡里已有 `id`**（同 id 重导=覆盖） |
| `filterCharacters(items, query, tag)` | `(items, q, tag) => DreamCharacter[]`（:265-275） | query 匹配 name/tagline/description/personality/tags（join 后小写 includes）；tag 精确匹配 |
| `collectTags(items)` | `(items) => string[]`（:278-290） | 去重、保持首次出现顺序 |

`DreamCharacter` 字段：`id`、`name`、`avatar`(emoji 或 URL)、`tagline`（AIGX 私有，存 v2 `extensions`）、
`description`、`personality`、`scenario`、`firstMessage`、`exampleDialogue`、`systemPrompt`、`tags: string[]`、
**`characterBook?: unknown`（只存不消费——注释明说第二阶段接关键词注入，这正是批次 1 的入口）**、`createdAt`、`updatedAt`。

---

## 2. `composeSystemPrompt` 当前输出（逐字，批次 1 的「不传参数必须字节一致」基线）

拼装规则（:145-160）：每个非空段输出 `【${title}】\n${body}`，段与段之间用 `\n\n` join；
全空返回 `''`（调用方据此不注入）。**末段固定追加收口句**（即使只有一段也追加）：

```
【角色设定】
{description}

【性格】
{personality}

【场景】
{scenario}

【示例对话】
{exampleDialogue}

【附加要求】
{systemPrompt}

请始终保持「{name 或 '这个角色'}」的身份与语气，不要跳出角色，不要提及自己是 AI。
```

空字段跳过不留空标题；`name` 为空时收口句用 `这个角色`。测试钉在 `dreamland.test.ts:35-63`
（顺序断言 + 空段断言 + 全空返 `''` 断言）。**没有 `{{char}}/{{user}}` 宏替换**——SillyTavern 卡里的
`{{char}}: ...` 示例对话会被原样拼进（见 §9 风险 R5）。

---

## 3. `frontend/src/pages/Dreamland.tsx` 结构地图（493 行）

| 段 | 行号 | 内容 |
|---|---|---|
| 模块头注释 | :1-15 | 定位说明 + 开始对话链路图 |
| 导出常量 | :44-46 | `DREAMLAND_PROMPT_KEY='aigx_dreamland_prompt'`（导出）；`ACTIVE_SESSION_KEY='aigx_playground_active'`（私有 const，注释写明「两边必须一致」） |
| 组件状态 | :57-65 | `characters` / `query` / `activeTag` / `editing` / `form` / `modalOpen` / `confirmState` / `startingId` / `fileRef` |
| 首启种子 | :68-78 | 无卡时写入两张 SAMPLE_CHARACTERS |
| 派生 | :85-86 | `tags=collectTags`、`visible=filterCharacters` |
| 新建/编辑 | :89-133 | `openCreate`/`openEdit`（编辑会把 `characterBook` 带进 form）/`submit`（名字必填；`normalizeCharacter` 后整表 persist） |
| 删除 | :135-147 | ConfirmDialog，`persist(characters.filter(...))` |
| **`startChat`（核心链路）** | :150-181 | ①`api.createChatSession({title:c.name})` ②`api.replaceChatMessages(sessionId, [{role:'assistant', content:buildGreeting(c)}], false)`（**touch=false**，失败不拦路）③写 `ACTIVE_SESSION_KEY`+`DREAMLAND_PROMPT_KEY`（`{sessionId, prompt, name}`）④`navigate('/chat')` |
| 导出卡 | :184-197 | Blob 下载 `toCharacterCardV2(c)` JSON |
| **导入卡** | :199-223 | FileReader→JSON.parse；**支持单卡与数组**；逐张 `fromCharacterCard`，null 过滤；按 id 合并（Map 覆盖）；只认 JSON，**不认 PNG**（SillyTavern 主流卡是 PNG tEXt，见 §5.6/§9 R4） |
| 恢复示例 | :225-238 | ConfirmDialog 后用 SAMPLE 覆盖全部 |
| JSX：PageHeader+toolbar | :240-287 | 导入/新建按钮、搜索框、标签 chip 行 |
| JSX：卡片网格 | :288-366 | 头像（URL/emoji/首字三态）/tagline/desc/tags + 动作条（开始对话/编辑/导出/删除） |
| JSX：编辑 Modal | :368-485 | 9 个字段的表单（**无世界书编辑区——批次 1 要在这里加折叠区**）；tags 输入按 `/[,，\s]+/` 切分 |
| 尾部导出 | :493 | `DREAMLAND_STORAGE_KEY = DREAMLAND_KEY`（供测试复用） |

路由注册：`frontend/src/App.tsx:51`（lazy import）、`:249`（`/dreamland` + ProtectedLayout）。
菜单：`frontend/src/lib/sidebar-layout.ts:67`（`{key:'/dreamland', labelKey:'心动梦境', icon:Sparkles}`）、
`:262`（通用组顺序 `/chat → /dreamland → /prompts`）。
CSS（227 行）类名全 `dreamland-*` 前缀：page/toolbar/search/tags/tag/grid/card/avatar/title/desc/actions/empty-actions/link/form/field(+sm)/form-row + 640px 断点。

---

## 4. Chat 侧接线点（批次 2/3/4/6 的落点）

### 4.1 `frontend/src/pages/Chat.tsx`（1271 行）

| 接线点 | 行号 | 说明 |
|---|---|---|
| **开场白消费入口（dreamland 交接）** | :464-485 | 首启 effect 内：读 `aigx_dreamland_prompt`→**立即 remove**→**只认 `pending.sessionId === active`**（:472-473）→非空 prompt 则 `persistConfig({...configRef.current, systemPrompt: pending.prompt, systemPromptEnabled: true}, 'dreamland')`。⚠️ 见 §9 R1：这写进的是**全局配置**，非会话级 |
| ACTIVE_SESSION_KEY 读取 | :426 | `localStorage.getItem('aigx_playground_active')`（字面量硬编码，不是 import） |
| ACTIVE_SESSION_KEY 写入 | :729 | `openSession` 切会话时同步写 |
| 消息载入（首启） | :451-452 | `api.getChatSession(active)` → `filter(isDebugMessage).map(fromPersistedMessage)` |
| 消息载入（切会话） | :714-717 | 同上 |
| 发送时 system prompt 注入 | :610-611 | `if (cfg.systemPromptEnabled && cfg.systemPrompt.trim()) body.system_prompt = cfg.systemPrompt.trim()` —— **每条消息都从全局 config 取** |
| wireHistory 构造 | :565-581 | 只带 `role/content`（用户消息多模态展开）；`isTransient` 过滤占位消息（:567） |
| `copyMessage` | :869-876 | 唯一的「导出」形态：复制 reasoning+content 到剪贴板 |
| **`api.forkChatSession` 调用点①** | :840-866 | `forkSession(id)`：整会话分叉，`seq = messages.length-1`（或后端详情长度-1） |
| **`api.forkChatSession` 调用点②** | :913-940 | `forkAt(index)`：先 `saveActiveNow()` 落盘再 fork；**`message_seq` 0-based 含该条**（批次 3「重开一条线」用 `forkChatSession(id, 0)` 即含开场白在内的全量复制） |
| 删除消息/重新生成 | :885-910 | 纯本地 setMessages；debounce 后整表 replace 落库 |
| 渲染入口（对话形态） | :1155-1166 | `<AsstMessages messages model busy copiedIndex onCopy onBeginEdit onDelete onRegenerate onFork>` |
| 渲染入口（调试形态） | :1136-1140 | `<ChatDebugger initialMessages onBusyChange onForkMessage>` |
| 持久化 debounce | :380-399 | `messagesRef` 变更 500ms 后 `api.replaceChatMessages(id, messages.map(toPersistedMessage))` 整表替换 |
| 标题总结（`api.testChannelChat` 用例） | :504-512 | 非流式、`max_tokens:120`、`system_prompt: cfg.titlePrompt`——**批次 6「反推角色卡」可直接抄这个调用形态**（非流式 + 给足 max_tokens + 解析失败不猜） |

### 4.2 消息类型与 `extra` 扩展位（**批次 2/4 的关键事实**）

任务提示词说「`ChatMessage.extra` 已是扩展位」，实际结构分三层：

- **渲染层 `DebugMessage`**（`frontend/src/components/chat/types.ts:4-30`）：字段 `role/content/reasoning/attachments/files/toolCalls/usage/toolState`。**没有 extra 字段**——`files` 的注释（:11-21）明说「字段先落结构，接线不在本次范围」。
- **持久层**（`frontend/src/pages/chat-session.ts:124-171`）：
  - `toPersistedMessage(m)`（:124-135）：**白名单**收集 `reasoning/tool_calls/tool_state/usage/attachments` 进 `extra`，正文走 `content`。
  - `fromPersistedMessage(m)`（:145-171）：**逐字段防御式读取同一白名单**。⚠️ **任何不在白名单里的 extra 键（如 `{character:'温言'}`）在「读取」时被静默丢弃**——后端存了也会在前端渲染/再落库时消失（整表 replace 会把读不出来的键抹掉）。批次 2/4 必须：`DebugMessage` 加字段 + `toPersistedMessage`/`fromPersistedMessage` 双侧同步。
- **wire 层 `ChatMessage`**（`frontend/src/pages/chat-state.ts:71-79`）：发上游的形态（`id/role/content/model/toolCalls/toolCallId/images/files`），**没有 extra**（extra 不应该发上游，本来就是 UI 元数据）。

后端 `ChatMessage.extra: Option<Value>`（见 BACKEND-SCOUT §1.1）能存任意 JSON——约束在前端这两段转换函数。

### 4.3 会话导出（Markdown）——**现状不存在**

全文检索 `Chat.tsx / AsstShell / SessionDrawer / chat-session.ts`：没有「导出会话/下载 Markdown」功能
（唯一的 Blob 下载在 `Dreamland.tsx:184-197`（导出卡）、`Logs.tsx`、`Prompts.tsx`、`AccountSessions.tsx`）。
批次 4 的「导出会话为 Markdown 时保留角色名」= **新建功能**（建议放 `chat-session.ts` 纯函数 + Chat.tsx
一个下载入口），不是改已有导出。参照 `Logs.tsx:196-200 triggerDownload(blob, filename)` 的形态。

### 4.4 API 端点（`frontend/src/api/endpoints/agent_chat.ts`）

`createChatSession`（:74，POST `/api/chat/sessions`，body `{title?, model?, updated_at?}`）、
`getChatSession`（:76）、`deleteChatSession`（:78）、`renameChatSession`（:80）、
`forkChatSession`（:88-89，POST `.../fork`，body `{message_seq}`，响应 `{session, copied, dropped}`，后端有界 200 条/128KiB 保尾部）、
`replaceChatMessages`（:91-92，PUT `.../messages`，body `{messages, touch}`）、
`appendChatMessage`（:94-95）。
`testChannelChat` / `testChannelChatStream` 在 `endpoints/routing.ts:361` / `api/stream.ts:158`。

---

## 5. SillyTavern 精确数据结构（1.19.1，`E:\github\SillyTavern-release\SillyTavern-release`）

### 5.1 世界书条目字段与默认值

**UI 侧真身（`public/scripts/world-info.js:4082-4127` `newWorldInfoEntryDefinition`，这是 UI 存储形态）**：

| 字段 | 默认 | 类型 | 语义 |
|---|---|---|---|
| `key` | `[]` | array | 主关键词（OR 语义，任一命中即可激活） |
| `keysecondary` | `[]` | array | 次关键词（配 `selectiveLogic`） |
| `comment` | `''` | string | 标题/备忘（列表展示用；缺省时 ST 会用 key 拼出） |
| `content` | `''` | string | 注入正文 |
| `constant` | `false` | bool | 恒注入（蓝灯），无视关键词 |
| `vectorized` | `false` | bool | 向量库条目（AIGX 不做） |
| `selective` | `true` | bool | 次关键词开关（ST 注释「all entries are selective now」） |
| `selectiveLogic` | `0` | enum | 0=AND_ANY、1=NOT_ALL、2=NOT_ANY、3=AND_ALL（`world_info_logic`，:33-37） |
| `addMemo` | `false` | bool | 在正文前加 `[title]` 标记 |
| `order` | `100` | number | **插入序（见 5.2）** |
| `position` | `0` | number | 见 5.2 的 8 档枚举 |
| `disable` | `false` | bool | 停用（= 灰灯） |
| `ignoreBudget` | `false` | bool | 不受 token 预算裁剪 |
| `excludeRecursion` / `preventRecursion` | `false` | bool | 递归控制 |
| `matchPersonaDescription` 等 6 个 `match*` | `false` | bool | 把 persona/角色各段也纳入被扫描文本 |
| `delayUntilRecursion` | `0` | number | 递归层级 |
| `probability` | `100` / `useProbability:true` | num/bool | 概率门 |
| `depth` | `4`（`DEFAULT_DEPTH`） | number | atDepth 时的深度与角色 |
| `outletName` | `''`、`group` `''`、`groupOverride` `false`、`groupWeight` `100`（`DEFAULT_WEIGHT`） | | 分组互斥/加权 |
| `scanDepth` / `caseSensitive` / `matchWholeWords` / `useGroupScoring` | `null`（三态：null=跟随全局） | | 三态覆盖 |
| `sticky` / `cooldown` / `delay` | `null` | number? | 时间效应（消息数计） |
| `role` | `0` | enum | atDepth 注入角色（0=system,1=user,2=assistant） |
| `automationId` / `triggers` / `characterFilter*` | — | | AIGX 不做 |

**卡内嵌形态（v2 `character_book.entries[]`）——`src/endpoints/characters.js:660-731 convertWorldInfoToCharacterBook`**（批次 1 建议对齐这一层，因为 Dreamland 的 `characterBook` 直接来自导入卡）：

```js
{
  id: entry.uid,
  keys: entry.key,                    // primary
  secondary_keys: entry.keysecondary,
  comment, content, constant, selective,
  insertion_order: entry.order,
  enabled: !entry.disable,
  position: entry.position == 0 ? 'before_char' : 'after_char',
  use_regex: true,                    // ST keys 恒按 regex 解释
  extensions: { ...全部高级字段兜底值... }   // position(数字)/depth/selectiveLogic/
                                        // probability/scan_depth/match_whole_words/case_sensitive/
                                        // sticky/cooldown/delay/group*/match_* 等
}
```

即：**v2 spec 层只有 `keys/secondary_keys/content/enabled/insertion_order/position/constant/selective/case_sensitive`（可选）等少数直字段，其余 ST 语义全部塞 `extensions`**。AIGX 批次 1 的条目结构（lead 拟的
`{keys, secondary_keys, content, enabled, insertion_order, case_sensitive, constant, selective, position:'before_char'|'after_char'}`）是这套的**直白子集**——兼容方向：读卡时把 `extensions` 里的同名字段提上来，写卡时原样保留 `extensions`（丢数据比不导入坏，同现有 characterBook 策略）。

服务端（`src/endpoints/worldinfo.js`，157 行）只是文件 CRUD：`/list` `/get` `/delete` `/import` `/edit`，
校验仅 `'entries' in worldContent`。**条目语义全在前端**——AIGX 不需要服务端理解世界书。

### 5.2 `insertion_order` / `position` / `selective` / `constant` 语义

- **`insertion_order`（UI `order`）**：官方文档（docs.sillytavern.app/usage/core-concepts/worldinfo）：
  「**Entries with larger order numbers will be inserted closer to the end of the context**」——
  大 order 更靠近上下文末尾（靠近 char defs/历史），小 order 更靠上。代码可验证：
  `world-info.js:88 sortFn=(a,b)=>b.order-a.order`（降序迭代）+ `:5221-5225 unshift` ⇒ 最终 join 出来
  **按 order 升序**（实测 node 复算过）。⇒ **批次 1「按 insertion_order 升序排列」与 ST 语义一致**。
  （注意：ST 编辑器内嵌 UI 文案 `world_apply_current_sorting` 有一句「first entry … highest value … inserted
  first」与上述相反，以代码 trace + 官方文档为准，标「已核」。）
- **`position` 8 档**（`world_info_position`，`world-info.js:855-863`）：
  `before=0`（↑Char，char defs 之前）、`after=1`（↓Char）、`ANTop=2`/`ANBottom=3`（作者注前后）、
  `atDepth=4`（@D4 深度注入）、`EMTop=5`/`EMBottom=6`（示例对话前后）、`outlet=7`。
  **AIGX 只需要 before/after 两档**（批次 1 规格）；v2 卡内只标 `before_char`/`after_char`。
- **`selective`+`selectiveLogic`**：主关键词命中后，还要过次关键词逻辑闸：
  AND_ANY（任一次键命中）、AND_ALL（全部）、NOT_ANY（全部不命中）、NOT_ALL（存在不命中的次键）。
  计分细节 `getScore`（:419-483）只把 AND_ANY/AND_ALL 计入 group scoring——AIGX 可不做 group scoring。
- **`constant`**：恒注入，跳过关键词检查（:4892-4896 `if (entry.constant) activatedNow.add(entry)`），
  且**空 key 条目非 constant 直接跳过**（:4898-4901）。
- 激活排序兜底：`constant 先于 normal 先于 disabled`（:2178-2182）。

### 5.3 关键词匹配规则（批次 1 的 `selectLoreEntries` 要对齐的部分）

`WorldInfoBuffer.matchKeys`（`world-info.js:341-374`）+ 激活主循环（:4880-4990）：

1. **key 是正则优先**：`parseRegexFromString(needle)` 命中（ST key 恒可用 `/.../ ` regex 形态）→ regex.test(haystack)，**覆盖一切其他选项**（含大小写/全词）。AIGX 批次 1 可不做 regex（标「不做」）。
2. 大小写：`entry.caseSensitive ?? world_info_case_sensitive`（全局默认 `false`，:77）；不敏感时 haystack 与 needle 都 toLowerCase 再比较（`#transformString`，:264-269）。
3. 全词匹配：`entry.matchWholeWords ?? world_info_match_whole_words`（全局默认 `false`，:78）。
   开启时：多词 key（含空格）→ 直接 `haystack.includes(transformed)`；单词 key → 自定义边界正则
   `(?:^|\W)(key)(?:$|\W)`（把标点当边界，`escapeRegex`）。**默认（关闭）就是子串 includes** —— AIGX 批次 1 的「子串匹配」与 ST 默认一致。
4. 主键 OR 语义：`entry.key.find(key => matchKeys(...))` —— 任一命中即主键命中。
5. 次键 + `selectiveLogic` 四态见 §5.2。
6. 被扫描文本 = 最近 N 条消息（`scanDepth ?? world_info_depth`，全局默认 **2** 条，:69）+ 可选 persona/角色各段 + 递归 buffer。**lead 批次 1 拟 N=6（可配）——比 ST 默认宽，合理，注意标「有意分叉：默认 6」**。
7. 递归扫描：激活条目的 `content` 进 `recurseBuffer` 参与下一轮扫描（`hasRecurse`，最多 `MAX_SCAN_DEPTH` 轮）；`preventRecursion`/`excludeRecursion`/`delayUntilRecursion` 控制参与。AIGX 可留字段不做（首批不做递归，标「不做」）。
8. **`substituteParams(key)`**：key 匹配前先做 `{{user}}/{{char}}` 宏替换（:4907）。
9. 概率/预算/分组/时间效应（sticky/cooldown/delay）：AIGX 首批全不做，字段不丢即可。

### 5.4 character card v2 字段（与 AIGX 的差距见 §6）

**V2 必填集合**（`src/validator/TavernCardValidator.js:112`，validator 允许缺但 ST 内部 `readFromV2` 全量兜底）：
`data.{name, description, personality, scenario, first_mes, mes_example, creator_notes, system_prompt,
post_history_instructions, alternate_greetings(string[]), tags(string[]), creator, character_version,
extensions(object)}`；`character_book` 可选（若有则必须有 `entries[]`+`extensions{}`，:124-138）。
V3（`chara_card_v3`/`3.0`）同 V2 骨架 + `data.assets`；PNG 里 `ccv3` 块优先于 `chara`。

### 5.5 prompt 装配顺序（`public/scripts/openai.js`）

`populateChatCompletion`（:1170-1212）的**固定装配顺序**（chat-completion 形态）：

```
worldInfoBefore      ← 世界书 position=before（order 升序 join '\n'）
main                 ← 系统提示（含 persona-description 取决 persona_description_position）
worldInfoAfter       ← 世界书 position=after
charDescription      ← data.description
charPersonality      ← data.personality（经 personality_format 包装）
scenario             ← data.scenario（经 scenario_format 包装）
personaDescription   ← 用户 persona（IN_PROMPT 时）
[chatHistory 前插]   ← atDepth 注入 + 各 extension prompt 按 depth/order 注入历史内
mesExamples          ← 示例对话（openai.js:656 setOpenAIMessageExamples，逐条 user/assistant 成对）
chatHistory          ← 对话历史
nsfw / jailbreak     ← 收尾控制 prompts（system/user relative）
quietPrompt / bias   ← 最后
```

对 AIGX 的直接可抄结论：**worldInfoBefore 在最前、worldInfoAfter 在 charDescription 之前**、
`main`（系统提示）夹在两个世界书带之间；示例对话在历史之前。lead 批次 1 拟的「按 position 拼在角色
设定之前或之后」与 ST 的相对顺序兼容（before=整个 system 最前；after=在设定后、示例前）。
AIGX 现有单串 system prompt 无逐段分层——保持单串即可（见 §9 R2）。

### 5.6 PNG tEXt 卡读写（`src/character-card-parser.js`，任务提示词写的 `public/scripts/character-card-parser.js` 路径已失效，真身在 `src/`）

- `read(image)`：extract PNG chunks → 过滤 `tEXt` → **`ccv3` 关键字优先**（base64→utf8 JSON），否则 `chara`；都没有→throw。
- `write(image, data)`：删旧 `chara`/`ccv3` tEXt 块 → IEND 前插 `chara`（base64 JSON）→ 再尝试插 `ccv3`（spec 改写为 v3）。
- 依赖：`png-chunks-extract` + `png-chunk-text` + 自家 `src/png/encode.js`。
- **AIGX 现状只导 JSON**（Dreamland.tsx:199-223 导入只认 `.json` accept）。社区主流卡是 PNG——批次 5/后续
  若要「别人的卡能进来」，需前端 PNG tEXt 解析（纯前端可做：FileReader→ArrayBuffer→手动 PNG chunk 扫描，
  不必引 ST 依赖）。**本 6 批清单未列 PNG——标记「未列入，向 architect 确认是否加进批次 5 或后续」**。

---

## 6. 现有 `toCharacterCardV2`/`fromCharacterCard` vs v2 全字段的差距

**`toCharacterCardV2`（dreamland.ts:202-223）已写**：`spec/spec_version/data.{name,description,personality,
scenario,first_mes,mes_example,system_prompt,post_history_instructions(''),alternate_greetings([]),
character_book,tags,creator('AIGX 心动梦境'),character_version('1.0'),extensions{dreamland_tagline,
dreamland_avatar}}`。validator 会因缺 `creator_notes` 判 V2 失败（ST 内部用 `_.get` 兜底所以实际可导入）。

**差距清单（读侧 `fromCharacterCard` :230-260 全部未读，写侧未写/写死）**：

| v2 字段 | AIGX 现状 | 批次归属 |
|---|---|---|
| `creator_notes` | 不读不写（validator 必填项缺失） | 批次 5 顺带补（读写兜底即可） |
| `alternate_greetings` | 导出写死 `[]`；**导入不读** | **批次 3（主战场）**：`DreamCharacter` 加 `alternateGreetings: string[]`，导出写数组、导入读 string 或 string[]（ST 兼容两种形态，characters.js:572-576） |
| `character_book` | 原样存取不消费 | **批次 1** |
| `post_history_instructions` | 写死 `''`、不读 | 可不接（AIGX 无「历史后再注入」位），标「不做，保字段不丢」 |
| `creator/character_version` | 写死 | 保持 |
| `extensions.{talkativeness,fav,world,depth_prompt}` 等 ST 私有 | 不读 | **批次 2 需要 `talkativeness`（群聊发言倾向）与 `extensions.world`（绑定的独立世界书名）——建议批次 2 读 `talkativeness`，`world` 本期不做** |
| v1 平铺兼容 | 已做（obj.data 不存在时顶层读） | — |
| 同 id 覆盖语义 | 已做（沿用卡 id） | — |

**`characterBook` 当前是 `unknown` 透传**（dreamland.ts:36-37, :136, :256）——批次 1 要定型成
`LoreEntry[]` 结构（见 §5.1 第二形态），`normalizeCharacter` 同时要开始校验/兜底条目字段
（现在 hand-rolled JSON 会把任意垃圾存进去）。

---

## 7. 能力 vs 六批任务差距矩阵（每批：现状 → 要改的文件）

| 批次 | 现状 | 主改文件 | 新增文件建议 |
|---|---|---|---|
| **1 世界书注入** | `characterBook` 只存不消费；`composeSystemPrompt` 单参 | `lib/dreamland.ts`（`LoreEntry` 类型 + `selectLoreEntries()` + `composeSystemPrompt` 第二可选参数——不传必须字节一致）；`pages/Dreamland.tsx`（编辑弹窗加「世界书」折叠区，`openEdit`/`submit` 带条目）；`pages/Dreamland.css`（折叠区样式） | 无需新文件（纯逻辑进 dreamland.ts + 测试进 `lib/dreamland.test.ts` 扩条目） |
| **2 多角色群聊** | 一次一角色；提示词落**全局** assistant config（Chat.tsx:477-481）；无会话级绑定 | `lib/dreamland.ts`（`composeGroupSystemPrompt` 之类）；`pages/Dreamland.tsx`（多选→「组队开聊」）；**`pages/Chat.tsx`（会话级角色绑定挂载点：config→session 级，含消费/清理/切会话恢复）**；**`pages/chat-session.ts`（`DebugMessage` 传 extra.character：toPersisted/fromPersisted 双侧）**；`components/chat/types.ts`（DebugMessage 加字段） | 可选 `lib/dreamland-group.ts`（若 architect 决定群装配独立成模块） |
| **3 多开场白与重开** | `alternateGreetings` 不存不读；重开无 | `lib/dreamland.ts`（字段+互转，§6）；`pages/Dreamland.tsx`（选开场白弹窗 + 「重开一条线」按钮，复用 `api.forkChatSession(id, 0)` 后 `replaceChatMessages` 写新开场白） | 无（或弹窗组件并进 Dreamland.tsx） |
| **4 消息级角色归属** | `AsstMessages` 助手 who 行只有 `model 名`（AsstMessages.tsx:166-168）；**无 Markdown 导出**（§4.3） | `components/chat/types.ts` + `pages/chat-session.ts`（extra 往返，与批次 2 同一处）；`components/chat/AsstMessages.tsx`（who 行渲染 `extra.character` + 头像）；`pages/Chat.tsx`（导出入口按钮） | **新增 `pages/chat-export.ts`（会话→Markdown 纯函数）+ 对应测试**（批 4 唯一「新能力」） |
| **5 服务端持久化** | localStorage 单点（Dreamland.tsx:68-83 首启种子 + persist） | Rust 侧见 BACKEND-SCOUT（chat_session 模式 1:1）；前端 `lib/dreamland.ts`（`loadCharacters/saveCharacters` 改「服务端权威 + 首帧缓存」，参照 `lib/sidebar-layout.ts` 读写策略）；`pages/Dreamland.tsx`（错误降级 toast）；`src/api/endpoints/`（新 `dreamland.ts` endpoint 文件并进 `api/index.ts` 合并） | 后端 `src/dreamland/mod.rs`（新）+ 三处登记（openapi.rs paths+add、agent/registry covers、route inventory）——细节全在 BACKEND-SCOUT §「三处登记」 |
| **6 从对话反推卡** | 无 | `pages/Chat.tsx`（入口按钮，抄 `summarizeTitle` 的 `testChannelChat` 非流式形态 :504-512）；`lib/dreamland.ts`（`fromCharacterCard` 复用做解析） | 解析失败展示原始输出的 UI 可并进 Chat.tsx 或抽 `components/dreamland/*`（architect 定） |

**每批都要动的共同件**：`frontend/src/i18n/zh.json` + `en.json`（key 集合同步，
`node scripts/i18n-fill-missing.mjs --check`）；改了 `frontend/src` 任何源码须重建 `static/` 同 commit。

---

## 8. 测试基线（2026-12-02 实测）

- `node node_modules/vitest/vitest.mjs run`（frontend 下）：**93 个文件 / 1144 条全绿**（161.6s）。
- `src/lib/dreamland.test.ts`：**17/17 绿**（单独跑 10.6s）。覆盖：装配顺序与收口句、空段、全空返 `''`、
  开场白兜底、v2 导出结构、导出↔导入往返、v1 平铺、无名字 null、同 id 覆盖、filter/collectTags、
  localStorage 往返与坏数据。
- 相关既有测试（批次 2/4 会碰的）：`src/pages/Chat.test.tsx`（5 条：布局/会话列表/输入区/调试切换/设置抽屉——
  目前不覆盖 extra 往返）、`src/pages/chat-state.test.ts`、`src/pages/chat-attachments.test.tsx`。
- **`chat-session.ts` 的 `toPersistedMessage/fromPersistedMessage` 没有专属测试文件**——批次 2 的
  extra 往返测试是第一枚钉子，建议顺手补 `src/pages/chat-session.test.ts`。
- i18n：`zh.json`/`en.json` 里 dreamland 相关 key 已核对逐条在两侧（见 §9 R7 的一个例外）。

---

## 9. 冲突 / 风险清单（lead 必读，按影响排序）

- **R1（架构冲突，批 2 前必须裁决）**：Dreamland 角色提示词写进的是 **`AssistantConfig.systemPrompt`（全局、本机、跨会话）**，不是会话属性（Chat.tsx:477-481 写、:611 每次发送读）。后果：开过一次梦境对话后，**该浏览器所有会话**都带这个角色 system prompt，直到手动清掉。批次 2 的「会话级角色绑定」实际上是**把挂载点从 config 迁到 session**——建议迁移方案顺带修批次 1-3 的单角色场景（session 级 `extra` 或后端 session 字段），`persistConfig(...,'dreamland')` 那段随即退役。不迁移则多角色无法互不串味。
- **R2（兼容硬约束）**：批次 1 要求「不传第二参输出与现在逐字节一致」——现输出格式在 §2 有逐字模板，`dreamland.test.ts:35-63` 是现成回归钉。新增段（世界书）只能插在收口句之前/之后明确定义的位置。
- **R3（数据丢失静默）**：`fromPersistedMessage` 白名单会静默丢 `extra.character`（§4.2）。**批次 2 落 extra 时不改双侧转换 = 功能看着能写、刷新后消失**。同理 `DebugMessage`（components/chat/types.ts）需加字段，且 ChatDebugger 路径（`components/ChatDebugger` 的 DebugMessage import）不受影响要一并确认。
- **R4（导入面窄）**：只认 JSON 卡。SillyTavern 生态主形态是 **PNG tEXt**（§5.6）+ CharX(zip) + YAML。六批任务未列 PNG——若目标是「社区现成的卡能直接用」（dreamland.ts:7 注释的自述），建议 architect 把「PNG `chara`/`ccv3` 读取」列入批次 5 或单开一批（纯前端 chunk 扫描可行，不引 ST 依赖）。
- **R5（宏未替换）**：ST 卡普遍使用 `{{char}}/{{user}}` 宏（示例对话、世界书 key 都可能含）。AIGX `composeSystemPrompt`/匹配均原样拼接。批次 1 的 `selectLoreEntries` 若做 `substituteParams` 需用户名来源（AIGX 无 persona 概念——可暂用「你/角色名」替换或原样保留，需 architect 拍板，标「未确定」）。
- **R6（键名双份）**：`aigx_dreamland_prompt` 在 Dreamland.tsx:44（导出常量）与 Chat.tsx:468（**字面量硬编码**）各一份；`aigx_playground_active` 同样两份（Dreamland.tsx:46 / Chat.tsx:426,729）。改键名会静默断链——批次实现时若动这些键，三处必须同改；建议顺手收敛到 `lib/` 常量（顺带修掉 R7 的导入失配）。
- **R7（i18n 缺口实测）**：`t('没认出角色卡格式（需 character card v2 或本页导出的 JSON）')`（Dreamland.tsx:211）**在 zh.json 与 en.json 双侧都不存在**（逐条 grep 核对，其余 23 条 dreamland 相关 key 双侧齐）——en 界面会显示中文原文。批次 1 改动顺手补齐双侧 key。
- **R8（fork 语义）**：批次 3「重开一条线」用 `forkChatSession(id, 0)`——后端 `message_seq` 0-based **含该条**，复制有界（200 条/128KiB 超限保尾部、`dropped` 如实返回）。开场白重开若期望「干净新会话 + 一条新开场白」，fork(0) 后必须 `replaceChatMessages` 整表替换为 `[新开场白]`，否则会带上旧会话第 0 条（旧开场白）。
- **R9（startChat 竞态）**：Dreamland `startChat` 的 `replaceChatMessages(...,false)` 失败被吞（「不拦路」）→ 用户可能进到**无开场白**会话；且 `ACTIVE_SESSION_KEY` 写失败（隐私模式）时跳转后 Chat 找不到该会话、回落 list[0]。多角色批次放大该链路（N 段写入 N 个失败点），建议批次 2 时把「会话创建→注入」改成后端一次完成或至少汇总报错。
- **R10（验证纪律）**：`characterBook` 现在是 `unknown` 透传——批次 1 定型 `LoreEntry` 后，`normalizeCharacter` 要对老数据（可能是任意形状）做兜底不 throw；导入的 ST 卡 `character_book.entries` 可能是**数组**（v2 spec）或**对象 map**（ST UI 形态 `{entries:{0:{...}}}`，Eldoria.json 实测）——**两种都要认**，这是 v2 spec 与 ST 实现的真实分叉（characters.js:634-639 转换时两种来源都有）。

---

## 附：给 architect 的最小数据结构提案（供裁决，不是决定）

```ts
// lib/dreamland.ts 批次 1 增量（与 lead 批次 1 规格逐条对齐，来源见 §5.1-5.3）
export interface LoreEntry {
  keys: string[];               // v2 entries[].keys（= ST key）
  secondary_keys: string[];     // 批次 1 可存不消费
  content: string;
  enabled: boolean;            // = !disable
  insertion_order: number;      // 升序拼装（§5.2 已核 ST 语义）
  case_sensitive: boolean;     // 默认 false，与 ST 全局默认一致
  constant: boolean;           // 恒注入
  selective: boolean;           // 存不消费（ST 恒 true 化）
  position: 'before_char' | 'after_char';
  comment?: string;             // 条目标题（lead 规格的「条目标题或首 20 字」来源）
  extensions?: unknown;         // ST 私有字段兜底保真，不丢数据
}
export function selectLoreEntries(c: DreamCharacter, recentMessages: string[], scanDepth = 6): LoreEntry[];
export function composeSystemPrompt(c: DreamCharacter, opts?: { loreEntries?: LoreEntry[] }): string;
```

（lead 规格里 `case_sensitive: boolean` 非 ST 的三态 null——按 lead 规格走布尔即可，`extensions.case_sensitive` 读取时 null→false。）
