# 心动梦境 · 逐批实施蓝图（PLAN）

> 作者：dl-architect（team `aigx-dreamland-tavern`）
> 输入：`SCOUT.md`（前端 + SillyTavern 侦察）、`BACKEND-SCOUT.md`（后端存储侦察）、lead 四次拍板。
> 行号基于 2026-12-02 工作区快照。**本文件只做蓝图，不含产品代码改动。**
>
> 读者：dl-core（前端实现）、dl-backend（Rust 实现）、dl-verifier（验收）、lead（拍板/合并）。

---

## 0. 一页纸总览

> **⚠️ 排期核心事实（lead 2026-12-02 修正）**：`frontend/src/pages/Chat.tsx` 正被「聊天页改版」团队重写。**任何 Chat.tsx 接线现在都不能做。** 每批拆成 **a（可立即做，不碰 Chat.tsx）** 与 **b（等 lead 放行）** 两个波次：
> - **波 A（立即开工）**：批 1、批 1.5a、批 2a、批 3a、批 5 前端 api/load-save、批 5 后端 `src/dreamland/mod.rs`。
> - **波 B（等 lead 放行）**：批 1.5b、批 2b、批 3b、批 4、批 6。

| 批次 | 主题 | 波次 | 主改文件 | 归属 |
|---|---|---|---|---|
| **1** | 世界书注入 + 键名收敛 + i18n 补齐 | **A** | `lib/dreamland.ts`、`Dreamland.tsx`、`Dreamland.css` | dl-core |
| **1.5a** | R1 存储层：`SessionCharacterBinding` + 单测 | **A** | `lib/dreamland.ts`、`lib/dreamland.test.ts` | dl-core |
| **1.5b** | R1 接线：Chat.tsx 三处（写入/读取/交接） | **B** | `Chat.tsx`、`chat-session.ts` | dl-core |
| **2a** | 群聊 prompt/开场白 + `DebugMessage.character` + R3 双侧管道 | **A** | `lib/dreamland.ts`、`components/chat/types.ts`、`chat-session.ts`、`chat-session.test.ts`（新） | dl-core |
| **2b** | 群聊 Chat.tsx 接线（角色条展示等） | **B** | `Chat.tsx` | dl-core |
| **3a** | `alternateGreetings` 数据结构 + v2 互转 + Dreamland 选开场白 | **A** | `lib/dreamland.ts`、`Dreamland.tsx`、`Dreamland.css` | dl-core |
| **3b** | 重开一条线（依赖读会话级 binding） | **B** | `Dreamland.tsx`（读 binding）、`Chat.tsx`（如需） | dl-core |
| **5** | 服务端持久化（角色卡） | **A**（前后端均不碰 Chat.tsx） | 新 `src/dreamland/mod.rs`（dl-backend）+ `api/endpoints/dreamland.ts`、`lib/dreamland.ts`、`Dreamland.tsx`（dl-core）+ 登记补丁 | dl-backend ∥ dl-core |
| **4** | 消息级角色归属 + 会话导出 Markdown | **B** | `AsstMessages.tsx`、`Chat.tsx`、新 `pages/chat-export.ts` | dl-core |
| **6** | 从对话反推角色卡 | **B** | `Chat.tsx`、`lib/dreamland.ts` | dl-core |

**波内排期：波 A = 1 → 1.5a → 2a → 3a → 5；波 B = 1.5b → 2b → 3b → 4 → 6。**
波 A 全部不碰 Chat.tsx，可并行/串行推进；波 B 强依赖 Chat.tsx，等 lead 明确放行（§4、§9）。

**三条全局纪律（每批都适用）：**
1. **不碰 `static/`、不跑 `frontend build`**。每批 commit 不含 `static/`；由 lead 在全部批次合并后用 **Node 22 + `npm ci`** 统一重建（见 §10）。
2. **只 commit 自己独占的文件**；共享文件（`main.rs`/`state.rs`/`openapi.rs`/`registry/tests.rs`/`admin/mod.rs`/`Chat.tsx`）的改动一律走补丁或等 lead 排序（见 §8、§11）。
3. **本地不编译 Rust**；Rust 侧只跑 `cargo fmt --all -- --check`，`cargo test`/闸门测试全部**「待 CI 验证」**，不得声称已验证。

---

## 1. 数据模型（逐字段 + 默认值）

所有前端类型集中在 `frontend/src/lib/dreamland.ts`（dl-core 独占）。所有类型**向后兼容**：`normalizeCharacter` 对老数据/任意形状必须兜底不 throw。

### 1.1 `LoreEntry`（批次 1 新增）

v2 卡 `character_book.entries[]` 的直白子集（来源 SCOUT §5.1-5.3）。字段名沿用 v2 spec（snake_case），因为卡内就是这套命名。

```ts
export interface LoreEntry {
  /** v2 entries[].keys（= ST key）。主键 OR 语义：任一命中即激活 */
  keys: string[];                 // 默认 []
  /** 次键（配 selective + selectiveLogic）。批次 1 存不消费 */
  secondary_keys: string[];       // 默认 []
  /** 注入正文 */
  content: string;                // 默认 ''
  /** = !disable（灰灯）。停用条目跳过 */
  enabled: boolean;               // 默认 true
  /** 插入序。升序拼装（SCOUT §5.2 已核 ST 语义：大 order 更靠近末尾） */
  insertion_order: number;        // 默认 100
  /** 大小写敏感（ST 三态 null=跟随全局，AIGX 按 lead 规格压成布尔，null→false） */
  case_sensitive: boolean;        // 默认 false
  /** 恒注入（蓝灯），跳过关键词检查 */
  constant: boolean;              // 默认 false
  /** 次键闸开关。ST 恒 true 化，批次 1 存不消费 */
  selective: boolean;             // 默认 true
  /** 注入位置。AIGX 只需 before_char / after_char 两档（SCOUT §5.2 的 8 档只取 2） */
  position: 'before_char' | 'after_char';  // 默认 'before_char'
  /** 条目标题/备忘（列表展示；缺省时 UI 用 keys 前 20 字兜底） */
  comment?: string;               // 默认 undefined
  /** ST 私有高级字段兜底保真，不丢数据（读写原样透传） */
  extensions?: unknown;           // 默认 undefined
}
```

**归一函数** `normalizeLoreEntry(raw: unknown): LoreEntry`（新增，内部用）：
- `keys`：数组→过滤非字符串；字符串→`[s]`；其它→`[]`。
- `enabled`：`raw.enabled` 布尔优先；否则 `raw.disable` 取反；否则 `true`（兼容 ST UI 的 `disable` 形态）。
- `insertion_order`：数字→用；否则读 `raw.order`（ST UI 形态）；否则 `100`。
- `position`：`'before_char'|'after_char'` 直取；数字 `0→before_char`，非 0→`after_char`；`extensions.position` 数字兜底；否则 `'before_char'`。
- `case_sensitive`：布尔→用；`null`→`false`；否则读 `extensions.case_sensitive`，缺省 `false`。
- `extensions`：对象原样；否则 `undefined`。

### 1.2 `CharacterBook`（批次 1：把 `characterBook?: unknown` 定型）

**关键事实（SCOUT R10）**：v2 spec 的 `character_book.entries` 是**数组**，ST UI 导出可能是**对象 map**（`{entries:{0:{...},1:{...}}}`）。两种都要认。

```ts
export interface CharacterBook {
  /** 条目（数组，已归一）。对象 map 在归一阶段转成数组 */
  entries: LoreEntry[];
  /** ST 额外字段（name/scan_depth/token_budget/recursive_scanning/extensions…）原样保真 */
  [key: string]: unknown;
}
```

**`DreamCharacter.characterBook` 类型**：`characterBook?: CharacterBook;`（由 `unknown` 收窄）。

**归一函数** `normalizeCharacterBook(raw: unknown): CharacterBook | undefined`（新增）：
- `raw` 非对象 → `undefined`。
- 取 `raw.entries`：
  - 数组 → 逐条 `normalizeLoreEntry`。
  - 对象（非数组） → `Object.values(...)` 逐条 `normalizeLoreEntry`（ST UI map 形态）。
  - 缺失/其它 → `entries: []`。
- 其余顶层字段原样展开进返回对象（保真 `extensions`/`scan_depth` 等）。
- 空 book（`entries: []` 且无其它字段）→ 可返回 `undefined` 以保持旧数据「无世界书」语义（写入侧 `toCharacterCardV2` 时 `character_book: undefined` 与旧 `[]` 等价，均可）。

**`normalizeCharacter` 改动**：`characterBook: normalizeCharacterBook(input.characterBook)`（原来 `input.characterBook` 原样透传）。

### 1.3 `alternateGreetings`（批次 3 新增）

```ts
/** 备用开场白（v2 data.alternate_greetings）。导入读 string 或 string[]（ST 兼容两种形态） */
alternateGreetings: string[];     // 默认 []
```

- `EMPTY_CHARACTER` 增 `alternateGreetings: []`。
- `normalizeCharacter`：`Array.isArray→过滤非字符串；字符串→[s]；否则 []`。
- `toCharacterCardV2`：`alternate_greetings: c.alternateGreetings`（替换现在写死的 `[]`）。
- `fromCharacterCard`：读 `data.alternate_greetings`（string 或 string[] 都收）。

### 1.4 群聊绑定（批次 2 新增，会话级）

**R1 拍板：角色提示词会话级化**。会话级绑定的物理形态（前端 localStorage，键带 sessionId）——批 2 不碰后端，最小侵入：

```ts
/** 一个会话绑定的角色（会话级，随 sessionId 走；切会话不串味） */
export interface SessionCharacterBinding {
  sessionId: string;
  /** 绑定的角色名册（群聊=多个；单角色=1 个）。用于 UI 展示与重开 */
  characters: Array<{ id: string; name: string; avatar: string }>;
  /** 已装配好的会话级 system prompt（单角色=composeSystemPrompt；群聊=composeGroupSystemPrompt） */
  systemPrompt: string;
  updatedAt: number;
}

export const SESSION_BINDING_PREFIX = 'aigx_dreamland_session:';
export function loadSessionBinding(sessionId: string): SessionCharacterBinding | null;
export function saveSessionBinding(b: SessionCharacterBinding): void;
export function clearSessionBinding(sessionId: string): void;
```

- 存储键：`aigx_dreamland_session:{sessionId}`（JSON）。
- `loadSessionBinding`：坏 JSON→`null`；`characters` 过滤非法项；`systemPrompt` 非字符串→`''`。
- 生命周期：`Dreamland.startChat`/组队开聊写入；`Chat` 删会话时 `clearSessionBinding(id)`（最小挂点，删会话回调里加一行）。

### 1.5 `extra.character`（批次 2 管道 + 批次 4 渲染/导出）

`components/chat/types.ts` 的 `DebugMessage` 增字段：

```ts
/** 这条助手消息由哪个角色说出（群聊归属）。UI 元数据，不发上游 */
character?: { id: string; name: string; avatar: string };
```

**双侧转换（R3，硬要求）**——`pages/chat-session.ts`：

```ts
// toPersistedMessage（写入侧）：白名单加一项
if (m.character && typeof m.character === 'object' && typeof m.character.name === 'string') {
  extra.character = m.character;
}

// fromPersistedMessage（读取侧）：白名单放行 character（防御式）
const ch = extra.character;
if (ch && typeof ch === 'object' && typeof (ch as { name?: unknown }).name === 'string') {
  const c = ch as Record<string, unknown>;
  msg.character = {
    id: typeof c.id === 'string' ? c.id : '',
    name: c.name as string,
    avatar: typeof c.avatar === 'string' ? c.avatar : '',
  };
}
```

> **R3 铁律**：只改写入侧不改读取侧 = 刷新即丢（整表 replace 会抹掉读不出的键）。**两侧必须同批改**，测试断言往返不丢。

### 1.6 服务端存储 JSON 形态（批次 5）

**文件**：`src/dreamland/mod.rs`（dl-backend 独占）。**照抄 `src/chat_session/mod.rs` 模式**（verify_user 私域 + FileStore + 键隔离），**不照抄 `orders.rs` 的 verify_admin**。

**键设计（user_id 进键 = 归属物理边界）**：
- 卡片：`dreamland_char:{user_id}:{id}`
- 默认角色：`dreamland_default:{user_id}`（存一个 id 字符串或 `{id}` JSON）

**存储结构体（camelCase 对齐前端 `DreamCharacter`，字段闭合）**：

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DreamCharacterCard {
    pub id: String,                                   // 缺省 handler 生成 card-{ts}
    #[serde(default)] pub user_id: String,            // 请求体无此字段，handler 用 verify_user 覆盖
    #[serde(default)] pub name: String,
    #[serde(default)] pub avatar: String,
    #[serde(default)] pub tagline: String,
    #[serde(default)] pub description: String,
    #[serde(default)] pub personality: String,
    #[serde(default)] pub scenario: String,
    #[serde(default)] pub first_message: String,      // ← camelCase firstMessage
    #[serde(default)] pub example_dialogue: String,   // ← exampleDialogue
    #[serde(default)] pub system_prompt: String,      // ← systemPrompt
    #[serde(default)] pub tags: Vec<String>,
    #[serde(default)] pub alternate_greetings: Vec<String>, // ← alternateGreetings
    #[serde(default)] pub character_book: Option<Value>,    // ← characterBook（前端 CharacterBook 原样存）
    #[serde(default)] pub created_at: i64,            // ← createdAt（ms）
    #[serde(default)] pub updated_at: i64,            // ← updatedAt（ms）
}
```

> 字段闭合（批 1–3 定型的 DreamCharacter 全字段都在上面），无需 `flatten`。`#[serde(rename_all="camelCase")]` 保证前端零映射直接收发。`user_id` 由 handler 覆盖写入，响应可原样返回。

**`DreamlandStore`**（`store: Arc<FileStore>`，与 `ChatSessionStore` 同构）：

```rust
pub struct DreamlandStore { store: Arc<FileStore> }
impl DreamlandStore {
    pub fn new(store: Arc<FileStore>) -> Self;
    fn char_key(user_id: &str, id: &str) -> String;              // dreamland_char:{u}:{id}
    fn default_key(user_id: &str) -> String;                     // dreamland_default:{u}
    pub fn upsert(&self, card: &DreamCharacterCard) -> Result<()>;
    pub fn get(&self, user_id: &str, id: &str) -> Result<Option<DreamCharacterCard>>;
    pub fn list_for_user(&self, user_id: &str) -> Result<Vec<DreamCharacterCard>>; // 坏 JSON 跳过，按 updated_at 倒序
    pub fn delete(&self, user_id: &str, id: &str) -> Result<()>;
    pub fn set_default(&self, user_id: &str, id: &str) -> Result<()>;
    pub fn get_default(&self, user_id: &str) -> Result<Option<String>>;
}
```

**HTTP handlers**（全部 `verify_user(&state,&headers).await?` → `user.id` 隔离 → `{success:true,data:...}`）：

| handler | 方法/路径 | 行为 |
|---|---|---|
| `handle_list_characters` | GET `/api/dreamland/characters` | `list_for_user` + `get_default`，返回 `{data:[...], default_id}` |
| `handle_upsert_character` | POST `/api/dreamland/characters` | body=卡片；`id` 空→生成；`user_id=user.id`；`created_at` 0→now；`upsert` |
| `handle_delete_character` | DELETE `/api/dreamland/characters/{id}` | 先 `get` 确认归属存在（不存在→404）；`delete` |
| `handle_set_default_character` | PUT `/api/dreamland/characters/{id}/default` | `get` 确认存在；`set_default` |

> 4 后端零分叉：业务只碰 `FileStore`（SCOUT BACKEND §1.3），后端由 feature 决定（sqlite-kv 默认 / postgres=PgStore / mysql 与 no-default 降级 JsonFileStore）。

---

## 2. 文件所有权表

**独占 = 只有该 owner 改，其他人只读。** 跨 owner 的文件走补丁（§8）。

### 2.1 前端

| 文件 | 批次 | 归属 | 说明 |
|---|---|---|---|
| `frontend/src/lib/dreamland.ts` | 1,1.5,2,3,5,6 | **dl-core 独占** | 数据层全类型/纯函数；dl-backend 只读不改 |
| `frontend/src/pages/Dreamland.tsx` | 1,2,3,5,6 | **dl-core 独占** | 角色管理页；批 5 仅改 load/save 策略 |
| `frontend/src/pages/Dreamland.css` | 1,2,3 | dl-core 独占 | 折叠区/多选/开场白样式 |
| `frontend/src/lib/dreamland.test.ts` | 1,2,3 | dl-core 独占 | 逐批扩用例 |
| `frontend/src/pages/chat-session.ts` | 1.5,2,4 | dl-core | `extra.character` 双侧 + 会话绑定读取 |
| `frontend/src/components/chat/types.ts` | 2 | dl-core | `DebugMessage.character?` |
| `frontend/src/components/chat/AsstMessages.tsx` | 4 | dl-core | who 行渲染 `extra.character` |
| `frontend/src/pages/Chat.tsx` | 1.5,2,4,6 | **dl-core，但与他人共享** | 只加最小渲染分支/新 prop/新入口；**4/6 等 lead 放行** |
| `frontend/src/pages/chat-export.ts` | 4 | dl-core 新增 | 会话→Markdown 纯函数 |
| `frontend/src/pages/chat-export.test.ts` | 4 | dl-core 新增 | 导出单测 |
| `frontend/src/pages/chat-session.test.ts` | 2,4 | dl-core 新增 | extra 往返第一枚钉子（现在无此文件） |
| `frontend/src/api/endpoints/dreamland.ts` | 5 | dl-core 新增 | 角色卡 CRUD endpoint |
| `frontend/src/api/index.ts` | 5 | dl-core | 合并 dreamland endpoint（一行展开） |
| `frontend/src/i18n/zh.json` / `en.json` | 1,2,3,4,5,6 | dl-core | 每批 key 集同步 |

### 2.2 后端（Rust）

| 文件 | 批次 | 归属 | 说明 |
|---|---|---|---|
| `src/dreamland/mod.rs` | 5 | **dl-backend 独占，新增** | 存储 + handler + 单测，零冲突 |
| `src/main.rs` | 5 | **共享（脏）→ 只出补丁** | `mod dreamland;` + 初始化 + AppState + 4 route |
| `src/api/openai/state.rs` | 5 | **共享（脏）→ 只出补丁** | `pub dreamland_store` |
| `src/api/admin/openapi.rs` | 5 | **共享（脏）→ 只出补丁** | `paths_dreamland()` + 数组 + `real_admin_routes` |
| `src/agent/registry/tests.rs` | 5 | **共享（脏）→ 只出补丁** | `EXEMPT_PREFIXES` 加 `/api/dreamland` |
| `src/api/admin/mod.rs` | — | **不改** | 走顶层模块 `crate::dreamland::*`，完全不碰（BACKEND §2.5） |

> **共享文件的补丁统一写进 `docs/dreamland/REGISTRATION-PATCH.md`**（dl-backend 产出，§8），**不提交**。

### 2.3 Chat.tsx 最小侵入挂载点（dl-core 遵守）

> 原则：**只加新 prop / 新组件 / 新渲染分支，不改无关逻辑**。每次改 Chat.tsx 前先 `git diff` 确认没有他人未提交改动抢同一行区间；有冲突就停下问 lead。

| 批次 | 行区间（现状） | 改法（最小） |
|---|---|---|
| **1.5** | `:464-485` 交接块 | 把 `persistConfig({...systemPrompt})` 换成 `saveSessionBinding({sessionId:active, characters:[...], systemPrompt:pending.prompt, updatedAt:now})`；**不动全局 config** |
| **1.5** | `:610-611` 发送注入 | 抽 `resolveSessionSystemPrompt(activeIdRef.current)`：先读 `loadSessionBinding(id)?.systemPrompt`；无 binding 才回退 `cfg.systemPromptEnabled?cfg.systemPrompt:''`。**只换这一行取值来源** |
| **1.5** | `:714-717` 切会话载入 | 切会话后无需额外状态（发送时按 activeId 现读 binding）；若 UI 要显示当前角色，加一个只读展示，不改消息流 |
| **2** | 无新增结构性改动 | 群聊 prompt 已在 binding.systemPrompt 里（1.5 的读取路径直接生效）；如做「群聊角色条」加一个新展示组件，独立于消息流 |
| **4** | `:1155-1166` `<AsstMessages>` | 传新可选 prop（如 `sessionCharacters`）或在 `AsstMessages` 内读 `message.character`（**优先后者，零 Chat.tsx 改动**） |
| **4** | 顶栏 `:1118-1125` 或侧栏 | 加一个「导出 Markdown」入口按钮（新按钮 + 调 `chat-export.ts`），不碰既有按钮 |
| **6** | `:504-512` `summarizeTitle` 形态 | 抄同一 `api.testChannelChat` 非流式调用做「反推卡」，新增一个入口按钮 + 新 handler，不改 summarizeTitle |

---

## 3. 逐批：改动点 / 验收 / 门槛 / commit

> 每批通用门槛（前端）：`npm run typecheck`（tsc --noEmit 0 错）→ `npm run lint`（eslint `--max-warnings 0`）→ `npx vitest run <file>`（目标文件全绿；合并前 lead 跑全量）→ `npm run i18n:check`（zh/en key 集齐）。
> **不跑 `npm run build`**（不重建 static）。

### 批次 1：世界书注入 + 键名收敛 + i18n 补齐（**波 A，不碰 Chat.tsx**）

> **波 A 边界**：本批 `lib/dreamland.ts`/`Dreamland.tsx`/`Dreamland.css`/i18n 全做；**键名收敛只做 lib 导出常量 + Dreamland.tsx 引用**，`Chat.tsx` 字面量改 import 归 1.5b（波 B）。

**改动点**
1. `lib/dreamland.ts`：
   - 新增 `LoreEntry`、`CharacterBook`、`normalizeLoreEntry`、`normalizeCharacterBook`。
   - `DreamCharacter.characterBook: CharacterBook | undefined`；`normalizeCharacter` 改调 `normalizeCharacterBook`。
   - 新增 `selectLoreEntries(c: DreamCharacter, recentMessages: string[], scanDepth = 6): LoreEntry[]`：
     - 遍历 `c.characterBook?.entries`；`enabled===false` 跳过；`constant===true` 恒收；否则主键 OR：任一 `keys` 以**大小写不敏感子串**命中 `recentMessages.join('\n')`（`case_sensitive` 为 true 时区分大小写）；空 `keys` 且非 constant 跳过。
     - 输出按 `insertion_order` **升序**。
   - `composeSystemPrompt(c, opts?: { loreEntries?: LoreEntry[] })`：
     - **不传 `opts` 或 `loreEntries` 为空 → 输出与现基线逐字节一致**（R2 硬约束，SCOUT §2 模板）。
     - `before_char` 条目按序 join `\n`，插在**最前**（`【角色设定】` 之前）。
     - `after_char` 条目按序 join `\n`，插在**收口句之前**（保持收口句永远最后）。
     - 每段之间 `\n\n`。
   - 键名收敛：导出 `export const DREAMLAND_PROMPT_KEY = 'aigx_dreamland_prompt';` 与 `export const ACTIVE_SESSION_KEY = 'aigx_playground_active';`（现在 `Dreamland.tsx:44`/`:46` 和 `Chat.tsx:468`/`:426,729` 各一份硬编码——**R6**）。`Dreamland.tsx` 改为 import，`Chat.tsx` 改为 import 常量（**改 Chat.tsx 仅这两处字面量，不动其它**）。
2. `Dreamland.tsx`：
   - 编辑弹窗（`:466-483` tags 段之前或之后）加「世界书」**折叠区**：`entries` 列表（每条：标题/关键词/正文/constant/enabled/position/order），增删改；`openEdit`/`submit` 带 `characterBook`（`openEdit` 已带，确认 `submit` 的 `normalizeCharacter` 保留）。
   - 补 i18n key：`'没认出角色卡格式（需 character card v2 或本页导出的 JSON）'`（`:211`）zh/en 双侧（**R7**），以及新增折叠区所有文案。
3. `Dreamland.css`：折叠区样式（`dreamland-lore-*`）。

**测试用例（`lib/dreamland.test.ts` 扩）**
- `selectLoreEntries: constant 条目恒注入，无视关键词`
- `selectLoreEntries: 关键词大小写不敏感子串命中`
- `selectLoreEntries: case_sensitive=true 时区分大小写`
- `selectLoreEntries: 空 key 且非 constant 跳过`
- `selectLoreEntries: enabled=false 跳过`
- `selectLoreEntries: 按 insertion_order 升序输出`
- `selectLoreEntries: scanDepth 只扫最近 N 条`
- `composeSystemPrompt: 不传第二参输出与旧基线逐字节一致`（**R2 回归钉**，用 §2 模板硬比）
- `composeSystemPrompt: before_char 段在【角色设定】之前`
- `composeSystemPrompt: after_char 段在收口句之前、收口句仍在最后`
- `normalizeCharacterBook: 认 entries 数组形态（v2 spec）`
- `normalizeCharacterBook: 认 entries 对象 map 形态（ST UI）`
- `normalizeCharacter: 老数据 characterBook 任意形状不 throw`
- `toCharacterCardV2: character_book 往返保真（含 extensions）`

**门槛**：tsc / eslint / vitest（`lib/dreamland.test.ts` 全绿，含原 17 条）/ i18n:check。

**commit message**：
```
feat(dreamland): 世界书关键词注入 + 键名收敛 + i18n 补齐

- LoreEntry/CharacterBook 定型，兼容 v2 entries 数组与 ST UI 对象 map 两种形态
- selectLoreEntries：constant 恒注入、大小写不敏感子串、insertion_order 升序
- composeSystemPrompt 加可选 loreEntries：不传时输出与旧基线逐字节一致
- aigx_dreamland_prompt/active 收敛到 lib/dreamland.ts 导出常量
- 补 zh/en 缺失 key（"没认出角色卡格式…"）

Tests: dreamland.test.ts +14（R2 字节一致回归钉）
不包含 static/
```

---

### 批次 1.5：R1 角色提示词会话级化（批 2 硬前置）

> **a/b 拆分**：
> - **1.5a（波 A）**：`lib/dreamland.ts` 加 `SessionCharacterBinding` + `load/save/clearSessionBinding` 纯函数 + 单测。**不碰 Chat.tsx**。
> - **1.5b（波 B）**：下方「改动点 2. Chat.tsx」三处接线 + 键名字面量改 import + 删会话 `clearSessionBinding`。**等 lead 放行**。硬要求：此后新会话只写会话级 binding，绝不写全局 config。

> **为什么单列**：现状 `Chat.tsx:477-481` 把角色 prompt 写进**全局** `AssistantConfig.systemPrompt`，`:611` 每次发送读它 → 开过一次梦境对话后**该浏览器所有会话**都被污染（SCOUT R1）。多角色要互不串味，必须先把挂载点从 config 迁到**会话级**。

**改动点**
1. `lib/dreamland.ts`：新增 `SessionCharacterBinding` + `loadSessionBinding`/`saveSessionBinding`/`clearSessionBinding` + `SESSION_BINDING_PREFIX`（§1.4）。
2. `Chat.tsx`：
   - **写入路径** `:477-481`：删除 `persistConfig({...systemPrompt})`；改为 `saveSessionBinding({ sessionId: active, characters: pending.characters ?? [{id:'',name:pending.name,avatar:''}], systemPrompt: pending.prompt, updatedAt: Date.now() })`。交接数据 `aigx_dreamland_prompt` 的 JSON 形态需扩展为 `{sessionId, prompt, name, characters?}`（`Dreamland.tsx` 写入侧同步）。
   - **读取路径** `:610-611`：`body.system_prompt` 来源改为 `resolveSessionSystemPrompt(activeIdRef.current)`：
     ```ts
     function resolveSessionSystemPrompt(id: string): string {
       const b = loadSessionBinding(id);
       if (b?.systemPrompt.trim()) return b.systemPrompt.trim();
       const cfg = configRef.current;
       return cfg.systemPromptEnabled && cfg.systemPrompt.trim() ? cfg.systemPrompt.trim() : '';
     }
     ```
   - **交接逻辑** `:464-485`：消费 `aigx_dreamland_prompt` 后不再改全局 config，只 `saveSessionBinding`。
   - **删会话**（`removeSession` 处）：加 `clearSessionBinding(id)`。
3. `Dreamland.tsx`：`startChat` 写入 `aigx_dreamland_prompt` 时带 `characters`（单角色=1 项）；不改 `composeSystemPrompt` 调用。

**迁移兼容（拍板：回退读全局一次）**
- 无 binding 的会话（非梦境会话、或 1.5 之前的旧梦境会话）→ 回退到 `cfg.systemPrompt`（保持既有行为不变）。
- **已知代价**：1.5 之前开过的旧梦境会话没有 binding，其角色 prompt 当初写进了全局 config，迁移后这些会话仍靠全局 config 兜底（不额外补救）；**建议 lead 在内部发布说明「旧梦境会话请重开」**。新会话一律会话级。

**测试用例（新增 `pages/chat-session.test.ts` 或 `lib/dreamland.test.ts` 内）**
- `saveSessionBinding/loadSessionBinding 往返保真`
- `loadSessionBinding: 坏 JSON 返回 null`
- `两个会话分别绑不同角色，互不串味`（s1.systemPrompt ≠ s2.systemPrompt，互不读到对方）
- `无 binding 会话 resolveSessionSystemPrompt 回退全局 config`（纯函数测试）
- `clearSessionBinding 后 load 返回 null`

**门槛**：tsc / eslint / vitest（新增用例 + 既有 `Chat.test.tsx` 5 条不红）/ i18n:check（无新增文案可不跑，但跑一次确保未破坏）。

**commit message**：
```
fix(dreamland): 角色提示词改为会话级绑定（R1），不再污染全局助手配置

- 新增 SessionCharacterBinding（localStorage aigx_dreamland_session:{id}）
- Chat.tsx 交接只写会话级 binding，发送时按 activeId 现读
- 无 binding 的会话回退全局 config（兼容旧行为）

Tests: 会话级绑定往返 + 两会话互不串味
不包含 static/
```

---

### 批次 2：多角色群聊 + `extra.character` 管道

> **a/b 拆分**：
> - **2a（波 A）**：`composeGroupSystemPrompt`/`buildGroupGreeting`（lib 纯函数）、`DebugMessage.character`（types.ts）、`chat-session.ts` R3 双侧转换 + 新建 `chat-session.test.ts`。**不碰 Chat.tsx**。
> - **2b（波 B）**：Chat.tsx 群聊接线（角色条展示等，读 1.5b 已生效的 binding）。**等 lead 放行**。
> - 下方「改动点 4. Dreamland.tsx 组队开聊」属波 A（Dreamland 页自身 UI，不碰 Chat.tsx）；「改动点 5. Chat.tsx」属波 B。

**改动点**
1. `lib/dreamland.ts`：
   - 新增 `composeGroupSystemPrompt(characters: DreamCharacter[]): string`：每个角色一段（复用 `composeSystemPrompt` 的段格式，标题带角色名，如 `【角色：温言】`），末尾加群聊规则收口句：「你会轮流扮演以上角色，每次发言以【角色名】开头表示谁在说话；始终保持各角色身份与语气，不要跳出角色，不要提及自己是 AI。」
   - `buildGreeting` 扩展：群聊可选 `buildGroupGreeting(characters)` → 每个角色 `【name】{greeting}` join `\n\n`。
2. `components/chat/types.ts`：`DebugMessage.character?`（§1.5）。
3. `pages/chat-session.ts`：`toPersistedMessage`/`fromPersistedMessage` 双侧加 `character`（§1.5，**R3 管道先落地**）。
4. `Dreamland.tsx`：卡片多选模式 + 「组队开聊」按钮：选 ≥2 角色 → `composeGroupSystemPrompt` → `createChatSession` → `replaceChatMessages([{role:'assistant', content: buildGroupGreeting(chars)}], false)` → 写 `aigx_dreamland_prompt {sessionId, prompt, characters:[...], name:'群聊'}` → navigate。单角色「开始对话」复用同链路（characters=1）。
5. `Chat.tsx`：**无需结构性改动**（1.5 的 binding 读取已生效）。可选：顶栏显示当前会话角色（新只读组件）。
6. `Dreamland.css`：多选态样式。

**测试用例**
- `composeGroupSystemPrompt: 多角色各自段 + 群聊收口句 + 以【角色名】开头约定`
- `buildGroupGreeting: 每个角色一段，带【name】前缀`
- **`chat-session.test.ts`：`toPersistedMessage→fromPersistedMessage 的 extra.character 往返不丢`**（R3 第一枚钉子）
- `fromPersistedMessage: 坏 extra.character 形状防御式忽略（不 throw）`
- `fromPersistedMessage: 无 character 时 msg.character 为 undefined`

**门槛**：tsc / eslint / vitest（新增 + `Chat.test.tsx`）/ i18n:check。

**commit message**：
```
feat(dreamland): 多角色群聊绑定 + extra.character 持久化管道（R3 双侧）

- composeGroupSystemPrompt/buildGroupGreeting
- Dreamland 多选组队开聊，会话级绑定角色名册
- DebugMessage.character + toPersisted/fromPersisted 双侧转换（写入侧+读取侧）
- 新增 chat-session.test.ts 钉住 extra 往返

Tests: 群装配 + extra.character 往返
不包含 static/
```

---

### 批次 3：多开场白 + 重开一条线

> **a/b 拆分**：
> - **3a（波 A）**：`alternateGreetings` 数据结构 + v2 互转 + `Dreamland.tsx` 选开场白弹窗（Dreamland 页 UI）。**不碰 Chat.tsx**。
> - **3b（波 B）**：重开一条线（依赖读会话级 binding）。**等 lead 放行**。硬要求：重开时显式重写会话级 binding，测试断言「重开后仍是同一角色/同一组角色」。

**改动点**
1. `lib/dreamland.ts`：
   - `DreamCharacter.alternateGreetings: string[]`（§1.3）；`EMPTY_CHARACTER`/`normalizeCharacter`/`toCharacterCardV2`/`fromCharacterCard` 全链路。
   - `buildGreeting` 不变；新增 `pickGreeting(c, index)`（index 0=firstMessage，1..n=alternateGreetings）。
   - 新增 `restartLinePlan(c, sessionId, greetingIndex)` 纯函数：返回要写入的消息 `[{role:'assistant', content: pickGreeting(c, greetingIndex)}]` 与新 binding（供测试；实际 I/O 在 Dreamland.tsx）。
2. `Dreamland.tsx`：
   - 编辑弹窗加「备用开场白」列表（多行增删）。
   - 卡片动作条加「重开一条线」（或开始对话时若有多开场白→弹选择）：
     1. `const forked = await api.forkChatSession(sessionId, 0)`（`message_seq 0` 0-based 含开场白，SCOUT R8）——**或**更稳：直接 `createChatSession` 新会话，避免 fork 带旧第 0 条。
     2. **必须** `api.replaceChatMessages(newId, [{role:'assistant', content: pickGreeting(c, idx)}], false)` **整表替换**（否则残留旧开场白，R8）。
     3. 写 `aigx_dreamland_prompt` + `saveSessionBinding`（characters=[c]）→ navigate。
   - **决策**：优先用「新建会话 + 整表替换」而非 fork(0)，语义最干净（重开=干净新线）；fork 路径仅当需要保留历史时。PLAN 定：**重开=新会话 + 一条新开场白**，不用 fork(0)。

**测试用例**
- `DreamCharacter.alternateGreetings 导出写数组`
- `fromCharacterCard: alternate_greetings 是 string[] 时读取`
- `fromCharacterCard: alternate_greetings 是单 string 时读取（ST 兼容）`
- `pickGreeting: index 0 取 firstMessage，越界回退 firstMessage`
- `restartLinePlan: 返回恰好一条开场白消息 + 正确 binding（不残留旧第 0 条）`

**门槛**：tsc / eslint / vitest / i18n:check。

**commit message**：
```
feat(dreamland): 多开场白 + 重开一条线

- DreamCharacter.alternateGreetings（v2 互转，兼容 string/string[]）
- 重开=新会话 + 整表替换为选中开场白（不残留旧开场白，R8）
- 编辑弹窗支持增删备用开场白

Tests: 开场白互转 + 重开消息计划
不包含 static/
```

---

### 批次 5：服务端持久化（后端 + 前端接线）（**波 A，前后端均不碰 Chat.tsx**）

> 后端由 **dl-backend** 做（新文件 + 补丁文档）；前端由 **dl-core** 做（endpoint + load/save 策略）。两线并行，互不抢文件。

#### 5A 后端（dl-backend，详见 §8 与 `REGISTRATION-PATCH.md`）

1. 新建 `src/dreamland/mod.rs`：`DreamCharacterCard` + `DreamlandStore` + 4 handler + `#[cfg(test)] mod tests`（§1.6）。
2. **共享文件只出补丁，不提交**（§8）：`main.rs`（`mod dreamland;` + 初始化 + AppState + 4 route）、`state.rs`（`dreamland_store`）、`openapi.rs`（paths + array + real_admin_routes）、`registry/tests.rs`（EXEMPT_PREFIXES）。
3. 自检：`cargo fmt --all -- --check`（本地可跑）；`cargo test`/闸门**待 CI 验证**。

**后端单测（待 CI）**
- `create_then_list_isolated_by_user`
- `upsert_overwrites_same_id`
- `delete_only_affects_owner`（他人删不动）
- `bad_json_in_store_does_not_panic_list`
- `reload_from_disk_preserves_cards`（新实例从磁盘重建）
- `set_default_and_get_default`

#### 5B 前端（dl-core）

1. 新增 `frontend/src/api/endpoints/dreamland.ts`：`listDreamlandCharacters` / `upsertDreamlandCharacter` / `deleteDreamlandCharacter` / `setDefaultDreamlandCharacter`；在 `api/index.ts` 合并。
2. `lib/dreamland.ts`：`loadCharacters`/`saveCharacters` 改「**服务端权威 + 首帧缓存**」（参照 `lib/sidebar-layout.ts` 与 `chat-session.ts` 的 assistant config 模式）：
   - 新增 `async loadCharactersFromServer(): { available, items }`：端点 404/失败 → `available:false`（调用方用 localStorage）；成功 → 用服务端覆盖缓存。
   - 新增 `async pushCharacterToServer(card)` / `deleteCharacterOnServer(id)` / `setDefaultOnServer(id)`（fire-and-forget，端点未就绪静默）。
   - 保留同步 `loadCharacters`/`saveCharacters` 作首帧缓存（行为不变，保证旧测试不红）。
3. `Dreamland.tsx`：首启 effect 先读缓存渲染，再 `loadCharactersFromServer` 对齐；失败 toast 降级（不炸页）。

**前端单测**
- `loadCharactersFromServer: 端点可用→覆盖缓存`
- `loadCharactersFromServer: 端点 404→available:false，调用方保留缓存`
- `pushCharacterToServer: 端点缺方法时静默不 throw`

**门槛**：前端 tsc/eslint/vitest/i18n；后端仅 `cargo fmt --check`，其余**待 CI**。

**commit message（后端，只含新文件）**：
```
feat(dreamland): 角色卡服务端持久化模块（按用户隔离）

- 新 src/dreamland/mod.rs：DreamCharacterCard + DreamlandStore + 4 handler
- 照抄 chat_session 模式（verify_user + FileStore + user_id 进键）
- 共享文件登记见 docs/dreamland/REGISTRATION-PATCH.md（不随本提交）

Tests: store 隔离/覆盖/删除/坏 JSON/重载（待 CI 验证）
不包含 static/
```
**commit message（前端）**：
```
feat(dreamland): 角色卡服务端权威 + 首帧缓存

- api/endpoints/dreamland.ts CRUD + api/index.ts 合并
- loadCharacters/saveCharacters 服务端权威、localStorage 首帧缓存、失败降级

Tests: 服务端可用/404 降级
不包含 static/
```

---

### 批次 4：消息级角色归属 + 会话导出 Markdown（**波 B，等 lead 放行**）

> 与「聊天页改版」团队抢 `Chat.tsx`。**必须等 lead 明确放行**再开工（§11）。

**改动点**
1. `components/chat/types.ts` + `pages/chat-session.ts`：**R3 双侧已在批 2 落地**；本批**复核并补强**（确保 `extra.character` 往返断言仍绿），若批 2 未落地则本批必须补。
2. `components/chat/AsstMessages.tsx`（`:166-168` who 行）：`message.character` 存在时，who 行渲染角色名 + 头像（替换/补充 `model || t('助手')`）；**只加一个条件分支**，不改其它逻辑。优先在 `AsstMessages` 内部读 `message.character`，**零 Chat.tsx 改动**。
3. **新增** `pages/chat-export.ts`（现状无导出，SCOUT §4.3）：
   - `export interface ExportInput { title: string; model: string; messages: DebugMessage[] }`
   - `export function sessionToMarkdown(input: ExportInput): string`：逐条输出；助手消息有 `character` → `### {character.name}`，否则 `### {model || '助手'}`；用户 → `### 我`；正文原样（含 reasoning 可选）。
   - `export function downloadMarkdown(filename: string, content: string): void`（Blob，参照 `Logs.tsx:196-200 triggerDownload`）。
4. `Chat.tsx`：顶栏或侧栏加「导出 Markdown」入口按钮（**新按钮**，调 `chat-export.ts`），不改既有按钮。

**测试用例**
- **`chat-session.test.ts`：`extra.character 往返不丢`（R3 权威断言，若批 2 已有则确认保留）**
- `chat-export: 会话→Markdown 保留角色名（extra.character.name 作小标题）`
- `chat-export: 无 character 时用 model/助手`
- `chat-export: 用户消息标「我」，顺序与 messages 一致`
- `AsstMessages: message.character 存在时 who 行显示角色名与头像`（testing-library）

**门槛**：tsc / eslint / vitest / i18n:check。

**commit message**：
```
feat(chat): 消息级角色归属渲染 + 会话导出 Markdown（R3 双侧复核）

- AsstMessages who 行渲染 extra.character（最小条件分支）
- 新增 chat-export.ts：会话→Markdown 保留角色名 + 下载
- extra.character 往返断言（写入侧+读取侧）

Tests: extra 往返 + Markdown 导出
不包含 static/
```

---

### 批次 6：从对话反推角色卡（**波 B，等 lead 放行**）

**改动点**
1. `Chat.tsx`：抄 `summarizeTitle`（`:504-512`）的 `api.testChannelChat` **非流式**调用形态（`stream:false`、`max_tokens` 给足如 800、`system_prompt` 指定「从对话提取角色卡 JSON」），**新增** handler `reverseEngineerCard(sessionId)` + 入口按钮。
2. `lib/dreamland.ts`：复用 `fromCharacterCard` 解析模型输出；解析失败**不猜**（返回 null，UI 展示原始输出）。
3. UI：成功→弹窗预览 + 「存入梦境」→ `saveCharacters`/服务端；失败→展示原始文本。

**测试用例**
- `反推卡: 合法 v2 JSON 输出→fromCharacterCard 解析成 DreamCharacter`
- `反推卡: 解析失败返回 null（不造空卡）`
- `反推卡: 模型输出含代码围栏（```json）时剥离后解析`

**门槛**：tsc / eslint / vitest / i18n:check。

**commit message**：
```
feat(chat): 从对话反推角色卡

- 复用 testChannelChat 非流式形态提取角色卡 JSON
- fromCharacterCard 解析，失败不猜（展示原始输出）

Tests: 反推解析 + 失败不造空卡
不包含 static/
```

---

## 4. 排期决策与理由

**排期：波 A（1 → 1.5a → 2a → 3a → 5）→ 波 B（1.5b → 2b → 3b → 4 → 6）**

> **lead 2026-12-02 排期修正（关键）**：`Chat.tsx` 正被聊天页改版团队重写，**批 1.5/2/3重开/4/6 的 Chat.tsx 接线现在不能做**。因此每批拆成 a（不碰 Chat.tsx，立即做）/ b（等放行）。

### 波 A —— 立即可做（不碰 Chat.tsx）

| 顺序 | 批次 | 为什么放这里 | commit 边界 |
|---|---|---|---|
| 1 | 世界书 | 纯 `lib/dreamland.ts` + `Dreamland.tsx`，零 Chat.tsx 冲突；定型 `LoreEntry`/`CharacterBook`/键名/i18n，是后续数据基础。 | 只含 `lib/dreamland.ts`、`lib/dreamland.test.ts`、`Dreamland.tsx`、`Dreamland.css`、`i18n/*.json`。**不含任何 Chat.tsx 改动**（键名收敛若涉及 Chat.tsx 字面量，留到 1.5b 或单列，见下）。 |
| 1.5a | R1 存储层 | `SessionCharacterBinding` + `load/save/clearSessionBinding` 纯函数 + 单测，无 UI 接线，不碰 Chat.tsx。 | 只含 `lib/dreamland.ts`、`lib/dreamland.test.ts`。**不含 Chat.tsx**。 |
| 2a | 群聊 prompt + R3 管道 | `composeGroupSystemPrompt`/`buildGroupGreeting`（纯函数）、`DebugMessage.character`（types.ts）、`chat-session.ts` 双侧转换（R3，纯函数）+ 新建 `chat-session.test.ts`。这些都不在 Chat.tsx。 | 只含 `lib/dreamland.ts`、`components/chat/types.ts`、`chat-session.ts`、`chat-session.test.ts`、`lib/dreamland.test.ts`。**不含 Chat.tsx**。 |
| 3a | 多开场白数据层 + 选开场白 UI | `alternateGreetings` 全链路（v2 互转）+ `Dreamland.tsx` 选开场白弹窗（Dreamland 页自己的 UI，不碰 Chat.tsx）。 | 只含 `lib/dreamland.ts`、`Dreamland.tsx`、`Dreamland.css`、`i18n/*.json`。**不含 Chat.tsx**。 |
| 5 | 服务端持久化 | 后端 `src/dreamland/mod.rs` 独立零冲突；前端 `api/endpoints/dreamland.ts` + `lib/dreamland.ts` load/save + `Dreamland.tsx` 首启对齐，均不碰 Chat.tsx。依赖批 1–3a 把卡片字段定型。 | 后端：只含新 `src/dreamland/mod.rs` + 文档（共享文件走补丁 §5）。前端：`api/endpoints/dreamland.ts`、`api/index.ts`、`lib/dreamland.ts`、`Dreamland.tsx`。**均不含 Chat.tsx**。 |

> **批 1 的键名收敛（R6）注意**：`aigx_dreamland_prompt`/`aigx_playground_active` 现在 `Chat.tsx` 也有字面量硬编码。**波 A 的批 1 只做 `lib/dreamland.ts` 导出常量 + `Dreamland.tsx` 引用**；`Chat.tsx` 改 import 这两处**归入波 B（1.5b 一并做）**，避免波 A 触碰 Chat.tsx。波 A 内 `Dreamland.tsx` 用导出的常量值与 Chat.tsx 现有字面量**字面相同**，故波 A 期间两侧仍一致（不会断链）。

### 波 B —— 等 lead 放行（依赖 Chat.tsx）

| 顺序 | 批次 | 为什么放这里 | commit 边界 |
|---|---|---|---|
| 1.5b | R1 接线 | Chat.tsx 三处（`:477-481` 写入改 `saveSessionBinding`、`:610-611` 读取改 `resolveSessionSystemPrompt`、`:464-485` 交接只写 binding、删会话 `clearSessionBinding`）+ 顺带把 `Chat.tsx` 的 `aigx_dreamland_prompt`/`aigx_playground_active` 字面量改 import（R6 收尾）。**硬要求（lead 拍板 3）**：此后新会话**只写会话级 binding，绝不再写全局 config**，彻底切断污染源。 | 只含 `Chat.tsx`、`chat-session.ts`（如需）。 |
| 2b | 群聊接线 | Chat.tsx 可选角色条展示等（读取 1.5b 已生效的 binding）；R3 管道已在 2a 落地，本波只接线展示。 | 只含 `Chat.tsx`（+ 新展示组件）。 |
| 3b | 重开一条线 | 依赖读会话级 binding。**硬要求（lead 拍板 4）**：重开后必须显式重写会话级角色 binding，测试断言「重开后仍是同一角色/同一组角色」。 | 只含 `Dreamland.tsx`（读 binding）、`Chat.tsx`（如需）。 |
| 4 | 角色归属 + 导出 | AsstMessages who 行渲染 `message.character`（优先 AsstMessages 内部读，零 Chat.tsx）+ 新 `chat-export.ts` + Chat.tsx 导出入口。**群聊 per-message 自动归属（lead 拍板 5）**：尽力而为——助手消息以「角色名：」开头才打 `extra.character`，未命中留空，**不猜测、不错标**。 | 只含 `AsstMessages.tsx`、`Chat.tsx`、新 `chat-export.ts`+测试、（如需要）`chat-session.ts`。 |
| 6 | 反推卡 | 抄 `summarizeTitle` 的 `testChannelChat` 非流式形态，新增 Chat.tsx 入口。 | 只含 `Chat.tsx`、`lib/dreamland.ts`（复用 fromCharacterCard）。 |

**硬约束**：波 B 任一批开工前必须 `git diff frontend/src/pages/Chat.tsx` 确认为空或与改版团队约定好行区间；有他人在改就停手问 lead（§8.1）。

---

## 5. 批次 5 登记补丁清单（`REGISTRATION-PATCH.md` 内容大纲）

> **dl-backend 本轮只提交纯新增文件**（`src/dreamland/mod.rs`）。下列 5 处共享文件改动全部写进 `docs/dreamland/REGISTRATION-PATCH.md`，**逐文件、逐 hunk、可粘贴**，由 lead 在「订阅订单」落地后统一应用。**理由**：这些文件全部有他人未提交改动，`git commit <pathspec>` 按整文件提交，无法只挑自己的 hunk，会把订阅订单改动卷入（BACKEND §7、lead 拍板决策 2）。

补丁文档必须逐条覆盖：

### P1. `src/main.rs` — 模块声明
- 位置：`:60 mod chat_session;` 后（`:61 mod checkin;` 前）。
- 加行：`mod dreamland;`
- 上下文锚：`mod chat_session;` / `mod checkin;`

### P2. `src/main.rs` — 存储初始化
- 位置：`:587 let chat_sessions = ...ChatSessionStore::new(store.clone());` 之后。
- 加行：`let dreamland_store = crate::dreamland::DreamlandStore::new(store.clone());`
- 上下文锚：`let chat_sessions = ...` / `// 自定义提供商...`

### P3. `src/main.rs` — AppState 注入
- 位置：`:885 chat_sessions,` 之后。
- 加行：`dreamland_store,`
- 上下文锚：`chat_sessions,` / `rate_limiter,`

### P4. `src/main.rs` — 路由注册
- 位置：`:2016-2039` chat 路由段之后（`/api/chat/sessions/:id/fork` 块后）。
- 加行：
  ```rust
  .route(
      "/api/dreamland/characters",
      get(crate::dreamland::handle_list_characters)
          .post(crate::dreamland::handle_upsert_character),
  )
  .route(
      "/api/dreamland/characters/:id",
      delete(crate::dreamland::handle_delete_character),
  )
  .route(
      "/api/dreamland/characters/:id/default",
      put(crate::dreamland::handle_set_default_character),
  )
  ```
- 上下文锚：`/api/chat/sessions/:id/fork` 块尾。
- ⚠️ 方法集必须与 §P6 的 `add(...)` 完全一致。

### P5. `src/api/openai/state.rs` — AppState 字段
- 位置：`:84 pub chat_sessions: crate::chat_session::ChatSessionStore,` 之后。
- 加行：`pub dreamland_store: crate::dreamland::DreamlandStore,`
- 上下文锚：`pub chat_sessions: ...` / `pub rate_limiter: ...`

### P6. `src/api/admin/openapi.rs` — 两处
**处一（文档内容）**：
- 新增 `fn paths_dreamland() -> Value`（放在 `paths_users()` 附近），内容：
  ```rust
  fn paths_dreamland() -> Value {
      json!({
          "/api/dreamland/characters": {
              "get": op("用户", "列出我的角色卡（按用户隔离）"),
              "post": op_body("用户", "新建/整份覆盖角色卡", "整份 DreamCharacter JSON（id 可缺省）")
          },
          "/api/dreamland/characters/{id}": {
              "delete": op_params("用户", "删除角色卡", &[path_param("id")])
          },
          "/api/dreamland/characters/{id}/default": {
              "put": op_params("用户", "设为默认开场角色", &[path_param("id")])
          }
      })
  }
  ```
- 在 `build_openapi_document()` 的 `for part in [...]` 数组（`:41-69`）加一项 `paths_dreamland(),`。
- **GET 禁 requestBody**（`openapi_document_well_formed` 会查）。

**处二（真实路由表）**：
- 在 `fn real_admin_routes()`（`:2265`）的 `add(...)` 列表，聊天组旁（`:2568` 后）加：
  ```rust
  add("/api/dreamland/characters", &["get", "post"]);
  add("/api/dreamland/characters/{id}", &["delete"]);
  add("/api/dreamland/characters/{id}/default", &["put"]);
  ```
- 方法集必须与 main.rs §P4 一致；`:id` 写 `{id}`。

### P7. `src/agent/registry/tests.rs` — EXEMPT_PREFIXES（**lead 拍板决策 1**）
- 位置：`const EXEMPT_PREFIXES`（`:291`）数组内，`/api/chat/sessions` 条目（`:293-296`）之后。
- 加行：
  ```rust
  (
      "/api/dreamland",
      "心动梦境角色卡：用户私域创作数据（同 /api/chat/sessions），不给运维 Agent 读写",
  ),
  ```
- **判据（写进补丁文档注释）**：判据是「该域是否提供 AI 运维面」而非「要不要登录」。`/api/chat/sessions` 同样是 verify_user 私有数据却进 EXEMPT。角色卡同类 → 进 EXEMPT_PREFIXES，**不造 AI 工具 covers**。
- 自检：`exempt_prefixes_are_alive_and_not_covered`（`:824`）要求前缀下 ≥1 条真实路由（P4 已注册满足）；不加工具 → 无 covers 矛盾。

### P8. `src/api/admin/mod.rs` — **不改**
- 走顶层模块 `crate::dreamland::*`（同 `chat_session`），完全不碰 `pub use`。补丁文档里**显式写明「本文件无需改动」**，防止误改卷入订阅订单改动。

> 补丁文档末尾附「应用顺序建议」：P1–P4（main.rs 四个 hunk）→ P5（state.rs）→ P6（openapi.rs 两处）→ P7（registry）→ 然后 lead 跑 CI 验证闸门测试全绿。

---

## 6. 静态产物策略（static/）

- **本团队不碰 `static/`、不跑 `frontend build`**。所有批次 commit **不包含 `static/`**。
- 原因：`static/` 重建必须 **Node 22 + `npm ci`**（Node 24 哈希不同，CI `static 漂移校验` 必红），且并发构建会互相抢目录（memory `project_aigx_build_deploy`、`project_aigx_e2e_binary`）。
- **由 lead 在全部批次合并后统一重建一次**：`cd frontend && npm ci && npm run build`，再提交 `static/`（单独一个 commit，message 注明「重建 static（Node 22）」）。
- 任何批次若发现 `git status` 里 `static/` 有自己没改的变动，**不 add、不 revert**，留给 lead。

---

## 7. 测试基线（合并前 lead 必须确认）

- 现状（2026-12-02）：`vitest` **93 文件 / 1144 全绿**；`lib/dreamland.test.ts` **17/17**；`pages/Chat.test.tsx` 5 条；`chat-session.ts` **无专属测试**（批 2 新建 `chat-session.test.ts` 是第一枚钉子）。
- 每批新增用例后，**合并前跑一次全量 vitest**（不是只跑目标文件），确认无回归。基线只升不降。
- Rust：本地零编译；CI 跑 `cargo test` + 闸门（`every_real_route_is_registered` / `exempt_prefixes_are_alive_and_not_covered` / `openapi_document_well_formed` / `covers_all_real_admin_routes`）。**全部「待 CI 验证」，不声称已绿。**

---

## 8. 风险与回滚点

### 8.1 共享文件并发（最高危）

| 文件 | 风险 | 处置 |
|---|---|---|
| `src/main.rs` / `state.rs` / `openapi.rs` / `registry/tests.rs` | 有他人「订阅订单」未提交改动（+2459 行 / 31 文件），整文件提交会卷入 | **只出补丁（§5），不提交**。dl-backend 本轮 commit 只含 `src/dreamland/mod.rs` 新文件 + 文档 |
| `src/api/admin/mod.rs` | 他人 `pub use orders` | **不改**（走顶层模块） |
| `frontend/src/pages/Chat.tsx` | 与「聊天页改版」团队抢同一文件 | **波 A 完全不碰 Chat.tsx**（含批 1 键名收敛的 Chat.tsx 字面量也留到 1.5b）；**波 B 全部等 lead 放行**，开工前 `git diff` 确认无他人未提交改动；有则停手问 lead |
| `frontend/src/lib/dreamland.ts` / `Dreamland.tsx` | 多批次串行改 | dl-core **独占**，不与他人并行；波 A 内串行（1→1.5a→2a→3a→5 前端），波 B 内串行 |

### 8.2 功能回滚点（每批独立可回滚）

- 每批一个 commit；回滚 = revert 该 commit。
- **数据向后兼容**：`normalizeCharacter` 对所有新字段兜底；老 localStorage 数据/老 ST 卡不 throw。`SessionCharacterBinding` 缺失→回退全局 config（1.5）。服务端端点未就绪→前端降级 localStorage（批 5）。
- **R2 字节一致**：批 1 有专门回归钉（不传 loreEntries 输出逐字节等于旧基线），`composeSystemPrompt` 行为不会意外漂移。
- **R3 双侧**：批 2 落地、批 4 复核；测试钉住往返，防止「写了刷新即丢」。

### 8.3 已知有意分叉（写进代码注释）

- 世界书 `scanDepth` 默认 **6**（ST 默认 2）——有意放宽，标「有意分叉」。
- `case_sensitive` 压成布尔（ST 三态 null）——按 lead 规格。
- 只做 `before_char`/`after_char` 两档 position（ST 8 档）——首批简化。
- 世界书不做 regex key / 递归 / 概率 / 预算 / 分组 / 时间效应——字段保真不丢，标「不做」。
- **PNG tEXt 卡（社区主流）本次不做**，标「未来可选」（lead 拍板，避免范围膨胀）。

---

## 9. lead 拍板记录（2026-12-02 已定，含 6 点）

### 9.1 排期修正：a/b 波次
- **Chat.tsx 正被聊天页改版团队重写**，波 A 完全不碰 Chat.tsx（立即开工），波 B 等 lead 放行。详见 §0、§4。

### 9.2 六点拍板（全部确认）

1. **批 4/6 放行时机**：确认——等聊天页改版团队释放 Chat.tsx 后，lead 明确放行，dl-core 才开工（波 B）。
2. **`REGISTRATION-PATCH.md` 应用时机**：确认——订阅订单提交后，lead 按 §5 顺序应用 P1–P7，并跑 CI 闸门。
3. **旧梦境会话迁移**：确认——**不写迁移代码**（1.5 前旧会话无会话级 binding，靠全局 config 兜底，内部说明「旧梦境会话请重开」）。**附加硬要求**：批 1.5b 落地后，**新会话只写会话级 binding，绝不再写全局 config**（切断污染源，1.5b 验收必查）。
4. **重开语义**：确认——「新会话 + 一条新开场白」（不用 fork(0)）。**附加硬要求**：重开时**必须显式重写会话级角色 binding**；测试断言「重开后仍是同一角色/同一组角色」（3b 验收必查）。
5. **群聊 per-message 归属**：批 2a 只做名册 + 组合 prompt；**自动分段打标列为批 4「尽力而为」增强**——助手消息以「角色名：」开头才打 `extra.character`，**未命中留空，不猜测、不错标**（批 4 验收必查「未命中留空」用例）。
6. **PNG 卡**：确认本次不做，标「未来可选」。

### 9.3 波 A 开工清单（dl-core 按此开工，均不碰 Chat.tsx）
1. 批 1 世界书（`lib/dreamland.ts` + `Dreamland.tsx` + `Dreamland.css` + i18n）
2. 批 1.5a `SessionCharacterBinding` 存储函数 + 单测（`lib/dreamland.ts` + 测试）
3. 批 2a `composeGroupSystemPrompt`/`buildGroupGreeting` + `DebugMessage.character` + R3 双侧管道 + `chat-session.test.ts`
4. 批 3a `alternateGreetings` + v2 互转 + `Dreamland.tsx` 选开场白 UI
5. 批 5 前端 `api/endpoints/dreamland.ts` + `lib/dreamland.ts` load/save + `Dreamland.tsx` 首启对齐
（批 5 后端 `src/dreamland/mod.rs` 由 dl-backend 并行开工，共享文件走补丁。）

---

## 10. 附：每批「完成」的判据（dl-verifier 用）

一批算完成，必须同时满足：
- [ ] 该批新增测试用例全绿（本地 vitest 目标文件）；
- [ ] `tsc --noEmit` 0 错、`eslint --max-warnings 0` 0 警、`i18n:check` 通过；
- [ ] 合并前全量 vitest 无回归（≥ 1144 + 本批新增）；
- [ ] commit 不含 `static/`、不含他人文件、不含共享文件（共享文件走补丁）；
- [ ] Rust 批：`cargo fmt --check` 过；`cargo test`/闸门标注「待 CI 验证」，未声称已绿；
- [ ] 新增 i18n 文案 zh/en 双侧齐（en 不出现中文）；
- [ ] 数据向后兼容（老数据/老卡不 throw，有兜底测试）。
