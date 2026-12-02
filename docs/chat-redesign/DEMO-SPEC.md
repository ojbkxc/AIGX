# DeepSeek 官方 Chat Demo 设计规格书（逆向产物）

> 分析对象：https://cdn.deepseek.com/chat-demo（标题「API 使用 demo」，`application-version 0.1.4`，`lang="zh-CN"`，`theme-color #ffffff`）。
> 产物：`D:\tmp\deepseek-chat-demo.html`（436B）/ `D:\tmp\ds-demo.css`（89.9KB）/ `D:\tmp\ds-demo.js`（479KB minified）。
> HTML 引用 `/chat-demo/static/js/main.bc4374d4.js` 与 `/chat-demo/static/css/main.f66e55d9.css`；无 SSR，`#root` 单挂载点。
> 本文档为纯静态逆向（CSS 变量/选择器 + JS 字符串/控制流提取），未运行 demo；无法核实的点标「未确定」。

---

## 1. 视觉设计系统（Design Tokens）

### 1.1 Token 架构（三层）

1. **`--dsw-static-*`**：原始色板（语义无关，全局唯一）。命名 `--dsw-static-{hue}-{shade}`，中性色专门用 `neutral-bluish`（带冷调灰）。
2. **`--dsw-alias-*`**：语义别名（bg / label / border / interactive / button / markdown …），**浅色定义在 `body`、暗色定义在 `body[data-ds-dark-theme]`**（同文件两套同名规则）。
3. **`--dsw-specific-*`**：组件专用别名（sidebar / bubble / input / selector / menu / login-input）。

暗色模式机制：`body.dark` + `body[data-ds-dark-theme]` 双标记；`color-scheme:dark`；切换时给 body 加 `change-theme` 类并 `transition:none!important` 抑制全站过渡闪烁，随后移除。跟随系统用 `matchMedia('(prefers-color-scheme: dark)')`。另有 `[data-ds-dark-theme]` 局部覆盖（tooltip/mask/toast/overlay 等）。

### 1.2 色板（全部实测色值）

**品牌蓝**
| token | 浅色 | 暗色 |
|---|---|---|
| `--dsw-static-blue-50`  | `#edf3fe` | 同 |
| `--dsw-static-blue-100` | `#e4edfd` | 同 |
| `--dsw-static-blue-200` | `#d3e2ff` | 同 |
| `--dsw-static-blue-300` | `#b7c8fe` | 同 |
| `--dsw-static-blue-400` | `#679efe` | 同 |
| `--dsw-static-blue-450` | `#5686fe` | 同 |
| `--dsw-static-blue-500` | `#3964fe` | 同 |
| `--dsw-static-blue-600` | `#4868b2` | 同 |
| `--dsw-static-blue-800` | `#34415b` | 同 |
| `--dsw-static-blue-900` | `#283142` | 同 |

**中性（neutral-bluish，00 最浅 → 1000 最深）**
`00:#fff`、`50:#f9fafb`、`60:#f5f6f7`（暗色下同 50 的 `#f9fafb`）、`75:#f1f3f5`、`100:#ebeef2`、`150:#e9ecf2`、`200:#e1e5ee`、`300:#cfd3d6`、`400:#adb2b8`、`600:#81858c`、`700:#61666b`、`750:#43454a`、`800:#353638`、`850:#2c2c2e`、`900:#1b1b1c`、`950:#151517`、`1000:#0f1115`。
另一组纯灰（少量使用）：`neutral-100:#f5f5f5`、`300:#d4d4d4`、`550:#65676b`、`850:#212123`。

**功能色**：red-400 `#f25a5a`、red-600 `#ec1313`；green-500 `#22c55e`、green-400 `#4ed17e`、green-100 `#e6faed`、green-900 `#233c2c`；amber-500 `#f59e0b` 等（绿/琥珀在 CSS 中定义但本聊天页未消费，属设计系统留存）。

### 1.3 语义别名对照表（浅 / 暗）

| 别名 | 浅色 | 暗色 |
|---|---|---|
| `--dsw-alias-bg-base`（页面底） | `#ffffff` (bluish-00) | `#151517` (950) |
| `--dsw-alias-bg-layer-2` | `#ffffff` | `#2c2c2e` (850) |
| `--dsw-alias-bg-layer-3` | `#ffffff` | `#353638` (800) |
| `--dsw-alias-bg-skeleton` | `rgba(0,0,0,.04)` | `rgba(255,255,255,.08)` |
| `--dsw-alias-border-l1` | `rgba(0,0,0,.04)` | `rgba(255,255,255,.06)` |
| `--dsw-alias-border-l2` | `rgba(0,0,0,.10)` | `rgba(255,255,255,.12)` |
| `--dsw-alias-border-l2-darkmode-thin` | `rgba(0,0,0,.10)` | `rgba(255,255,255,.06)` |
| `--dsw-alias-border-l3` | `rgba(0,0,0,.12)` | `rgba(255,255,255,.16)` |
| `--dsw-alias-border-inverted` | `transparent` | `rgba(255,255,255,.06)` |
| `--dsw-alias-brand-primary`（主操作底色） | `#3964fe` (blue-500) | `#5686fe` (blue-450) |
| `--dsw-alias-brand-primary-invert` | `#3964fe` | `#ffffff` |
| `--dsw-alias-brand-text`（链接/强调文字） | `#3964fe` | `#679efe` (blue-400) |
| `--dsw-alias-label-primary` | `#0f1115` (bluish-1000) | `#f9fafb` (bluish-50) |
| `--dsw-alias-label-secondary` | `#61666b` (700) | `#cfd3d6` (300) |
| `--dsw-alias-label-tertiary` | `#81858c` (600) | `#adb2b8` (400) |
| `--dsw-alias-label-caption`（占位/禁用文字） | `#adb2b8` (400) | `#81858c` (600) |
| `--dsw-alias-label-dimmed`（辅助线/点） | `#e1e5ee` (200) | `#43454a` (750) |
| `--dsw-alias-interactive-bg-hover` | `rgba(38,49,72,.06)` | `rgba(255,255,255,.08)` |
| `--dsw-alias-interactive-bg-hover-accent` | `rgba(38,49,72,.14)` | `rgba(255,255,255,.24)` |
| `--dsw-alias-interactive-bg-active` | `rgba(38,49,72,.10)` | `rgba(255,255,255,.14)` |
| `--dsw-alias-interactive-bg-hover-danger` | `rgba(236,19,19,.05)` | `rgba(242,90,90,.15)` |
| `--dsw-alias-button-primary-fill` | =brand-primary | =brand-primary |
| `--dsw-alias-button-primary-hover` | `#5686fe` (450) | `#3964fe` (500) |
| `--dsw-alias-button-primary-foreground` | `#ffffff` | `#ffffff` |
| `--dsw-alias-button-contrast-fill` | `#61666b` (bluish-700) | `#f9fafb` (bluish-50) |
| `--dsw-alias-button-elevated-fill` | `#ffffff` | `#43454a` (750) |
| `--dsw-alias-button-ghost-active-fill` | `#edf3fe` (blue-50) | `#283142` (blue-900) |
| `--dsw-alias-button-ghost-active-border` | `#b7c8fe` (blue-300) | `#4868b2` (blue-600) |
| `--dsw-alias-button-ghost-active-hover` | `#e4edfd` (blue-100) | `#34415b` (blue-800) |
| `--dsw-alias-state-error-primary` | `#ec1313` (red-600) | `#f25a5a` (red-400) |
| `--dsw-alias-state-error-secondary` | `#f25a5a` | `#f25a5a` |
| `--dsw-alias-tooltip-bg` | `#2c2c2e` (850) | `#43454a` (750) |
| `--dsw-alias-toast-bg` | `#353638` (800) | `#43454a` (750) |
| `--dsw-alias-markdown-inline-code` | `#ebeef2` (100) | `#2c2c2e` (850) |
| `--dsw-alias-markdown-code-block` | `#f9fafb` (50) | `#1b1b1c` (900) |
| `--dsw-alias-markdown-code-block-banner` | `#f9fafb` (50) | `#2c2c2e` (850) |
| `--dsw-alias-markdown-citation`（引用底） | `#ebeef2` (100) | `#353638` (800) |
| `--dsw-alias-markdown-placeholder` | `#f5f6f7` (60) | `#2c2c2e` (850) |
| `--dsw-alias-markdown-tag`（步骤 chip） | `#f1f3f5` (75) | `#2c2c2e` (850) |

**specific 别名**：`--dsw-specific-bubble`（用户气泡）浅 `#edf3fe`(blue-50) / 暗 `#2c2c2e`(850)；`--dsw-specific-input-major`（输入框底）浅 `#ffffff` / 暗 `#2c2c2e`；`--dsw-specific-sidebar-fill` 浅 `#f9fafb` / 暗 `#1b1b1c`；`--dsw-specific-sidebar-nav-item-hover` 浅 `#f1f3f5` / 暗 `#2c2c2e`；`--dsw-specific-sidebar-nav-item-active-accent` 浅 `#e4edfd`(blue-100) / 暗 `#353638`；`--dsw-specific-selector`（下拉触发器底）浅 `#f1f3f5` / 暗 `#43454a`；`--dsw-specific-menu` 浅=bg-layer-3(`#fff`) / 暗 `#353638`；`--dsw-specific-login-input` 浅 `#f9fafb` / 暗 `#1b1b1c`。

### 1.4 字体

```css
--dsw-font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI",
  Roboto, Oxygen, Ubuntu, Cantarell, "Open Sans", "Helvetica Neue", sans-serif;
/* :root 上加 font-variant-ligatures:no-contextual */
--ds-font-family-code: Menlo, Monaco, Consolas, "Cascadia Mono", "Ubuntu Mono",
  "DejaVu Sans Mono", "Liberation Mono", "JetBrains Mono", "Fira Code", Cousine,
  "Roboto Mono", "Courier New", Courier, sans-serif, system-ui;
```

字号层级（字体简写=weight size/lineHeight）：
| 场景 | 值 |
|---|---|
| body 基准 | 14px（`--ds-font-size-m`），行高 24（`--line-height` 用于输入区） |
| 欢迎语 | 24px/32px w600（<440px 时 20px/28px w500） |
| 应用名（侧栏顶部） | 20px/22px w600，brand 蓝 |
| markdown 正文 | `--dsw-font-markdown-base` = 16px/28px |
| markdown h1/h2/h3/h4 | 700 24px/34px、700 22px/32px、700 20px/30px、600 16px/28px |
| markdown h5/h6 | `base-strong` 600 16px/28px |
| markdown 表格 | 15px/25px，表头 500 15px/25px |
| markdown small（思考区正文） | 14px/24px，strong 600 |
| 行内代码 | 14px/22px code 字体，最终 `font-size:.875em` |
| 代码块 | 13px/22px code 字体 |
| 代码块 banner 语言名 | 13px/20px（`--dsw-font-xs-13`）；banner 内 name 具体为 12px/18px code 字体 |
| 徽标/计数等 xs | 13px/20px |
| 侧栏会话项 | 14px/22px（移动 16px/22px） |
| 提示语 caveat | 11px/16px tertiary 色 |
| 版本计数 | 15px/18px w500 tabular-nums |
| toast / 按钮 / 菜单 | 14px/22px |
| tooltip | 12px/1.5 |

控制尺寸：`--ds-control-height-xl:44px / l:40px / m:36px / s:32px / xs:28px`。

### 1.5 圆角 / 间距 / 阴影

- 圆角：输入区 24px；用户气泡 22px（编辑框 22px）；附件缩略 16px；代码块 12px（`--dsl-code-block-border-radius`）；菜单/下拉/选项/toast 12px；侧栏项/设置项 12px；图标按钮 50%（圆）；胶囊按钮 4096px（=pill）；模态 24px（移动端 24px 24px 0 0 底部抽屉）；引用角标 `6px 6px 6px 0`（左上直角）；行内代码 6px；思考步骤 chip 6px。
- 阴影 `--dsw-shadow-lv3`：`0 0 1px 0 rgba(0,0,0,.2), 0 0 4px 0 rgba(0,0,0,.02), 0 12px 32px 0 rgba(0,0,0,.08)`（菜单/弹窗）。
- 输入卡阴影：会话页 `0 4px 10px rgba(0,0,0,.02), 0 2px 4px rgba(0,0,0,.04)`；欢迎页（home）`0 4px 12px rgba(0,0,0,.02), 0 2px 2px rgba(72,104,178,.01), 0 30px 60px rgba(72,104,178,.03)`（暗色 home 无阴影）。
- 新对话按钮阴影（浅色）：`0 -2px 2px rgba(72,104,178,.04), 0 2px 2px rgba(106,111,117,.09), 0 1px 2px rgba(72,104,178,.08)`，hover 加深；暗色改为 `inset 0 1px 1px rgba(255,255,255,.1), 0 2px 4px rgba(106,111,117,.08)` 且无边框。
- 遮罩：模态 `rgba(0,0,0,.36)`（暗色 .6）+ `backdrop-filter:blur(2px)`；API Key 引导全屏 mask `rgba(255,255,255,.7)` / 暗色 `rgba(39,39,48,.7)` + blur(10px)。

### 1.6 动效

- 全局过渡变量：`--ds-transition-duration:.2s`、`--ds-transition-duration-slow:.3s`、`--ds-ease-in-out:cubic-bezier(.4,0,.2,1)`；多数 hover 只过渡 background-color / opacity / box-shadow。
- keyframes：`spin`（.8s 上传/加载 spinner）、`fading`（等待三点 .9s，子项 delay .1s/.2s）、`pulse`（思考进行中圆点 1.5s 1→1.3→1）、`shimmer`（「正在思考」文字 2s 渐变扫过，`background-position 100%→0`，clip:text）、`fadeIn/_3d93a`（.3s 步骤行进入）、`enter-b959a3`（toast .2s 上移淡入，translateY(-8px)）、TTS 专属 `tts-sweep-1..4`（1.5s 填充透明度波动）、`tts-settle`（.15s scaleY 回弹）、录音按钮 `haloEnter/haloBreath/coreEnter/fadeOut/fadeIn`。
- `@media (prefers-reduced-motion:reduce)`：录音光晕、TTS 扫描、导入 spinner 动画置 none。
- 无打字光标动画（无 caret/typewriter 实现）。

---

## 2. 页面布局

### 2.1 整体骨架

```
.frame(根, fixed, 高度=--app-viewport-height:100vh)
├── .sider 侧边栏（261px 固定）
└── .main 主区（flex:1, min-width:0, 纵向）
    ├── .header（60px, bg=bg-base）
    └── .view（绝对定位铺满）
        ├── 消息滚动容器 .container（overflow-y:auto, flex:1）
        │   └── .column（定宽居中）
        │       └── 消息列表
        └── .inputContainer（sticky bottom:0）
```

- `html/body/#root{height:100%;overflow:hidden}` + `overscroll-behavior-y:none`；body 底色 `--dsw-alias-bg-base`。
- 桌面消息列宽：`--message-list-max-width:840px; --message-list-padding-horizontal:44px`；列实际宽 = 840 − 2×44 = **752px**，`max-width:calc(100% - 40px)`，`margin:0 auto`，`padding-bottom:24px`。
- **≤1023px**：`--message-list-max-width:712px; padding-horizontal:36px`（列宽 640px）。
- 输入容器：`width:calc(var(--message-list-max-width) - 64px)`（=776px），`max-width:calc(100% - 32px)`，`margin:auto auto 0`，**桌面 `position:sticky; bottom:0`**，顶上有 `linear-gradient(to bottom, transparent 0%..30%, bg-base 30%)` 的渐隐遮罩让长消息淡入输入框后方；移动（<768px）改 `position:relative` + `padding-bottom:env(safe-area-inset-bottom)`。
- 滚动条：仅用 `scrollbar-color: var(--scroll-color) transparent`（浅 `rgba(0,0,0,.08)`/hover `.15`；暗 `rgba(255,255,255,.15)`/hover `.24`）；**无 `::-webkit-scrollbar` 自绘**。桌面滚动容器 `scrollbar-gutter:stable both-edges`；<768px 外层 `overflow:hidden`、内层 `.scroll` 再滚 + `overscroll-behavior-y:contain`。

### 2.2 侧边栏（`.sider-ac14ac`）

- 宽 **261px**，`border-right:1px var(--border-l1)`，`background:var(--sidebar-fill)`，`padding:6px 12px 0`，纵向 flex。
- 顶行（48px）：应用名「API 使用 demo」（brand 蓝 20px w600）+ 折叠按钮（aria「收起边栏」）。
- 「开启新对话」按钮：全宽 40px 高、圆角 100px、bg=`--button-elevated-fill`、14px w500，带上述双层阴影。
- 会话列表：分时间段 Section（粘头 `今天 / 昨天 / 7 天内 / 30 天内`，12px/18px w500 tertiary 色，`position:sticky;top:0`）。会话项高 40、圆角 12、padding `9px 6px 9px 10px`；激活 `bg:blue-100/neutral-800` + 文字 brand-invert；hover `sidebar-nav-item-hover`；hover/active 时右侧浮现「更多」操作（重命名/删除）。重命名行内输入框（40px、brand 边框）。
- 底部（64px）：设置按钮（「设置」+ 齿轮图标，整行 hover 底色）。
- 折叠态：侧栏隐藏，主内容 `.withCollapsedSider` `margin-left:113px`（浮动收起按钮组 `collapsedGroup`：40px 高胶囊容器、`border-l2`、圆角 100px，内含「展开边栏/新对话」两个圆按钮，`gap:2px`）。
- 移动（<768px）：侧栏变 `drawer`（z 800，绝对定位左侧，`width:300px; max-width:calc(100vw - 48px)`）+ `drawerMask`（z 799）；会话项 44px 高、圆角 16、16px 字号。
- 折叠状态持久化：localStorage `chat-demo:sider-collapsed`。

### 2.3 主区头部（60px）

- `.header`：`height:60px; padding:12px 18px 0; background:--bg-base`，含会话标题（14px w500，`max-width:480px`，padding `8px 12px`，ellipsis）。
- 折叠态头部内出现：展开边栏按钮（xl 44px 圆形 icon 按钮）+ 标题 + 「开启新对话」按钮（同 xl）。
- 消息保存失败时头部下方出现 `role="alert"` 横条：「对话或附件尚未保存到本机，关闭页面可能丢失，请重试」+「重试」outlined 按钮。

### 2.4 工具栏与操作按钮体系

- 图标按钮（`.button-_7c3cd`）：透明圆底，hover `--interactive-bg-hover`，active 同；`focus-visible` 外圈 `0 0 0 2px var(--button-primary-fill)`；禁用 `cursor:not-allowed` + caption 色。尺寸 xs=28 / m=34 / xl=44。
- 文本按钮（`nP`）：pill（圆角 4096px），高度 s=32/m=36/l=40，min-width 58~72px，字号 14 w500；变体 `primary`（brand 底白字、hover `--button-primary-hover`）、`outlined`（透明底 + border-l2、hover interactive-bg）、`danger`（error 底）、`dangerOutlined`（error 描边字色、hover `--interactive-bg-hover-danger`）；禁用 `opacity:.45`。
- 消息操作条（`.actions`）：`opacity:0`，消息 hover 或 `focus-within` 时 `opacity:1`（过渡 .2s）；布局 `gap:10px`。最后一条消息上的操作条常显（`.alwaysShow`）。
- 输入区功能行（详见 §2.5）：左组两个胶囊开关 + 右组（语音、上传、发送/停止）。
- 下拉选择器（`.trigger-b81146`）：36px 高、圆角 18、bg `--specific-selector`、右侧箭头；菜单 12px 圆角、`min-width:124px; max-width:280px`、padding 4px、选项 40px 高圆角 10。
- Tooltip：fixed 定位、bg `--tooltip-bg`、白字 12px/1.5、圆角 10、`padding:4px 8px`、`max-width:calc(100vw - 28px)`、延迟 300ms 进 / 100ms 出、align center offset 6。
- Toast：`top:calc(40px + env(safe-area-inset-top))` 居中、圆角 12、`padding:12px 18px`、bg `--toast-bg` 白字、`max-width:min(100vw-28px, 480px)`、`.2s` 进入动画；error 型红字。

### 2.5 输入区（composer，`.wrapper-ed6f47`）

```
.wrapper（圆角24, 边框 border-l2-darkmode-thin, bg=input-major, max-height:calc(100vh-120px)）
├── .attachments 附件缩略行（padding 12px 12px 0, gap 10, 横向滚动）
├── .textareaWrapper
│   ├── textarea（绝对定位, padding 12px 12px 0 16px, 16px/24, caret=brand-text）
│   ├── [录音时] 实时频谱
│   └── .mirror 隐藏镜像（测高, max-height:336px, min-height=1行）
└── .functionRow（padding 12, margin-top 4, gap 8, align-center）
    ├── .toggles 左组
    │   ├── [深度思考] 胶囊开关
    │   └── [智能搜索] 胶囊开关
    └── .right 右组（margin-left:auto, gap 4）
        ├── 语音输入按钮（34px）
        ├── 上传文件按钮（icon 按钮 m）
        └── 发送按钮（34px 圆, brand 底白字）或 停止按钮（生成中）
```

- 开关（`.toggle`）：34px 高、圆角 18、border-l2、13px w500、`padding:0 12px`、gap 4、图标+文字；选中态 bg `--button-ghost-active-fill`、字色 `--brand-text`、边框 `--button-ghost-active-border`；禁用 `opacity:.4`。Tooltip 文案：「先思考后回答，解决推理问题」「按需搜索网页」。
- 开关标签在窄空间自动收起文字（ResizeObserver 检测 `scrollWidth>clientWidth` 加 `collapsedToggles` 类，`display:none` 标签）。
- 发送按钮：34×34 圆、brand 底、白箭头、`margin-left:6px`、禁用 `opacity:.4`；生成中替换为停止按钮（aria「停止生成」）。
- 键盘：Enter 发送（`e.nativeEvent.isComposing` 跳过中文输入法组词）、Shift+Enter 换行；粘贴文件（`onPaste` 捕获 `clipboardData.files`）；拖拽整区上传（遮罩「文件拖动到此处即可上传 / 最多 {count} 个，每个 {size}MB」——count/size 由服务端配置下发）。
- 移动端（<768px）：`autoFocus` 关、触摸不弹软键盘需点按、外层 `.home`（欢迎页）阴影更大。

---

## 3. 消息条目设计

### 3.1 用户消息（`.container-_4cfe7`，右对齐）

- 容器 `flex-direction:column; align-items:flex-end; padding-bottom:16px`；首条消息 `padding-top:34px`。
- 文件行（`.files`）：`flex-wrap:wrap; justify-content:flex-end; align-items:flex-end; gap:10px; margin-bottom:8px`。图片缩略 = 120px（`--message-file-image-size` 默认 120px；输入区附件为 64px）；非图片附件为文件卡（240px 宽、64px 高、圆角 16、`border-l2`、bg `input-major`，含图标/文件名/子标题，点击可预览或打开）。
- 气泡（`.bubble`）：`max-width:calc(100% - 88px)`（<440px 时 `calc(100% - 68px)`）、bg=`--specific-bubble`（浅 `#edf3fe` / 暗 `#2c2c2e`）、圆角 22px、`padding:10px 16px`、16px/24、`white-space:pre-wrap; word-break:break-word`（保留用户换行）。**无头像**。
- 底部操作行（高 28、`margin-top:6px`、左移 6px）：复制、编辑（仅用户消息）。编辑态：`border:1px brand`、圆角 22 的编辑框 + `textarea`（44px 起、`max-height:202px`）+ 右下角操作（取消 / 发送，gap 8）。
- hover 或 focus-within 显示操作；编辑回车发送、Esc 取消（同样有 IME 组词守卫）。

### 3.2 助手消息（`.message-e1faee`，左对齐、无气泡）

结构（自上而下）：

1. **思考/工具过程区**（`.area`，`margin-bottom:10px`）：
   - 折叠头 `.title`（34px 高、secondary 色、hover 变 primary、点击展开/收起）：左侧 brand 色图标（发光圆点 `dotInner` 5px，进行中 1.5s pulse，停止后灰）+ 标题文字 16px/28。进行中标题用 shimmer 渐隐字（「正在思考」/「搜索中…」/「正在浏览网页」/「正在阅读」）；完成后变「已思考（用时 N 秒）」；手动停止变「已停止」（灰色图标）。
   - 步骤列表 `.content`（`padding:5px 0 5px 22px`，左侧 1px 竖向连接线 `top:31px; left:7.5px; 高 calc(100% - 24px)`）。步骤类型行（14px/24 secondary 色）：
     - `thinking`：思考正文（markdown small 14px/24、secondary 色、独立 `ds-think-content` 缩排版式）；
     - `search`：搜索行（图标+「搜索」+轮播查询词 2s、或「搜索到 N 个网页」+ 结果 chip 组）；
     - `open`/`read_link`：「浏览 N 个页面」+ 页面链接（下划虚线、点开右侧来源面板）；
     - `find`：「查找关键词」+ 关键词 chip。
     chip：20px 高、圆角 6、bg `--markdown-tag`、13px、含 12px 站点 favicon（多站叠加 `margin-left:-4px`）；失败态灰禁用。
2. **正文**（`ds-assistant-message-main-content`，`padding-bottom:6px`）：`ds-markdown` 渲染（§3.3），无背景无气泡，16px/28。
3. **等待指示**：无任何内容时三个 6px 圆点（`--label-dimmed` 色，fading 动画 .9s、delay .1/.2s）。
4. **错误提示**（`.notice`）：红字 14px/22 + 警告图标 + 错误文本（pre-wrap、anywhere 换行）；401/402 错误追加内联操作链接（「更换 API Key」打开设置、「前往充值」跳 `https://platform.deepseek.com/top_up`）。上传类错误可重试。
5. **搜索结果汇总**（完成后）：胶囊 `summary`（`border-l2`、圆角 100px、`padding:4px 10px 4px 4px`、14px、含 favicon 组），文案「已阅读 N 个网页」/「N 个网页」；点击打开右侧来源面板（`.panel` 桌面宽 `calc(50vw - 4rem)`、max 390px、右侧滑入；移动全屏）。面板条目为搜索卡片（标题 14px/22 w500 + 站点行 favicon/站名/日期，分割线，snippet）。
6. **操作行 `.bottom`**（`padding-top:12px; padding-bottom:10px; gap:10px; left:-6px`）：
   - 消息版本切换器（多版本时显示）：`28px` 高、◀ ▶ 图标按钮 + 「n / N」计数（15px/18 w500 tabular），`data-message-version` 锚点定位；点击切换历史分支。
   - 操作按钮组：复制（成功后图标变 ✓ 1s）、朗读 TTS（图标按钮 + 底部 tooltip「朗读/停止朗读」）、重新生成（仅最后一条、非拒绝）。
   - 「继续生成」按钮（最后一条被 `max_tokens` 截断时显示，`margin-left:auto`，outlined s 号）。
   - 拒绝（`stopReason=refusal`）时：话术以**正常 markdown** 渲染（`presentation:"response"`），思考过程区隐藏、朗读按钮隐藏、重新生成禁用。

### 3.3 Markdown 样式（`ds-markdown` 体系）

| 元素 | 规则 |
|---|---|
| 容器 | `font:16px/28px`，色 `--label-primary` |
| 段落 `p.ds-markdown-paragraph` | `margin:16px 0`（首尾消息级 `> :first/last-child` 强制 0） |
| 标题 h1-h4 | 700 24/34、700 22/32、700 20/30、600 16/28；`margin:32px 0 16px`（h4-h6 与段落同为 16px 0） |
| 粗体 | 600（标题内 strong 继承字重） |
| 列表 ul/ol | `margin:16px 0; padding-left:18px`；`li` 间距 6px；`li>ul/ol` 4px；marker 色 `--label-secondary` |
| 任务列表 | `list-style:none`，checkbox span `margin-left:-18px`，勾选文本 `☑ / □`（文本模拟，两空格分隔） |
| 引用 blockquote | `border-left:2px solid --label-caption; padding-left:14px; margin:16px 0 0` |
| hr | 1px `--border-l2`，`margin:32px 0` |
| 链接 | brand 色、默认无下划线（2px 透明边框防跳动技巧），hover/focus 下划线同色；`focus-visible` 外圈 2px；`target=_blank rel=noreferrer`，自动补 `https://`，仅 http/https/mailto |
| 行内代码 | `bg:--markdown-inline-code; 圆角6; padding:0 5px; code字体 14px/22`（实际 .875em≈14px）；表格内 code 13px |
| 表格 | 外包 `markdown-table-wrapper`（overflow-x:auto）；`border-collapse:collapse; width:max-content`；`th` 底边框 border-l3、500 15px/25、`padding:10px 16px`、列宽 `min-width:100px; max-width:min(30vw,320px)`、首列 `padding-left:0`、尾列 `padding-right:0`；`td` 15px/25、底边框 border-l2；RTL 语言表头右对齐 |
| 图片 | `max-width:100%` |
| KaTeX 块 | `.ds-markdown-math.katex-display`：居中、`padding:4px`、`overflow-x:auto; overflow-y:hidden`；块级上下 16px（首尾为 0）；行内公式 span.katex |
| 引用角标 `ds-markdown-cite` | `14×14`、`9px/14` code 字体、500、tabular、圆角 `6 6 6 0`、bg `--markdown-placeholder`、`margin:0 2px; top:-5px`、hover 变 `--markdown-citation`；点击弹 tooltip 卡片显示来源（url/标题/站点），打开链接 |
| 上下标纯 HTML | `ds-markdown-html` 用 code 字体渲染原始 html span |

### 3.4 思考区 markdown（`ds-think-content .ds-markdown`）

整体降一档：正文 14px/24 secondary 色；h1-h6 全部映射为 `markdown-small-strong`（600 14px/24）；列表/引用/表格 margin 减半（12px/2px 级）；code 用 code-block 字号 13px/22。

### 3.5 代码块（`md-code-block` + Prism）

```
.md-code-block（圆角12, bg=--markdown-code-block, margin:16px 0）
├── .md-code-block-banner（bg=--markdown-code-block-banner, 顶部圆角12, font 13px/20）
│   ├── 左：语言名 span（12px/18 code 字体, --label-primary）或 Mermaid 双切换（图表/代码）
│   └── 右：复制按钮（28px 高, 圆角8, padding 0 10px, 13px, 图标14px, gap 3px;
│        hover bg --interactive-bg-hover; 点击后图标 ✓ +「已复制」1.5s）
└── pre（font 13px/22 code 字体, padding:16px, margin:0!important,
     white-space:pre-wrap; word-break:break-all  ← 代码换行不横向滚动）
```

- 无语言命中时按 `plaintext` 高亮（直接输出纯文本）。
- 语言按需异步加载：`aF` 注册表共 43 个语言槽（markup/css/clike/javascript 随主包，其余 39 个独立 chunk：bash/c/cpp/csharp/dart/diff/docker/go/graphql/haskell/ini/java/json/jsx/kotlin/latex/lua/makefile/markdown/matlab/mermaid/nginx/objectivec/perl/php/powershell/protobuf/python/r/ruby/rust/scala/scss/sql/swift/toml/tsx/typescript/yaml）；别名表 js/ts/sh/c++/py/rs/yml/vue/js…；未注册语言触发 React 状态重渲染一次补色。
- **Mermaid**：infostring=`mermaid` 时 banner 变「图表/代码」双按钮切换；默认渲染 SVG（`md-mermaid-diagram`：居中、`padding:16px`、`overflow:auto`、svg `max-width:100%`）；加载中显示 `md-mermaid-status`（160px 高、居中、「图表生成中...」）；空代码「图表为空」、失败「渲染失败」。
- 高亮主题（`body.dark/light .md-code-block .token.*`）：
  - 浅色（= One Light 风格）：comment `#a0a1a7`、标点/doctype `#383a42`、attr-name/class-name/number/atrule `#b76b01`、keyword `#a626a4`、property/tag/deleted/important `#e45649`、string/builtin/inserted/regex `#50a14f`、variable/operator/function `#4078f2`、url `#0184bc`。
  - 暗色（= One Dark 风格）：comment `#8da1b9`、punctuation `#e3eaf2`、tag `#6cc`、attr/number `#e6d37a`、class/variable `#6cb8e6`、string/inserted `#91d076`、builtin/regex `#f4adf4`、function `#c699e3`、keyword/operator `#e9ae7e`、deleted/important `#cd6660`、this `#6cb8e6`。
  - 另含 diff/line-numbers/rainbow-braces/command-line 插件样式（`.token.inserted/.deleted` 带 12% 透明度底色等）——但主渲染只做 token 着色，插件 CSS 属预留。

---

## 4. 功能清单（从 i18n 字典 + 代码路径逐条证实）

### 4.1 会话管理
- 新建会话（侧栏按钮 + 折叠态头部 + 空态）；会话列表分「今天/昨天/7 天内/30 天内」时间段。
- 会话重命名（行内输入）、更多菜单、删除（确认弹窗：标题「永久删除对话」，正文含附件不可恢复警告）。
- 会话标题：**服务端自动生成**（首次请求带 `title:{enabled:true}`，从 `message_delta.title` 取回），无客户端起名逻辑。
- 列表加载失败/单会话加载失败重试；未保存告警横条 + 重试。
- 会话数据本地 IndexedDB 持久化（`chat-demo` 库 v11，stores：sessions/files/sessionsStaging/filesStaging/sessionSummaries(fileIds 多值索引)），内存缓存 5 条 LRU。
- **消息分支（versions）**：编辑用户消息重发 / 重新生成都会在树上新增兄弟分支；UI 提供上一个版本/下一个版本切换 + 计数。
- 历史导入/导出：导入 DeepSeek 导出的 ZIP（校验 JSON/版本/分支/附件损坏等 6 类错误并给中文文案）；导出全部历史对话（含本地图片原件，不含 API Key）；删除所有对话（红色确认）。

### 4.2 输入与发送
- 多行自动增高（镜像测高，`max-height:336px`）。
- 两个开关（持久化 localStorage `chat-demo:thinking` / `chat-demo:search`）：深度思考（发送 `thinking:{type:"enabled"|"disabled"}`）、智能搜索（挂 `deepseek_web_search` 工具）。
- 文件上传：点击/拖拽/粘贴三种入口；支持 PDF、DOC/DOCX、PPT/PPTX、XLS/XLSX、CSV、图片（JPEG/PNG/GIF/WEBP/BMP/SVG/HEIC/TIFF）、文本、代码（扩展名白名单内）；服务端限制数量/单文件大小/存储空间，超限给中文文案（上限值由服务端下发）；上传走 Files API（`anthropic-beta: files-api-2025-04-14`），失败可重试，图片附件 120px 缩略。
- 语音输入：`getUserMedia` + `AudioContext(16kHz)` + `ScriptProcessor(4096)` 采集（单声道、回声消除/降噪），PCM16 打包成 WAV（非 MediaRecorder）；最长录音限制 + 倒计时（「录音中 {seconds}s」）、结束转写（「正在转写，点击取消」）→ ASR 接口返回文本；麦克风权限/无设备/HTTPS 限制等 7 类错误文案。
- 发送/停止：发送（brand 圆钮）、生成中变停止（AbortController，abort 后消息标记 stopped）。
- 输入法组词守卫（Enter 不在 isComposing 时才发送）。

### 4.3 消息操作
- 复制（clipboard API + `execCommand('copy')` 兜底；移动端失败提示长按复制）。
- 编辑消息并重发（用户消息，Esc 取消）。
- 重新生成（助手最后一条）；「继续生成」（max_tokens 截断续写，带 prefix 回传）。
- 消息版本切换（上一版/下一版 + n/N 计数）。
- 朗读 TTS（助手消息；流式 PCM 24kHz 边下边播，音色二选一；错误映射 apiKey/余额/频次）。
- 停止朗读。

### 4.4 展示能力
- 深度思考块（reasoning）：折叠/展开 + 时长统计 + shimmer/进行中动画。
- 联网搜索过程可视化：搜索步骤（查询词轮播）、浏览页面（链接列表）、页内查找（关键词 chip）、读链接；来源引用角标（citation）、搜索结果汇总胶囊、右侧来源面板。
- Markdown 全集：GFM（表格/任务列表/删除线/脚注/自动链接）+ 数学（`$...$` 与 `$$...$$`）+ Mermaid + 代码高亮。
- 多模态：图片/文档附件随消息发送（Anthropic image/document content block，`file` source）。
- 错误分级文案：无效 Key、余额不足（可跳充值）、请求过频、服务器繁忙、网络异常、未知错误、内容拒绝固定话术（「你好，这个问题我暂时无法回答，让我们换个话题再聊聊吧。」）。
- token 用量：**接收并存储 usage（input/cache_creation/cache_read/output_tokens），但 UI 无任何展示**。

### 4.5 全局
- API Key 引导（首屏遮罩「输入 API Key 开始使用」；设置里修改；验证走 `GET /models`；校验失败/无效/被删文案区分）。
- 设置弹窗（760×500，两 Tab：「通用设置」「数据管理」）：语言（简体中文/English）、朗读音色（海星女声/暗潮男声）、位置信息（中国省市两级 / 其他国家单级，含全国省市数据表）、主题（浅色/深色/跟随系统）。
- 主题：浅/深/跟随系统；`meta[name=theme-color]` 同步 body 底色。
- i18n：zh-CN/en-US 双语完整字典（`{count}` 插值）。
- 无障碍：`role="alert/status"`、`aria-label`、`aria-pressed`、`aria-busy`、focus-visible 焦点环齐全；`prefers-reduced-motion` 适配。
- 无模型选择 UI（模型固定 `deepseek-flash`，代码默认值 `ep="deepseek-flash"`，无选择器）、无温度/top_p 等参数面板、无 token 计费显示、无头像/用户系统。

### 4.6 API 端点（实测于 JS）
- 对话：`POST https://api.deepseek.com/anthropic/v1/messages`（header `x-api-key`；有图片/文档时附 `anthropic-beta: files-api-2025-04-14`；`Accept: text/event-stream`）
- 请求体：`{model:"deepseek-flash", system:"该助手为DeepSeek，由深度求索公司创造。", messages:[…], thinking:{type}, safety_check:{level:"high"}, tools:[{type:"deepseek_read_url"}, …{type:"deepseek_web_search"}], stream:true, title:{enabled:true}?}`
- 文件：`POST …/anthropic/v1/files`（multipart，`x-api-key` + beta 头）
- Key 校验：`GET https://api.deepseek.com/models`（Bearer）
- ASR：`POST https://api.deepseek.com/v1/tools/asr`（Bearer + audio/wav）
- TTS：`POST https://api.deepseek.com/v1/tools/tts`（Bearer，JSON `{text, voice_id:"stella"|"tide", format:"pcm", filter_markdown:true}`）

---

## 5. 流式与渲染细节

### 5.1 SSE 解析（自实现，非 EventSource）

- `fetch` + `res.body.getReader()` + `TextDecoder`，`signal` 挂 `AbortController`；Content-Type 不含 `text/event-stream` 抛 `protocol` 错。
- 手写 SSE 解析器：按 `\r\n|\r|\n` 切行；`data:` 多行拼接、`event:`、`id:`（含 `\0` 拒收）；空行 dispatch；结尾孤立 `\r` 补一条。
- 事件与增量形态（Anthropic Messages 协议）：
  - `message_start`（含 message.usage）
  - `content_block_start`（block 类型：`text`/`thinking`/`server_tool_use`/`web_search_tool_result`/`web_fetch_tool_result`）
  - `content_block_delta`（`text_delta`/`thinking_delta`/`signature_delta`/`citations_delta`）
  - `content_block_stop`、`message_delta`（`stop_reason` ∈ end_turn|max_tokens|tool_use|refusal + `title` + `usage`）、`message_stop`
  - `error` 事件 / `data` 内 error 字段 → `stream` 类错误
- 每事件先经**严格 schema 校验函数**（逐字段类型校验，不合格即丢弃返回 null），再进入 reducer `ei()` 追加到消息 `blocks`。
- 重试策略：流中断（`interrupted`）且已有 stopReason 时按 done 收尾；纯网络/上传错误在**尚未收到任何 block 前**最多重试 2 次（指数退避 `2^attempt` 秒）；文件 ID 失效（401/400 特定正则）时自动剥离失效附件重新上传重发。
- 停止：abort 后 `status=stopped`、未闭合 thinking 块补 `endedAt`；refusal 时清掉 text/thinking 块只留话术。

### 5.2 渐进渲染（关键实现）

- **不做 AST 增量解析**：每个 text block 的完整 markdown 全量重跑 micromark→mdast→React 树；用**自研节流 hook** 控制重渲染频率：连续更新间隔指数翻倍、封顶 2s（`min(2e3,(now-prev)*2)`），流结束强制 flush。
- 流循环里用 `requestAnimationFrame` 批量提交状态（`document.hidden` 时降级直接提交）。
- 组件级 `s.memo` + `cacheKey`（`messageId`/`blockKey`）+ `onUpdate` 回调保证只有变更子树重渲染。
- 未闭合 fenced code：交给 micromark 自然处理（EOF 即块结束），流式期间代码块实时增长；`md-code-block` 带 `loading` prop 传给 Mermaid。
- Mermaid 流式期间：每 100ms 尝试用「截到最后一个换行」的前缀渲染（渲染任务串行队列、结果按代码相等去抖），失败不打断，流结束仍失败显示「渲染失败」。
- 无打字光标：未产出首个块时显示三点等待动画。

### 5.3 自动滚动（跟随底部）

- `followBottom` ref：`ResizeObserver` 观察列表内容 + 容器，`followBottom===true` 时 `scrollTop=scrollHeight`。
- 滚动监听（passive）：距底 < 40px → 恢复跟随；`scrollTop` 回退（向上滚）→ 取消跟随。
- 切换消息版本时：记录旧版本元素 rect，按 `data-message-version` 找新元素补 `scrollTop += newRect.top - oldRect.top`（视口不跳）。
- 切会话：follow 重置 true + 立即滚底。

### 5.4 错误展示

- 上传前置失败 → 助手消息 `status=error` + `error.kind="upload"` + 可重试（用户消息上挂重试按钮）。
- 流中错误 → 消息尾部红色 notice；`kind` 映射中文文案（unauthorized/insufficientBalance/rateLimited/serverBusy/network/other）。
- toast 用于操作级错误（复制失败、导入导出失败、删除失败、TTS 失败）。

---

## 6. 关键 CSS 类名与规则（原样摘录）

| 类名 | 关键规则 |
|---|---|
| `.sider-ac14ac` | `width:261px; border-right:1px var(--dsw-alias-border-l1); background:var(--dsw-specific-sidebar-fill); padding:6px 12px 0` |
| `.newChat-ac14ac` | `height:40px; border-radius:100px; background:var(--dsw-alias-button-elevated-fill); border:1px solid rgba(103,158,254,0)` |
| `.item-ff6fc9`（会话项） | `height:40px; border-radius:12px; padding:9px 6px 9px 10px; font-size:14px/22px`；`.active` bg=sidebar-nav-item-active-accent |
| `.sectionHeader-ac14ac` | `position:sticky; top:0; font-size:12px/18px; color:--label-tertiary` |
| `.container-_7ccaf`（滚动容器） | `scrollbar-gutter:stable both-edges; scrollbar-color:var(--scroll-color) transparent; overflow-y:auto` |
| `.column-_7ccaf`（消息列） | `width:calc(var(--message-list-max-width) - 2*var(--message-list-padding-horizontal)); max-width:calc(100% - 40px); margin:0 auto; padding-bottom:24px` |
| `.header-_5fa77` | `height:60px; padding:12px 18px 0; background:var(--dsw-alias-bg-base)` |
| `.inputContainer-_5fa77` | `width:calc(var(--message-list-max-width) - 64px); max-width:calc(100% - 32px); position:sticky; bottom:0; 顶30%渐隐渐变` |
| `.wrapper-ed6f47`（输入框） | `border-radius:24px; border:1px var(--dsw-alias-border-l2-darkmode-thin); background:var(--dsw-specific-input-major); max-height:calc(100vh - 120px)` |
| `.toggle-ed6f47` | `height:34px; border-radius:18px; padding:0 12px; font-size:13px/20px w500`；`.selected` 蓝系三件套 |
| `.sendButton-ed6f47` | `width/height:34px; border-radius:50%; background:var(--dsw-alias-button-primary-fill)` |
| `.container-_4cfe7`（用户消息） | `align-items:flex-end; padding-bottom:16px`；`.isFirst` `padding-top:34px` |
| `.bubble-_4cfe7` | `max-width:calc(100% - 88px); border-radius:22px; padding:10px 16px; background:var(--dsw-specific-bubble); font-size:16px/24px; white-space:pre-wrap` |
| `.files-_4cfe7` | `flex-wrap:wrap; justify-content:flex-end; align-items:flex-end; gap:10px; margin-bottom:8px` |
| `.message-e1faee`（助手消息） | `position:relative`；`.actions` hover/focus-within 才 `opacity:1` |
| `.waitingDot-e1faee` | `6px 圆点; animation:.9s linear infinite fading`（三连 delay 0/.1/.2s） |
| `.summary-e1faee`（来源胶囊） | `border-radius:100px; padding:4px 10px 4px 4px; font:14px/24px` |
| `.notice-e1faee` | `color:var(--dsw-alias-state-error-primary); font-size:14px/22px; gap:6px` |
| `.area-_3d93a`（过程区） | `margin-bottom:10px`；`.title` 34px 高可点；`.content` `padding:5px 0 5px 22px` + 左侧 1px 竖线 |
| `.shimmer-_3d93a` | `background:linear-gradient(90deg,…300% 100%); background-clip:text; color:transparent; animation:2s ease-out infinite shimmer` |
| `.chip-_3d93a` | `height:20px; border-radius:6px; background:var(--dsw-alias-markdown-tag); font:13px/20px` |
| `.ds-markdown`（体系核心） | `font:var(--dsw-font-markdown-base); color:var(--dsw-alias-label-primary)` + §3.3 全套 |
| `.md-code-block` | `border-radius:12px; background:var(--dsw-alias-markdown-code-block)`；`>pre` `padding:16px; white-space:pre-wrap; word-break:break-all; font:13px/22px code` |
| `.md-code-block-banner` | `background:var(--dsw-alias-markdown-code-block-banner); font:13px/20px; justify-content:space-between` |
| `.ds-markdown-cite` | `14×14; font:500 9px/14px code; border-radius:6px 6px 6px 0; top:-5px` |
| `.ds-think-content .ds-markdown` | 整体降档：`font:var(--dsw-font-markdown-small)`（14px/24）+ secondary 色 + 全量 margin 压缩 |
| `.greeting-_1f155` | `font-size:24px/32px w600; margin-bottom:21px`（<440px：20px/28px w500） |
| `.caveat-*` | `font-size:11px/16px; color:--label-tertiary; padding:6px 0` |
| `.dialog-_85c1b`（设置） | `width:760px; height:500px; border-radius:24px`；移动底部抽屉 `24px 24px 0 0` |
| `.overlay-_83af2`（模态遮罩） | `rgba(0,0,0,.36)`（暗 .6）+ `backdrop-filter:blur(2px)`；内容 380px 圆角 24 |
| `.toast-b959a3` | `top:calc(40px + safe-area); border-radius:12px; padding:12px 18px; max-width:min(100vw-28px,480px)` |
| `.trigger-b81146`（下拉） | `height:36px; border-radius:18px; background:var(--dsw-specific-selector)` |
| `.menu-b81146` | `border-radius:12px; padding:4px; box-shadow:var(--dsw-shadow-lv3) 等价` |
| `.button-_7c3cd`（图标钮） | `border-radius:50%; hover bg=--interactive-bg-hover; focus-visible 2px 环` |
| `.button-_074b8`（文本钮） | `border-radius:4096px; height 40/36/32; font-size:14px w500` |
| `.panel-_5cf57`（来源面板） | `width:calc(50vw - 4rem); max-width:390px; border-left:1px border-l2`；移动全屏 |
| `body.dark` / `body[data-ds-dark-theme]` | 暗色变量全套（§1.3） |
| `body.change-theme *` | `transition:none!important`（切主题瞬态抑制） |
| `html,body,#root` | `height:100%; overflow:hidden; overscroll-behavior-y:none` |

断点：`>1023px`（840 列宽）/ `≤1023px`（712 列宽）/ `<768px`（移动布局、抽屉侧栏、相对定位输入）/ `<440px`（欢迎语/用户气泡收窄）。触控适配：`@media (hover:none)` 关闭 hover 态、`@media (hover:hover)` 才给 hover。

---

## 7. 第三方库（从 bundle 特征判定）

| 库 | 证据 | 用途 |
|---|---|---|
| **react + react-dom 18** | `createRoot`/`createPortal`/scheduler 代码、`useSyncExternalStore` shim（react 18 特征） | UI |
| **zustand（vanilla + react）** | `createStore`（`vt`）、`useSyncExternalStoreWithSelector`、错误信息引用 `github.com/pmndrs/zustand/discussions/1937` | 全局状态（apiKey/theme/locale/thinking/search/sessions/streaming/tts） |
| **micromark + mdast-util-from-markdown** | `tokenize/constructs/resolveAll`、`document/flow/text` 分层解析器完整特征码 | markdown 解析（**非** marked/markdown-it/react-markdown——bundle 中零命中） |
| **remark-gfm 系 mdast 扩展** | strikethrough/table/tasklist/footnote/autolink-literal 的 mdastExtension 源码 | GFM |
| **remark-math 同源扩展** | `singleDollarTextMath:!0`、mathFlow/mathText enter/exit | `$…$`/`$$…$$` |
| **prismjs** | `Prism.manual/Prism.highlight(code,grammar,lang)`、`languages`、`.token.*` | 代码高亮；语言注册表 43 槽（4 个随主包 + 39 个 `import()` 懒加载：bash/c/cpp/csharp/dart/diff/docker/go/graphql/haskell/ini/java/json/jsx/kotlin/latex/lua/makefile/markdown/matlab/mermaid/nginx/objectivec/perl/php/powershell/protobuf/python/r/ruby/rust/scala/scss/sql/swift/toml/tsx/typescript/yaml）；别名表 js/ts/sh/c++/py/rs/yml… |
| **katex** | `renderToString` + `throwOnError:!0, strict:!1, displayMode`；`katex-display` 包裹 span 剥壳 | 数学渲染（懒加载 chunk） |
| **mermaid** | `initialize({theme,securityLevel:"strict",startOnLoad:!1,suppressErrorRendering:!0})` + `render(id,code)` | 图表（懒加载 chunk；流式截行重试） |
| **idb**（IndexedDB 封装） | `openDB(db,{blocked,upgrade,blocking,terminated})` 签名 + `getAll/transaction().done` 代理模式 | 本地持久化（库 `chat-demo` v11） |
| 自写 SSE 解析 / 自写 i18n / 自写虚拟滚动跟随 / 自写录音（ScriptProcessor） | — | 无额外依赖 |
| 无 UI 框架（无 antd/MUI/IconPack）；图标全部内联 SVG path | — | — |

**未确定**：rspack/webpack 打包器归属（产物为 CRA 结构 + 动态 `n.e(id)` 分包，无打包器签名可判）；`safety_check:{level:"high"}` 的服务端行为；具体上传数量/大小上限数值（服务端下发）。

---

## 附：对 AIGX 重设计的直接可抄结论

1. 三层 token 架构（static → alias → specific）+ `body[data-ds-dark-theme]` 单点切换 + `change-theme` 瞬态抑制，可原样移植为 CSS 变量层。
2. 消息列 840/712 双档 max-width、列内 752px 内容宽、`sticky` 输入卡 + 30% 渐隐遮罩，是整页观感的骨架。
3. 用户消息=右侧 blue-50 圆角 22 气泡（无头像）；助手=无底色纯 markdown + 上方折叠过程区——「不对称」正是 DeepSeek 视觉语言核心。
4. 思考/工具过程区（竖线连接 + 圆点 + 折叠 + 「已思考（用时 N 秒）」+ shimmer 进行态）是 reasoning 展示的完整范式。
5. 代码块=12px 圆角 + banner（语言名 12px + 复制钮）+ `pre-wrap` 自动换行 + One Light/One Dark 双主题 token 色，可直接复刻（AIGX 现无任何语法高亮）。
6. KaTeX/Mermaid 全部懒加载 chunk，首屏不付成本。
7. 流式渲染用「全量重解析 + 指数节流（封顶 2s）+ memo/cacheKey」而非增量 AST——工程上更稳，AIGX 的自写行级 markdown 可按此升级为 micromark 方案。
8. 自动滚动 40px 跟随阈值 + 版本切换视口锚定，两处细节决定体验档次。
9. 消息分支（版本树 + ◀▶ n/N 切换）是 demo 独有的高级能力，AIGX 现无。
10. 消息操作条「hover 显隐 + 最后一条常显 + focus-within 可达」模式。
