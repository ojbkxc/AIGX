# 消息渲染维度 · 真机走查报告（render.md）

- **猎人**：hunter-render（共享任务 #17）
- **日期**：2026-12-03
- **被测产物**：`static/`（入库构建，00:58 重建，晚于全部渲染源码 mtime，确为当前代码）
- **方法**：Playwright（`--project=desktop`）+ `e2e/fixtures.ts` 登录态；用 `page.request` 经 static-server 桩造会话（`PUT /api/chat/sessions/:id/messages`），对需流式的场景用 `addInitScript` 自造 SSE（不改 `e2e/static-server.mjs`）。
- **截图**：`D:\tmp\bugshots\`（临时 spec 已删除）。

> 计数：**P0 = 0，P1 = 4，P2 = 5**。

---

## P1 — 明显体验缺陷（4 条）

### R1　token 用量被塞进「工具调用 0 完成」卡片：每条带 usage 的回答都像调用了工具
- **复现**：
  1. 造一条助手消息，`extra.usage = { prompt_tokens:10, completion_tokens:20, total_tokens:30 }`（无 tool_calls）。
  2. 打开 `/chat` 载入该会话。
- **期望**：用量作为独立的「本次用量」小行展示（或角标），不应出现「工具调用」标题、也不应显示计数 `0` 与「完成」态。
- **实际**：渲染出一张工具卡：表头 `🔧 工具调用 0  ✓完成`，下方才是一行 `输入 Tokens: 10 输出 Tokens: 20 总 Token: 30`。计数为 0 却标「完成」，语义自相矛盾，且让**任何收到 usage 的普通回答**看起来像执行了工具。
- **证据**：`D:\tmp\bugshots\5-usage.png`、`A-empty-usage.png`；DOM：`[data-testid="tool-call-card"] .tc-head` 文本 = `"工具调用0完成"`，`.tc-usage` = `"输入 Tokens: 10输出 Tokens: 20总 Token: 30"`。
- **疑似根因**：`frontend/src/components/chat/AsstMessages.tsx:202-204`
  ```tsx
  ) : message.usage ? (
    <ToolCallCard calls={[]} state={toolState} usage={message.usage} />
  ) : null}
  ```
  无工具调用时用「空 calls 的 ToolCallCard 兜底」承载用量；而 `ToolCallCard.tsx:131-137` 的表头恒渲染「工具调用 + `{calls.length}`(0) + 状态徽标」，`ToolCallCard.tsx:253-269` 把用量放在同一卡底部。用量展示应脱离「工具调用」表头（或表头在有 usage 无 calls 时改文案/隐藏计数与完成态）。

### R2　纯思考阶段正文里残留占位符 `…`：思考面板下方多出一个「…」正文 + 「正在生成…」
- **复现**：
  1. 自造 SSE：只发 `reasoning_content` 帧（若干），不发 `content`，保持流不关闭。
  2. 发消息，观察流式期间。
- **期望**：思考进行中只显示「正在思考」折叠面板 + 思考正文；正文区不应出现 `…` 占位（占位无信息量，且下方已有 StreamPhase「正在生成…」）。
- **实际**：思考面板下方渲染出一个 `<p>…</p>` 正文块（`message-viewer-body` 内），全消息文本为 `glm-4 / 正在思考 / Thinking hard about the answer. / …`。
- **证据**：`D:\tmp\bugshots\ellipsis.png`；DOM：`.message-viewer-body .md-body` innerHTML = `<p>…</p>`，`fullText` 末尾带 `\n\n…`。
- **疑似根因**：占位符 `…` 由 `Chat.tsx:727` 建占位时写入 `content`；渲染层 `AsstMessages.tsx:191` 判据是 `message.content ?` —— 字符串 `"…"` 为真值，于是被当正文渲染。别处（`Chat.tsx:812,816,827`、`debug-stream-state.tsx`）都把 `content === '…'` 当空处理，唯独这条渲染判据没排除占位符。修复：渲染前把 `'…'` 视作空（`message.content && message.content !== '…'`）。

### R3　单字符行内公式 `$x$` 不渲染（当整条消息只有单字符公式时）
- **复现**：
  1. 造助手消息正文 `Solve for $x$ please.`（整条消息只有这一处数学）。
  2. 打开会话，等 ~0.7s（懒加载完成）。
- **期望**：`$x$` 渲染为 KaTeX 行内公式（与 `$a+b$` 一致）。
- **实际**：`katex=0`，正文显示字面 `$x$`。**反向对照**：同一消息若再含一个多字符公式（如 `... and $a+b=c$ too`），则 KaTeX 被加载，`$x$` 也能正确渲染（katex=3，无字面 `$x$`）——证明是**门禁漏判**而非 KaTeX 不可用。
- **证据**：`D:\tmp\bugshots\math-single.png`（`literal $x$? true, katex=0`）；混合用例输出 `katex=3 literal $x$? false`。
- **疑似根因**：`frontend/src/components/chat/markdown/katex-loader.ts:40`
  ```ts
  return /\$\$[\s\S]+?\$\$/.test(stripped) || /\$[^\s$][^$\n]*?[^\s$]\$/.test(stripped);
  ```
  行内分支 `\$[^\s$][^$\n]*?[^\s$]\$` 要求定界符之间**至少 2 个非空白字符**，单字符 `$x$`（中间只有 1 字符）不命中。注释称「宁可漏判」，但单字母变量是最常见的数学写法，建议至少放行 `\$[^\s$]\$`（单字符）并保留「两端非空白」的防误判。

### R4　「已思考（用时 N 秒）」的用时永不显示（reasoningMs 未接线）
- **复现**：任意带 reasoning 的完成态消息，展开/观察思考面板标题。
- **期望**（DEMO-SPEC §3.3/§4「完成后变『已思考（用时 N 秒）』」）：显示「已思考（用时 3.2 秒）」。
- **实际**：恒为「已思考」，无用时。
- **证据**：`4-reasoning.png`；流式完成用例输出 `final label="已思考"`（无秒数）；`MessageViewer.test.tsx:73` 单测证明组件**支持** `reasoningMs`，但生产调用未传。
- **疑似根因**：`Chat.tsx:1416-1425` 渲染 `<AsstMessages>` 时未计算/传思考用时；`AsstMessages.tsx:192` 只传 `content/reasoning/reasoningStatus`，从未传 `reasoningMs`（`MessageViewer.tsx:27,82,87` 的 `reasoningMs` 因此恒 undefined）。需在 SSE 层记录首个 reasoning 帧→完成帧的时长并透传。

---

## P2 — 细节（5 条）

### R5　空 usage `{}` 渲染出一张空的「工具调用 0 完成」卡
- **复现**：助手消息 `extra.usage = {}`（空对象）。打开会话。
- **期望**：无任何可显示用量时，不渲染用量区（更不该渲染工具卡）。
- **实际**：渲染表头 `工具调用 0 完成`，底部用量行为空串（`usage-summary` 文本 `""`）。
- **证据**：`A-empty-usage.png`（消息「D empty usage」下方空卡）；DOM `card#1 usage-text=""`。
- **疑似根因**：`chat-session.ts:161` `if (extra.usage && typeof extra.usage === 'object') msg.usage = extra.usage` —— 空对象 `{}` 为真值被接受；再经 `AsstMessages.tsx:202` 的 `message.usage ?` 真值判定渲染。应在读回或渲染处校验「至少有一个 token 字段」。（R1 的同源变体。）

### R6　纯空白 reasoning 仍渲染一个空的「已思考」块
- **复现**：助手消息 `extra.reasoning = '   '`（纯空格），`tool_state: done`。
- **期望**：无有效思考内容 → 不渲染思考块。
- **实际**：渲染一个折叠头「已思考」，展开后正文为空。
- **证据**：`4-reasoning.png`；输出 `whitespace-reasoning block label=已思考`。
- **疑似根因**：`MessageViewer.tsx:86` `{reasoning ? (...)}` —— 纯空白字符串为真值。应按 `reasoning.trim()` 判空。

### R7　流式完成时思考块不会自动收起（与「重新载入即收起」不一致）
- **复现**：SSE 发 reasoning 帧 + content 帧 + `[DONE]`，流式结束后观察思考块。
- **期望**（DEMO-SPEC §3.3「完成后变已思考」、DeepSeek 范式）：完成后自动收起。
- **实际**：流式中自动展开（正确），但完成态 `class="md-reasoning md-reasoning-done open"`，正文仍展开；而**从后端重新载入**的同一条（done 态）初始即收起。即「刚流完」与「刷新后」两种呈现不一致。
- **证据**：`B-reasoning-stream.png`（完成态仍展开）；输出 `[reason-done] class="...done open" bodyVisible=true`；对照持久化载入 `done` 态 `body visible=false`。
- **疑似根因**：`MessageViewer.tsx:48` `useState(status === 'streaming')` 只在挂载时初始化，`status` 由 streaming→done 变化时不会重置 `open`。需在 status 转为 done 时 setOpen(false)（但保留用户手动展开过的状态）。

### R8　超宽块级公式溢出内容列（无横向滚动包裹，整列出现横向滚动）
- **复现**：块级公式放 10 项分式相加（超宽）。
- **期望**：公式在自身区域内横向滚动（如同表格的 `.md-table-wrap`），不撑出消息列。
- **实际**：`.katex-display` 宽 836px > 列宽 828px，导致外层 `.asst-scroll` 出现横向滚动（`overflowX:auto`，scrollWidth 838 > clientWidth 832），公式被列边缘裁切/需要整页横向拖。
- **证据**：`p6-wide-formula.png`；输出 `dispScrollW=836 dispClientW=828`。
- **疑似根因**：`MessageViewer.css` 只给表格加了 `.md-table-wrap{overflow-x:auto}`，**未给 `.katex-display` 任何 `overflow-x:auto`/`max-width` 规则**（全文件 `katex` 命中 0）。需补 `.katex-display{overflow-x:auto;overflow-y:hidden}`。

### R9　助手消息「复制」把隐藏的思考内容一起复制进剪贴板
- **复现**：助手消息 `content='THE ANSWER'`、`reasoning='SECRET THINKING'`；点「复制」。
- **期望**（存疑，产品口径待定）：复制通常只应取可见答案；思考过程默认折叠、用户未展开时被复制属「隐藏内容外泄到剪贴板」。
- **实际**：剪贴板 = `"SECRET THINKING\r\n\r\nThe ANSWER"`（思考在前）。
- **证据**：输出 `clipboard="SECRET THINKING\r\n\r\nThe ANSWER" includesReasoning=true`。
- **疑似根因**：`Chat.tsx:1071` `const text = target.reasoning ? \`${target.reasoning}\n\n${target.content}\` : target.content;`。若产品希望「复制=仅答案」，此处应只取 content（或提供「复制含思考」开关）。

---

## 已验证正常（避免误报，供修复回归对照）

| 维度 | 结论 | 证据 |
|---|---|---|
| Markdown 全集 | h1-h4/有序·无序嵌套列表/引用/表格/斜体/加粗/删除线/任务列表/链接/图片 均正确渲染 | `1-markdown.png`；`h1..img` 计数各 1、`ul`=3、checkbox=2 |
| 链接安全 | `<a target="_blank" rel="noopener noreferrer">` | `link target=_blank rel=noopener noreferrer` |
| 代码块 | 语言标签 python/rust 正确；**真复制**（读 clipboard 与源码逐字一致）；Prism token 高亮；`pre-wrap` 自动换行（无横向滚动 sw==cw） | `2-code.png`；`clipboard` 逐字匹配、`token spans=8`、`wrap{sw:826,cw:826,ws:pre-wrap}` |
| 流式未闭合围栏 | 未闭合期纯文本（tokens=0）不闪烁；闭合后高亮一次（tokens=8）、lang=python；无 console 错 | `C-fence-mid/after.png` |
| 公式（多字符） | 行内 `$a+b$`、块级 `$$…$$`（单行与多行）均渲染；代码块内 `$PATH/$HOME` 不被当公式 | `3-math.png` |
| KaTeX 懒加载 | 无公式消息**零** katex 相关请求（门禁有效） | 输出 `katex-related requests for no-math msg = []` |
| 思考区交互 | 默认收起（持久化 done 态）/ 点击展开；流式中「正在思考」+ shimmer；停止态「已停止」 | `4-reasoning.png` |
| token 数值 | 10/20/30、估算角标（estimated:true 显示「估算」）、仅 total、多轮各自独立（非累计）均正确 | `5-usage.png`、`E` 用例 |
| 消息操作判据 | 重生成仅最后一条 bot；编辑仅 user；空消息无复制；hover 0→1、最后一条常显 1 | `6-ops.png`；`first-bot 重新生成=0`、`last-bot=1`、`opacity 0→1` |
| XSS | 正文 `<script>`/`<img onerror>`/`javascript:` 链接均**不执行**（0 script 元素、0 img[onerror]、0 js-link，window 标记全空）；代码块内 `<script>` 原样转义显示 | `7-xss.png`；`flags={}`、`script els=0` |
| 长消息性能 | 7330 字 + 4 代码块 ~1.9s 渲染完成，无报错 | `8-long.png` |
| 流式滚动 | 跟随贴底无回跳抖动（12 次采样 backwardJumps=0） | `scroll-final.png` |
| 思考中内容未丢 | 纯 reasoning→[DONE] 时，回答区不出空泡，思考块保留（bodyText=null 而非 `…`） | `reason-only-end.png`（注意：这是**已收尾**态，与 R2 的**流式中**占位泄漏不同） |

---

## 本维度结论

渲染核心（react-markdown + GFM + 懒加载 KaTeX + Prism）整体稳健：Markdown 全集、代码块真复制/高亮/流式围栏、XSS 防护、懒加载门禁、滚动跟随均无问题，**未发现 P0**。

问题集中在「消息级外框与状态接线」而非 Markdown 解析本身：
1. **用量展示错误地寄生在「工具调用」卡**（R1/R5）——影响面最大，每条带 usage 的回答都呈现「工具调用 0 完成」，语义误导。
2. **流式占位 `…` 泄漏进正文**（R2）——纯思考阶段正文区多出「…」，是渲染判据未排除占位符。
3. **公式门禁漏判单字符 `$x$`**（R3）——最常见数学写法不渲染。
4. **思考用时从未显示**（R4）——`reasoningMs` 全链路未接线，与 DEMO-SPEC 要求不符。

P2 均为细节：空 usage/空白 reasoning 的空块、完成态不自动收起、超宽公式溢出、复制含思考。

**建议修复优先级**：R1 → R2 → R3 → R4 → R5~R9。全部为渲染层（`AsstMessages.tsx` / `MessageViewer.tsx` / `katex-loader.ts` / `ToolCallCard.tsx` / `Chat.tsx` 的渲染与 copy 分支）改动，不涉及后端。
