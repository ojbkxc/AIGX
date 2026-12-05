# static/ 构建产物入库策略评估

> 评估日期：2026-12-05
> 范围：仓库根 `static/`（Vite 前端构建产物，208 个文件 / 约 7.5 MB）是否应继续入库。
> 结论先行：**当前部署链对仓库内 `static/` 存在真实依赖，保留「入库 + 文档说明」是最小风险方案。**
> 下文所有行号均以评估当日仓库状态为准；引用前请 `git fetch` 后重跑确认。

---

## 1. 现状事实（带证据）

### 1.1 static/ 的规模与可复现性

| 项目 | 事实 | 证据 |
|---|---|---|
| 入库文件数 | 208 | `git ls-files static \| wc -l` |
| 磁盘体积 | 7.5 MB | `du -sh static` |
| 内容构成 | `index.html` + `assets/*`（带哈希 chunk）+ `version.json` + `logo.png` + `providers/*.png` | `ls -la static` |
| 版本标记 | `{"version":"1.0.149"}` | `static/version.json` |
| 构建输出目录 | `../static`，`emptyOutDir: true` | `frontend/vite.config.ts:76-78` |
| 版本写入 | build 结束时写 `static/version.json`，内容确定性（无时间戳） | `frontend/vite.config.ts:27-44` |
| 公共资源来源 | `static/logo.png`、`static/providers/*` 与 `frontend/public/` **逐字节相同**（49 个 provider 图标 + logo） | `diff -r static/providers frontend/public/providers` 无差异 |

**关键结论：`static/` 中不存在「只存在于 static、无法从源码重建」的手工维护文件。**
`logo.png` / `providers/*` 的真身在 `frontend/public/`（已入库），由 Vite `publicDir` 在 build 时复制到 `static/`；其余全部由 `frontend/src/` 编译生成。因此 `static/` 是 100% 可复现产物——**前提是能跑 Node 22 + `npm ci` + `npm run build`**。

### 1.2 仓库内对 static/ 的直接引用点

| 位置 | 作用 | 对「入库」的依赖 |
|---|---|---|
| `.github/workflows/ci.yml:168-171` | `npm run build` 生成 `static/` | 无关（构建产生） |
| `.github/workflows/ci.yml:172-175` | 校验 `static/index.html` 存在 | 无关（构建产生） |
| `.github/workflows/ci.yml:176-197` | **漂移闸门**：`git status --porcelain static` 必须为空，否则 exit 1 | **强依赖**：产物必须被 git 跟踪，否则新建文件恒为 `??` |
| `.github/workflows/ci.yml:198-209` | 上传 `aigx-static` artifact（供无本机构建环境者回填） | 依赖 static 是受版本控制的路径 |
| `.github/workflows/ci.yml:231-234` | E2E 前重建前端再跑 | 无关（重建后跑） |
| `.github/workflows/verify-version.py:35` | 六处版本一致性校验，读取 `static/version.json` | **强依赖**：checkout 里必须有该文件 |
| `.github/workflows/release.yml:41-48` | 发布闸门调用 `verify-version.py` | 间接强依赖（同上） |
| `.github/workflows/build.yml:282-288` | create-release 调用 `verify-version.py`（**在前端重建之前**） | 间接强依赖（同上） |
| `.github/workflows/build.yml:407-420` | create-release 内重建前端，注入 `AIGX_VERSION` | 无关（覆盖 static） |
| `.github/workflows/build.yml:422-427` | 把 `static` 打成 `AIGX-<ver>-server-linux-static.tar.gz` | 无关（用刚重建的 static） |
| `.github/workflows/build.yml:429-465` | 把 `aigx` + `static/*` 打包成 `.upd` | 无关（用刚重建的 static） |
| `.github/workflows/release.yml:95-104` | 发布附件清单，含 static tarball（第 101 行） | 无关（校验附件存在） |
| `.github/workflows/release.yml:133-142` | 校验 `.upd` sha256 | 无关 |
| `.github/workflows/docker.yml:47-57` | buildx 用 `Dockerfile` 构建镜像 | 无关（见下） |
| `Dockerfile:4-10` | 镜像内独立 `npm ci && npm run build` | 无关（不读仓库 static） |
| `Dockerfile:22` | 注释：**前端产物在编译期不嵌入，运行时读取 `./static`** | 说明二进制的运行时契约 |
| `Dockerfile:42-43` | `COPY --from=frontend /app/static /opt/aigx/static` | 无关（镜像内产物） |
| `src/web/mod.rs:34-41` | `serve_static_files()` 挂载静态目录 | 运行时读盘，不编译期嵌入 |
| `src/web/mod.rs:102-122` | `find_static_dir()` 候选链，**`./static` 排第一** | 源码部署时命中仓库 static |
| `src/update/mod.rs:107-117` | `static_version()` 读 `static/version.json` | 运行时读已部署目录 |
| `src/update/mod.rs:271-298` | 启动时把 `<static>.new` 切换为正式目录 | 运行时替换已部署 static |
| `src/update/mod.rs:967-1005` | 安装时把新 static 暂存到 `<static>.new` | 同上 |
| `src/update/mod.rs:1385-1397` | `static_dir_path()`：**exe 同级 `static/` 为权威** | 运行时定位 |
| `src/update/mod.rs:1546-1559` | `.upd` 只允许 `aigx` 与 `static/` 条目 | 打包格式契约 |
| `frontend/package.json:18-19` | `sync:static` / `sync:static:check` 脚本 | 配合漂移闸门 |
| `frontend/scripts/sync-static.mjs:58-69,104-112` | build + 报告变更 + 给出 `git add static` 命令 | 配合入库流程 |
| `AGENTS.md:23,36,61` | 明确「构建产物落在 static/ 并提交入库」「禁止直接改 static/」 | 既有政策 |
| `CLAUDE.md:58` | 「前端构建产物（由 frontend build 生成，提交入库）」 | 既有政策 |

> ⚠️ **文档事实偏差**：`AGENTS.md:10` 写「单二进制交付(前端构建产物**内嵌** `static/`)」，但 `Dockerfile:22` 与 `src/web/mod.rs` 的实现都表明产物**不内嵌**，运行时按路径读盘。这是文档措辞问题，不是代码缺陷；建议后续单独修正（本评估不改）。

---

## 2. 四条部署/发布路径对 static/ 的依赖强度

```
                         ┌───────────────────────────────────────────┐
                         │            frontend/ 源码 + public/        │
                         └───────────────┬───────────────────────────┘
                                         │ npm run build (Node 22)
                                         ▼
                                 ┌───────────────┐
                                 │  static/ 产物 │◄──── 仓库内入库副本（本评估对象）
                                 └───────┬───────┘
        ┌────────────────┬───────────────┼────────────────┬─────────────────┐
        ▼                ▼               ▼                ▼                 ▼
   ① Docker 镜像   ② release 打包    ③ .upd 打包      ④ 源码部署        CI 闸门
   (镜像内重建)    (create-release   (create-release  (直接读 ./static) (漂移/版本)
                    内重建)           内重建)
```

### ① Docker 镜像路径 —— **零依赖**

- `docker.yml:47-57` → `Dockerfile`。
- `Dockerfile:4-10`：独立 `node:22-alpine` 阶段 `COPY frontend/` → `npm ci` → `npm run build`，产物在镜像内 `/app/static`。
- `Dockerfile:42-43`：从构建阶段 `COPY` 到 `/opt/aigx/static`。
- 全程**不 COPY 仓库根 `static/`**（`COPY` 只覆盖 `frontend/`、`src/`、`assets/`、`frontend/src/App.css`）。
- 结论：删除入库 static，Docker 构建完全不受影响。

### ② Release 二进制 + static.tar.gz 手动升级 —— **仅版本闸门依赖 version.json**

- `build.yml:279-288`：checkout → `verify-version.py`（此时读的是**入库的** `static/version.json`）。
- `build.yml:407-420`：随后在 create-release 内重新 `npm ci && npm run build`（覆盖 static）。
- `build.yml:422-427`：打包 `AIGX-<ver>-server-linux-static.tar.gz`。
- 消费端（`build.yml:351-376`、`DEPLOYMENT.md:785`）：下载二进制 + static tarball，**一起替换**；不依赖 git。
- 结论：打包内容不依赖入库 static，但**发布闸门的 `verify-version.py:35` 在重建前读入库 `static/version.json`**，是唯一硬依赖点。

### ③ 程序内 .upd 自动更新 —— **零内容依赖（运行时替换已部署目录）**

- `build.yml:429-465`：用刚重建的 static 打包 `.upd`（`AIGXUP1` 格式，含 `aigx` + `static/*`）。
- `release.yml:133-142`：发布前校验 `.upd` sha256。
- 运行时（`src/update/mod.rs`）：
  - 下载 → sha256 校验 → 解包到 staging（`830-863`）；
  - `install_staged()` 把新 static 铺到 `<static>.new`（`967-1005`）；
  - **新进程启动时**才把 `.new` 切成正式目录（`271-298`、`1451-1477`），避免「新前端 + 旧后端」错配窗口（`73-76`）；
  - `static_version()` 读已部署 `static/version.json` 判 `versionMismatch`（`107-117`、`385-389`）。
- 结论：`.upd` 的生成与消费都不读仓库内 static，只读「运行时已部署的 static 目录」。删除入库 static 不影响该链路（仍受 ② 的版本闸门约束）。

### ④ 源码部署（git clone → cargo build → run）—— **强依赖**

- 无 `build.rs`，全仓无 `include_bytes!`/`include_str!` 引入 static（grep 确认；`src` 内仅 `purge` 预设与 `App.css` 用 `include_str!`）。
- 运行时 `find_static_dir()` 候选链第一条就是 `./static`（`src/web/mod.rs:102-122`）；源码运行时 exe 在 `target/release/`，其同级无 static，于是回落到仓库根 `./static`。
- 若仓库内没有 static：
  - `ServeDir` 找不到 `index.html` → SPA 回退返回 404（`src/web/mod.rs:88-92`）；
  - `frontend/dist` 候选**永远落空**，因为 `vite.config.ts:76-78` 把 `outDir` 设为 `../static`，不生成 `frontend/dist`；
  - 操作者必须先 `cd frontend && npm ci && npm run build` 才能起 UI。
- 结论：**这是唯一「开箱即用依赖入库 static」的部署路径**，也是删除入库的最大风险来源。

### ⑤ CI/发布闸门（非部署，但会直接变红）

- `ci.yml:176-197`：若 static 不入库，构建出的文件在 `git status --porcelain static` 里恒为 `??` → 闸门**每次都红**，必须删除或改写。
- `verify-version.py:35`：`open("static/version.json")` 在 checkout 里找不到即抛异常 → `release.yml:41-48` 与 `build.yml:282-288` 全红。
- `ci.yml:198-209` 的 artifact 回填流程，语义上假定 static 是受版本控制的路径。

---

## 3. 「保留入库」 vs 「改为纯 CI 产物」利弊对比

| 维度 | 保留入库（现状） | 改为纯 CI 产物（不入库） |
|---|---|---|
| Docker 镜像 | 无影响 | 无影响 |
| Release 打包 | 无影响 | 无影响（但需改版本闸门） |
| `.upd` 自动更新 | 无影响 | 无影响（但需改版本闸门） |
| **源码部署** | 开箱即用（clone→build→run） | **必须额外构建前端**，否则 UI 404 |
| CI 漂移闸门 | 已兜底「改源码忘重建」 | 需**删除**，否则恒红 |
| 版本闸门 `verify-version.py` | 直接可用 | 需**改造**（先构建或放宽 static/version.json） |
| 贡献者门槛 | 需 Node 22 + 同提交重建 static | 更低（只提交源码） |
| 无本机 Node 时的回填 | 靠 CI `aigx-static` artifact 回填 | 不再需要 |
| 仓库体积/噪音 | 每轮前端改动全量 diff（~150+ chunk 增删） | 干净 |
| 产物可审计/bisect | 产物与源码同 commit，可精确 bisect | 产物不可回溯 |
| 失败模式 | 源码改了忘重建 → CI 红（已被闸门捕获） | 源码/产物版本错配不再有 CI 概念，靠发布流程保证 |

---

## 4. 结论与理由

**结论：保留 `static/` 入库，并补充文档说明（即本文件 + 指向 AGENTS/CLAUDE 既有条款）。不建议在当前阶段改为纯 CI 产物。**

理由（逐条有证据）：

1. **源码部署是硬依赖，且无编译期内嵌兜底。**
   无 `build.rs`、无 `include_bytes!`（全仓 grep 确认）；`find_static_dir()` 首选 `./static`（`src/web/mod.rs:102-122`），而 `frontend/dist` 因 `outDir=../static` 永不生成（`frontend/vite.config.ts:76-78`）。删除入库 static 会让「clone→`cargo build`→run」直接白屏/404，必须引入额外构建步骤并改文档，属于**功能级破坏**。

2. **发布/版本闸门在重建前就读取入库 `static/version.json`。**
   `verify-version.py:35` 被 `release.yml:41-48` 与 `build.yml:282-288` 调用，且 `build.yml` 的前端重建在 `407-420`（晚于校验）。删除入库文件会让发布闸门直接抛异常，必须重排步骤或改校验逻辑。

3. **漂移闸门本身依赖 tracked static。**
   `ci.yml:176-197` 用 `git status --porcelain static` 判漂移；untracked 产物恒为 `??`，闸门会每次失败，必须删除/重写。这条闸门虽可删，但它当前承担的「改源码忘重建」防护也会一并消失，需要替代机制。

4. **三条部署链（Docker / release 打包 / .upd）本就不依赖入库 static。**
   它们都在构建期重建（`Dockerfile:4-10`、`build.yml:407-427`、`build.yml:429-465`）。因此「入库」并不拖累这些链路；其价值集中在源码部署、版本闸门与产物可审计性上——而这三点恰好是当前删除会受伤的地方。

5. **产物可复现性成立，但复现成本不是零。**
   `static/` 可由 `frontend/` 100% 重建（`frontend/public/` 49 个公共资源 + Vite 构建），但需要 Node 22 + `npm ci`；本机无 Node/无编译环境时只能靠 CI artifact 回填（`ci.yml:198-209`），而该回填流程默认 static 是入库路径。

综上：当前**没有「零成本安全移除」的证据**。最小风险方案是保留入库，并把「为什么入库、四条链如何依赖、如何重建」写成文档固化下来，避免后续贡献者误删或误判。

---

## 5. 若未来要改造为纯 CI 产物的分步清单（**可选 / 未实施**）

> 以下仅为将来评估过的改造路径，**当前未实施，也不建议在本轮执行**。每一步都需单独 PR + 独立审查。

1. **改版本闸门**：`verify-version.py` 不再要求 checkout 内存在 `static/version.json`；改为「构建后再校验」或在 CI 中先 `npm run build` 再跑。
2. **重排 build.yml**：把 `407-420` 的前端重建移到 `282-288` 的 `verify-version` 之前；或让 create-release 直接校验构建产物里的 `version.json`。
3. **移除/重写漂移闸门**：删除 `ci.yml:176-197`；如需保留「产物与源码一致」的语义，改为在构建后上传 artifact 并做校验，而非依赖 git 状态。
4. **补源码部署构建步骤**：在 README / DEPLOYMENT.md / AGENTS.md 明确「源码部署前必须 `cd frontend && npm ci && npm run build`」；或提供 `make build-frontend` 一键目标。
5. **更新 `.gitignore`**：加入 `static/`（但**不要**忽略 `frontend/public/`）。
6. **清理历史产物**：`git rm -r --cached static` 后用一次单独提交移除；注意这会让历史 bisect 丢失产物，需评估。
7. **修正文档口径**：`AGENTS.md:10` 的「内嵌 static」应改为「运行时读取 static 目录」。
8. **回归验证**：Docker 构建、release 打包、`.upd` 安装、源码部署四条链全部重跑；确认 `versionMismatch` 与手动升级仍正常。

**风险评级**：步骤 1-3 为 CI 改动（中风险，易误伤发布闸门）；步骤 4-6 为部署契约变更（高风险，影响所有源码部署用户）；步骤 7 为文档修正（零风险）。

---

## 6. 附：可选的极小补充建议（**未实施**）

- `.gitignore`：无需新增忽略项（`static/` 应继续被跟踪；`frontend/public/` 必须保持跟踪）。若将来改造，再按第 5 节步骤 5 处理。
- CI 注释：`ci.yml:231` 注释「E2E 断言的是入库的构建产物」与实际「先 `npm run build` 再跑」略有出入，可微调为「E2E 跑在本次重建的 static 上」，避免误导。**建议但不实施**，以免与本次文档改动混在同一提交。
- `AGENTS.md:10` 的「内嵌 static」措辞建议修正（见第 4 节理由 1）。

---

## 7. 证据索引（文件:行号）

- `.github/workflows/ci.yml:168-209`（构建 / 漂移闸门 / artifact）
- `.github/workflows/ci.yml:231-234`（E2E 重建）
- `.github/workflows/build.yml:279-288`（checkout + 版本校验）
- `.github/workflows/build.yml:407-427`（重建 + static tarball）
- `.github/workflows/build.yml:429-474`（.upd 打包 + sha256）
- `.github/workflows/release.yml:41-48,95-104,133-142`（版本闸门 / 附件 / .upd 校验）
- `.github/workflows/docker.yml:47-57`
- `.github/workflows/verify-version.py:35`
- `Dockerfile:4-10,22,42-43`
- `src/web/mod.rs:34-41,102-122`
- `src/update/mod.rs:73-76,107-117,271-298,385-389,967-1005,1385-1397,1451-1477,1546-1559`
- `frontend/vite.config.ts:16-44,76-78`
- `frontend/package.json:18-19`
- `frontend/scripts/sync-static.mjs:58-69,104-112`
- `AGENTS.md:10,23,36,61`；`CLAUDE.md:58`
- `DEPLOYMENT.md:59-73,195-208,763-798`
