# AIGX 对 A2A v3.7.3 插件系统：目录覆盖与验收门槛

**结论：完整兼容尚未验收。** 截至此快照，证据中没有任何目录条目通过了同版本原包的整条业务验收。这个数字是已验收数，不代表所有包都不能运行，也不能把目录行数当作兼容率。

- 上游代码基准：[Agent2API v3.7.3](https://github.com/aimod-cc/Agent2API/releases/tag/v3.7.3)，提交 `f1f77a082ddfc76733e9c6980f1136a9388bad84`。
- AIGX 核对基准：[main `1ec6f6d`](https://github.com/ojbkxc/AIGX/commit/1ec6f6d01739d4ca3bf88259d7be39f7b3a434a8)。只描述源码、测试和合并状态，未查询或改动生产。
- 目录快照取样：**2026-12-19 06:31 UTC（14:31 UTC+08）**。CDN 数据独立更新，不是 v3.7.3 tag 内固定内容；下表是每个源自己的更新时间和原始字节摘要。
- [完整机器可读清单](fixtures/a2a-v3.7.3-catalog-inventory.json)保留每一行及其原始行号、包名和声明。不是发版白名单，不会被网关加载或执行。

## 1. 固定快照覆盖面

| 目录（原始路径） | 源更新时间 UTC | 原始 SHA-256 | 目录行 | 目录声明 |
|---|---|---|---:|---|
| [plugins/catalog.json](https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json) | 2026-12-19T06:20:59.806Z | `15d934e95d8d0c4ab9a90a516c58d0155512da9032527d09114ee111b37201bb` | 51 | agent 35、local_collector 8、scheduled_task 3、web 5 |
| [plugins/community-plugins.json](https://cdn.agent2api.dev/agent2api/feeds/plugins/community-plugins.json) | 2026-12-19T06:20:32.691Z | `fc71b25cc8edfc17a27a7958a0b7c92cd74e6ff06a593277ab55aecffd6780c2` | 16 | agent 16 |
| [plugins/community-wasm.json](https://cdn.agent2api.dev/agent2api/feeds/plugins/community-wasm.json) | 2026-12-19T06:20:32.691Z | `7187ba497b8da5798927fe5a1e44d9c5f4baf7e4900acc155adcade6a66d0038` | 16 | agent 16 |
| [community/catalog.json](https://cdn.agent2api.dev/agent2api/feeds/community/catalog.json) | 2026-12-19T06:21:11.301Z | `a6e2f6d7a61671dd344e9ffc96de2442879386e8b0977dfd54bd5123d9196e18` | 632 | provider 632 |

- 社区原生 WASM 的 v1、v2 两个源在本次投影有同样的 16 个 ID + 版本，**只计 16 个候选**，原始摘要分别保留。
- 喜鹊/脚本的 **632 行是 632 个不同的 `(source, selector)`**，不是 632 个 npm 包或已验证提供商。包含 582 个不同包名，41 个包名出现多行。一行可声明多个 provider（16 行如此），54 行未声明 provider ID；不能补猜 ID 或按包名合并。对于脚本行，JSON 中 `key` 原样保存 A2A 的 `source`，`selector` 原样保存其分支、版本等选择值。它们不是运行时身份或不可变包摘要。
- **631 行**被 A2A 目录标为 provider、providerVerified 且 installable；余下 1 行（`github:Geek0x0/magpie-devin-plugin` 的 `main`）目录标为不可安装。此数字是**目录候选数**，不是实跑可用数。实际支持必须用同一宿主的初始化与包报告核对，无法从目录判定；本报告验证完整的为 **0**。
- 喜鹊官方/第三方发布者字段不是 A2A 官方原生包或 AIGX 签名信任。脚本的 registry/distribution 是解析与分发的辅助索引，不作为额外包行累计。用户自定义源、目录外的 npm/GitHub 包、历史版本不冒充当前目录条目；若上游确实允许且用户批准接入，则仍需按同样门槛逐包验收。
- `listed_enabled`、`listed_installable`、`listed_provider_verified` 是上游目录声明。缺失字段是未知，不能当作 `false` 或通过。原生官方 feed 未显式提供版本时保留 release tag，不把标签补写成验证过的内部版本。

## 2. 逐包证据分层

| 层级 | 可用于证明 | 明确不能证明 |
|---|---|---|
| 目录声明（全部库存行） | 指定源曾列出此条目、release tag、选择器及宣称能力 | 来源授权、包真实可得、实际运行时 provider 身份 |
| 原包静态字节 | 锁定版本的包与内部模块读取得到同一大小和摘要 | 发布者签名、执行、安装、启用 |
| 发布者签名与安装审批 | 受信发布者签名形式互操作，原包与权限经管理员批准 | 运行器隔离有效，真实账号和业务可用 |
| 安装/启用/退出 | 同一原包经过隔离运行，安装、配置、启停、升级和回滚具可复验结果 | 真实供应商操作或客户请求成功 |
| 真实操作 | 经授权的测试账号/原包完成该能力，不借用其他账号或 mock | 客户可见模型、路由、流式返回、记账 |
| 客户闭环（仅供应商类） | 模型审核发布、路由授权、网页与 API、流式/取消/计费一致 | 生产已部署；上线证据须另行验证 |

库存行的默认也是唯一通用结论：**目录已观察，后续层未验证**。以下额外证据仅作用于它列出的精确版本：

- **AI Status Watch 1.0.0**：[#109](https://github.com/ojbkxc/AIGX/pull/109) 固定官方 QuickJS ZIP（10,625 B，`06eb45d9…`）和其中 JS（31,048 B，`a40a225d…`）。裸 JS 元数据预览和 OCI 合成任务是分开的证据；没证明官方原包任务已注册、实际调度、外部通知或权限交互。
- **Claude Code 0.1.0**：同一 #109 固定官方采集器 ZIP（80,614 B，`ae598524…`）和内部 WASM（194,293 B，`ce7c4672…`）。[#105](https://github.com/ojbkxc/AIGX/pull/105) 真实临时 SQLite 文件证明 WAL 增量识别，不等于官方采集器已读取获授权的测试日志。
- **AtomCode、DeepSeek Web、CodeArts**：旧 [GA 样本矩阵](PLUGIN-GA-COMPATIBILITY-MATRIX.md)的若干证据属于 beta 原包。当前目录分别是 AtomCode 0.1.2、DeepSeek Web 0.1.2、CodeArts 0.1.3。旧 AtomCode 临时测试信任不等于发布者原签名；旧 CodeArts beta 的退役登录能力不能用于判断正式 0.1.3。
- **WorkBuddy 国内 0.1.8、国际 0.1.7、小浣熊 0.1.9、Loomy 0.1.3、CodeArts 0.1.3**：每个版本独立计入门槛。合并的通用账号、签到或路由改动没有提供这些原包的真实闭环凭据。
- **喜鹊 LiteLLM 0.1.5**：历史目录外原包样本，只有固定字节与隔离单次 hook 等证据，不计入本快照的 632 行。不能推广给其它喜鹊包；非 provider 扩展须以固定上游源码据实判为适用或不适用。

## 3. 当前 AIGX 进度（按核对提交，不代表线上）

| 已合入主分支的基础 | 还不能当作完成的部分 |
|---|---|
| [#103](https://github.com/ojbkxc/AIGX/pull/103)、[#104](https://github.com/ojbkxc/AIGX/pull/104)：独立上游签到页、账号模型管理、按统一别名查看插件路由及交互回归 | 两端账号操作逐包联调；管理员上游签到与客户额度签到继续隔离 |
| [#107](https://github.com/ojbkxc/AIGX/pull/107)：模型同步绑定同一原包与账号，错绑拒绝 | 不代表真实上游刷新；[#110](https://github.com/ojbkxc/AIGX/pull/110) 的目录检查/远端更新拆分是独立未合并项 |
| [#108](https://github.com/ojbkxc/AIGX/pull/108)：本地账号注册表自动化范围内的限并发、按账号与当地日期约束的批量签到预览/执行 | [#111](https://github.com/ojbkxc/AIGX/pull/111) 跨账号分页记录、[#116](https://github.com/ojbkxc/AIGX/pull/116) 当地时间窗口仍单独验收；也还需逐包验证支持的签到、奖励与补签语义 |
| [#106](https://github.com/ojbkxc/AIGX/pull/106)：路由配置影响预演、最后一条合格插件线路、过期依据拒绝 | [#114](https://github.com/ojbkxc/AIGX/pull/114) 有限历史和显式回滚当时未合并；预演无真实请求、未上线 |
| [#105](https://github.com/ojbkxc/AIGX/pull/105)、[#109](https://github.com/ojbkxc/AIGX/pull/109)：采集宿主修复及两个精确原包静态证据 | 采集器与任务的原包隔离运行、配置、排程/离线结果未验收 |
| 喜鹊在现有生产候选运行器装配被阻止 | [#112](https://github.com/ojbkxc/AIGX/pull/112) 登记拒绝保护、[#113](https://github.com/ojbkxc/AIGX/pull/113) Bun 合成传输、[#115](https://github.com/ojbkxc/AIGX/pull/115) 合成身份核对都是独立未合并项，不是可用生产宿主 |

## 4. 按家族完成才可发兼容版

| 家族 | 必须用精确原包通过的能力 |
|---|---|
| Agent / Web 提供商 WASM（官方、社区、自定义） | 固定来源、版本、包和模块及签名/授权；账号登录、取消/续期和权限；同名模型按账号隔开，统一别名需显式审核；有能力才签到/领福利；模型曝光、路由主备/排除、失效回滚；客户 API 和页面流式、取消、计费；原包升级和降级。 |
| QuickJS 定时任务（裸 JS、ZIP） | 按原格式入库、审核确切版本和功能权限，核查表单与结果、动作、时区/当地日期、互斥去重、失败超时、禁用不再触发和回滚；只有显式授权的通知或外部能力才实测。 |
| 本机用量采集 WASM | 零网络、无账号授权、获准的本机只读根；以测试日志过 `info` / 增量 `scan`，适用才过 `preview` / 推理回填；不上传测试日志全文、不写入日志数据源；升级前后无重复采集。 |
| 喜鹊 / A2A 实际支持的脚本 provider | 执行器和依赖钉扎、隔离无凭据及未获准宿主资源；安装/启用/配置/停用；同一代 worker 的 init 和 `script.packages` 对齐，逐包身份与别名双射、无零 provider/跨包碰撞；再按实际能力跑真实账号和客户闭环。目录静态声明、无网络合成传输都不是正式宿主。 |

普遍门槛：**权限变更重新审批、失效时保留可用旧版本、不让数据面做多余的远程检查**。没有经过实际权限和真实结果核验的条目不能显示为「可用」；适用能力才测试，不适用需固定上游证据。性能另设同条件测试，不抵销任何兼容缺口。

## 5. 复核

```sh
# 仅校验仓库内的事实投影和覆盖性，不联网
python3 tools/a2a_catalog_inventory.py verify

# 有本次采集时的原始响应文件，按其相对 URL 路径存放，即可核对原始 SHA 和每行
python3 tools/a2a_catalog_inventory.py verify --inputs /path/to/archived-feeds

# 观察新快照；不要覆盖旧证据再声称是这次快照
python3 tools/a2a_catalog_inventory.py capture > /tmp/a2a-current-inventory.json
```

投影与原始摘要都在仓库，原始响应（含发布说明等）不随仓库分发。CDN 的后续响应不保证等于这次字节；不相等应生成新快照，而不是改写今天的数据。脚本只在显式 `capture` 且未给 `--inputs` 时读取四个固定索引，不访问或执行索引指向的包。
