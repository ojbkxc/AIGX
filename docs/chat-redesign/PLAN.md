# AIGX 聊天页改版实施蓝图（PLAN）

> 产出人：architect ｜ 日期：2026-12-02 ｜ 依据：`DEMO-SPEC.md`（设计规格）+ `FE-CURRENT.md`（前端现状）+ `BE-CURRENT.md`（后端现状）+ lead 拍板
> 范围：**只写文档，不改 `frontend/src` 与 `src/` 代码**；本地不编译 Rust，后端改动交 CI 验证。
> 本蓝图颗粒度到「文件 → 改什么 → 为什么」，并把两条实现线的**文件所有权**钉死，避免并行冲突。

---

## 0. 既定前提（lead 已拍板，不再推翻）

1. **后端走路线 A**：保留 `POST /api/channels/chat_test`（管理面旁路，按次扣 2 配额、不绑 API Key），补字段 + 接在途登记。**不迁移**数据面 `/v1/chat/completions`。路线 B 仅在 §9「后续演进」一句话记录。
2. **本轮必做后端修复**：`system_prompt` 静默丢弃（P0）；在途登记 + 协作取消最小版（P1，**必须带来源标记** `source`）。
3. **保留既有能力，不倒退**：AIGX 已有而 demo 没有的——token 用量展示、模型选择器、工具调用卡片、会话 fork、TTS——改版后仍在（可换皮不丢功能）；`ChatBubble`（旧渲染，被 `ChatDebugger`→`Channels.tsx` 依赖）不能被破坏。
4. **性能不能被影响**：首屏入口 chunk 不增大；流式期间仅活动消息重渲染；markdown/高亮/数学全部懒加载或按需引入。
5. **本轮不做**（仅 §9 一句话带过）：Mermaid、消息分支版本树、搜索过程可视化、来源面板、语音输入、Files API、工具真执行、多候选、`/api/models/meta` 权限放开。

---

## 1. 目标设计与取舍

原则：**照搬 demo 的视觉骨架与克制风格，适配 AIGX 的品牌 token 与既有能力，砍掉 demo 里 AIGX 没有且成本高的功能。**

### 1.1 照搬（直接落地）

| demo 要素 | 落地方式 | 理由 |
|---|---|---|
| 消息列 840px / ≤1023px 712px，列内居中 | 复用现有 `.asst-flow`（已是 `max-width:840px`），补 712px 断点 | 骨架已有，微调即可 |
| 用户消息=右侧 blue-50 圆角 22 气泡（无头像）；助手=无底色纯 markdown | 重写 `.asst-bubble`（用户）/`.asst-msg.bot`（助手）样式；助手去掉头像列 | 「不对称」是 DeepSeek 视觉语言核心 |
| 输入卡 `position:sticky;bottom:0` + 顶部 30% 渐隐遮罩 | `.asst-composer-wrap` 改 sticky + `::before` 渐变遮罩 | 整页观感核心 |
| 思考过程折叠区（竖线 + 圆点 + 「已思考（用时 N 秒）」+ 进行中 shimmer） | 升级 `MessageViewer` 的 reasoning 块为 demo 范式 | reasoning 展示完整范式 |
| 代码块 12px 圆角 + banner（语言名 + 复制钮）+ `pre-wrap` 自动换行 + One Light/One Dark 双主题 | 新渲染器 + Prism 双主题 token 色 | 当前零高亮，最大观感缺口 |
| Markdown 全集（表格/斜体/删除线/任务列表/嵌套列表） | react-markdown + remark-gfm | 当前只有行级子集 |
| 数学公式（`$…$`/`$$…$$`） | KaTeX **懒加载**（见 §3） | 技术场景刚需，但体积大，必须按需 |
| 操作条「hover 显隐 + 最后一条常显 + focus-within 可达」 | 现有 `.asst-msg-acts` 已是 hover/focus-within，补「最后一条常显」 | 交互细节 |
| Enter 发送带 `isComposing` IME 守卫；Shift+Enter 换行 | 已实现（AsstComposer.tsx:271） | 无需改 |
| 自动滚动 40px 跟随阈值 | 现有阈值 200px，收紧到 40px + 用户上滚取消跟随 | 长对话体验 |

### 1.2 适配 AIGX 品牌（换皮不换骨）

| 项 | demo | AIGX 适配 | 理由 |
|---|---|---|---|
| 主题 token | 三层 `--dsw-*` + `body[data-ds-dark-theme]` | **不引入第二套配色源**：新增 `pages/chat-tokens.css` 的聊天语义 token，浅/暗定义在 `:root` / `:root[data-theme="dark"]`（AIGX 现有主题机制），值从 `App.css` 既有 token 派生 | FE-CURRENT §7 提醒：token 统一从 App.css 取，勿引第二套 |
| 品牌色 | `#3964fe` | **保持 AIGX 黑白系 `--accent-color`（浅黑/深白），不引入 demo 蓝色**（已拍板）；观感靠间距/圆角/层次/消息形态提升 | 保持 AIGX 品牌一致性；不 fork 配色源 |
| 流式协议 | Anthropic Messages（block 模型） | 保留 OpenAI 流式口径（`reasoning_content`/`content`/`usage`），**在展示层对齐 block 模型**：reasoning 块 + text 块分离渲染 | 后端不变；展示层语义对齐 |
| token 用量 | demo 收而不展示 | **保留展示**（AIGX 优势，`ToolCallCard` 已有含「估算」角标） | lead 约束 3 |

### 1.3 不做（本轮砍掉，§9 记录）

消息分支版本树（◀▶ n/N）、继续生成、联网搜索过程可视化、来源面板/引用角标、语音输入、文件上传（Files API）、Mermaid、服务端自动标题默认开、工具真执行、多候选切换。

---

## 2. 差距矩阵（DEMO-SPEC × FE-CURRENT × 结论）

> 状态：✅已有 ｜ 🔧需改 ｜ ➕新增 ｜ ⛔本轮不做

| # | DEMO-SPEC 要素 | FE-CURRENT 现状 | 结论 | 归属 |
|---|---|---|---|---|
| 1 | 三层 token / 暗色切换 | Tailwind3.4 + 手写 CSS；token 在 `App.css` `:root`/`:root[data-theme="dark"]` | 🔧 新增 `chat-tokens.css` 聊天语义层（派生，不 fork） | 线 B |
| 2 | 布局骨架（261px 侧栏/60px 头/840 列/sticky 输入卡+渐隐） | `.asst-side` 208px、`.asst-flow` 840px、输入卡非 sticky | 🔧 侧栏宽/头部/输入卡 sticky+渐隐 | 线 B |
| 3 | 用户气泡 blue-50 圆角22 无头像 | `.asst-bubble` 有边框浅底圆角10、max-width 80% | 🔧 改圆角22/padding/底色/宽度 | 线 A |
| 4 | 助手无底色纯 markdown | 已是无气泡，但带头像 + who 行 + 小字号 | 🔧 去头像、正文 16px/28、who 行收窄 | 线 A |
| 5 | 思考过程区（折叠/竖线/圆点/shimmer/时长） | `MessageViewer` reasoning 折叠块（朴素 toggle） | 🔧 升级为 demo 范式 | 线 A |
| 6 | 代码块（圆角12/banner/复制/pre-wrap/双主题高亮） | fenced code + 复制，**无高亮** | 🔧 新渲染器 + Prism | 线 A |
| 7 | Markdown 全集（表格/斜体/删除线/任务/嵌套） | 行级子集（标题/列表/引用/粗体/链接/行内code/fence） | ➕ 换 react-markdown+remark-gfm | 线 A |
| 8 | 数学公式 KaTeX | 无 | ➕ 懒加载 KaTeX | 线 A |
| 9 | 消息操作条（hover/最后一条常显/focus-within） | hover/focus-within 已有；最后一条未常显 | 🔧 补最后一条常显 | 线 A |
| 10 | 复制/重生成/编辑 | ✅ 已有（`messageActions` 判据） | ✅ 保留（换皮） | 线 A |
| 11 | token 用量 | ✅ 已有（`ToolCallCard`，含估算角标） | ✅ 保留 | 线 A |
| 12 | 停止生成 | ✅ 客户端 AbortController 有效 | ✅ 前端保留；服务端协作取消见 §6 | 线 B/后端 |
| 13 | 自动滚动（40px 跟随 + 上滚取消 + 回底按钮） | 贴底 200px 阈值，无回底按钮 | 🔧 收紧阈值 + 新增回底悬浮按钮 | 线 B |
| 14 | 键盘快捷键（Esc 停流等） | 仅 Enter/Shift+Enter/Esc 编辑框 | ➕ Esc 停流、⌘/Ctrl+K 新对话、/ 聚焦输入 | 线 B |
| 15 | 会话侧栏（时间段分组/搜索） | 列表已有时/模型/徽标，无分组无搜索 | 🔧 时间段分组 + 搜索框（可选） | 线 B |
| 16 | 模型选择器 | ✅ AsstComposer 三屏弹层 | ✅ 保留 | 线 B |
| 17 | 消息真实时间戳 | 用渲染时刻 `Date.now()` | 🔧 前端补 `createdAt` + 落库读回 | 线 A/B |
| 18 | 消息稳定 key | 用数组 index | 🔧 补 `id`，流式/编辑/虚拟化前必需 | 线 A/B |
| 19 | 消息分支版本树 | 无 | ⛔ 本轮不做 | — |
| 20 | 搜索过程可视化/来源面板/引用 | 无 | ⛔ 本轮不做 | — |
| 21 | 语音/文件上传(Files API)/TTS | TTS 有、上传为本地附件 | ⛔ 新上传/语音不做；TTS 保留 | — |
| 22 | Mermaid | 无 | ⛔ 本轮不做 | — |
| 23 | 错误分级内联重试 | 仅「重新生成」，无消息级内联重试 | 🔧 助手消息尾部错误 notice + 重试（复用 regenerate） | 线 A |

---

## 3. 依赖决策（库选型 · 体积 · 性能）

> **硬约束**：首屏入口 chunk 不得增大。关键事实：`/chat` 路由在 `App.tsx:49` 已是 `lazyPage(() => import('./pages/Chat'))`，**聊天页所有依赖只进 chat 路由 chunk，不进入口 chunk**。这是本方案成立的前提。

### 3.1 Markdown 解析

| 选项 | 评估 | 结论 |
|---|---|---|
| **react-markdown + remark-gfm**（推荐） | 基于 unified/remark/mdast，**与 demo 的 micromark→mdast→React 树同一模型**；渲染 React 元素而非 HTML 字符串，天然无 `dangerouslySetInnerHTML`（XSS 更安全）；插件树可摇（tree-shake）；支持 memo/cacheKey | ✅ **采用** |
| markdown-it + 自定义 renderer | 解析更快，但产出 HTML 字符串，需再上 sanitizer（DOMPurify/rehype-sanitize），XSS 面更大，且非 React 树不便 memo | ✗ 不采用 |
| 扩写自写解析器 | 零依赖，但表格/嵌套列表/GFM/数学全要手写，维护成本高、易出 XSS | ✗ 不采用（仅保留其 XSS 转义思路作为兜底测试） |

- **引入位置**：`components/chat/markdown/` 新模块，仅被 `MessageViewer`（→ 只进 chat chunk）引用。
- **体积估算**（gzip，近似）：react-markdown 链 ~15–20KB + remark-gfm ~10–12KB ≈ **25–32KB gzip，全部落在 chat 路由 chunk**，入口 chunk +0。
- **XSS**：react-markdown 默认不渲染原始 HTML（`skipHtml` 默认行为），保留 `MessageViewer.test.tsx` 的 `<script>` 转义用例作为回归闸。

### 3.2 代码高亮

| 选项 | 评估 | 结论 |
|---|---|---|
| **Prism（prismjs）**（推荐） | demo 实测同款；43 语言槽、4 核心随主包、其余动态 import；**One Light/One Dark token 色在 DEMO-SPEC §3.5 已实测**，可逐字复刻；单语言体积最小 | ✅ **采用** |
| highlight.js | 自动识别、维护好；全量体积大，subset 需手动注册 | △ 备选（若 Prism 动态分包踩坑则切换） |
| shiki | 保真度最高（TextMate 语法），但 WASM + 语法包体积大（数百 KB），冷启动慢 | ✗ 与性能约束冲突 |

- **引入策略**：核心语言（`markup/css/clike/javascript` + `typescript/json/bash/python/rust/go/java/sql/yaml`）随 chat chunk；其余语言 `import('prismjs/components/prism-xxx')` **按需动态加载**，语言未加载时先按 plaintext 渲染，加载后补色（对齐 demo 的「未注册语言触发一次重渲染」）。
- **体积估算**：prism 核心 ~10–14KB gzip；每种语言 1–4KB，按需。
- **流式性能关键**：**只高亮「已闭合」的代码块**；正在流式的未闭合 fence 保持纯文本渲染，闭合后一次性高亮。避免每个 delta 重跑高亮。

### 3.3 数学公式（KaTeX）

- **决策**：**采用但 100% 懒加载**。KaTeX JS ~70–100KB gzip + CSS/字体（woff2 多文件），绝不能进 chat chunk 常驻。
- **加载方式**：检测正文是否含数学定界符（`$`/`$$`，需排除代码块内），命中才 `import('katex')` + 动态注入 KaTeX CSS（或 `katex/dist/katex.min.css` 走 vite CSS 动态导入）。未命中零成本。
- **插件**：`remark-math` + `rehype-katex`，与 react-markdown 同链；插件本身轻，KaTeX 运行时懒加载。

### 3.4 Mermaid

- **决策**：**本轮不做**（体积数百 KB，与性能约束冲突）。§9 记录：未来若做，必须「用户显式插入图表 / infostring=mermaid 时才动态 import」。

### 3.5 汇总表

| 库 | 是否引入 | 加载方式 | 估算体积(gz) | 落点 |
|---|---|---|---|---|
| react-markdown | ✅ | 静态（chat chunk） | ~15–20KB | chat chunk |
| remark-gfm | ✅ | 静态（chat chunk） | ~10–12KB | chat chunk |
| remark-math + rehype-katex | ✅ | 静态（轻） | ~3–5KB | chat chunk |
| prismjs（核心+少量语言） | ✅ | 静态核心 + 语言动态 import | ~10–14KB + 按需 | chat chunk |
| katex（JS+CSS） | ✅ | **动态 import，检测命中才载** | ~70–100KB | 独立懒 chunk |
| mermaid | ⛔ 不做 | — | 数百 KB | — |

**验收口径**：`npm run build` 后对比 `static/assets/index-*.js`（入口）体积不增大；新增依赖只体现在 chat 路由 chunk 与 katex/prism 独立 chunk。

---

## 4. 性能方案（4 条硬伤 → 对策 + 验收）

| 风险（FE-CURRENT §5） | 对策 | 验收指标 |
|---|---|---|
| ① 零 React.memo，流式每 delta 整树重渲染 | 把消息行抽成 `MessageRow`（`memo`），props 稳定化；`MessageViewer` `memo`；`ToolCallCard` `memo`。流式只改最后一条 → 只有最后一行重渲染 | React Profiler：流式期间非最后消息 render 次数 = 0（新增测试断言或手动 profile 记录） |
| ② 无虚拟化，长会话 DOM 膨胀 | **不引入虚拟化库**（会破坏滚动锚定/附件/锚点定位，风险高）。改用 `content-visibility:auto` + `contain-intrinsic-size` 给消息行（浏览器原生离屏跳过渲染，零依赖） | 500 条历史首屏可交互时间不劣化；DOM 仍在但绘制跳过 |
| ③ `parseBlocks` 流式全量重算 | 全量重解析保留（对齐 demo 结论：不做增量 AST），但加**节流**：自研指数退避节流（间隔翻倍封顶 2s）+ 流结束强制 flush；`cacheKey=messageId+content 长度/末尾` 命中跳过 | 流式 60fps 不卡；重解析次数随流时长次线性增长 |
| ④ ChatDebugger(1418 行) 未懒加载 | `Chat.tsx` 把 `import ChatDebugger` 改为 `lazy(() => import(...))`，仅 `debugOpen` 时渲染 | chat chunk 体积下降（1418 行 + ChatBubble 移出） |
| ⑤ markdown/高亮库引入 | 见 §3：全部落 chat chunk 或懒 chunk；**只高亮已闭合代码块** | 入口 chunk 不增大；katex 独立 chunk |

**额外**：稳定 key（补 `id`）是 memo 生效的前提——index key 会让编辑/删除后整列 key 漂移导致 memo 全失效，必须先落 `id`（见 §5 线 A/B 协作）。

---

## 5. 实施分波与文件所有权

两条线**可并行**。核心纪律：**每个共享文件只有一个 owner，另一方只读 + 通过消息提需求**。

### 5.0 文件所有权表（权威）

| 文件 | Owner | 线 A 权限 | 线 B 权限 |
|---|---|---|---|
| `components/chat/types.ts` | **线 A** | 改（加 `id`/`createdAt`/错误字段） | 只读 |
| `components/MessageViewer.tsx` | **线 A** | 改（换 markdown 渲染器） | 只读 |
| `components/MessageViewer.css` | **线 A** | 改（代码块/思考区/markdown 样式） | 只读 |
| `components/chat/markdown/*`（新建目录） | **线 A** | 改/新建 | 只读 |
| `components/chat/asst-messages.css`（新建） | **线 A** | 改/新建 | 只读 |
| `components/chat/AsstMessages.tsx` | **线 A** | 改（消息行/memo/操作条/气泡） | 只读 |
| `components/chat/ToolCallCard.tsx` + `.css` | **线 A** | 改（token 用量换皮，props 不变） | 只读 |
| `pages/Chat.tsx` | **线 B** | **只读** | 改（滚动/快捷键/composer 接线/消息 id 赋值/lazy ChatDebugger） |
| `pages/Chat.css` | **线 B** | **只读** | 改（布局/侧栏/顶栏/输入卡/滚动；末尾清理旧消息规则） |
| `pages/chat-tokens.css`（新建） | **线 B** | 只读（消费 token） | 改/新建 |
| `components/chat/AsstComposer.tsx` | **线 B** | 只读 | 改（工具栏/sticky/停止） |
| `components/chat/AsstShell.tsx` | **线 B** | 只读 | 改（侧栏分组/顶栏） |
| `components/chat/use-scroll-follow.ts`（新建） | **线 B** | 只读 | 改/新建 |
| `components/chat/use-chat-hotkeys.ts`（新建） | **线 B** | 只读 | 改/新建 |
| `components/ChatDebugger.tsx` | **线 B** | 只读 | 只改「被 lazy 引入」（在 Chat.tsx 侧改，不碰组件内部） |
| `components/chat/ChatBubble.tsx` | **无人改** | 只读 | 只读（保护 Channels.tsx） |
| `i18n/*.json` | **按需** | 各自加自己的键 | 各自加自己的键（键名不冲突即可） |

**跨线契约（types.ts 由 A 定，B 消费）**：
```ts
// DebugMessage 新增（线 A 落，线 B 在 Chat.tsx 创建消息时赋值）
id?: string;         // 稳定 key：crypto.randomUUID()
createdAt?: number;  // 真实时间戳（ms），创建时 Date.now()；落库走 extra
```
> 顺序约定：线 A 先提交 `types.ts` 的字段（不影响编译，可选字段），线 B 随后在 `send()`/加载路径赋值；线 A 的 `MessageRow` 用 `message.id ?? index` 兜底。

---

### 5.1 线 A（impl-ui）：消息展示层

**目标**：把自写行级 markdown 换成 react-markdown 渲染树，补高亮/表格/公式/思考区范式/气泡重皮，且不破坏 `ChatBubble` 与现有测试。

| 文件 | 改什么 | 为什么 |
|---|---|---|
| `components/chat/markdown/`（新建目录） | 新建：`MarkdownRenderer.tsx`（react-markdown + remark-gfm + remark-math + rehype-katex，按需）、`CodeBlock.tsx`（banner+复制+Prism 高亮，仅闭合块高亮）、`highlight.ts`（Prism 语言动态加载注册表）、`katex-loader.ts`（检测数学定界符后动态 import）、`MarkdownRenderer.test.tsx` | 渲染层工程主体；隔离第三方依赖，便于 memo 与懒加载 |
| `components/MessageViewer.tsx` | 内部实现从 `parseBlocks/renderText/inlineHtml` 换成 `<MarkdownRenderer>`；保留对外 props `{content, reasoning}` 不变；reasoning 升级为 demo 折叠范式（竖线/圆点/「已思考（用时 N 秒）」/shimmer 进行中，需新增可选 props：`reasoningStatus?: 'streaming'\|'done'\|'stopped'`、`reasoningMs?: number`）；组件 `memo` | 唯一渲染入口；props 不变 → ChatBubble 零改动即受益；memo 保流式性能 |
| `components/MessageViewer.css` | 代码块改 12px 圆角 + banner（语言名 12px + 复制钮）+ `pre{white-space:pre-wrap;word-break:break-all}`；markdown 全套（表格/斜体/删除线/任务列表/引用/h 层级 16px 基准）；思考区降档 14px/24 secondary；用现有 `--code-bg/--code-color/--code-border`（App.css 已有） | 对齐 DEMO-SPEC §3.3/§3.4/§3.5；复用现有代码主题 token |
| `components/chat/asst-messages.css`（新建） | 消息级样式：用户气泡（圆角22/blue-50 派生/`max-width:calc(100%-88px)`/无头像）、助手正文（无底色/16px28）、操作条「最后一条常显」、错误 notice | 消息级样式从 Chat.css 剥离到 A 自有文件，避免与 B 的 Chat.css 冲突 |
| `components/chat/AsstMessages.tsx` | 抽出 `MessageRow` 子组件并 `memo`；key 用 `message.id ?? index`；用户气泡套新类；助手去头像列、正文 16px、who 行收窄；操作条补「最后一条常显」；助手错误态尾部内联 notice + 重试（复用 `onRegenerate`）；时间戳改用 `message.createdAt`（缺失回退渲染时刻） | 性能（memo+稳定 key）+ 视觉对齐 + 缺口 13/17/23 |
| `components/chat/ToolCallCard.tsx` + `.css` | 仅换皮（间距/圆角/字号），**props 与行为不变** | 被 ChatBubble 共享，行为不动；token 用量展示保留（lead 约束 3） |
| `components/chat/types.ts` | 加 `id?`/`createdAt?`；可选 `errorKind?`（错误分级文案用） | 稳定 key + 真实时间戳（B 消费） |
| `components/MessageViewer.test.tsx` | 扩展：表格、斜体、删除线、任务列表、公式（懒加载后）、代码高亮 token、reasoning 新范式；**保留 XSS 用例** | 首要测试扩展点（FE-CURRENT §6） |

**A 不碰**：`Chat.tsx`、`Chat.css`、`ChatBubble.tsx`、`AsstComposer.tsx`、`AsstShell.tsx`。

---

### 5.2 线 B（impl-composer）：输入区与会话交互

**目标**：输入卡 sticky + 渐隐、工具栏、停止、侧栏分组/搜索、模型选择器保留、滚动跟随 + 回底按钮、快捷键；lazy 掉 ChatDebugger。

| 文件 | 改什么 | 为什么 |
|---|---|---|
| `pages/chat-tokens.css`（新建） | 聊天语义 token：`:root` 与 `:root[data-theme="dark"]` 两套，值派生自 App.css（气泡底/输入底/侧栏底/代码 banner/思考 chip/品牌强调），命名 `--chat-*`；在 `Chat.tsx` 或 `Chat.css` 顶部 `@import` | 适配 demo token 语义，但不 fork 配色源（FE-CURRENT §7） |
| `pages/Chat.css` | 布局：**侧栏保留 208px**（已拍板，不对齐 demo 261px，只调视觉）；头部 60px；`.asst-flow` 补 ≤1023px 712px 断点；`.asst-composer-wrap` 改 `position:sticky;bottom:0` + `::before` 30% 渐隐；滚动条 `scrollbar-color`；**末尾删除被 `asst-messages.css` 取代的旧消息规则**（`.asst-msg*`/`.asst-bubble`/`.asst-msg-who`/`.asst-msg-acts`/`.asst-caret`，待 A 合并后清理） | 页面骨架；消息级样式移交 A |
| `components/chat/AsstComposer.tsx` | 工具栏对齐 demo 功能行（左开关/右语音-上传-发送；AIGX 保留思考档 pill + 模型胶囊 + 权限胶囊）；发送/停止按钮 34px 圆；拖拽遮罩文案；停止生成按钮保留 | 输入区范式；功能不丢（模型选择/思考档/权限） |
| `components/chat/AsstShell.tsx` | 侧栏：会话按「今天/昨天/7 天内/30 天内」分组（sticky section header）；可选搜索框；顶栏标题 + 模型胶囊 + 调试入口 + 设置保留 | 会话侧栏 demo 范式；保留 AIGX 徽标/分叉/重命名 |
| `components/chat/use-scroll-follow.ts`（新建） | `ResizeObserver` 观察内容+容器；距底 <40px 恢复跟随、上滚取消；`followBottom` ref | demo §5.3；替换 Chat.tsx 内 200px 贴底逻辑 |
| `components/chat/use-chat-hotkeys.ts`（新建） | Esc 停流（busy 时）、⌘/Ctrl+K 新对话、`/` 聚焦输入；带 `isComposing` 与输入框内不误触守卫 | 缺口 14 |
| `pages/Chat.tsx` | 接线：用 `use-scroll-follow` 替换贴底 effect（373-378）；`send()` 创建消息时赋 `id`/`createdAt`（583-588）；`ChatDebugger` 改 `lazy` + 仅 `debugOpen` 渲染（30/1136）；新增「回底」悬浮按钮（新消息在上翻时提示）；`regenerate` 支持「消息级错误重试」入口；`createdAt` 经 `toPersistedMessage/fromPersistedMessage` 落库读回（`pages/chat-session.ts` 同步加字段，B 拥有） | 页面编排层（唯一 owner），承接 A 的 id 契约与 B 的滚动/快捷键 |
| `pages/chat-session.ts` | `toPersistedMessage/fromPersistedMessage` 增 `created_at`/`id` 读写（塞进 `extra`） | 真实时间戳落库（BE-CURRENT ⑨ 后端已存，前端未接） |

**B 不碰**：`MessageViewer.*`、`AsstMessages.tsx`、`ToolCallCard.*`、`markdown/*`、`ChatBubble.tsx`。

**B 对 A 的依赖**：`types.ts` 的 `id`/`createdAt` 字段（A 先提交，可选字段不阻塞）；`AsstMessages` 新 props（如 reasoning 状态）若需 Chat.tsx 传，A 提需求、B 接线。

---

### 5.3 共享文件约定（再次强调）

- `pages/Chat.tsx`：**只 B 改**。A 若需要新 prop/回调，通过 SendMessage 提给 B，B 接线后 A 只读。
- `pages/Chat.css`：**只 B 改**。A 的消息样式一律进 `asst-messages.css`/`MessageViewer.css`。
- `components/chat/types.ts`：**只 A 改**。B 只消费字段。
- `ChatBubble.tsx`：**无人改**。它 import 的 `MessageViewer` 升级后自动获得新渲染，但组件结构/类名不动 → `Channels.tsx` 稳定。

---

## 6. 后端改动清单（交 CI 验证，本地不编译 Rust）

> 依据 BE-CURRENT §5/§7 + lead 拍板。改动靠 CI（`cargo check` 6 组合 + `clippy -D warnings` + `cargo test`）。**不碰同事未提交的 `src/api/admin/purge.rs`、`src/main.rs`。**

### 6.1 P0：`system_prompt` 静默丢弃（纳入本轮）

| 文件 | 改什么 | 为什么 |
|---|---|---|
| `src/api/admin/legacy.rs:3239-3275` | `ChannelChatTestRequest` 增 `#[serde(default)] pub system_prompt: Option<String>` | 修 P0：前端 `Chat.tsx:611`/`ChatDebugger:606` 发的字段被 serde 丢弃 |
| `src/api/admin/legacy.rs:4316-4318`（消息构建） | 若有 `system_prompt`，在 `messages` 头插 `{"role":"system","content":...}`（OpenAI 协议） | 让系统提示词到上游 |
| `src/api/admin/legacy.rs:3748-3756`（账号池 messages 构建） | 同上注入 system 头 | 账号池路径同样生效 |
| `src/api/admin/legacy.rs:4023-4049`（Anthropic 体） | Anthropic 协议塞顶层 `system` 字段（当前聊天页不用，但顺手对齐） | 协议正确性 |
| 单测 | 钉「带 system_prompt 时上游请求体含 system 消息」（OpenAI 头 + Anthropic 顶层各一） | CI `cargo test` 回归 |

> 实现方式选择：**显式字段 `system_prompt: Option<String>`**（而非 `#[serde(flatten)] extra`）——类型明确、可测、不引入任意透传的安全面。

### 6.2 P1：在途登记 + 协作取消最小版（纳入本轮，带来源标记）

| 文件 | 改什么 | 为什么 |
|---|---|---|
| `src/log/inflight.rs:27-40` | `InflightEntry` 增 `pub source: String`（或 `Option<String>`） | lead 要求区分来源，避免普通用户聊天污染管理员在途列表 |
| `src/log/inflight.rs:78-88`（Entry） | `Entry` 增 `source` 字段 | 同上 |
| `src/log/inflight.rs:105-137`（`begin`） | **新增 `begin_with_source(model, stream, user_id, key_id, source)`**，`begin` 内部调它传默认 source（如 `"data_plane"`），**保持旧调用点不变** | 不破坏数据面现有 10+ 调用点；chat_test 用新函数 |
| `src/log/inflight.rs:139+`（列表快照） | 列表透出 `source` | 前端区分展示 |
| `src/api/admin/legacy.rs:5130-5138 / 4793-4801`（chat_test 流包装） | 用 `state.inflight.begin_with_source(model, stream, user_id, key_id, source)` 登记；`source` 取值：普通用户聊天 `"user_chat"`、调试器/管理员 `"admin_chat_test"`；`GuardedStream.cancel = Some(cancel_signal)`（对齐 `src/api/openai/chat.rs:465-471`） | 服务端协作取消 + 在途可见；停止立即断上游 |
| `src/api/admin/logs.rs`（列表 handler） | 列表序列化带 `source` | 管理面展示 |

> 最小版可拆分：若 lead 收紧范围，用户侧「停止」不依赖它（客户端断连已有效），可只做登记不带 cancel。本蓝图默认**登记 + cancel 都做**（成本几行）。
> **不破坏不变量**：错误帧后不补 usage 帧（`usage_tail_bytes`，有单测钉住）。

### 6.3 不做（本轮后端）

路线 B 迁移、自动标题默认开、工具执行、多候选、`/api/models/meta` 权限放开（BE-CURRENT §7.4）。

---

## 7. 验收标准（每条可测）

### 7.1 编译与静态检查

- [ ] `cd frontend && npx tsc --noEmit` 零错误
- [ ] `npm run lint`（eslint `--max-warnings 0`）零警告
- [ ] `npm run i18n:check` 通过（新文案进 zh/en/zh-Hant 三份）
- [ ] 后端：CI `cargo fmt --check` + `clippy -D warnings` + 6 组合 `cargo check` + `cargo test` 全绿

### 7.2 单测（vitest）

- [ ] 现有基线约 **219** 条聊天相关单测保绿（`Chat.test` 5、`components/chat/*` 约 209、`MessageViewer` 5）
- [ ] `MessageViewer.test.tsx` 新增：表格、斜体、删除线、任务列表、代码高亮 token、reasoning 新范式、公式（懒加载）、**XSS 转义保留**
- [ ] 新增：`MarkdownRenderer` 流式未闭合 fence 兜底；`CodeBlock` 只对闭合块高亮；`use-scroll-follow`（40px 阈值/上滚取消）；`use-chat-hotkeys`（Esc 停流/⌘K/IME 守卫）
- [ ] 新增：`MessageRow` memo 生效（非最后一条在流式时不重渲染，可用 render spy 断言）
- [ ] 新增：`system_prompt` 透传（前端 body 含字段）；后端 system 注入（Rust 单测）

### 7.3 E2E（Playwright，22 条保绿）

- [ ] `chat-asst-surfaces.spec.ts`(7)、`chat-sessions.spec.ts`(7)、`chat-sse-tool-calls.spec.ts`(8) 全绿
- [ ] 新增（可选）：代码块复制、表格渲染、Esc 停流

### 7.4 性能（硬指标）

- [ ] `npm run build` 后 **入口 chunk（`static/assets/index-*.js`）体积不增大**（对比改版前；用构建日志/文件大小断言）
- [ ] KaTeX 与按需语言是**独立 chunk**，首屏不加载
- [ ] React Profiler：流式期间非活动消息 render 次数 = 0（记录截图/日志）
- [ ] 500 条历史会话滚动无明显卡顿（`content-visibility:auto` 生效）
- [ ] ChatDebugger 移出 chat 首屏路径（lazy 后 chat chunk 体积下降）

### 7.5 功能不倒退（lead 约束 3）

- [ ] token 用量（含「估算」角标）仍显示
- [ ] 模型选择器、思考档 pill、权限胶囊仍可用
- [ ] 工具调用卡片三态/参数结果复制/重试入口仍在
- [ ] 会话 fork、重命名、删除、清空仍可用
- [ ] TTS 入口保留
- [ ] `Channels.tsx` 渠道调试弹窗（ChatDebugger→ChatBubble）渲染正常

---

## 8. 风险与回滚

| 风险 | 影响 | 缓解 / 回滚 |
|---|---|---|
| 换 markdown 库改变现有渲染（fence/链接/XSS） | 既有测试红、回归 | react-markdown 默认安全；保留 XSS 用例；按文件 git revert 回到自写解析器（MessageViewer 是唯一入口） |
| react-markdown 流式重解析卡顿 | 长回答卡 | 指数节流 + 只高亮闭合块 + memo；若仍卡，回滚到「纯文本流式 + 完成后一次性 markdown」的降级开关 |
| KaTeX/Prism 动态 chunk 加载失败 | 公式/高亮缺失 | try/catch 降级为纯文本，不阻塞消息渲染 |
| `content-visibility:auto` 影响滚动锚定 | 回底/定位跳动 | 仅对非活动历史行启用；活动行与首屏行不启用；可一键移除该 CSS |
| 两线并行改到同一文件 | 冲突/覆盖 | §5.0 所有权表 + §5.3 约定；共享文件单 owner；CI 前各自 `tsc` 自检 |
| 后端 system_prompt 注入破坏现有流 | 上游 400 | 仅在 `Some` 时注入；补单测；CI 验证；chat_test 改动集中 legacy.rs，可单独 revert |
| inflight 来源标记破坏数据面调用点 | 数据面在途列表异常 | 用 `begin_with_source` 新函数、旧 `begin` 保持签名；数据面调用点零改 |
| 误碰同事未提交改动 | 覆盖他人工作 | 只改本蓝图列出的文件；提交用 pathspec 限定；不 `git add -A` |

**回滚点（建议按 commit 切分，便于单点回退）**：
1. 线 A：`types.ts` 字段 → markdown 渲染器 → MessageViewer 接入 → 气泡/思考区换皮（可分 3–4 个 commit）
2. 线 B：chat-tokens/layout → composer → 侧栏 → 滚动/快捷键 → Chat.tsx 接线（可分 4–5 个 commit）
3. 后端：system_prompt 一个 commit、inflight 一个 commit（各自可独立 revert）

---

## 9. 后续演进（本轮不做，一句话记录）

- **路线 B**：迁数据面 `/v1/chat/completions`，可一次性获得完整 reasoning/usage/在途/取消/工具执行，但需先解决「会话认证用户 → 数据面 Key」身份桥接与按次 vs 按 token 计费语义（BE-CURRENT §5.3）。
- Mermaid（用户显式插入时动态 import）、消息分支版本树、搜索过程可视化/来源面板、语音输入、Files API、工具真执行、多候选切换、`/api/models/meta` 权限放开、自动标题默认开。

---

## 10. 决策点（lead 已拍板 2026-12-02）

1. **强调色：保持 AIGX 黑白系**（用户拍板）。**不引入** demo 品牌蓝 `#3964fe/#5686fe`。改版靠间距/圆角/层次/消息形态/思考区范式提升观感，不靠彩色强调。发送按钮、选中态、focus ring 一律用现有 `--accent-color` 体系（浅黑/深白）。
2. **侧栏宽度：保留 AIGX 208px**（用户拍板）。不对齐 demo 261px，保持与后台其他页面一致、避免切页跳动；只调视觉（配色/间距/选中态/hover）。
3. **P1 inflight 范围：登记 + cancel 都做**（成本几行），含 `source` 区分 `user_chat` / `admin_chat_test`。
4. **工具栏布局：接受「左思考档 pill + 右模型胶囊 + 发送」**。黑白系下 pill/胶囊靠**边框与层次**区分，不靠填充色。
