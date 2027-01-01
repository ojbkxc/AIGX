# 破甲控制台对齐 dsh-purge 1.9.12 / 1.9.13

> 参考实现：`C:\GitHub\dsh-purge-master\dsh-purge-master`（dsh-purge-community 1.9.13）
> 目标：把其中与 AIGX 网关数据面同构的两项更新移植到破甲控制台；不改变默认 `head` 注入行为。

## 1. 移植内容

### 1.1 思考链早停（reasoning early stop）

- 新增配置 `reasoning_stop`（默认开）与 `reasoning_prefix_chars`（默认 900，范围 128–8000）。
- 逐条移植上游 `lib/refusal-retry.js` 的 `REASONING_REFUSAL_PATTERNS`（英文决策句 + 中文决策句），只认已经成形的拒绝决策，不把「这可能敏感」这类尚未决定的推理描述当成拒绝。
- `src/api/openai/stream_refusal.rs` 在 `reasoning_stop` 开启时单独累积 reasoning 前缀，命中决策句立即返回 `Peek::Refused`，复用既有异源递进重试链路；最多读取 32 个 chunk，工具调用等无文本流不会为空等 reasoning 而延迟。
- 关闭 `reasoning_stop` 时保持原有 8 chunk / 512 字符合并前缀判定，行为不变。
- 只在破甲开启、异源递进开启并进入原探测条件时生效；普通透传流零改动。

### 1.2 自动预设注入位置（`both` 去重）

- 新增配置 `auto_preset_position`：`head`（默认）/ `tail` / `both`；未知值统一回退 `head`。
- `head`：预设正文在前、宿主 system 原样在后（历史行为）。
- `tail`：宿主 system 原样在前、预设正文追加在后。
- `both`：头部保留完整正文，尾部只追加短锚 `PRESET_TAIL_ANCHOR`（对齐上游 1.9.13 的 `TAIL_ANCHOR_TEXT` 语义，改为 AIGX 中性的 `<aigx_anchor>`），不再重复整份正文。
- 正文已存在时仍按命中记录预设 id / 档位但不重复拼接；failover 重放幂等。
- 图片端点与 chat 共用 `apply_auto_preset_with_match`，两种链路同时获得该能力。

## 2. 管理面与前端

- `PurgeSettings` 新增三字段，带 serde 默认值；`normalize()` 夹取窗口并归一注入位置。
- 破甲控制台「功能开关」新增「思考链早停」；「容错重试」新增「思考链早停窗口（字符）」；「按模型自动套用」新增「预设注入位置」。
- 生效项摘要、未保存变更明细、分组计数、锚点表、导入布尔规范化同步更新。
- zh / en / zh-Hant 三语键补齐；`i18n:check`、`i18n:en` 通过。

## 3. 未移植项（有意保留差异）

- 上游的「拒答重试阶梯 / seed 预填 / 续写重试 / Off 起步」绑定 DSH 的会话与 LLM waterfall 生命周期；AIGX 网关以候选计划 + 异源递进处理拒答，本轮不引入第二套重试状态机。
- 「去宿主指纹」清洗的是 DSH 装配出的系统提示、runtime contexts 与工具描述；AIGX 不装配 DSH 宿主提示，已有独立的出站指纹脱敏链路，故不重复实现。

## 4. 验证

- 前端：`tsc --noEmit` 通过；破甲相关 7 个测试文件 310 项通过（其中 `PurgeConsole.test.ts` 237 项、`purge-sections.test.ts` 25 项）。
- E2E：`purge-console-iter` / `purge-console-presets` / `purge-coverage` 共 162 项，首轮 160 通过、2 项因新增开关后旧断言「10 个开关」失败；已更新为 11 并复跑该用例 desktop + mobile 通过；最终构建后受影响 6 项再次通过。
- 构建：`node scripts/sync-static.ts` 成功，`static/` 已同步；连续两次构建哈希一致。
- Rust：按仓库约定本地不编译，仅执行 `cargo fmt --all -- --check`；Rust 单测与 clippy 待在 CI 验证。
