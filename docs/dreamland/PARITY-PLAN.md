# 心动梦境 · SillyTavern 角色卡能力补齐蓝图（PARITY-PLAN）

> 作者：dl-architect（team `aigx-st-card-parity`）
> 输入：`ST-PARITY-SPEC.md`（ST 1.19.1 逆向）、`FE-PARITY-AUDIT.md`（本仓前端审计）、
> `PLAN.md`（既有 10 批设计，**不推翻**，本文件在其之上做「ST 补齐」增量）、lead 两轮拍板。
> 行号基于 2026-12-02 工作区快照。**本文件只做蓝图，不改 `frontend/src` 与 `src/`。**
>
> 读者：dl-core（前端）、dl-rust（后端 schema）、dl-verifier（验收）、lead（拍板/合并）。

---

## 0. 一页纸总览

### 0.1 两条必须先对齐的事实（推翻 PLAN.md 的两条旧假设）

1. **`Chat.tsx` 现在可改。** PLAN.md §0/§9 的「Chat.tsx 正被改版团队重写、波 B 等放行」**已过期**：
   `git status` 显示 `Chat.tsx` 无他人未提交改动，`git log` 显示本团队已落地
   `d3fff446`(2b 群聊接线) / `7590749e`(批 4) / `e823c454`(批 6)。线 A 可正常改 `Chat.tsx`。
   **开工前仍须 `git diff frontend/src/pages/Chat.tsx` 确认为空**（他人随时可能动）。
2. **后端 4 端点已注册完毕。** `main.rs:68/589/888/2045-2057`、`state.rs:86`、
   `openapi.rs:44/206/2585-2587`、`registry/tests.rs:298` 全部就绪。**dl-rust 本轮不写登记补丁**，
   只做 `src/dreamland/mod.rs` 的 schema 扩字段 + 单测。`DreamCharacterCard` **未设 `deny_unknown_fields`**，
   旧字段向前兼容天然成立。

### 0.2 分波一览

| 线 | 波 | 主题 | 主改文件 | 归属 | 依赖 |
|---|---|---|---|---|---|
| **A** | A1 | 数据模型 + 字段保真（读写不丢） | `lib/dreamland.ts`(+test)、`api/endpoints/dreamland.ts` | dl-core | — |
| **A** | **A2** | **运行时动态注入基座**：binding 存 `characterIds`，发送时反查原始卡 → 世界书接线 + depth_prompt IN_CHAT + 宏替换（`{{user}}`→「你」兜底） | `lib/dreamland.ts`、`Chat.tsx`、`Dreamland.tsx` | dl-core | **A1** |
| **A** | A3 | Personas 最小档（name+description）+ 宏替换接 persona 名 | 新 `lib/personas.ts`(+test)、`Dreamland.tsx/.css`、`lib/storage-keys.ts` | dl-core | A2 |
| **A** | A4 | PNG 卡导入 / 导出（纯前端 tEXt chunk + CRC32 + Canvas 底图） | 新 `lib/png-card.ts`(+test)、`Dreamland.tsx/.css` | dl-core | A1 |
| **A** | A5 | v3 字段 + 群聊 `group_only_greetings` / `talkativeness` / `nickname` | `lib/dreamland.ts`(+test)、`Dreamland.tsx` | dl-core | A1、A2 |
| **A** | A6 | 收藏 / 复制 / 批量导入 + `default_id` 消费 + `setDefaultOnServer` 修死 | `lib/dreamland.ts`(+test)、`Dreamland.tsx/.css` | dl-core | A1 |
| **B** | B1 | 服务端 `DreamCharacterCard` 扩字段（强类型 + extensions 兜底）+ 单测 | `src/dreamland/mod.rs` | dl-rust | 本蓝图（字段清单） |

- **A1→A2 是硬前置**（lead 拍板 3：4/5/6 依赖它）。A3–A6 内部可小步并行，但 `lib/dreamland.ts` 单 owner，实际串行。
- **线 B 与线 A 并行**：B1 的字段名以本文件 §1.4 为准，不必等 A1 代码。
- 每批一个 commit，**均不含 `static/`**（由 lead 统一重建，见 §9）。

### 0.3 lead 拍板落地对照

| 拍板 | 落点 |
|---|---|
| 1. PNG 导入+导出都做（导出用 Canvas 现画底图） | A4（§4.4） |
| 2. schema 强类型 + `extensions` 兜底 | B1（§1.4） |
| 3. binding 存 `characterIds`，发送时反查原始卡（**前置**） | A2（§2.2） |
| 4. Personas 本轮做、Dreamland 内面板、最小档 | A3（§2.4） |
| 5. 世界书运行时接线（现「存不消费」半死） | A2（§2.3） |
| 6. `{{user}}`/`{{char}}` 宏替换本轮做 | A2（§2.3）、A3 升级来源 |
| 附：`setDefaultOnServer` 无调用方 / `default_id` 前端未消费 | A6（§2.5） |
| 纠正：depth_prompt 是 **IN_CHAT 注入历史**，不进 system prompt | A2（§2.3、§4.1） |
| 纠正：talkativeness 是 **prompt 提示**，不做前端随机选角 | A5（§2.6） |
| 纠正：PNG 只写 `chara`(v2)，读 `ccv3` 优先 | A4（§4.4） |

---

## 1. 最终数据模型

### 1.1 `DreamCharacter` 扩展字段（`frontend/src/lib/dreamland.ts`）

```ts
/** depth_prompt 的 role 三态（ST extension_prompt_roles 子集） */
export type DepthPromptRole = 'system' | 'user' | 'assistant';

/** 角色级深度注入（ST data.extensions.depth_prompt） */
export interface DepthPrompt {
  prompt: string;   // 注入正文，默认 ''
  depth: number;    // 距对话末尾第 N 条（0=末尾之后），默认 4
  role: DepthPromptRole; // 默认 'system'
}

export interface DreamCharacter {
  // ── 既有 16 字段（保持不变）──
  id: string;
  name: string;
  avatar: string;              // emoji / URL（≠ ST 的 avatar 文件 id，存 extensions.dreamland_avatar）
  tagline: string;             // extensions.dreamland_tagline
  description: string;
  personality: string;
  scenario: string;
  firstMessage: string;
  exampleDialogue: string;
  systemPrompt: string;
  tags: string[];
  alternateGreetings: string[];
  characterBook?: CharacterBook;

  // ── A1 新增：字段保真（全部有默认值，向后兼容）──
  /** v2 data.post_history_instructions；导出不再写死 '' */
  postHistoryInstructions: string;      // 默认 ''
  /** v2 data.creator_notes */
  creatorNotes: string;                 // 默认 ''
  /** v2 data.creator；空时导出回落 'AIGX 心动梦境' */
  creator: string;                      // 默认 ''
  /** v2 data.character_version；空时导出回落 '1.0' */
  characterVersion: string;             // 默认 ''
  /** v3 data.group_only_greetings（群聊专用开场白）；v2 卡无此字段→[] */
  groupOnlyGreetings: string[];         // 默认 []
  /** v3 data.nickname：存在时 {{char}} 替换为此值（仅存+读，A5 起用于宏） */
  nickname?: string;                    // 默认 undefined
  /** ST data.extensions.depth_prompt */
  depthPrompt?: DepthPrompt;            // 默认 undefined
  /** ST data.extensions.talkativeness（0..1）；群聊 prompt 提示用（A5） */
  talkativeness: number;                // 默认 0.5
  /** ST data.extensions.fav；收藏（仅排序/筛选，不进 prompt） */
  favorite: boolean;                    // 默认 false
  /** data.extensions 全量原样（保真未知 ST 私有键：world/regex_scripts/pygmalion_id…） */
  extensions?: Record<string, unknown>;
  /** data 段未知顶层字段原样（保真 v3 source/assets/creator_notes_multilingual/creation_date…） */
  cardExtras?: Record<string, unknown>;

  // ── 既有元数据 ──
  createdAt: number;
  updatedAt: number;
}
```

**默认值来源**（`EMPTY_CHARACTER` 同步补）：
`postHistoryInstructions:''`、`creatorNotes:''`、`creator:''`、`characterVersion:''`、
`groupOnlyGreetings:[]`、`talkativeness:0.5`、`favorite:false`；`nickname/depthPrompt/extensions/cardExtras` 省略。

### 1.2 `normalizeCharacter` 同步扩展（**关键：不扩则读缓存即丢**）

`normalizeCharacter` 现在只挑 16 个已知字段重建对象（`dreamland.ts:575-599`），任何未声明字段读缓存时静默丢弃。
A1 必须同步扩：

```ts
export function normalizeCharacter(input: /* 现有签名 + 新字段可选 */): DreamCharacter {
  // 既有字段归一不变 …
  postHistoryInstructions: str(input.postHistoryInstructions),
  creatorNotes: str(input.creatorNotes),
  creator: str(input.creator),
  characterVersion: str(input.characterVersion),
  groupOnlyGreetings: toStrArray((input as any).groupOnlyGreetings),
  ...(typeof (input as any).nickname === 'string' ? { nickname: (input as any).nickname } : {}),
  depthPrompt: normalizeDepthPrompt((input as any).depthPrompt),
  talkativeness: clamp01(typeof (input as any).talkativeness === 'number' ? (input as any).talkativeness : 0.5),
  favorite: (input as any).favorite === true,
  ...(isPlainObject((input as any).extensions) ? { extensions: (input as any).extensions } : {}),
  ...(isPlainObject((input as any).cardExtras) ? { cardExtras: (input as any).cardExtras } : {}),
}
```

内部工具（新增，不导出或按需导出）：
- `normalizeDepthPrompt(v: unknown): DepthPrompt | undefined`：对象→`{ prompt: str, depth: 数字或 4, role: 'system'|'user'|'assistant' 或 'system' }`；否则 `undefined`。
- `clamp01(n: number): number`：`Math.min(1, Math.max(0, n))`。
- `isPlainObject(v): boolean`：非 null、typeof object、非数组。

### 1.3 读写映射表（DreamCharacter ↔ v2 ↔ v3 ↔ PNG）

| DreamCharacter | v2 `data.*` | v3 `data.*` | PNG chunk |
|---|---|---|---|
| `postHistoryInstructions` | `post_history_instructions` | 同 v2 | chara/ccv3 内 JSON |
| `creatorNotes` | `creator_notes` | 同 v2（v3 required） | 同 |
| `creator` | `creator` | 同 v2 | 同 |
| `characterVersion` | `character_version` | 同 v2 | 同 |
| `groupOnlyGreetings` | （无）| `group_only_greetings`（required，可空） | 同（ccv3） |
| `nickname` | （无）| `nickname`（optional） | 同（ccv3） |
| `depthPrompt` | `extensions.depth_prompt` | 同 v2 | 同 |
| `talkativeness` | `extensions.talkativeness` | 同 v2 | 同 |
| `favorite` | `extensions.fav` | 同 v2 | 同 |
| `extensions` | `data.extensions`（全量） | 同 v2 | 同 |
| `cardExtras` | （v3 顶层未知字段） | `source/assets/creator_notes_multilingual/creation_date/modification_date` | 同（ccv3） |
| `avatar` | `extensions.dreamland_avatar` | 同 v2 | 同 |
| `tagline` | `extensions.dreamland_tagline` | 同 v2 | 同 |
| `characterBook` | `character_book` | 同 v2（entry 增 `use_regex`，我们存不消费） | 同 |
| `createdAt/updatedAt` | （无，AIGX 私有 ms） | `creation_date/modification_date`（Unix 秒，仅存 cardExtras） | — |

### 1.4 服务端 `DreamCharacterCard` 扩展（`src/dreamland/mod.rs`，**只加不改**）

```rust
/// depth_prompt（强类型；role 默认 system）
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DepthPrompt {
    #[serde(default)] pub prompt: String,
    #[serde(default)] pub depth: f64,
    #[serde(default = "default_depth_role")] pub role: String, // "system"|"user"|"assistant"
}
fn default_depth_role() -> String { "system".into() }
fn default_talkativeness() -> f64 { 0.5 }

// DreamCharacterCard 既有 16 字段不动，追加：
#[serde(default)] pub post_history_instructions: String,
#[serde(default)] pub creator_notes: String,
#[serde(default)] pub creator: String,
#[serde(default)] pub character_version: String,
#[serde(default)] pub group_only_greetings: Vec<String>,
#[serde(default)] pub nickname: String,               // 前端可选；空串等价「无」
#[serde(default)] pub depth_prompt: Option<DepthPrompt>,
#[serde(default = "default_talkativeness")] pub talkativeness: f64,
#[serde(default)] pub favorite: bool,
#[serde(default)] pub extensions: Option<Value>,      // ST 私有/未知键兜底
#[serde(default)] pub card_extras: Option<Value>,     // v3 顶层未知字段兜底
```

- `#[serde(rename_all="camelCase")]` 已在结构体上：`postHistoryInstructions / creatorNotes /
  characterVersion / groupOnlyGreetings / depthPrompt / talkativeness / favorite / cardExtras` 前端零映射。
- **不设 `deny_unknown_fields`**（现状即如此）：未来 ST 字段不会导致整卡反序列化失败。
- 前端 `DreamlandCardWire`（`api/endpoints/dreamland.ts`）同步加上述字段（dl-core 在 A1 改）。
- 兼容：旧 JSON 缺字段 → `serde(default)` 兜底；`talkativeness` 必须走 `default_talkativeness()`（f64 默认 0 会错成 0）。

---

## 2. 逐波：改动点 / 函数签名 / 测试 / 门槛

> 通用门槛（每批，前端）：`npm run typecheck`（tsc 0 错）→ `npm run lint`（eslint `--max-warnings 0`）→
> `npx vitest run <目标文件>`（全绿）→ `npm run i18n:check`（zh/en key 集一致；en 无中文）。
> 合并前 lead 跑全量 vitest，基线只升不降。**不跑 `npm run build`**（不重建 static）。

### A1 · 数据模型 + 字段保真（dl-core，独占 `lib/dreamland.ts`）

**改动点**
1. `lib/dreamland.ts`：
   - 加 `DepthPromptRole`/`DepthPrompt`；`DreamCharacter` 扩 §1.1 全字段；`EMPTY_CHARACTER` 补默认值。
   - 加 `normalizeDepthPrompt`/`clamp01`/`isPlainObject`；`normalizeCharacter` 按 §1.2 扩。
   - `CardV2Data` 补 `creator_notes?`/`group_only_greetings?`/`nickname?`/`depth_prompt?`/`assets?`；`CardV2` 认 `spec_version==='3.0'`（骨架同 v2）。
   - **`fromCharacterCard`**：读 §1.3 全字段；`extensions` 原样；`cardExtras` 收集 data 段除已知字段外的键（白名单：name/description/personality/scenario/first_mes/mes_example/system_prompt/post_history_instructions/creator_notes/creator/character_version/tags/alternate_greetings/character_book/extensions/group_only_greetings/nickname/depth_prompt 之外的键）。
   - **`toCharacterCardV2`**：写真实值（不再硬编码 `''`/`'AIGX 心动梦境'`/`'1.0'`）；`creator: c.creator || 'AIGX 心动梦境'`、`character_version: c.characterVersion || '1.0'`（**回落仅当卡内字段为空**；`fromCharacterCard` 必须原样保留原卡 creator/version，不得在导入阶段覆盖）；`post_history_instructions: c.postHistoryInstructions`；`creator_notes: c.creatorNotes`；`group_only_greetings: c.groupOnlyGreetings`；`nickname`（有则写）；`extensions` = `{ ...(c.extensions ?? {}), dreamland_tagline, dreamland_avatar, talkativeness, fav, ...(depthPrompt?{depth_prompt:depthPrompt}:{}) }`（**合并而非覆盖**）；`data` 末尾 `...c.cardExtras`（未知 v3 字段回写）。
2. `api/endpoints/dreamland.ts`：`DreamlandCardWire` 加同名字段（`postHistoryInstructions?`…`cardExtras?`），保持零映射。
3. `i18n`：本批无 UI 文案，无新增（如后续 UI 用到，随批补）。

**测试（`lib/dreamland.test.ts` 扩）**
- `fromCharacterCard: 读 post_history_instructions / creator_notes / creator / character_version`
- `fromCharacterCard: 读 extensions.depth_prompt / talkativeness / fav / world，其余扩展键保真`
- `fromCharacterCard: 读 v3 group_only_greetings / nickname，spec_version 3.0 也能读`
- `toCharacterCardV2: 写真实 post_history_instructions / creator_notes / creator / character_version（不再硬编码）`
- `toCharacterCardV2: 原卡 creator/version 有值时原样保留；为空时才回落 'AIGX 心动梦境'/'1.0'`
- `toCharacterCardV2: extensions 合并 dreamland_* 且保留未知键（不整体覆盖）`
- `往返保真: v2 卡导出再导入，新字段与 extensions 未知键不丢`
- `往返保真: v3 卡（含 group_only_greetings/nickname/cardExtras）导入导出不丢`
- `normalizeCharacter: 缺新字段兜底（talkativeness 0.5 / favorite false / 数组 [] / 字符串 ''）`
- `normalizeCharacter: 老数据无新字段不 throw`
- `EMPTY_CHARACTER: 含新字段默认值`

**门槛**：tsc / eslint / vitest（`dreamland.test.ts` 全绿，含原 72 条）/ i18n:check（无新增，跑一次确保未破）。

**commit**：`feat(dreamland): 角色卡字段保真（v2 全字段 + extensions 合并 + v3 识别）`

---

### A2 · 运行时动态注入基座（**前置**，dl-core；独占 `lib/dreamland.ts` / `Chat.tsx` / `Dreamland.tsx`）

> **为什么必须第二做**：现状 `SessionCharacterBinding` 只存**装配好的 systemPrompt 字符串**（`dreamland.ts:410-417`），
> 导致世界书 / depth_prompt / talkativeness / 宏都无法「按最近消息动态生效」。lead 拍板 3/5/6 全部依赖此改。

**改动点**
1. `lib/dreamland.ts`：
   - `SessionCharacterBinding` 增 `characterIds: string[]`（群聊多个）。`loadSessionBinding` 兜底 `[]`（老 binding 无此字段 → `[]` → 发送时回退旧 `systemPrompt`）。
   - 新增纯函数（可单测，不依赖 Chat.tsx）：
     ```ts
     /** 宏替换：{{user}}→userName，{{char}}→charName。空 userName → 「你」。 */
     export function applyMacros(text: string, names: { user: string; char: string }): string;

     /** 单角色运行时 system prompt：按最近消息选 lore + 拼装 + 宏。 */
     export function buildRuntimeSystemPrompt(
       card: DreamCharacter,
       recentMessages: string[],
       opts?: { macros?: { user: string; char: string }; persona?: { name: string; description: string } },
     ): string;

     /** 群聊运行时 system prompt：各卡自带 lore 各自选（群聊暂按整段最近消息），宏 + talkativeness 提示（A5）。 */
     export function buildGroupRuntimeSystemPrompt(
       cards: DreamCharacter[],
       recentMessages: string[],
       opts?: { macros?: { user: string; char: string }; persona?: { name: string; description: string } },
     ): string;

     /** depth_prompt IN_CHAT 注入：逐卡按各自 depth/role 计算插入位置（群聊=每成员各注入一条）。返回新数组；无任何 depth_prompt 时原样返回（不改动）。 */
     export function injectDepthPrompts(
       history: Array<{ role: string; content: unknown }>,
       cards: DreamCharacter[],
       opts?: { macros?: { user: string; char: string } },
     ): Array<{ role: string; content: unknown }>;
     ```
   - `composeSystemPrompt(c, opts?)` 的 `opts` 扩为 `{ loreEntries?: LoreEntry[]; macros?: {user;char}; persona?: {name;description} }`：
     - **不传 `macros`/`persona` → 输出与旧基线逐字节一致**（R2 硬约束，现有测试 `不传第二参输出与旧基线逐字节一致` 必须继续绿）。
     - 传 `macros` → 对每个 block/before/after/收口句跑 `applyMacros`。
     - 传 `persona` → 在「场景」段之后追加 `【用户人设】\n{description}`（ST IN_PROMPT 位置近似）。
2. `Dreamland.tsx`：`launchChat` 写 binding 时补 `characterIds: cast.map(c=>c.id)`；`aigx_dreamland_prompt` 交接 JSON 也带 `characterIds`。
3. `Chat.tsx`（**唯一核心改动，最小侵入**）：
   - 交接消费（`:535-559`）：`saveSessionBinding` 时带 `characterIds: pending.characterIds ?? pending.characters?.map(c=>c.id) ?? []`。
   - **发送路径（`:689-748`）**：`body.history` 与 `body.system_prompt` 的取值改造：
     ```ts
     const binding = loadSessionBinding(activeRef.current);
     const cards = binding?.characterIds?.length
       ? loadCharacters().filter((c) => binding.characterIds.includes(c.id))
       : [];
     const recent = wireHistory.slice(-8).map((m) => (typeof m.content === 'string' ? m.content : '')); // 最近消息文本
     const macros = { user: /* A2: '你'，A3 起 persona.name */ '你', char: cards[0]?.name ?? '' };
     let history = wireHistory.slice(0, -1);
     let systemPrompt: string;
     if (cards.length) {
       systemPrompt = cards.length > 1
         ? buildGroupRuntimeSystemPrompt(cards, recent, { macros })
         : buildRuntimeSystemPrompt(cards[0], recent, { macros });
       history = injectDepthPrompts(history, cards, { macros }); // depth_prompt IN_CHAT
     } else {
       systemPrompt = resolveSessionSystemPrompt(activeRef.current, { enabled: cfg.systemPromptEnabled, prompt: cfg.systemPrompt });
     }
     body.history = history;
     if (systemPrompt) body.system_prompt = systemPrompt;
     ```
     - **无 depth_prompt 时 `history` 逐字节不变**（`injectDepthPrompts` 返回原数组）。
     - **无 `characterIds`（老 binding / 非梦境会话）→ 回退 `resolveSessionSystemPrompt`**（行为与现状一致）。
   - 卡被删（`characterIds` 反查为空）→ 走 else 回退旧 `systemPrompt`，不炸。
4. `components/chat/types.ts`：**本批无需改动**（depth 注入走 `body.history` 原生数组，不经 `DebugMessage`）。**dl-rust 全程只读**。

**测试（`lib/dreamland.test.ts` 扩；Chat 交互逻辑抽纯函数后在此覆盖）**
- `SessionCharacterBinding: characterIds 往返保真`
- `loadSessionBinding: 老 binding 无 characterIds → 默认 []`
- `buildRuntimeSystemPrompt: 按最近消息注入 lore（before_char 在前 / after_char 在收口前）`
- `buildRuntimeSystemPrompt: 无 lore 命中时与 composeSystemPrompt(card) 一致`
- `injectDepthPrompts: 有 depth_prompt 时在 len-depth 处插入 {role,content}`
- `injectDepthPrompts: 群聊多卡时每成员各注入一条（各自 depth/role 独立计算）`
- `injectDepthPrompts: depth=0 → 追加末尾；depth 越界 clamp 到 [0,len]`
- `injectDepthPrompts: 无 depth_prompt 时返回数组与原数组逐元素相等（不改动，逐字节不变）`
- `injectDepthPrompts: role=user/assistant/system 三态原样写入`
- `applyMacros: {{user}}→名字；空名→「你」；{{char}}→角色名`
- `composeSystemPrompt: 不传 macros/persona 时输出与旧基线逐字节一致（R2 仍绿，回归钉保留）`

**门槛**：tsc / eslint / vitest（`dreamland.test.ts` + `Chat.test.tsx` 9 条不红）/ i18n:check。

**commit**：`feat(dreamland): 发送时按会话角色反查原始卡，动态注入世界书 + depth_prompt + 宏替换`

---

### A3 · Personas 最小档（dl-core；新 `lib/personas.ts`）

> lead 拍板 4：本轮做，Dreamland 内面板，**最小档 = name + description**。position/depth/role/connections 属 P2 不做。

**改动点**
1. 新 `lib/personas.ts`：
   ```ts
   export interface Persona { id: string; name: string; description: string; }
   export const PERSONAS_KEY = 'aigx_dreamland_personas';
   export const ACTIVE_PERSONA_KEY = 'aigx_dreamland_active_persona';
   export function loadPersonas(): Persona[];
   export function savePersonas(list: Persona[]): void;
   export function getActivePersona(): Persona | null;
   export function setActivePersona(id: string): void;
   /** 人设 → prompt 段（description 非空才返回）。 */
   export function composePersonaBlock(p: Persona): string;
   ```
   - 存储 localStorage，坏 JSON → `[]`/`null`，不 throw。
2. `lib/storage-keys.ts`：登记 `PERSONAS_KEY`/`ACTIVE_PERSONA_KEY`（顺带补登 dreamland 既有键，可选）。
3. `Dreamland.tsx`：新增「我的人设」抽屉/面板（PageHeader 加按钮 → Modal/Drawer）：列表 + 新建/编辑（name/description）+ 选中为当前。`Dreamland.css` 加样式。
4. `Chat.tsx`（微调）：A2 的 `macros.user` 来源改为 `getActivePersona()?.name || '你'`；`composeSystemPrompt`/`buildRuntimeSystemPrompt` 传 `persona: getActivePersona() ?? undefined`。
5. i18n：面板全部文案 zh/en 双侧。

**测试（新 `lib/personas.test.ts`）**
- `loadPersonas/savePersonas 往返保真`
- `getActivePersona: 默认 null；set 后返回对应项`
- `composePersonaBlock: description 空 → 空串`
- `composeSystemPrompt: 传 persona 时在「场景」段后追加【用户人设】段`
- `宏替换用 persona.name；无 persona 时 {{user}}→「你」`

**门槛**：tsc / eslint / vitest（新测试 + `dreamland.test.ts`）/ i18n:check。

**commit**：`feat(dreamland): 用户人设（Persona）最小档 + 宏替换接人设名`

---

### A4 · PNG 卡导入 / 导出（dl-core；新 `lib/png-card.ts`）

> lead 拍板 1：导入+导出都做。**纯浏览器 API，不引库**（已确认 `package.json` 无 png/jimp/sharp/canvas/pako/fflate）。
> 读 `ccv3` 优先于 `chara`；写**只写 `chara`(v2)**（lead 拍板，不写 ccv3）。

**改动点**
1. 新 `lib/png-card.ts`（纯函数，ST-PARITY-SPEC §1.4 伪代码直接落地）：
   ```ts
   export function crc32(bytes: Uint8Array): number;               // 多项式 0xEDB88320，表驱动
   export function readCardFromPng(buf: Uint8Array): unknown | null; // 扫 tEXt，ccv3 优先 chara；无→null（不 throw）
   export function writeCardToPng(imageBuf: Uint8Array, cardJson: string): Uint8Array; // 删旧 chara/ccv3，IEND 前插 chara；只写 chara
   ```
   - 内部：`makeTextChunk(keyword,text)`、`encodeChunk(type,data)`、`base64ToUtf8`、`utf8ToBase64`、`latin1Bytes`。
   - 读：8 字节签名校验；chunk 遍历（大端 `getUint32`）；`tEXt` 的 `keyword\0value`；base64→UTF-8→`JSON.parse`（parse 失败→null）。
   - 写：保留原 chunk 原始字节（含 CRC），仅删旧 `chara`/`ccv3`，IEND 前插新 `chara`，新 chunk 自算 CRC。**不改 IHDR/IDAT/IEND 字节**。
2. `Dreamland.tsx`：
   - 导入：`<input multiple accept="application/json,.json,image/png,.png">`；`importCards` 按 `file.type`/后缀分流：`image/png`→`readAsArrayBuffer`→`readCardFromPng`→`fromCharacterCard`；否则 `readAsText`→`JSON.parse`。支持多文件 + 拖拽（复用 `AsstComposer.tsx:229-242` 的 `onDragOver/onDrop` 范式，整页 dropzone）。
   - 导出：`exportCard(c, format:'json'|'png')`。`png`：用 Canvas 现画 400×600 底图（背景色 + `avatar` emoji/首字 + 名字文本）→ `canvas.toBlob('image/png')` → `arrayBuffer()` → `writeCardToPng(buf, JSON.stringify(toCharacterCardV2(c)))` → 下载 `.png`。Canvas 失败 → 回落 JSON 并 toast。
   - 卡片 footer 导出按钮改为下拉/双按钮（JSON / PNG）。
3. `Dreamland.css`：拖拽高亮 + 导出菜单样式。
4. i18n：导入/导出/拖拽提示文案 zh/en。

**测试（新 `lib/png-card.test.ts`）**
- `crc32: 标准向量 "123456789" → 0xCBF43926`
- `readCardFromPng: 解析含 chara tEXt 的最小 PNG → 返回卡对象`
- `readCardFromPng: 同时有 chara+ccv3 时 ccv3 优先`
- `readCardFromPng: 无 tEXt → null（不 throw）`
- `readCardFromPng: 非 PNG 签名 → null`
- `writeCardToPng: 写入后 readCardFromPng 回读一致（往返）`
- `writeCardToPng: 产出可被 readCardFromPng 读出的新 chunk，且原 IDAT/IEND 字节保留`
- `writeCardToPng: 旧 chara/ccv3 被替换而非重复`
- 测试用「最小合法 PNG」字节构造（1×1 像素 IHDR+IDAT+IEND），不依赖真实图片文件。

**门槛**：tsc / eslint / vitest（新测试）/ i18n:check。

**commit**：`feat(dreamland): PNG 角色卡导入导出（纯前端 tEXt chunk + CRC32 + Canvas 底图）`

---

### A5 · v3 字段 + 群聊 `group_only_greetings` / `talkativeness` / `nickname`（dl-core）

**改动点**
1. `lib/dreamland.ts`：
   - `composeGroupSystemPrompt(characters, opts?: { macros?; persona? })`：每角色段末尾附「发言倾向：`{talkativeness}`（越高越主动）」提示（**prompt 提示，不做前端随机选角**——与 AIGX「模型自选发言者」群聊模型一致）。
   - `buildGroupGreeting(characters)`：每角色优先取 `groupOnlyGreetings[0]`（非空时），否则回退 `buildGreeting(c)`。
   - `applyMacros` 中 `{{char}}` 对 `nickname` 优先（若 `nickname` 非空则 `{{char}}`→nickname，否则→name）。
2. `Dreamland.tsx`：编辑弹窗加「群聊专用开场白」列表（仿备用开场白 UI，`:581-619`）+「发言倾向」滑杆（0..1 step 0.05，默认 0.5）+（可选）nickname 输入。
3. `Dreamland.css`：滑杆样式。
4. i18n：新文案 zh/en。

**测试**
- `toCharacterCardV2: group_only_greetings 往返`
- `fromCharacterCard: v3 group_only_greetings 读取`
- `buildGroupGreeting: 有 groupOnlyGreetings 用其首条，无则回退 firstMessage`
- `composeGroupSystemPrompt: 每角色段含发言倾向数值`
- `normalizeCharacter: talkativeness clamp 到 0..1；缺失默认 0.5`
- `applyMacros: nickname 存在时 {{char}}→nickname`

**门槛**：tsc / eslint / vitest / i18n:check。

**commit**：`feat(dreamland): v3 群聊字段（group_only_greetings/talkativeness/nickname）`

---

### A6 · 收藏 / 复制 / 批量导入 + `default_id` / `setDefaultOnServer` 修死（dl-core）

**改动点**
1. `lib/dreamland.ts`：
   - `duplicateCharacter(c: DreamCharacter): DreamCharacter`：新 id（`newId()`）、`name` 加「（副本）」、`createdAt/updatedAt` 刷新、其余深拷贝。
   - `toggleFavorite(items: DreamCharacter[], id: string): DreamCharacter[]`：翻转 `favorite`，返回新数组。
   - `filterCharacters` 或新 `filterFavorites`：支持「只看收藏」。
2. `Dreamland.tsx`：
   - 卡片头加星标按钮（`favorite`），工具栏加「只看收藏」开关。
   - footer 加「复制」按钮 → `persist([copy, ...]) + pushCharacterToServer`。
   - 批量：`pickedIds` 已用于组队，**另开 `selectedIds`** 做批量删除/导出；导入已 multiple。
   - **`default_id` 修死**：首启 `loadCharactersFromServer` 返回的 `defaultId` 存入 state；该卡置顶/高亮「默认」徽标；卡片加「设为默认」动作 → `setDefaultOnServer(api, id)` + 本地 state 更新。
3. `Dreamland.css`：星标/默认徽标/批量条样式。
4. i18n：全部文案 zh/en。

**测试**
- `duplicateCharacter: 新 id、名字加「副本」、其余字段一致、时间戳刷新`
- `toggleFavorite: 切换布尔并返回新数组（不改原数组）`
- `只看收藏筛选：只保留 favorite=true`
- `loadCharactersFromServer: 返回 defaultId（已有用例，确认保留）`
- （页面级，可选）`Dreamland 设为默认：调用 setDefaultOnServer 且卡片出现默认徽标`（testing-library）

**门槛**：tsc / eslint / vitest / i18n:check。

**commit**：`feat(dreamland): 收藏/复制/批量导入 + 默认角色 default_id 消费`

---

### B1 · 服务端 schema 扩字段（dl-rust；独占 `src/dreamland/mod.rs`）

**改动点**
1. `src/dreamland/mod.rs`：按 §1.4 加 `DepthPrompt` + 11 个新字段 + `default_depth_role`/`default_talkativeness`。
   **既有 16 字段、`DreamlandStore`、4 handler、6 个既有单测一律不动**。
2. **不写任何登记补丁**（4 端点已注册，见 §0.1）。
3. 前端 `DreamlandCardWire` 由 dl-core 在 A1 改；**dl-rust 不碰任何 frontend 文件**。

**测试（`#[cfg(test)] mod tests` 追加，待 CI 验证）**
- `deserialize_old_card_defaults_new_fields`：缺新字段的旧 JSON → `talkativeness==0.5`、`favorite==false`、`group_only_greetings.is_empty()`、`depth_prompt.is_none()`、字符串 `""`。
- `roundtrip_new_fields_preserved`：带全部新字段序列化→反序列化保真。
- `depth_prompt_defaults_role_system`：`depth_prompt` 缺 `role` → `"system"`。
- `extensions_and_card_extras_passthrough`：`extensions`/`cardExtras` 任意 JSON 原样存取。
- 既有 6 测（`create_then_list_isolated_by_user` 等）保持绿。

**门槛**：`cargo fmt --all -- --check`（本地可跑）；`cargo test`/闸门**待 CI 验证，不得声称已绿**。

**commit**：`feat(dreamland): 角色卡服务端 schema 扩字段（强类型 + extensions 兜底，向后兼容）`

---

## 3. 依赖与体积

- **PNG 解析/写入零依赖**：`TextDecoder/TextEncoder`（UTF-8/Latin-1）、`atob/btoa`（base64）、`DataView`（大端读）、自写 `crc32`（~15 行表驱动）。**不引 `pngjs`/`pako`/`fflate`/`jimp`/`sharp`**——`tEXt` 不压缩，无解压需求；导出底图用浏览器原生 `Canvas.toBlob`。
- **体积**：`png-card.ts` 约 150–200 行；`personas.ts` 约 60 行。无新增 npm 依赖，构建体积不增。
- **运行时成本**：发送时 `loadCharacters()` 读 localStorage（KB 级，同步，可接受）；`selectLoreEntries` 已 O(entries)。

---

## 4. 兼容性

### 4.1 老卡（v1 / v2 / 缺新字段）
- `fromCharacterCard` 认 v1 平铺 / v2 `data` 包裹 / v3 `spec_version 3.0` / AIGX 自身导出；缺新字段 → `normalizeCharacter` 默认值兜底（`talkativeness 0.5` / `favorite false` / 数组 `[]` / 字符串 `''` / `depthPrompt undefined`）。**绝不 throw**。
- 现有 `R2 字节一致` 回归钉保证：`composeSystemPrompt` 不传 `loreEntries/macros/persona` 时输出与旧基线逐字节相同。

### 4.2 服务端老数据
- `DreamCharacterCard` 全字段 `#[serde(default)]`，旧 JSON 反序列化不失败；`talkativeness` 必须走 `default_talkativeness()`（f64 原生默认 0 会错成 0）。
- `list_for_user` 坏 JSON 跳过逻辑不变（`mod.rs:114-126`）。

### 4.3 老 binding
- `SessionCharacterBinding` 无 `characterIds` → `loadSessionBinding` 兜底 `[]` → 发送时走 `else` 分支回退旧 `systemPrompt`（行为与现状完全一致）。**新会话**写 `characterIds`，老会话保持旧行为（不迁移，lead 已在 PLAN 拍板「旧梦境会话请重开」）。

### 4.4 `extensions` / `cardExtras` 双保险
- 已知字段强类型 + `extensions`（data.extensions 全量）+ `cardExtras`（data 顶层未知字段）三重保存，**导入的 ST 私有/未来字段往返不丢**。

---

## 5. 文件所有权（两线并行）

**独占 = 只有该 owner 改，另一方只读。**

| 文件 | 归属 | 说明 |
|---|---|---|
| `frontend/src/lib/dreamland.ts` | **dl-core 独占** | 全类型/纯函数；dl-rust 只读 |
| `frontend/src/lib/dreamland.test.ts` | dl-core | 逐波扩 |
| `frontend/src/lib/png-card.ts`(+test) | dl-core 新增 | PNG 纯函数 |
| `frontend/src/lib/personas.ts`(+test) | dl-core 新增 | 人设存储 |
| `frontend/src/pages/Dreamland.tsx` / `.css` | **dl-core 独占** | 管理页 |
| `frontend/src/pages/Chat.tsx` | **dl-core 独占（线 A 内）** | dl-rust 只读；开工前 `git diff` 确认无他人改动 |
| `frontend/src/pages/chat-session.ts` | dl-core | 本蓝图 A2 不需要改（若改，dl-core 独占） |
| `frontend/src/components/chat/types.ts` | **dl-core 只读** | **本蓝图无需改**；dl-rust 只读 |
| `frontend/src/api/endpoints/dreamland.ts` | dl-core | A1 加 wire 字段 |
| `frontend/src/lib/storage-keys.ts` | dl-core | A3 登记 persona 键（可选） |
| `frontend/src/i18n/zh.json` / `en.json` | dl-core | 每波同步 |
| `src/dreamland/mod.rs` | **dl-rust 独占** | schema 扩 + 单测 |

**共享文件纪律**：本蓝图**不需要任何 Rust 共享文件改动**（已注册）。若 dl-core 需动 `Chat.tsx`/`types.ts`，均在 dl-core 独占范围内，dl-rust 全程只读这两者。

---

## 6. 每批验收判据（dl-verifier 用）

一批算完成，必须同时满足：
- [ ] 该批新增测试用例全绿（本地 `npx vitest run <目标文件>`）；
- [ ] `npm run typecheck` 0 错、`npm run lint` 0 警、`npm run i18n:check` 通过（新增文案 zh/en 齐、en 无中文）；
- [ ] 合并前全量 vitest 无回归（基线 ≥ 1144 + 本批新增）；
- [ ] commit 不含 `static/`、不含他人文件、不含共享文件（本蓝图无共享 Rust 改动）；
- [ ] 数据向后兼容有兜底测试（老卡/老 binding/老服务端 JSON 不 throw）；
- [ ] Rust 批：`cargo fmt --check` 过；`cargo test`/闸门标注「待 CI 验证」，**未声称已绿**；
- [ ] R2 字节一致钉、depth「无则不变」钉、binding 回退钉三枚回归测试始终在。

---

## 7. 不做清单（P2，写明理由）

| 项 | 不做理由 |
|---|---|
| v3 `assets` / emotion / 表情立绘 | 无资产管线与 UI；`assets` 仅存 `cardExtras` 保真不消费 |
| CHARX（zip）/ BYAF 导入 | 各走专用 parser，工程量大、需求低；本期只做 png+json |
| `regex_scripts` 执行 | 需正则引擎链路与安全评估；仅保真存储 |
| 独立世界书共享库 | `character_book` 单卡内嵌已够；跨卡共享需全局书库+绑定+合并排序，超范围（ST-PARITY-SPEC §7） |
| Personas 高级档（position/depth/role/lorebook/connections） | 最小档（name+description+{{user}}）已满足核心诉求；高级档留远期 |
| 群聊 SWAP/APPEND 生成模式、LIST/MANUAL/POOLED 选角 | AIGX 群聊是「一次一角色、模型自选」，talkativeness 仅作 prompt 提示，不做前端随机选角 |
| APNG 导出、ccv3 写出 | lead 拍板：导出只写 `chara`(v2)；读 ccv3 优先（兼容社区卡） |
| zh-Hant 全量补齐 | 现状已缺 77/87（非本轮引入）；CI 只校验 zh/en；新增文案建议顺带补，但非门槛 |

---

## 8. 风险与回滚

| 风险 | 等级 | 处置 |
|---|---|---|
| `Chat.tsx` 被他人抢改 | 中 | 开工前 `git diff frontend/src/pages/Chat.tsx`；非空则停下问 lead（现状为空） |
| A2 发送路径改动引入回归 | 中 | 纯函数（`buildRuntime*`/`injectDepthPrompts`）单测覆盖；无 `characterIds` 回退旧路径；`Chat.test.tsx` 9 条须绿 |
| PNG CRC/字节处理错导致图损坏 | 中 | 写时只重算新 chunk CRC、保留原 chunk 字节；用「最小 PNG」往返测试；CRC 标准向量校验 |
| Canvas emoji 跨平台渲染差异 | 低 | 导出底图仅作视觉载体；失败回落 JSON + toast |
| `extensions` 合并覆盖丢键 | 中 | `toCharacterCardV2` 用 spread 合并而非整体替换；「未知键保真」测试钉住 |
| 服务端 `talkativeness` f64 默认 0 | 中 | 必须 `default_talkativeness()`；`deserialize_old_card_defaults_new_fields` 钉住 0.5 |
| localStorage 配额（PNG base64 卡体积） | 低 | 卡 JSON KB 级；`saveCharacters` 已 try/catch 静默 |
| `static/` 漂移 | 低 | 各批不含 `static/`；lead 合并后 Node22+`npm ci` 统一重建（§9） |

**回滚**：每波独立 commit，`git revert <commit>` 即回滚。数据向后兼容保证回滚后老数据仍可读。
**回滚安全点**：A1（纯加字段）与 B1（纯加字段）可独立回滚；A2 回滚后 binding 仍带旧 `systemPrompt`，发送回退旧路径。

---

## 9. 静态产物（static/）

- 本团队**不碰 `static/`、不跑 `frontend build`**（Node 版本敏感，并发抢目录）。
- 全部波次合并后由 lead 统一：`cd frontend && npm ci && npm run build`，再单独 commit 重建的 `static/`。
- 任一 worker 若见 `git status` 里 `static/` 有自己没改的变动，**不 add、不 revert**，留给 lead。

---

## 10. lead 拍板（2026-12-02 定稿，5 点全部确认）

1. **`creator` / `character_version` 导出回落值**：✅ 保持回落（creator 空→`'AIGX 心动梦境'`，version 空→`'1.0'`）。**硬约束：导入时若原卡有值必须原样保留，回落只用于导出时字段本就为空的情况**（不得在导入阶段把原作者覆盖成回落值）。
2. **`cardExtras` 必做**：v3 顶层未知字段（nickname / creator_notes_multilingual / source / creation_date / modification_date / assets 等）必须原样存进 `cardExtras`，导出时写回。这是「ST 有的都要有」的保真底线，**不可退化**。
3. **群聊 depth_prompt**：✅ 全部成员各注入自己卡的 depth_prompt（各自 depth/role），按各自 depth 计算插入位置（实现见 A2 `injectDepthPrompts` 接收 `cards[]`，逐卡 splice）。
4. **`group_only_greetings`**：✅ 群聊开场白取首条；无则回退 firstMessage → alternateGreetings。
5. **zh-Hant**：✅ 不强制本轮补（非门槛）；新增 UI 文案若 zh-Hant 已有体系能顺手补就补，不强求。

### 10.1 两条额外硬要求（lead 追加）

- **A2 是重中之重**：世界书接线、depth_prompt IN_CHAT、宏替换三项都依赖它。dl-core **必须单独提交 A2 并汇报测试数字**；「不传参时旧输出逐字节不变」这条**必须有测试钉住**（即现有 `composeSystemPrompt: 不传第二参输出与旧基线逐字节一致（R2 回归钉）` 必须继续绿，且 `injectDepthPrompts` 无 depth 时返回原数组逐元素相等也要有钉）。
- **工作区有同事在改定价模块**：`ModelDrawer.tsx` / `pricingUnits.ts` / `ModelPricePage.css` / `ModelPricePage.tsx` / `i18n zh.json` / `i18n en.json` 当前 **M（他人在途）**。dl-core **绝不碰这些文件**；提交只 `git add` pathspec 限定 dreamland 相关文件（`frontend/src/lib/dreamland.ts`、`frontend/src/lib/dreamland.test.ts`、`frontend/src/lib/png-card.*`、`frontend/src/lib/personas.*`、`frontend/src/pages/Dreamland.*`、`frontend/src/pages/Chat.tsx`、`frontend/src/api/endpoints/dreamland.ts`、`frontend/src/lib/storage-keys.ts`）；若 i18n 需加 key，**只追加自己的 key、不重排全文件**（避免与定价改动的 diff 冲突）。

---

## 附录 A：新增/改动函数签名速查

| 文件 | 符号 | 签名 |
|---|---|---|
| `lib/dreamland.ts` | `DepthPromptRole` | `'system' \| 'user' \| 'assistant'` |
| | `DepthPrompt` | `{ prompt: string; depth: number; role: DepthPromptRole }` |
| | `applyMacros` | `(text: string, names: { user: string; char: string }) => string` |
| | `buildRuntimeSystemPrompt` | `(card, recentMessages, opts?) => string` |
| | `buildGroupRuntimeSystemPrompt` | `(cards, recentMessages, opts?) => string` |
| | `injectDepthPrompts` | `(history, cards, opts?) => history` |
| | `duplicateCharacter` | `(c: DreamCharacter) => DreamCharacter` |
| | `toggleFavorite` | `(items, id) => DreamCharacter[]` |
| | `composeSystemPrompt`（扩 opts） | `(c, opts?: { loreEntries?; macros?; persona? }) => string` |
| | `SessionCharacterBinding`（扩） | `+ characterIds: string[]` |
| `lib/png-card.ts` | `crc32` | `(bytes: Uint8Array) => number` |
| | `readCardFromPng` | `(buf: Uint8Array) => unknown \| null` |
| | `writeCardToPng` | `(imageBuf: Uint8Array, cardJson: string) => Uint8Array` |
| `lib/personas.ts` | `loadPersonas/savePersonas/getActivePersona/setActivePersona/composePersonaBlock` | 见 §A3 |
| `src/dreamland/mod.rs` | `DepthPrompt` / `default_talkativeness` / `default_depth_role` | 见 §1.4 |

## 附录 B：测试基线（2026-12-02）

- `lib/dreamland.test.ts`：22 describe / 72 it（全绿）。
- `pages/Chat.test.tsx`：9 it（3 个 dreamland 相关）。
- `Dreamland.tsx`：**无页面单测、无 e2e**（新增能力靠 lib 纯函数单测 + 可选页面测试补）。
- i18n：`zh.json`/`en.json` 各 7451 行；`i18n:check` 只校验 zh/en（不校验 zh-Hant）。
- 无 PNG/图片相关 npm 依赖（确认 `package.json` 干净）。
