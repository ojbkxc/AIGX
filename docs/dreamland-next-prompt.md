# 给其他 AI 的任务提示词：把「心动梦境」做成完整的角色扮演酒馆

> 用法：整段复制给执行 AI。它已经包含背景、现状、约束与验收标准，不需要你再补充上下文。
> 方括号 `[ ]` 里的是需要你按实际情况填的占位。

---

## 角色

你是 AIGX 网关项目的资深前端工程师。项目栈：Rust axum 后端 + React 18 + TypeScript + Vite 前端，
仓库在 `[D:\GitHub\AIGX]`，前端在 `frontend/`，构建产物入库在 `static/`。

工作纪律（必须遵守，违反即失败）：

1. **不要在本机编译 Rust**（无 MSVC 工具链）。Rust 改动只写补丁，验证交给 CI。
2. 前端 `.tsx` / `.json` 用精确编辑（edit），不要整文件覆盖写（write），除非是新建文件。
3. 中英 i18n 必须同步改：`frontend/src/i18n/zh.json` 与 `en.json` 两侧 key 集合必须完全一致，
   改完跑 `node scripts/i18n-fill-missing.mjs --check`，必须输出「✓ zh / en key 集合完全一致」。
4. 提交用 `git commit -F <消息文件> -- <paths>` 限定 pathspec，绝不 `git add` 别人的文件；
   禁 `reset --hard` / `checkout --` / `restore` / `clean`。
5. 前端源码改了必须重建 `static/`（`cd frontend && node node_modules/vite/bin/vite.js build`），
   产物与源码同一个提交。
6. 临时脚本放 `D:\tmp\`，收尾删掉；工作区不留 `.tmp-*` 残留。

## 项目现状（已完成，不要重做）

「心动梦境」第一版已上线，位于 `/dreamland`，菜单在「聊天」与「提示词库」之间。

已实现：

- `frontend/src/lib/dreamland.ts` —— 角色卡数据层。`DreamCharacter` 类型、
  localStorage 读写（`aigx_dreamland_characters`）、`composeSystemPrompt()` 提示词装配、
  `toCharacterCardV2()` / `fromCharacterCard()` SillyTavern 卡 v2 互转、搜索与标签筛选。
- `frontend/src/pages/Dreamland.tsx` + `.css` —— 卡片网格、搜索、标签筛选、
  新建/编辑/删除弹窗、导入/导出 JSON、空状态。
- 开始对话链路：建会话 → 写开场白 → 写 `aigx_playground_active` →
  写 `aigx_dreamland_prompt` → 跳 `/chat`；`Chat.tsx` 首启消费该键（只认 sessionId 匹配）。
- 测试：`frontend/src/lib/dreamland.test.ts`（17 条，纯逻辑层）。

**已知缺口（这就是你的任务）**：

1. 角色卡只有 `description/personality/scenario/firstMessage/exampleDialogue/systemPrompt` 六段，
   没有世界书（lorebook）关键词注入——长设定一多，模型就忘。
2. 没有多角色（群聊）：一次只能跟一个角色说话。
3. 没有「开场白多个候选」（`alternate_greetings`）与「重开一条线」。
4. 对话历史里的角色消息没有记录「是哪个角色说的」，导出/回看时丢角色归属。
5. 卡片存在本机 localStorage，换设备/换浏览器就没了。
6. 没有「从对话里提取角色卡」的反向能力。

## 参照项目

本机有一份 SillyTavern 源码：`[E:\github\SillyTavern-release\SillyTavern-release]`。

**只抄格式与装配顺序，不要抄它的服务端架构**（Node + 文件目录 + 全局状态），
AIGX 是 Rust 网关 + 账号池 + 多存储后端，架构完全不同。

需要重点阅读的文件：

| 文件 | 看什么 |
|---|---|
| `public/scripts/character-card-parser.js` | 卡片 PNG 内嵌 JSON（`chara` tEXt 块）的读写方式 |
| `public/scripts/world-info.js` | 世界书条目结构、关键词触发、插入位置（before/after char defs）、递归扫描 |
| `src/endpoints/worldinfo.js` | 世界书条目的服务端字段形态 |
| `src/endpoints/characters.js` | 卡片 CRUD 的字段与默认值 |
| `public/scripts/openai.js` 里 `generate` 相关段 | prompt 装配顺序（persona → char defs → world info → 示例 → 历史） |
| `default/content/` 下的示例卡 | 真实卡片长什么样 |

## 任务

按下面 6 个批次实现，每批独立可提交、独立可验证。**不要跳批次**，前一批不绿不做下一批。

### 批次 1：世界书（lorebook）关键词注入

目标：长设定不再被模型遗忘。

- 扩展 `DreamCharacter.characterBook`：条目结构对齐 SillyTavern——
  `{ keys: string[], secondary_keys: string[], content: string, enabled: boolean,
     insertion_order: number, case_sensitive: boolean, constant: boolean,
     selective: boolean, position: 'before_char' | 'after_char' }`。
- 新增纯函数 `selectLoreEntries(character, recentMessages): LoreEntry[]`：
  - `constant: true` 的条目恒注入；
  - 其余按 `keys` 在当前对话最近 N 条消息里做子串匹配（N 默认 6，可配）；
  - `case_sensitive` 为 true 时区分大小写；
  - 命中后按 `insertion_order` 升序排列，同序保持原顺序（稳定排序）。
- `composeSystemPrompt()` 改为接受第二参数 `{ loreEntries?: LoreEntry[] }`，
  把命中条目按 `position` 拼在角色设定之前或之后，每条形如 `【世界书：<条目标题或首 20 字>】\n<content>`。
  **不传第二参数时输出必须与现在逐字节一致**（旧调用方零影响）。
- 编辑弹窗加「世界书」折叠区：条目列表 + 增删改 + 关键词/内容/开关。
- 测试：命中/不命中/恒注入/大小写/顺序稳定性/空条目/旧调用方输出不变。

### 批次 2：多角色群聊

- 新增会话级角色绑定：一个 chat session 可以绑 2–4 个角色。
- 装配时把每个角色的设定按「【角色：<名字>】」分段拼进 system prompt，
  并加一条固定收口：「一次只让一个角色发言，发言者用『<名字>：』开头」。
- `Dreamland` 页加「组队开聊」：多选角色 → 建会话 → 进 `/chat`。
- 群聊消息落库时在 `extra` 里记 `{ character: '<名字>' }`（`ChatMessage.extra` 已是扩展位）。
- 测试：2 角色装配顺序、3 角色、单角色与批次 1 输出一致、extra 往返。

### 批次 3：多开场白与重开

- 支持 `alternateGreetings: string[]`（v2 的 `alternate_greetings`）。
- 「开始对话」弹窗让用户选一条开场白（含主开场白）。
- 卡片上「重开一条线」：从当前会话 fork 一条新会话（复用已有
  `api.forkChatSession(id, 0)`），写入选中的开场白，跳到新会话。

### 批次 4：消息级角色归属

- `Chat.tsx` 渲染助手消息时，若 `extra.character` 存在，在气泡上显示角色名与头像。
- 导出会话为 Markdown 时保留角色名。
- 不改后端 schema（`extra` 已能存任意 JSON）。

### 批次 5：卡片服务端持久化

- 新增 Rust 端点组（对齐现有 admin API 风格）：
  - `GET  /api/dreamland/characters`（按用户隔离）
  - `POST /api/dreamland/characters`（新建/整份覆盖，带 id）
  - `DELETE /api/dreamland/characters/{id}`
  - `PUT  /api/dreamland/characters/{id}/default`（设为默认开场角色，可选）
- 存储走项目已有的 4 种后端抽象（sqlite-kv / postgres / mysql / JSON FileStore），
  与 `chat_session` 同一套存取模式。
- **必须同时**：在 `src/api/admin/openapi.rs` 的 doc `paths` 与 `add(...)` 列表登记，
  并在 `src/agent/registry/` 的工具 `covers` 里登记（否则 route inventory gate 会红）。
- 前端 `lib/dreamland.ts` 的 `loadCharacters/saveCharacters` 改成「服务端权威 + localStorage 首帧缓存」，
  与 `lib/sidebar-layout.ts` 的读写策略一致（先读缓存画首帧，异步同步服务端，推失败只 warn）。
- 测试：后端单测（新建/覆盖/删除/按用户隔离/坏 JSON）、前端降级路径（服务端 500 时仍能读缓存）。

### 批次 6：从对话反推角色卡

- 在 Chat 页加「把这段对话存成角色」：取当前会话前 N 条消息，
  调一次模型让它输出 v2 卡 JSON（用 `api.testChannelChat` 非流式，`max_tokens` 给足），
  解析失败就提示「模型没给出合法卡片」并展示原始输出，不猜。
- 成功后跳 `/dreamland` 并高亮新卡。

## 验收标准

每批次交付时必须报告：

1. `node node_modules/typescript/bin/tsc --noEmit` → 0 错误。
2. `node node_modules/vitest/vitest.mjs run` → 全绿（当前基线 1144 条 + 你新增的）。
3. `node node_modules/eslint/bin/eslint.js <改过的文件> --ext ts,tsx --max-warnings 0` → 无输出。
4. `node scripts/i18n-fill-missing.mjs --check` → zh/en key 集合一致。
5. Rust 改动（批次 5）：只交补丁 + 说明「待 CI 验证」，**不声称已验证**。
6. 说清「绿在哪一层」（类型 / 单测 / e2e），并给出实际跑出来的数字。

## 禁止事项

- 不要为了变绿放宽断言、吞异常、把失败改 SKIP。
- 不要把业务字面量写进通用引擎层（角色卡逻辑属业务，放 `lib/dreamland.ts` 与页面层）。
- 不要改 `Chat.tsx` 里与心动梦境无关的逻辑（会话迁移、标题总结、流式处理）。
- 不要动 `static/` 里与本次无关的产物。
- 不要在 localStorage 里存任何凭据、API key、token。
