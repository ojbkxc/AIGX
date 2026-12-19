# 5 个 Agent2Providers 原包安装/装配/生命周期 E2E

状态：真实后端 E2E 脚本覆盖（`tests/e2e/plugin-lifecycle.mjs` 第 6b 节；需 `workflow_dispatch` 下载固定 ZIP 后运行，2026-12-19 复核时尚未记录对应 CI 运行），
上游发布包固定为 `ProvidersPlugin/Agent2Providers` `v3.5.0-beta.2`。
本文件说明固定证据、运行方式、覆盖范围与已知阻塞，不代表所有原包已经
在上游 v3.7.2 严格校验下“兼容通过”。

## 固定原包（5 个）

所有包版本均为 `0.1.0-beta.1`，ZIP 资产来自
`https://github.com/ProvidersPlugin/Agent2Providers/releases/download/v3.5.0-beta.2/`。
机器可读清单在 [`tests/e2e/original-plugins.json`](../tests/e2e/original-plugins.json)
（E2E 夹具与 `.github/workflows/e2e-browser.yml` 下载步骤共用同一份文件）。

| key | plugin id | provider | ZIP 大小 | ZIP SHA-256 | wasm 大小 | wasm SHA-256 | requires | origins | helpers |
| --- | --- | --- | ---: | --- | ---: | --- | ---: | ---: | ---: |
| workbuddy | `agent2api-wasm-workbuddy` | `workbuddy` | 1211649 | `d216c1fef7484128054455f33863a38f083ccbd85eddd2367faed564e0aa69ae` | 1182724 | `bb496ab557e8203fef0b90e857afd15e65fd8a2d5bd92b3573eddc9dac881cf4` | 21 | 6 | 1 |
| workbuddy-intl | `agent2api-wasm-workbuddy-intl` | `workbuddy-intl` | 971310 | `f195275223fa21e50db57c14102b8c292f72b147cc9d8b0e129116d6640abed9` | 907987 | `a012b2150d0dbb9ef7160fb241abf4388940313e16ac0b7cbeaffe7452f6d392` | 20 | 1 | 1 |
| raccoon | `agent2api-wasm-raccoon` | `raccoon` | 758385 | `ceb90c726310deb5ecd4e7861ccb27311bea2c67a06f7460186d3f956880b9ff` | 699434 | `dac40c3d3f1fd02ca39275823015ebfa3ac729f065c1d3af19be191b6cf2d70d` | 23 | 1 | 2 |
| loomy | `agent2api-wasm-loomy` | `loomy` | 588245 | `0727877ee10fafc62840281fe518de75814bd7cc149e29cba3e30646f3bc6710` | 514897 | `800da96e801ad8b498380310ed03dd5d4b39feddf9cdcab2579a7648d513c391` | 20 | 2 | 1 |
| codearts | `agent2api-wasm-codearts` | `codearts` | 706865 | `ba0df16bd0a579ef0ea6d71408dd07d4cccb39e2d65357d784d045cd0194f5c1` | 606258 | `fbc3af1c45cabebe910e405ba301262b73aac5bbc7fa0c65775d843190b08760` | 18 | 2 | 0 |

全部 `wasm.json` 声明 `abi: 1`、`verified: false`、`memory_mib: 64`、`concurrency: 8`。

## 运行方式

CI 手动触发（`.github/workflows/e2e-browser.yml` 的 `workflow_dispatch`）：

- `plugin_original_e2e = true`：按 `original-plugins.json` 下载 5 个 ZIP，
  `sha256sum --check --strict` 并校验字节数，写入环境变量
  `AIGX_E2E_ORIGINAL_WORKBUDDY_ZIP`、`AIGX_E2E_ORIGINAL_WORKBUDDY_INTL_ZIP`、
  `AIGX_E2E_ORIGINAL_RACCOON_ZIP`、`AIGX_E2E_ORIGINAL_LOOMY_ZIP`、
  `AIGX_E2E_ORIGINAL_CODEARTS_ZIP`；运行结束总是清理临时文件。
- 本地已有 ZIP 时，可只设置对应环境变量后运行
  `node tests/e2e/run-browser-e2e.mjs`（需先构建 debug `aigx` 二进制与前端产物）。
  未设置任何变量时 6b 节输出 `SKIP`，不影响其余用例。

## 覆盖内容

`plugin-lifecycle.mjs` 在进程内起 loopback 插件源（debug 构建且
`AIGX_E2E_LOOPBACK_PLUGIN_SOURCE=1`，由 `run-browser-e2e.mjs` 设置），
把 5 个原包加入目录并逐个执行真实后端流程：

1. **源**：保存独立自定义源 `e2e-compat-originals-source`，刷新得到快照。
2. **verify**：摘要/大小匹配、`module_digest_state = matched_catalog`、
   `signature_state = verified`、`verification_state = verified`；
   权限中的 `requires`/`origins`/`helpers` 数量、`memory_mib`、`concurrency`
   与固定清单一致，且声明了该包的关键能力；确认从 loopback 源实际下载 ZIP。
3. **approve**：`install_approved = true`、`enabled = false`、
   `runner_attached = false`、`runtime_authorized = false`。
4. **enable / disable / re-enable / uninstall**：断言真实
   `runner_attached` / `runtime_authorized` 状态（启用 `true/true`、停用
   `true/false`、重启用 `true/true`、卸载 `false/false`），卸载后版本表清空；
   响应中不得出现任何 secret 标记。
5. **卸载 fail-closed**：用该包 ZIP 上传来源锁、创建 `plugin` 渠道与供应账号；
   卸载后发起 login 必须 409，`blockers = ['plugin_login_failed']`、
   `plugin_error_code = 'not_ready'`，在获取 runner 租约前失败，不调用原包、
   不访问任何真实上游。

### 升级/回滚

5 个原包在 `v3.5.0-beta.2` 仅发布 `0.1.0-beta.1` 单版本，无法做真实多版本
升级/回滚；脚本显式记录 `SKIP`。多版本升级/回滚由同脚本第 5 节的合成包
`1.0.0 → 1.0.1 → 回滚 1.0.0` 覆盖。

## 签名说明

原包 `pack.json` 内嵌 ed25519 `signature`（`keyId: official-2026`，base64
`value`），但官方公钥未随包发布，AIGX 无法离线验证该内嵌签名。
`package_signature_present` 会识别到包自带签名，因此 verify 需要一个可验证的
目录 detached 签名：E2E 夹具为每个原包 ZIP 的 SHA-256 摘要用一次性临时
ed25519 密钥签名，并把对应公钥放进该自定义源的 `trusted_keys`（与已有
AtomCode 原包用例相同）。这只证明真实原包字节与目录签名链路可用，不代表
上游官方签名身份已通过认证。

## 运行策略依赖与阻塞

`src/plugin_runtime/policy.rs` 已在 #25（分支提交 `22c48692d`，合入 `9c535719f`）中包含：

- `credentials.legacy-import.v1`（仅允许 raccoon / autoclaw / autoclaw-intl / catpaw / workbuddy / workbuddy-intl）
- `credential.codearts-refresh.v1`、`http.codearts-session.v1`、`login.codearts.v1`（仅允许 codearts）

因此 5 个原包在本地 main `5702d6993` 上可以完成 verify/approve/enable 装配，e2e 对全部 5 个包断言 enable 后 `runner_attached=true`、`runtime_authorized=true`。Loomy 声明的能力均受支持。CodeArts 的宿主 DPoP 刷新交换仍未启用，`credential.codearts.refresh` 固定 fail-closed 为 `codearts_refresh_unavailable`（不伪装成功）；Raccoon 的 `mode=external` 仍需 `callbackOrigin` 回环回调端口（尚未提供）。

上游 A2A v3.7.2 严格校验仍将 WorkBuddy 国内/国际、Raccoon 的 `credentials.legacy-import.v1` 与 CodeArts 的 `credential.codearts-refresh.v1` 标记为 retired 拒绝；AIGX 仅在显式兼容策略下接受它们，不应宣称为上游严格兼容。

CI 证据仍待补齐：本段仅在 `workflow_dispatch` 且 `plugin_original_e2e=true` 时下载固定 ZIP 并运行；2026-12-19 复核未记录对应 CI 运行（运行链接加入前，兼容矩阵 lifecycle 仍保持 `untested`，不写成通过）。

## 测试补充

- `src/plugin_package/runner_install.rs`：
  - `original_package_shape_with_embedded_signature_assembles_runner`：构造
    带内嵌签名、icons/homepage、assets/licenses 额外条目、helpers、
    `verified: false`、`memory_mib: 64`、`concurrency: 8` 的
    Agent2Providers 形状包，走 detached 目录签名 verify/approve/enable，
    断言 runner 就绪并绑定归档摘要。
  - `unsupported_capability_manifest_remains_fail_closed`：未知能力包
    metadata 可 verify/approve/enable，但 runner 装配保持 fail-closed 且
    不伪造 attached/authorized。
- `frontend/src/api/pluginCenter.test.ts`：生命周期响应接受真实
  `runner_attached: true` / `runtime_authorized: true`，拒绝非布尔值。
