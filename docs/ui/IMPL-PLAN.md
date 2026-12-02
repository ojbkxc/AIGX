# AIGX 四线实施蓝图（IMPL-PLAN）

> 日期：2026-12-03 ｜ 作者：architect ｜ 状态：**已定稿（lead 2026-12-03 拍板全部 6 点，见 §7）**
> 输入：`docs/ui/UI-AUDIT.md`（78 问题 / P0×1 / P1×14 / P2×63）、`frontend/src/lib/personas.ts`、
> `frontend/src/lib/dreamland.ts`、`docs/dreamland/ST-PARITY-SPEC.md`、`frontend/src/lib/png-card.ts`
> 范围：**只写文档，不改 `frontend/src`**。实现由 6 个成员执行：fe-regex / fe-charx / fe-persona-plus /
> **ui-fix-1 / ui-fix-2 / ui-fix-3**（原 fe-ui-fix 拆为三人，见 §5），verifier 收口。

---

## 0. 总览与硬边界

### 0.1 四条实现线 + 文件所有权（唯一权威表）

| 线 | 成员 | 拥有文件（**只改这些**） | 任务 |
|---|---|---|---|
| ① 正则预设 | `fe-regex` | **新建** `src/lib/regex-presets.ts`、`src/lib/regex-presets.test.ts`、`src/components/RegexPresetPanel.tsx`、`src/components/RegexPresetPanel.css`、`src/components/ui/RegexPresetManager.tsx`(+css/test) | 引擎 + UI 面板（纯前端） |
| ② CHARX 导入 | `fe-charx` | **新建** `src/lib/charx.ts`、`src/lib/charx.test.ts`；**surgical Edit** `src/pages/Dreamland.tsx` 的 `parseFile`/`importFiles` 区（约 L462–500）+ `accept` 行（L588） | 解 zip → card.json → `fromCharacterCard` |
| ③ Persona 增强 | `fe-persona-plus` | **新建** `src/lib/personas-plus.ts`(+test)；**surgical Edit** `src/lib/personas.ts`（扩 `Persona` 字段+归一）、`src/lib/dreamland.ts`（`composeSystemPrompt` 的【用户人设】段）、`src/pages/Dreamland.tsx` 人设面板区（约 L1145–1225）、`src/pages/Chat.tsx` 人设取值区（约 L804–812） | 四段人设注入 |
| ④a UI 修复-1 | `ui-fix-1` | `Keys.tsx`、`ModelManage.tsx`、`Channels.tsx`、`Prompts.tsx`、`AccountSessions.tsx`、`Plans.tsx`、`Users.tsx` | B1 P0 + A 弹窗焦点陷阱统一 |
| ④b UI 修复-2 | `ui-fix-2` | `Wallet.tsx`、`Login.tsx`、`lib/format.ts`、`Orders.tsx`、`Logs.tsx`、`CheckinCenter.tsx`、`FileInput.tsx` | C 主路径 + E i18n 格式化 |
| ④c UI 修复-3 | `ui-fix-3` | `NetworkLayer.tsx`、`components/ui/`(原语)、`Notify.tsx`、`Agent.tsx`、`Profile.tsx`、`ModelPricePage.tsx`、`MyOrders.tsx`、`Dreamland.tsx`(仅 Skeleton)、`Chat.tsx`(仅三处)、`Epay.tsx` | B2 主题 + D 可访问性 + F 打磨 |

> **逐文件零重叠**：上表每个文件只属一个成员。跨组小改动随所属文件由该成员一并完成（裁定见 §5.2）。**§5.1 逐文件工作内容为最终权威**。

**冲突规避（硬规则）**
- `Dreamland.tsx` 同时被 ②③ 与 ui-fix-3(F) 触碰 → **区域所有权**：②只改 import/`parseFile`/`importFiles`/`accept`；③只改人设面板 JSX（`dreamland-persona` 块）+ 顺手给删人设加 ConfirmDialog；ui-fix-3 只改「零加载态→Skeleton」（约 L101–119 加载态区），**不碰人设面板**。
- `Chat.tsx` 同时被 ③ 与 ui-fix-3 触碰 → ③只改 L804–812（persona 取值传给 `buildRuntimeSystemPrompt`）；ui-fix-3 只改 copyMessage 失败 Toast（L1136–1144）、权限胶囊（L1573）、消息区 Skeleton（L1508）——**不同行段，禁止交叉整段重写**。
- `Settings.tsx` 被 ① 与 ui-fix-3 触碰 → ①新增一个 nav 项+一个 `activeTab === 'regex'` 渲染块（**add-only**）；ui-fix-3 改 display/Notify 相关段（NetworkLayer 挂 gateway tab）。两人都要**先 `git status --short`，Edit 前重读**。
- `Login.tsx` / `Keys.tsx` 被 ui-fix-1 与 ui-fix-2 共享 → 见 §0.1 表下方的区域所有权说明。
- **禁止触碰**：`src/i18n/{zh,en,zh-Hant}.json`（**i18n 词表由各成员追加自己改动的 key，最后 lead 统一跑 `node scripts/i18n-fill-missing.mjs --check` 收口**，不单独派 integrator；成员只写 `t('中文')`，`i18n:check` 在其改动期间可能暂红属预期）；`static/`；后端任何文件。
- **开工纪律**：每条线开工前 `git status --short`；提交 pathspec 限定到自己的文件；绝不 `git add` 他人文件。当前工作树仅 `?? docs/ui/`（干净），但可能有并行会话在途。

### 0.2 全局优先级

```
P0（最高，单列）  Keys.tsx:1324 轮换密钥遮罩关闭 → 密钥永久丢失
P1                ①Wallet 静默失败 ②NetworkLayer 亮色崩坏 ③弹窗焦点陷阱统一 ④可访问性 P1
P2                其余体验/i18n/响应式打磨
新功能            ①正则预设 ②CHARX ③Persona 四段（与 UI 修复并行，不阻塞）
```

---

## 1. 【P0·最高优先】Keys 轮换密钥永久丢失

**问题**（`Keys.tsx:1324`）：`<div className="modal-overlay" ... onClick={() => setRotatedKey(null)}>`
——点遮罩即关闭；新密钥**仅此一次显示**，旧密钥已立即失效 → 误触即永久丢失 API Key，不可恢复。

**修法（必须全部做到）**
1. 遮罩点击**不关闭**：移除 overlay 上的 `onClick`，或 `closeOnOverlayClick={false}`。
2. 关闭按钮（×）与「我已保存」按钮二选一保留，且**加二次确认**：`ConfirmDialog` 文案「新密钥尚未复制，关闭后将无法再次查看，确定关闭？」。
3. 加**「复制新密钥」**按钮（已有 `复制到剪贴板` → 复用 `lib/clipboard.ts`）。
4. **未复制前禁止关闭**：本地 state `copied`，未复制时关闭按钮禁用并提示；或强确认。
5. 最优落法：把该弹窗迁移到 `Modal` 原语（`closeOnOverlayClick={false}` + footer「复制并关闭」），顺带获得焦点陷阱/滚动锁/焦点还原。

**所有权**：`fe-ui-fix` 的 **B1**（`Keys.tsx`）。**此项独立成任务、优先于该线其它所有项**，完成即向 lead 报。
**验收**：vitest 新增用例——遮罩点击后弹窗仍在；未复制时关闭需经确认；复制后可关闭。`Keys.tsx` 现有 `useDialogBehavior` 迁移到 `Modal` 后删除。

---

## 2. 线① 全局正则预设（fe-regex）

### 2.1 设计目标
纯前端正则引擎，作用于**消息流**三阶段：`send`（发送前，改用户输入）/ `receive`（接收后，改模型流式增量）/ `display`（展示前，只改渲染不改存储）。参考 ST `extension_settings.regex_presets`，但**只做消息流改写，不做 prompt 注入位置**。

### 2.2 数据结构（`src/lib/regex-presets.ts`）
```ts
export type RegexScope = 'send' | 'receive' | 'display';
export interface RegexPreset {
  id: string;          // crypto.randomUUID()
  name: string;
  find: string;        // 正则源（字符串，不是 RegExp 字面量）
  replace: string;     // 支持 $1..$9
  flags: string;       // 仅允许 gimsuy 的子集，见 2.5
  scope: RegexScope;
  enabled: boolean;
}
export const REGEX_PRESETS_KEY = 'aigx_dreamland_regex_presets'; // 走 storage-keys.ts BIZ 注册
```
- 存储：**localStorage 为主**（与 personas/dreamland 同风格，坏 JSON 兜底 `[]`，绝不 throw）。服务端可选 = **本期不做**（见 §6 不做清单）；预留 `RegexPresetApiLike` 注入形状以便将来同步，但 lib 零依赖。
- 纯函数 API：`loadRegexPresets() / saveRegexPresets() / compilePreset(p): {re, error} | null / applyPresets(text, scope, presets): string`。

### 2.3 安全（防灾难性回溯）——硬要求
1. **限 pattern 长度**：`find.length > 500` 拒绝编译，返回 `{error:'pattern too long'}`。
2. **编译异常捕获**：`new RegExp(find, flags)` 包 try/catch，坏正则**跳过该条**并标记 `error`，不影响其它预设、不 throw。
3. **绝不 eval / new Function**；只用 `RegExp` 构造器。
4. **限输入长度**：单次 `applyPresets` 输入 > 200_000 字符时**跳过 receive/display 改写**（流式大文本），只对 send 生效；或分块。给「正则可能很慢」加一个 `performance.now()` 超时护栏（>50ms 中止后续预设，warn 到 console）。
5. **flags 白名单**：只接受 `g i m s u y`；强制补 `g`（否则 `replace` 只替第一个）。
6. **不持久化 compiled RegExp**，每次编译（正则对象不可序列化）。

### 2.4 接入点（surgical Edit，各行段独立）
- **send**：`Chat.tsx` `sendDraft` 组装 `userMessage.content` 前，`applyPresets(content, 'send', presets)`。
- **receive**：`Chat.tsx` L837–866 流式 `delta.content` 累加前过滤；注意**流式增量逐帧**改写会破坏跨帧正则 → **简化**：仅对 `delta.isEnd` 的完整消息跑 receive，或对 `base + delta.content` 累积串跑（推荐后者，保证正则完整）。
- **display**：`AsstMessages.tsx` / `ChatBubble` 渲染前对 `message.content` 跑 `applyPresets(_, 'display', presets)`（只影响渲染，不改 state）。
> ⚠️ `Chat.tsx`/`AsstMessages.tsx` 归 fixer 在途（见记忆），本线只加**调用点**，不改现有渲染逻辑；若行号漂移，按函数名定位。

### 2.5 UI 位置
- **主入口：Settings 新增分类「正则预设」**（`Settings.tsx` `SETTINGS_CATEGORIES` 加 `{ key:'regex', label:'正则预设', icon: Regex }` + `SettingsTab` 联合类型加 `'regex'` + `{activeTab==='regex' && <RegexPresetPanel/>}`）。**add-only**，不动其它分类。
- **副入口（可选）**：Chat 设置抽屉 `AsstSettingsDrawer` 增加一个「正则」区块（只读列表+跳转），**本期可不做**，避免动 Chat 抽屉。
- 面板：列表（启用开关/作用域标签/编辑/删除/测试）、编辑弹窗（find/replace/flags/scope + **实时预览**：输入样例文本看替换结果 + 编译错误内联提示）。弹窗必须用 `Modal`/`FormDialog` 原语（不手写 overlay）。

### 2.6 验收
- `tsc --noEmit` / `eslint` 0；`vitest` 新增 `regex-presets.test.ts`：正常替换、坏正则跳过、超长拒绝、flags 白名单、三 scope 隔离、`$1` 回填、空输入、超长输入护栏。
- `i18n:check` 通过（新文案全部 `t('中文')`，由 integrator 收口词表）。

---

## 3. 线② CHARX 导入（fe-charx）

### 3.1 CHARX 是什么
CHARX = zip 容器（本质 `application/zip`），内含 `card.json`（v2/v3 角色卡）+ 头像/立绘资产。ST `src/charx.js` 读法：解 zip → 找 `card.json` → JSON.parse → 归一为 v2。

### 3.2 可行性结论：**可行，纯前端**
- **优先 `DecompressionStream('deflate-raw')`**（现代 Chromium/Edge/Firefox 113+/Safari 16.4+ 支持）：手写**最小 ZIP 中央目录解析器**（读 End of Central Directory → 遍历 central directory entries → local file header → 取 `card.json` 压缩数据 → `DecompressionStream('deflate-raw')` 解压）。**零依赖**，与 `png-card.ts` 纯手写风格一致。
  - 支持 store(0) 与 deflate(8) 两种压缩方法；其它方法报错。
  - 只提取 `card.json`，**不解压全部资产**（省内存；资产本期不消费）。
- **降级：最小 fflate**（仅当 `DecompressionStream` 不可用，如老 Safari）。评估：fflate `unzipSync` 约 8KB gzip，引入成本可控；但会新增依赖 → **需 lead 拍板**（见 §7）。建议：**先只用 DecompressionStream**，不可用时给「浏览器不支持，请用 PNG/JSON」提示，暂不引 fflate。

### 3.3 接口（`src/lib/charx.ts`）
```ts
export function isCharx(fileName: string, mime: string): boolean; // .charx 或 application/zip|application/x-zip-compressed
export async function readCardFromCharx(buf: Uint8Array): Promise<unknown | null>;
// 内部：parseZipEntries → find 'card.json'（大小写不敏感）→ inflate → JSON.parse → 返回 raw 对象（交给 fromCharacterCard）
// 防御：非 zip 签名(PK\x03\x04) / 无 card.json / 解压失败 / 坏 JSON → null，绝不 throw
```
- zip 解析同样**不校验 CRC**（读路径），长度越界即停（对齐 `readChunks` 防御风格）。

### 3.4 接入点（Dreamland.tsx surgical Edit）
- `parseFile`（L462–500）：在 `isPng` 分支前加 `const isCharxFile = isCharx(file.name, file.type)`；走 `readCardFromCharx` → `fromCharacterCard`。
- `accept`（L588）：追加 `,.charx,application/zip`。
- 拖拽区文案（L~576）：追加「CHARX」。

### 3.5 验收
- `vitest` 新增 `charx.test.ts`：**用代码构造最小 zip**（store + deflate 各一）含 `card.json` → 读出正确；无 card.json → null；坏 zip → null；非 zip → null。
- 正控（wave Rule 4）：既断言「合法 charx 成功」，也断言「损坏 charx 返回 null 不抛」。

---

## 4. 线③ Persona 增强档（fe-persona-plus）

### 4.1 目标（针对女性客户：丰满人设与关系，不是注入旋钮）
`Persona` 从 `name + description` 扩为**四段**（+ name）：
```ts
export interface Persona {
  id: string;
  name: string;
  identity: string;      // 身份/背景（你是谁）
  personality: string;   // 性格/说话方式
  appearance: string;    // 外貌/形象（可选，女性客户重视）
  relationship: string;  // 与角色的关系
  description: string;   // 【兼容保留】旧字段，迁移时合并进 identity（或作为自由补充）
}
```
- **明确不做 ST 的 `position / depth / role / connections / lorebook`**（技术参数旋钮）——女性客户要的是「我是谁、我长什么样、我们什么关系」，不是注入位置。见 §6 不做清单。

### 4.2 存储与迁移（`personas.ts`）
- 扩 `normalizePersona`：新字段缺省 `''`；旧数据（只有 `description`）**无损迁移**——`identity` 缺省时取旧 `description`，`description` 保留（不删，避免别处引用断链）。
- 存储键不变（`PERSONAS_KEY`），向后兼容。
- `composePersonaBlock(p)` 改写：按非空段拼 `身份：…\n性格：…\n外貌：…\n与角色的关系：…`（空段跳过）。

### 4.3 注入（`dreamland.ts` `composeSystemPrompt`）
- 现有【用户人设】段（L866–869）改用 `composePersonaBlock` 的多段正文。
- `PersonaLike` 接口扩展为四段（可选字段），`Chat.tsx` L804–812 传 `{ name, identity, personality, appearance, relationship }`。
- **字节兼容**：四段全空时与旧行为一致（不注入）；仅 description 有值时输出等于旧 `description`（迁移兼容）。
- 追加顺序建议：在【用户人设】内按 身份→性格→外貌→关系 排列，每段一个短标题，提升模型遵循度。

### 4.4 UI（Dreamland 人设面板 surgical Edit，L1145–1225）
- 编辑态：把单个「我的设定」Textarea 换成 **name + 4 个 Textarea（身份/性格/外貌/关系）**，每个带 `label` + `placeholder`（沿用现有 `dreamland-field` 类）。
- 列表项摘要：显示 `identity` 首行或 `name · relationship`。
- **删除确认**：人设删除走 `ConfirmDialog`（现为直接删，UI-AUDIT P2）——**由 ③ 顺手加**（④ 不碰此人设面板）。

### 4.5 验收
- `personas.test.ts` 扩：四段往返保真、旧 description 迁移到 identity、坏 JSON 兜底、`composePersonaBlock` 空段跳过。
- `dreamland.test.ts` 扩：`composeSystemPrompt` 带四段 persona 的输出含各段标题；空 persona 与旧基线逐字节一致（R2 硬约束，需正控）。
- `tsc/eslint/vitest/i18n:check` 绿。

---

## 5. 线④ UI 修复：3 成员并行（ui-fix-1 / ui-fix-2 / ui-fix-3）

> 原则（审计结论）：**基础原语质量高，问题在「采用率」**——修复以「迁移到现有 `Modal`/`Input`/`Pagination`/`Skeleton`」为主，**不重造原语**（除 D 组对原语做 ARIA 补强）。
> lead 2026-12-03 拍板：原 fe-ui-fix 的 A–F 六组按「文件零重叠」拆成 **3 个成员**（见 §7 第 6 点）。
> **零重叠优先于严格分组**：某文件同时落在两组时，整文件归**主导组**的成员，另一组在该文件的小改动也一并由该成员完成（下表「交叉文件归属裁定」）。

### 5.1 三成员包 + 逐文件清单（唯一权威，**每个文件只出现在一个成员名下**）

#### ui-fix-1 —— B1(P0) + A（弹窗焦点陷阱统一）
| 文件 | 工作内容 |
|---|---|
| `Keys.tsx` | **B1 P0**（§1 轮换密钥弹窗）+ A 两处手写 overlay→Modal + E 日期格式 L1128(en-US→统一) |
| `ModelManage.tsx` | A：7 处手写 overlay → Modal/FormDialog |
| `Channels.tsx` | A：3 处 overlay → Modal |
| `Prompts.tsx` | A：2 处 overlay → Modal |
| `AccountSessions.tsx` | A：8 处 overlay → Modal + E 裸 toLocaleString + F 内联 style 抽类 |
| `Plans.tsx` | A：2 处 overlay → Modal + E `¥` 硬编码 |
| `Users.tsx` | A：1 处 overlay → Modal + E 裸 toLocaleString |
> 主导组 A 的「同一人」约束在此成员内满足（防样式分叉）。

#### ui-fix-2 —— C（Wallet 主路径）+ E（i18n 格式化收口）
| 文件 | 工作内容 |
|---|---|
| `Wallet.tsx` | C：七请求 Promise.allSettled 区分失败/未启用 + 币种 formatCurrency + 失败 Toast error + **F 订单表分页** |
| `Login.tsx` | C：L558/774 tabIndex、L603 label、L310 OAuth 文案 + **A：L701 忘记密码弹窗 overlay→Modal** + E 硬编码中文 |
| `lib/format.ts` | E：新增通用 `formatDateTime/formatNumber/formatCurrency` 出口（复用现有 `fmtInt/fmtCost` 口径） |
| `Orders.tsx` | E：裸 toLocaleString + 日期统一 |
| `Logs.tsx` | E：`SOURCE_LABELS` 硬编码中文包 t() + 裸 toLocaleString |
| `CheckinCenter.tsx` | E：`runSchedule` toast 硬编码拼接包 t() + 裸 toLocaleString |
| `FileInput.tsx` | E：`'选择文件'` 硬编码 → t() |
> C 的「Wallet 失败态与 i18n 同源」约束在此成员内满足。

#### ui-fix-3 —— B2（主题 token）+ D（可访问性原语）+ F（体验打磨）
| 文件 | 工作内容 |
|---|---|
| `NetworkLayer.tsx` | **B2**：73 处硬编码暗色 → 主题 token（方案 A，§5.3） |
| `components/ui/Combobox.tsx` | D：补 combobox ARIA |
| `components/ui/MultiSelect.tsx` | D：补 aria-expanded/role |
| `components/ui/Tabs.tsx` | D：aria-controls/tabpanel + focus-visible |
| `components/ui/Input.tsx` `Select.tsx` `Textarea.tsx` | D：error/hint 生成 id + aria-describedby |
| `components/ui/PasswordInput.tsx` | D：focus-visible |
| `components/ui/ConfirmDialog.tsx` | D：密码 label useId 绑定 |
| `components/ui/Tooltip.tsx` | D：合并子元素 handler |
| `Notify.tsx` | D：表单 label htmlFor/id 关联 |
| `Agent.tsx` | D：审批卡 dialog 语义 + E 裸 toLocaleString + F 清空二次确认 + 内联 style 抽类 |
| `Profile.tsx` | F：OAuth 解绑/停 2FA 二次确认 + E 裸 toLocaleString |
| `ModelPricePage.tsx` | F：分页 + 渲染期 setCurrency 移 effect + 内联 style 抽类 + E 裸 toLocaleString |
| `MyOrders.tsx` | F：分页 + error/EmptyState 互斥 + E 日期统一 |
| `Dreamland.tsx` | F：**仅**「零加载态→Skeleton」（L101–119）；不碰 import/人设面板（②③ 区） |
| `Chat.tsx` | F：消息区 Skeleton + copyMessage 失败 Toast + 权限胶囊 + 内联 style + E `'角色'` 硬编码；**不碰** L804–812（③）与 send/receive 正则接入点（①） |
| `Epay.tsx` | F：加载态 Skeleton + 表单 `<form onSubmit>` + 内联 style 抽类 |

### 5.2 交叉文件归属裁定（为何偏离严格 A/C/E 分组）
为达成「三人零重叠」，以下文件整文件归单一成员，跨组小改动一并由其完成：
- `Keys.tsx` → **ui-fix-1**（B1+A 主导；E 日期格式极小）。
- `Login.tsx` → **ui-fix-2**（C 主导；A 的 1 处忘记密码弹窗随此文件，虽属 A 组但仅 1 处，样式风险可控）。
- `AccountSessions.tsx` → **ui-fix-1**（A 的 8 处 overlay 主导；E 日期 + F 内联 style 一并做）。
- `Plans.tsx` `Users.tsx` → **ui-fix-1**（A 主导）。
- `Wallet.tsx` → **ui-fix-2**（C 主导；F 分页一并做）。
- `Agent.tsx` `Profile.tsx` `ModelPricePage.tsx` `Chat.tsx` `MyOrders.tsx` → **ui-fix-3**（D/F 主导；E 格式化一并做）。
- `Orders.tsx` `Logs.tsx` `CheckinCenter.tsx` `FileInput.tsx` `lib/format.ts` → **ui-fix-2**（E 专属）。
- `NetworkLayer.tsx` `Notify.tsx` `Epay.tsx` `Dreamland.tsx` `components/ui/*` → **ui-fix-3** 专属。
> 若 lead 不接受「A 组 Login 落到 ui-fix-2」，可把 Login 的 A 部分（L701）移给 ui-fix-1，但会造成 Login.tsx 双人共享——**不推荐**。

### 5.3 B2 方案（**lead 已拍板 A：收进 token**，见 §7 第 1 点）
`NetworkLayer.tsx` 71–73 处 `text-gray-*/bg-gray-900/text-white` 写死暗色，亮色主题崩坏。
**执行方案 A**：`text-gray-300 → var(--text-main)`、`text-gray-400/500/600 → var(--text-muted)`、`bg-gray-900/800 → var(--card-bg)`、`border-gray-700 → var(--border-color)`、`text-white → var(--text-main)`。工作量 ~73 处单文件，可脚本辅助 + 人工复核，一次消除亮色崩坏。
> 若个别颜色确实只在暗色下有语义（如高对比强调），归入**「暗色专用 token」命名空间**（如 `--dark-only-accent`），不硬编码字面色值。

### 5.4 C 组关键修法
- **Wallet:189 七请求全静默**（体验硬伤，lead 点名）：`Promise.all([...].map(p => p.catch(()=>null)))` → 改为**区分「请求失败」与「未启用」**：
  - 用 `Promise.allSettled`；统计 rejected 数量；
  - 若关键请求（getMe/epay）rejected → 进入**错误态**（错误横幅 + 重试按钮），**不再**误报「管理员尚未配置易支付」；
  - 若仅可选请求（签到/订阅）失败 → 单卡降级 + `addToast(...,'error')`，不整页失败。
  - `epay === null` 且请求**成功**才显示「未配置易支付」。
- 币种：`fmtYuan` 改走 `formatCurrency`（locale + 币种配置），去掉硬编码 `¥`+`zh-CN`。
- 失败 Toast：签到/领取 `addToast(msg)` 补 `'error'` 级别。

---

## 6. 各线验收门槛（verifier 收口）

### 6.1 通用门槛（全部从 `frontend/` 运行，非仓库根）
```bash
npx tsc --noEmit                      # 0 errors
npx eslint src --max-warnings 0       # 0 warnings
npx vitest run                        # 全绿，记录 passed 数
npm run i18n:check                    # zh/en key parity（成员只写 t('中文')，integrator 跑 fill）
```
- Rust 一律 `cargo fmt --all -- --check`（本地不编译，CI 权威）。
- 前端**不跑 `npm run build`**（不碰 `static/`）；如需验证 bundle 用 `npx vite build --outDir /tmp/aigx-verify`。
- 每线开工/收工 `git status --short`，提交 pathspec 限定。

### 6.2 分线关键测试用例

| 线 | 关键用例（含正控） |
|---|---|
| ① 正则 | 正常替换；坏正则跳过不 throw；超长 pattern 拒绝；flags 白名单补 g；三 scope 隔离；`$1` 回填；空/超长输入护栏 |
| ② CHARX | 构造 store+deflate zip 各读成功；无 card.json→null；坏 zip→null；**正控**：合法成功 + 损坏返回 null |
| ③ Persona | 四段往返保真；旧 description 迁移；空段跳过；`composeSystemPrompt` 带/不带 persona 输出对比（空 persona 逐字节=旧基线，**正控**） |
| ④ UI | **P0**：Keys 遮罩不关闭+未复制禁关（vitest）；B2：亮色主题下 NetworkLayer 文本对比可读（截图/类检查）；C：Wallet 请求失败显示错误态而非「未配置」（vitest mock reject）；D：Combobox/Tabs ARIA 属性存在；A：迁移后弹窗 Tab 圈定（Modal.test 已覆盖，页面级抽查） |
| E2E（可选，verifier） | Playwright mobile 视口回归响应式（Diagnostics 表格、Dreamland 8 图标）；桌面主路径 login→dreamland→chat→wallet |

> UI 修复三包验收：ui-fix-1 出 P0 专项证据（§6.3）+ A 迁移清单；ui-fix-2 出 Wallet 失败态用例 + `format*` 单测；ui-fix-3 出 B2 亮色对比证据 + D 的 ARIA 属性断言 + F 分页/Skeleton 抽查。

### 6.3 P0 专项验收（先于一切）
Keys 轮换弹窗：①点遮罩不关闭 ②未复制关闭需二次确认 ③复制后「复制并关闭」可关 ④旧密钥已失效提示仍在。verifier 必须单独出一份 P0 通过证据（命令 + 用例名 + passed）。

---

## 7. 拍板记录（lead 2026-12-03 定稿，全部已决）

| # | 议题 | 决策 |
|---|---|---|
| 1 | **B2 NetworkLayer** | **选 A：收进主题 token**。亮色崩坏是真 bug，声明仅暗色是退而求其次。73 处逐步替换；确属暗色语义的归入「暗色专用 token」命名空间，不硬编码。 |
| 2 | **CHARX 降级依赖** | **不引 fflate**。`DecompressionStream` 为现代浏览器标配；不支持的旧浏览器提示「浏览器版本过低，请用 JSON 导入」。零依赖优先。 |
| 3 | **正则预设存储** | **只 localStorage**（本轮不做服务端同步），与 personas 一致。 |
| 4 | **Persona 旧 `description`** | **保留**。迁移时 description 内容映射到 identity（或继续作为 description 参与注入），不删用户数据。 |
| 5 | **i18n 词表归属** | **各成员追加自己改动的 key**；最后 **lead 统一跑 `i18n-fill-missing.mjs --check` 收口**，不单独派 integrator。成员只写 `t('中文')`。 |
| 6 | **UI 修复拆人** | **扩员为 3 成员**（ui-fix-1 / ui-fix-2 / ui-fix-3），逐文件零重叠见 §5.1–5.2。fe-ui-fix 原 A–F 拆分以此三人包替代。上限 4 个 UI 修复成员。 |

---

## 8. 风险与不做清单

### 8.1 风险
- **文件交叉冲突**：Dreamland/Chat/Settings 三文件被多线触碰 → 已用「区域所有权」+「Edit 前重读」+「pathspec 提交」缓解；仍可能因行号漂移冲突，按函数名定位而非行号。
- **正则流式改写**：逐帧增量改写会破坏跨帧正则 → 采用「累积串跑 receive」而非逐 delta。
- **Modal 迁移回归**：手写 overlay → Modal 可能改变 z-index/滚动锁行为；Modal.test 已覆盖，迁移后逐页抽查。
- **i18n 收口时机**：成员写 `t('中文')` 后 `i18n:check` 会红（key 缺失）——属预期，**lead 在所有成员完成后统一跑 fill 转绿**；verifier 需在 lead fill 之后验。
- **并行会话**：工作树可能有他人在途改动（定价模块/tmp-bug-*.spec.ts 历史）→ 开工 `git status`，绝不 add 他人文件。
- **NetworkLayer 改动面大**（73 处）→ 建议脚本辅助替换 + 逐段复核，避免误伤动态类名。

### 8.2 明确不做（本期排除）
1. **Persona 的 ST 技术参数**：`position`（5+1 档）/ `depth` / `role` / `connections` / `lorebook` / `TOP_AN`/`BOTTOM_AN` —— 女性客户要人设与关系，不要注入旋钮。
2. **正则预设的 prompt 注入位置**（ST regex_scripts 的 `markdownOnly/promptOnly/placement`）—— 只做消息流三阶段改写。
3. **正则预设服务端同步**（本期 localStorage 足够）。
4. **CHARX 资产（立绘/表情/背景）解压与消费**——只取 `card.json`。
5. **fflate 依赖**（lead 已拍板不引，见 §7 第 2 点）。
6. **PNG 卡 ccv3 写出**（`png-card.ts` 已拍板只写 chara，沿用）。
7. **独立世界书共享库**（ST-PARITY-SPEC §7.2 结论：本期不做）。
8. **zh-Hant 1245 key 补齐**（i18n 只支持 zh/en，业主裁定；zh-Hant 备用不补）。
9. **审计附录已澄清的误报**：Agent/Gateways/Epay 删除无确认（均在共享组件内已处理）——不重复修。

---

## 9. 实施顺序建议

```
[最先] B1 P0 Keys 轮换密钥（ui-fix-1 独立任务，完成即报 lead）
[并行·6 成员]
  fe-regex        → ① 引擎 lib + test → UI 面板 → Chat 接入点
  fe-charx        → ② charx.ts + test → Dreamland parseFile 接入
  fe-persona-plus → ③ personas 扩字段+迁移 → composeSystemPrompt → 面板 UI
  ui-fix-1        → B1 P0 → A（8 文件 overlay→Modal）
  ui-fix-2        → C（Wallet 主路径）→ E（lib/format.ts 通用出口 → 各页替换）
  ui-fix-3        → B2（NetworkLayer token）→ D（ui 原语 ARIA）→ F（按页打磨）
[收口]
  lead:     统一跑 i18n-fill-missing --check 收口词表 + 冲突合并 + static 构建决定
  verifier: 六成员门槛 + P0 专项 + E2E 回归
```

**六线彼此无硬依赖**（正则/CHARX/Persona 各自新建 lib；UI 三包文件零重叠），可同时开工；仅 Dreamland/Chat/Settings 三处与 ②③① 交叉需守区域所有权（§0.1）。

---

## 10. 关键现有资产速查（避免重造）

| 资产 | 路径 | 用途 |
|---|---|---|
| PNG 卡读写 | `lib/png-card.ts` | CHARX 之外的 PNG 路径已就绪；可参考其手写 chunk/CRC 风格写 zip 解析 |
| 角色卡归一 | `lib/dreamland.ts` `fromCharacterCard/normalizeCharacter` | CHARX 解出的 card.json 直接喂它 |
| Persona 存储 | `lib/personas.ts` | 扩字段 + 迁移基线 |
| 格式化 | `lib/format.ts`（`fmtInt/fmtCost/fmtTokens` 等） | E 组新增日期/通用数字出口，复用现有口径 |
| Modal 原语 | `components/ui/Modal.tsx`（焦点陷阱/滚动锁/焦点还原/closeOnOverlayClick） | A 组迁移目标；B1 也可用 |
| ConfirmDialog | `components/ConfirmDialog.tsx` | P0 二次确认、各二次确认 |
| useDialogBehavior | `lib/useDialogBehavior.ts` | 仅 Esc，无焦点陷阱（手写 overlay 的根因） |
| Storage keys | `lib/storage-keys.ts` `BIZ` | 新增 `DREAMLAND_REGEX_PRESETS` 注册 |
| Toast | `components/Toast` `useToast` | 失败态可见化 |
| Skeleton/Pagination | `components/ui/Skeleton.tsx`/`Pagination.tsx` | F 组复用 |
