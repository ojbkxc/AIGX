# 添加账号：登录方式验收矩阵

适用范围：AIGX 账号页与受信任的已安装提供商插件，不包括 Magpie 脚本、采集器或任务插件。以 [A2A v3.7.4 冻结目录](PLUGIN-A2A-V374-CATALOG-BASELINE.md) 为基准，51 个官方条目中有 35 个 agent 和 5 个 web 候选。目录本身没有逐项登录方法声明；同一家供应商不同插件、地区与版本不能相互代替。

## 三种不同的证据

| 提供商/版本 | 可核对的证据 | 不应由此得出 |
|---|---|---|
| Loomy 0.1.3 | [固定版本 methods() 源码](https://github.com/ProvidersPlugin/Agent2Providers/blob/wasm-loomy-v0.1.3/wasm/loomy/src/sms_methods.rs) 按顺序声明短信、手动凭据、JSON 导入、本机桌面、密码五项。AIGX 的 `loomy_auth_methods_json` 只有三项，是合成投影样例。 | 不能把三项样例当成官方完整菜单；源码声明也不等于服务器能读取本机桌面凭据。 |
| CodeArts | [宿主契约](PLUGIN-COMPAT-RUNTIME.md) 记录凭据导入索引 0、浏览器登录索引 1。 | 不表示任意版本、账号或服务器都能完成这两种登录。 |
| Raccoon | [回调兼容记录](PLUGIN-COMPAT-RUNTIME.md) 区分支持 external 的新包和不支持的旧 beta。 | 不能把域名、图标或供应商名称当作本版本支持外部回调的证据。 |
| WorkBuddy 国内/国际 | [宿主能力记录](PLUGIN-GA-COMPATIBILITY-MATRIX.md) 各自声明交互能力和不同 helper。 | 不用一个地区的菜单代替另一个，不从 helper 推断选项、索引或字段。 |
| AtomCode | [固定原包测试夹具](../tests/fixtures/atomcode_login_cancel.rs) 有受控 login.start 单一路径。 | 取消流程不是所有方法验收；不会据此标记真实登录成功。 |
| 其余官方 agent / web | 对每个已安装且允许执行的来源、包版本和账号，使用该账号的 `GET /api/plugins/provider-accounts/:id/login-methods` 返回的安全投影。不存在声明证据时保留“未验证”。 | 不从包名补 OAuth、令牌、短信或密码按钮。浏览器合成测试不证明 40 个原包已跑通。 |

## 隔离验收

| 阶段 | 检查项 | 通过信号 |
|---|---|---|
| 发现 | 已创建账号的精确 ID；获取方式不发起登录 | 只发一次 GET，无请求体；未选择不触发 start / import |
| 选择 | 方式索引非连续；名称、顺序和翻译可改变 | 使用声明的数值索引，不使用数组下标；更换方式不带入上个方式的输入 |
| 类型与字段 | OAuth/API/desktop/SMS；短信配置缺失、未知方法类型 | 前端契约拒绝无效定义；敏感文本以密码输入显示；不填充猜测的凭据 |
| 挑战 | 服务端合成 form，含一个具名敏感字段 | 打开时不轮询、不提交；手动提交只带该字段到当前账号，不自动处理外部挑战 |
| 待按版本补验 | callback、SMS、选择字段、会话过期/撤销、缺少宿主能力、不同来源同名插件 | 分别记录精确包版本/散列、投影结果、用户操作、测试环境与结果；仅声明/仅展示/模拟通过/固定原包通过分开登记 |

前端入口：`frontend/src/pages/accounts/LoginContractAcceptance.test.tsx`。所有输入均为合成文本；禁止使用真实凭据、客户账号、生产服务或真实短信。后端可另查 `src/plugin_package/login_runtime.rs` 的解析/驱动测试；这些合成测试只覆盖契约，不证明官方账号登录成功。
