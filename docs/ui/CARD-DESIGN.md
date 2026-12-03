# 心动梦境 · 角色卡视觉改版设计

> 日期：2026-12-03 ｜ 作者：card-designer ｜ 状态：**设计定稿，供 `card-impl` 直接落地**
> 范围：`frontend/src/pages/Dreamland.tsx` 的卡片区 + `Dreamland.css` 的 `.dreamland-*` 卡片样式。
> 边界：**只写文档，不改产品源码**；不改功能、不改数据模型、不引入图片素材、不新增依赖。
> 参考实现：SillyTavern（`E:\github\SillyTavern-release\SillyTavern-release`，`public/index.html` `#rm_print_characters_block`、`public/style.css`、`public/css/toggle-dependent.css`、`public/css/tags.css`）。

---

## 0. 现状与问题

当前卡片（`Dreamland.css`）：

| 元素 | 现状 | 问题 |
|---|---|---|
| 网格 | `minmax(280px, 1fr)` | 列宽偏大、留白多，一屏放不下几张卡 |
| 头像 | 44px 正圆 + 16% 主色底 | 太小、纯圆，没有角色辨识度；无图时只有一个字，显得空 |
| 信息 | 标题 15px + tagline 12px + 描述 3 行 | 层级平，标题与描述字号差距不够 |
| 动作 | 8 个按钮全部平铺（1 主 + 7 描边） | 一排挤爆、视觉噪音大、主次不分 |
| 悬停 | `translateY(-1px)` + 边框变主色 | 反馈太弱，像“选中”不像“可点” |
| 收藏 | 右上角星形按钮 | 位置随 header 流动，不成角标 |
| 响应式 | 仅 ≤640 单列 | 平板段没有专门处理，列宽靠 auto-fill 硬撑 |

**目标**：在不动任何功能与数据的前提下，把卡片做成「有头像存在感、主次分明、动作不挤、悬停有质感」的现代卡片。

---

## 1. 从 SillyTavern 提炼的卡片解剖

SillyTavern 的角色列表有两套排布，共用同一套卡片 DOM：

```
.character_select
├── .avatar                 ← 50×50，默认 border-radius:50%
│   └── img                 ← object-fit:cover + 1px 边框 + 5px 阴影
└── .character_select_container
    ├── .character_name_block
    │   ├── .ch_name        ← 粗体、单行 ellipsis
    │   └── .ch_additional_info / .character_version  ← 0.6em 弱化
    ├── .ch_fav_icon        ← 金色星标（is_fav 时显示）
    └── .ch_description     ← 0.8em、单行 ellipsis
    └── .tags_inline        ← 小圆角标签
```

关键数值与行为：

| 维度 | SillyTavern 做法 | 可借鉴点 |
|---|---|---|
| 头像尺寸 | `--avatar-base-width/height: 50px`；`big-avatars` 模式按倍率放大 | 头像要有存在感；50px 是列表态下限 |
| 圆角 | 默认 50% 圆；`rounded-avatars` 切 10px 方圆角 | 方圆角更现代、更适合展示 |
| 网格态（`charListGrid`） | 卡片纵向排列（头像在上），宽 30% / `max-width:100px`；**隐藏描述与标签**只留头像+名字 | 网格态要“减法”：信息越少越像头像墙 |
| 列表态 | 横向排列：头像左、文字右，描述单行省略 | 描述只做一行预览，不铺满 |
| 悬停 | `background-color: var(--white30a)` 整卡浅色底 | 悬停反馈作用在**整卡**而非只有边框 |
| 收藏 | `is_fav` → 头像 `outline: 2px solid var(--golden)` + 名字变金色 | 收藏是“金色描边 + 角标”，不是普通按钮 |
| 标签 | `border-radius:5px`、1px 描边、`black30a` 底、0.1rem/0.2rem 内边距、`font-size: mainFontSize - 5%` | 标签小而密，绝不抢标题 |
| 名称层级 | `.ch_name` 粗体，辅助信息 0.6em，描述 0.8em | 字号梯度拉开：名 > 描述 > 辅助 |

**结论**：SillyTavern 的核心不是“花哨”，而是 **头像主导 + 名称强层级 + 描述单行/两行预览 + 悬停整卡反馈 + 收藏金色角标**。我们在此基础上做方头像 + 大卡片，保留信息密度但控制动作噪音。

---

## 2. 卡片解剖与尺寸

### 2.1 结构（自上而下）

```
article.dreamland-card  [.is-picked] [.is-fav]
├── header.dreamland-card-head
│   ├── button.dreamland-pick            ← 组队多选（左上角浮动，保持现有功能）
│   ├── div.dreamland-avatar             ← 64×64 方圆角；img / 首字渐变占位
│   ├── div.dreamland-card-title
│   │   ├── h3 名字 + span.dreamland-default-badge
│   │   └── p tagline（单行）
│   └── button.dreamland-star            ← 收藏星，绝对定位右上角
├── p.dreamland-card-desc                ← 2 行截断
├── div.dreamland-card-tags              ← 最多 3 个 + “+N”
└── footer.dreamland-card-actions
    ├── button 主按钮「开始对话」（flex:1）
    └── div.dreamland-card-actions-more  ← 图标行：重开/编辑/导出 JSON/导出 PNG/复制/默认/删除
```

### 2.2 尺寸规格

| 部位 | 桌面（≥1024） | 平板（641–1023） | 手机（≤640） |
|---|---|---|---|
| 卡片内边距 | 16px | 14px | 12px |
| 卡片圆角 | 14px | 14px | 12px |
| 卡片间距 | 18px | 14px | 12px |
| 头像 | 64×64，圆角 18px | 56×56，圆角 16px | 52×52，圆角 14px |
| 名字 | 16px / 600 | 15px / 600 | 15px / 600 |
| tagline | 12.5px | 12px | 12px |
| 描述 | 13px，2 行 | 13px，2 行 | 12.5px，2 行 |
| 标签 | 11px | 11px | 11px |
| 主按钮高度 | 36px | 34px | 40px（触控友好） |
| 图标按钮 | 30×30 | 30×30 | 32×32 |
| 星标热区 | 32×32 | 32×32 | 36×36 |

### 2.3 网格断点

| 断点 | 列定义 | 说明 |
|---|---|---|
| ≥1280px | `repeat(auto-fill, minmax(280px, 1fr))` | 大屏可 3–4 列 |
| 1024–1279px | `repeat(auto-fill, minmax(260px, 1fr))` | 3 列为主 |
| 768–1023px | `repeat(auto-fill, minmax(240px, 1fr))` | 2–3 列 |
| 641–767px | `repeat(2, minmax(0, 1fr))` | 固定 2 列 |
| ≤640px | `1fr`（单列） | 卡片横排：头像左、信息右 |

> 用 `auto-fill + minmax` 承担大部分自适应，再用 `@media` 在平板/手机收敛列数，避免 640px 附近出现“一列半”的怪列宽。

---

## 3. 视觉方案

### 3.1 头像：方形圆角 + 首字渐变占位

**比例**：正方形 1:1，圆角 ≈ 边长的 28%（64px → 18px），比正圆更有“头像卡”质感，也比 SillyTavern 的 50% 圆更现代。

**三种内容优先级**（沿用现有判断，不改数据）：
1. `avatar` 是 URL / data URI / `/` 开头 → `<img>`，`object-fit: cover`。
2. `avatar` 是非空短文本（emoji 等）→ 文本渲染在渐变底上。
3. 空 → 取名字首字（`Array.from(name.trim())[0]`，拉丁字母转大写），渲染在渐变底上。

**渐变占位算法（按名字哈希）**：

```ts
// 放在 Dreamland.tsx 模块顶层（纯函数，不依赖 React）
export function dreamlandAvatarHue(name: string): number {
  const key = name.trim() || '?';
  let h = 2166136261; // FNV-1a 32-bit
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % 360;
}
```

- 同一名字永远得到同一色相，改名才换色；不同角色大概率错开。
- 用 FNV-1a 而非 `charCodeAt` 求和，避免「温言 / 言温」这类同字异序撞色。
- 空名字回落 `210`（蓝），避免全黑或 NaN。

**亮/暗主题配色**（全部走 CSS 变量 + `hsl()`，暗色只覆盖变量值）：

| 主题 | 渐变起止 | 文字色 |
|---|---|---|
| 亮色 | `hsl(H 62% 90%)` → `hsl(H+34 58% 80%)` | `hsl(H 45% 30%)` |
| 暗色 | `hsl(H 34% 30%)` → `hsl(H+34 30% 20%)` | `hsl(H 40% 86%)` |

- 亮色用高明度低饱和粉彩，保证深色首字对比 ≥ 4.5:1。
- 暗色压低明度，首字转浅，避免刺眼。
- 首字 `font-size: 40%` 边长、`font-weight: 600`、`letter-spacing: .02em`。

**不引入图片素材**：所有无图占位都由 CSS 渐变 + 首字生成，零静态资源。

### 3.2 卡片本体

- 背景 `var(--card-bg)`，描边 `1px solid var(--border-color)`，圆角 14px。
- 轻微内阴影/外阴影只作氛围，不替代边框：
  - 亮色：`box-shadow: 0 1px 2px rgba(0,0,0,.04);`
  - 暗色：`box-shadow: 0 1px 2px rgba(0,0,0,.35);`

### 3.3 悬停 / 聚焦反馈

- 悬停：`translateY(-2px)` + 描边转 `var(--accent-color)` + 阴影加深：
  - 亮色 `0 8px 20px -8px rgba(0,0,0,.18)`
  - 暗色 `0 8px 20px -8px rgba(0,0,0,.55)`
- 过渡：`transform 150ms ease, border-color 150ms ease, box-shadow 150ms ease`。
- 键盘聚焦：`outline: 2px solid var(--accent-color); outline-offset: 2px;`（不要只靠 hover）。
- `@media (prefers-reduced-motion: reduce)` 下取消 `translateY`，只保留描边/阴影。

### 3.4 收藏星角标

- 位置：卡片**右上角绝对定位**（`top:10px; right:10px`），热区 32×32，图标 16px。
- 默认 `color: var(--text-muted)`、无底色；悬停 `color:#f5b301` + 轻微放大。
- 收藏态：星形填充金色 `#f5b301`，并给卡片加 `.is-fav`：
  - 头像描边 `2px solid color-mix(in srgb, #f5b301 70%, transparent)`（借鉴 SillyTavern 的金色 outline，但更克制）；
  - 星标常亮。
- 注意：星标是 `<button>`，必须 `stopPropagation`，避免触发整卡进入对话。

### 3.5 标签

- 胶囊形：`border-radius:999px`，`padding:2px 8px`，`font-size:11px`，`line-height:1.6`。
- 配色走主色软底：`background: color-mix(in srgb, var(--accent-color) 8%, transparent)`，`border:1px solid color-mix(in srgb, var(--accent-color) 20%, transparent)`，`color: var(--text-muted)`。
- 最多展示 3 个，其余折叠为 `+N` 文本（用现有 `Badge` 或纯 `<span>`，不改数据结构）。
- 暗色下软底会自动变浅色透明，无需单独写死。

### 3.6 文字层级

| 层级 | 样式 |
|---|---|
| 名字 | 16px / 600 / `--text-main`，单行 ellipsis |
| 默认徽章 | 现有 `.dreamland-default-badge` 保留，跟在名字后 |
| tagline | 12.5px / `--text-muted`，单行 ellipsis |
| 描述 | 13px / `line-height:1.6` / `--text-muted`，2 行 `-webkit-line-clamp` |
| 标签 | 11px / `--text-muted` |

---

## 4. 交互设计

### 4.1 整卡可点进入对话？

**建议：是，但只让「信息区」承担点击，动作区全部隔离。**

实现方式（二选一，推荐 A）：

- **A. 信息区按钮（推荐，最稳）**：把「头像 + 标题 + tagline」包成一个真实的 `<button className="dreamland-card-open">`，点击 → `beginChat(c)`。描述/标签保持静态文本。动作区在按钮外，天然不会误触。语义最干净，无嵌套交互。
- **B. 整卡 onClick**：`article` 加 `onClick={() => beginChat(c)}`、`role="button"`、`tabIndex={0}`、`onKeyDown`（Enter/Space），所有动作按钮 `onClick={(e) => e.stopPropagation()}`。实现快，但嵌套按钮对读屏不友好。

> 本文档的 JSX 草图采用 **A**：信息区一个 `<button>`，动作区独立。既满足“整卡可点”的体感，又不破坏可访问性。

### 4.2 动作收纳：主按钮 + 图标行

当前 8 个按钮平铺的问题：主次不分、宽度溢出。改为两层：

```
[ 开始对话（主按钮，flex:1，实心） ] [ 重开（图标） ]
[ 编辑 ][ 导出JSON ][ 导出PNG ][ 复制 ][ 默认 ][ 删除 ]   ← 图标行，ghost 样式，自动换行
```

- **主按钮**：「开始对话」唯一实心按钮，占满第一行剩余宽度；`startingId === c.id` 时显示「正在进入…」并禁用。
- **重开**：语义上是“另一种开始”，放在主按钮右侧作图标按钮，`title` 说明。
- **图标行**：编辑 / 导出 JSON / 导出 PNG / 复制 / 设为默认 / 删除，统一 30×30 ghost 图标按钮，`title` + `aria-label` 保留现有文案；`删除` 悬停转 `--danger-color`。
- **溢出策略**：
  - 桌面：图标行一行放得下（6 个 × 30px + gap ≈ 210px）。
  - 平板/手机：`flex-wrap: wrap` 自动换行；手机端主按钮独占一行，图标行居中换行。
  - 可选进阶（不默认）：用原生 `<details className="dreamland-more">` 把「导出/复制/默认/删除」收进「更多」，零依赖、零 state；但会多一次点击，故默认不用，仅列在附录。

### 4.3 组队多选

- `.dreamland-pick` 保持现有行为与 `aria-pressed`，改为**左上角浮动**（`position:absolute; top:10px; left:10px`），避免和头像抢位。
- 选中态 `.is-picked`：描边主色 + `box-shadow: 0 0 0 1px var(--accent-color)`（沿用现状）。
- 浮动按钮同样 `stopPropagation`。

---

## 5. 移动端与暗色主题

### 5.1 移动端（≤640px）

- 网格单列；卡片改为**横向布局**：头像 52px 在左，标题/描述在右，动作区在下方通栏。
- 描述保留 2 行（不要隐藏，移动端信息更宝贵）；标签保留。
- 主按钮高度 40px（触控）；图标按钮 32×32，图标行 `justify-content: center`。
- 星标热区 36×36，避免误触。
- 卡片内边距 12px，间距 12px。
- 悬停位移在触屏无意义，可只保留 `:active` 的轻微缩放（`transform: scale(.99)`）。

### 5.2 暗色主题

全站用 `:root[data-theme="dark"]`，本设计不新增主题机制，只覆盖渐变与阴影：

```css
:root[data-theme="dark"] .dreamland-avatar.is-placeholder {
  background: linear-gradient(135deg,
    hsl(var(--dl-hue) 34% 30%),
    hsl(calc(var(--dl-hue) + 34) 30% 20%));
  color: hsl(var(--dl-hue) 40% 86%);
}
:root[data-theme="dark"] .dreamland-card {
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.35);
}
:root[data-theme="dark"] .dreamland-card:hover {
  box-shadow: 0 8px 20px -8px rgba(0, 0, 0, 0.55);
}
```

- 描边、文字、主色全部沿用 `--border-color` / `--text-main` / `--text-muted` / `--accent-color`，暗色自动取 `#3f3f3f` / `#eeeeee` / `#a3a3a3` / `#ffffff`。
- 金色收藏 `#f5b301` 在暗色下依然可读，无需替换。
- 软色底统一用 `color-mix(in srgb, var(--accent-color) X%, transparent)`，暗色（白主色）会得到浅白透明，不会脏。

---

## 6. 可直接落地的 CSS 骨架

> 类名全部沿用 `dreamland-*` 前缀；不引入新依赖、不改全局 token。以下为**替换现有卡片段**的目标样式（表单/世界书/人设等其他段不动）。

```css
/* ── 角色卡网格 ───────────────────────────────── */
.dreamland-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 18px;
}

/* ── 卡片本体 ─────────────────────────────────── */
.dreamland-card {
  position: relative;               /* 星标/多选浮动锚点 */
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  background: var(--card-bg);
  border: 1px solid var(--border-color);
  border-radius: 14px;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
  transition: transform 150ms ease, border-color 150ms ease, box-shadow 150ms ease;
}

.dreamland-card:hover {
  transform: translateY(-2px);
  border-color: var(--accent-color);
  box-shadow: 0 8px 20px -8px rgba(0, 0, 0, 0.18);
}

.dreamland-card:focus-within {
  border-color: var(--accent-color);
  outline: 2px solid var(--accent-color);
  outline-offset: 2px;
}

.dreamland-card.is-picked {
  border-color: var(--accent-color);
  box-shadow: 0 0 0 1px var(--accent-color);
}

/* ── 头部：头像 + 标题 + 星标 ─────────────────── */
.dreamland-card-head {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}

/* 信息区整块作为“进入对话”热区（方案 A） */
.dreamland-card-open {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  flex: 1;
  min-width: 0;
  padding: 0;
  border: none;
  background: none;
  text-align: left;
  color: inherit;
  cursor: pointer;
  border-radius: 10px;
}
.dreamland-card-open:focus-visible {
  outline: 2px solid var(--accent-color);
  outline-offset: 2px;
}

/* ── 头像：方形圆角 + 首字渐变 ─────────────────── */
.dreamland-avatar {
  --dl-hue: 210;
  flex-shrink: 0;
  width: 64px;
  height: 64px;
  border-radius: 18px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 26px;                  /* ≈ 边长 40% */
  font-weight: 600;
  letter-spacing: 0.02em;
  overflow: hidden;
  border: 1px solid var(--border-color);
  background: color-mix(in srgb, var(--accent-color) 8%, transparent);
  color: var(--text-main);
}

.dreamland-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

/* 无图占位：按名字哈希的柔和渐变（亮色） */
.dreamland-avatar.is-placeholder {
  background: linear-gradient(
    135deg,
    hsl(var(--dl-hue) 62% 90%),
    hsl(calc(var(--dl-hue) + 34) 58% 80%)
  );
  color: hsl(var(--dl-hue) 45% 30%);
  border-color: transparent;
}

/* 收藏：头像金色描边 */
.dreamland-card.is-fav .dreamland-avatar {
  border: 2px solid color-mix(in srgb, #f5b301 70%, transparent);
}

/* ── 标题区 ───────────────────────────────────── */
.dreamland-card-title {
  min-width: 0;
  flex: 1;
}

.dreamland-card-title h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.35;
  color: var(--text-main);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dreamland-card-title p {
  margin: 2px 0 0;
  font-size: 12.5px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dreamland-default-badge {
  margin-left: 6px;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  color: var(--accent-color);
  background: color-mix(in srgb, var(--accent-color) 14%, transparent);
  vertical-align: middle;
}

/* ── 收藏星角标 ───────────────────────────────── */
.dreamland-star {
  position: absolute;
  top: 10px;
  right: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: color 150ms ease, transform 150ms ease, background 150ms ease;
}
.dreamland-star:hover {
  color: #f5b301;
  background: color-mix(in srgb, #f5b301 14%, transparent);
  transform: scale(1.08);
}
.dreamland-star.is-on {
  color: #f5b301;
}

/* ── 描述 / 标签 ──────────────────────────────── */
.dreamland-card-desc {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-muted);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.dreamland-card-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.dreamland-card-tags .badge,
.dreamland-card-tags > span {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--text-muted);
  background: color-mix(in srgb, var(--accent-color) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--accent-color) 20%, transparent);
}

/* ── 动作区：主按钮 + 图标行 ──────────────────── */
.dreamland-card-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: auto;
  padding-top: 4px;
}

.dreamland-card-actions > button:first-child {
  flex: 1 1 auto;                    /* 开始对话占满首行 */
  min-width: 120px;
}

.dreamland-card-actions-more {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  width: 100%;                       /* 图标行单独换到下一行 */
}

.dreamland-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: color 150ms ease, background 150ms ease, border-color 150ms ease;
}
.dreamland-icon-btn:hover {
  color: var(--text-main);
  background: var(--hover-bg);
  border-color: var(--border-color);
}
.dreamland-icon-btn.is-danger:hover {
  color: var(--danger-color);
  border-color: color-mix(in srgb, var(--danger-color) 40%, transparent);
  background: var(--danger-soft);
}

/* ── 组队多选浮动 ─────────────────────────────── */
.dreamland-pick {
  position: absolute;
  top: 10px;
  left: 10px;
  z-index: 1;
  width: 28px;
  height: 28px;
  /* 其余沿用现有样式 */
}

/* ── 平板 ─────────────────────────────────────── */
@media (max-width: 1023px) {
  .dreamland-grid { grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 14px; }
  .dreamland-card { padding: 14px; }
  .dreamland-avatar { width: 56px; height: 56px; border-radius: 16px; font-size: 23px; }
}

/* ── 手机 ─────────────────────────────────────── */
@media (max-width: 640px) {
  .dreamland-grid { grid-template-columns: 1fr; gap: 12px; }
  .dreamland-card { padding: 12px; border-radius: 12px; }
  .dreamland-card-head { gap: 10px; }
  .dreamland-avatar { width: 52px; height: 52px; border-radius: 14px; font-size: 21px; }

  .dreamland-card-actions > button:first-child {
    flex: 1 1 100%;
    min-height: 40px;               /* 触控友好 */
  }
  .dreamland-card-actions-more {
    justify-content: center;
  }
  .dreamland-icon-btn { width: 32px; height: 32px; }
  .dreamland-star { width: 36px; height: 36px; top: 6px; right: 6px; }
}

/* ── 暗色 ─────────────────────────────────────── */
:root[data-theme="dark"] .dreamland-card {
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.35);
}
:root[data-theme="dark"] .dreamland-card:hover {
  box-shadow: 0 8px 20px -8px rgba(0, 0, 0, 0.55);
}
:root[data-theme="dark"] .dreamland-avatar.is-placeholder {
  background: linear-gradient(
    135deg,
    hsl(var(--dl-hue) 34% 30%),
    hsl(calc(var(--dl-hue) + 34) 30% 20%)
  );
  color: hsl(var(--dl-hue) 40% 86%);
}

/* ── 降低动效偏好 ─────────────────────────────── */
@media (prefers-reduced-motion: reduce) {
  .dreamland-card,
  .dreamland-star,
  .dreamland-icon-btn { transition: none; }
  .dreamland-card:hover { transform: none; }
  .dreamland-star:hover { transform: none; }
}
```

---

## 7. JSX 结构草图

> 只重排现有节点与 class，**不新增数据字段、不改事件语义**。保留 `onToggleFavorite` / `beginChat` / `openEdit` / `exportCard` / `duplicate` / `setDefault` / `remove` / `togglePick` 原函数。

```tsx
// 模块顶层：哈希取色（纯函数）
export function dreamlandAvatarHue(name: string): number {
  const key = name.trim() || '?';
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % 360;
}

// 渲染
const isUrl = (s: string) => /^(https?:|data:|\/)/.test(s);
const firstChar = (s: string) => Array.from((s || '?').trim())[0] || '?';

{visible.map((c) => {
  const avatarText = c.avatar.trim();
  const hasImage = Boolean(avatarText) && isUrl(avatarText);
  const hasTextAvatar = Boolean(avatarText) && !hasImage;
  const hue = dreamlandAvatarHue(c.name);

  return (
    <article
      key={c.id}
      className={`dreamland-card${pickedIds.includes(c.id) ? ' is-picked' : ''}${c.favorite ? ' is-fav' : ''}`}
    >
      {/* 组队多选：浮动左上 */}
      <button
        type="button"
        className={`dreamland-pick${pickedIds.includes(c.id) ? ' is-on' : ''}`}
        onClick={(e) => { e.stopPropagation(); togglePick(c.id); }}
        title={t('选入群聊')}
        aria-label={t('选入群聊')}
        aria-pressed={pickedIds.includes(c.id)}
      >
        {pickedIds.includes(c.id) ? <Check size={13} /> : <Users size={13} />}
      </button>

      <header className="dreamland-card-head">
        {/* 信息区整块可点进入对话（方案 A） */}
        <button type="button" className="dreamland-card-open" onClick={() => beginChat(c)}>
          <div
            className={`dreamland-avatar${hasImage ? '' : ' is-placeholder'}`}
            style={{ ['--dl-hue' as string]: hue } as React.CSSProperties}
            aria-hidden="true"
          >
            {hasImage ? (
              <img src={avatarText} alt="" />
            ) : (
              <span>{hasTextAvatar ? avatarText : firstChar(c.name)}</span>
            )}
          </div>
          <div className="dreamland-card-title">
            <h3>
              {c.name}
              {c.id === defaultId && <span className="dreamland-default-badge">{t('默认')}</span>}
            </h3>
            {c.tagline && <p>{c.tagline}</p>}
          </div>
        </button>

        <button
          type="button"
          className={`dreamland-star${c.favorite ? ' is-on' : ''}`}
          onClick={(e) => { e.stopPropagation(); onToggleFavorite(c); }}
          title={c.favorite ? t('取消收藏') : t('收藏')}
          aria-label={c.favorite ? t('取消收藏') : t('收藏')}
          aria-pressed={c.favorite}
        >
          <Star size={16} fill={c.favorite ? 'currentColor' : 'none'} />
        </button>
      </header>

      {c.description && <p className="dreamland-card-desc">{c.description}</p>}

      {c.tags.length > 0 && (
        <div className="dreamland-card-tags">
          {c.tags.slice(0, 3).map((tag) => <Badge key={tag}>{tag}</Badge>)}
          {c.tags.length > 3 && <span>+{c.tags.length - 3}</span>}
        </div>
      )}

      <footer className="dreamland-card-actions">
        <Button onClick={() => beginChat(c)} disabled={startingId === c.id}>
          <MessageCircle size={16} /> {startingId === c.id ? t('正在进入…') : t('开始对话')}
        </Button>

        <div className="dreamland-card-actions-more">
          <button
            type="button" className="dreamland-icon-btn"
            onClick={() => beginChat(c, true)}
            title={t('重开一条线：新会话 + 选一条开场白')}
            aria-label={t('重开一条线：新会话 + 选一条开场白')}
            disabled={startingId === c.id}
          ><RotateCcw size={16} /></button>

          <button type="button" className="dreamland-icon-btn" onClick={() => openEdit(c)} title={t('编辑')} aria-label={t('编辑')}>
            <Pencil size={16} />
          </button>
          <button type="button" className="dreamland-icon-btn" onClick={() => void exportCard(c, 'json')} title={t('导出 JSON 角色卡')} aria-label={t('导出 JSON 角色卡')}>
            <Download size={16} />
          </button>
          <button type="button" className="dreamland-icon-btn" onClick={() => void exportCard(c, 'png')} title={t('导出 PNG 角色卡')} aria-label={t('导出 PNG 角色卡')}>
            <FileImage size={16} />
          </button>
          <button type="button" className="dreamland-icon-btn" onClick={() => duplicate(c)} title={t('复制角色')} aria-label={t('复制角色')}>
            <Copy size={16} />
          </button>
          {c.id !== defaultId && (
            <button type="button" className="dreamland-icon-btn" onClick={() => setDefault(c)} title={t('设为默认角色')} aria-label={t('设为默认角色')}>
              <Pin size={16} />
            </button>
          )}
          <button type="button" className="dreamland-icon-btn is-danger" onClick={() => remove(c)} title={t('删除')} aria-label={t('删除')}>
            <Trash2 size={16} />
          </button>
        </div>
      </footer>
    </article>
  );
})}
```

**实现注意**：
- `style={{ ['--dl-hue' as string]: hue }}` 需 `as React.CSSProperties` 断言（TS 不接受自定义属性）。
- `.dreamland-avatar` 的基础 `--dl-hue:210` 兜底，确保未设置时也有色。
- 现有 `Badge` 组件可继续用；若其内边距与设计冲突，用 `.dreamland-card-tags .badge` 覆盖，不改组件。
- `startingId === c.id` 时主按钮禁用，图标行里的“重开”也保持现有禁用逻辑。

---

## 8. 边界与验收

### 8.1 硬边界（实现时必须遵守）

1. **不改功能**：`beginChat` / `beginChat(c, true)` / `openEdit` / `exportCard` / `duplicate` / `setDefault` / `remove` / `togglePick` / `onToggleFavorite` 的调用时机与参数不变。
2. **不改数据模型**：不新增 `Character` 字段，不加后端/API/localStorage 字段；色相由名字在前端实时计算，不持久化。
3. **不引入图片素材**：占位只用 CSS 渐变 + 首字，零静态资源、零网络请求。
4. **不引入新依赖**：不加图标库/菜单库/动画库；图标沿用现有 `lucide-react`。
5. **不改全局 token / 主题机制**：只读 `--accent-color` / `--card-bg` / `--border-color` / `--text-main` / `--text-muted` / `--hover-bg` / `--danger-*`。
6. **保留 class 前缀与语义**：`dreamland-card` / `dreamland-grid` / `dreamland-avatar` 等保留；新增类也用 `dreamland-` 前缀。
7. **i18n**：优先复用现有 key；若“更多/+N”确需新文案，按当轮 i18n 所有权规则在 `zh.json` / `en.json` 同步追加（append-only），不重排。
8. **只动卡片区**：`Dreamland.tsx` 的加载 Skeleton、表单、世界书、人设、开场白弹窗等段落不动。

### 8.2 验收清单（`card-impl` 自检）

- [ ] 桌面 3–4 列、平板 2–3 列、手机单列；无横向溢出。
- [ ] 无图角色显示「首字 + 柔和渐变」，同名同色；亮/暗主题下首字对比清晰。
- [ ] 有图角色 `object-fit: cover`，不变形。
- [ ] 悬停有抬升 + 描边 + 阴影；键盘 Tab 有可见焦点环。
- [ ] 收藏星固定在右上角，点亮为金色，点击不触发进入对话。
- [ ] 组队多选按钮在左上角，选中态清晰，不误触。
- [ ] 动作区主按钮唯一实心；其余为 ghost 图标，带 `title`/`aria-label`。
- [ ] 手机端主按钮通栏、图标行居中、触控目标 ≥32px。
- [ ] 暗色下渐变、阴影、标签软底均正常。
- [ ] `prefers-reduced-motion` 下无位移动画。
- [ ] `npx tsc --noEmit`、`npx eslint src`、`npx vitest run`（从 `frontend/`）通过；未触碰 `static/`、未 build、未改版本号、未 commit。

---

## 附录 A：可选「更多」菜单（默认不采用）

若图标行仍显拥挤，可用原生 `<details>` 收纳低频动作，零依赖、零 state：

```tsx
<details className="dreamland-more">
  <summary className="dreamland-icon-btn" aria-label={t('更多操作')}>
    <MoreHorizontal size={16} />
  </summary>
  <div className="dreamland-more-menu">
    {/* 导出 JSON / 导出 PNG / 复制 / 设为默认 / 删除 */}
  </div>
</details>
```

代价是多一次点击，且 `<details>` 在卡片内的键盘焦点顺序需额外验证；因此**默认仍用图标行**，仅当后续反馈“还是太挤”时再切。

## 附录 B：参考源码索引

| 内容 | 位置 |
|---|---|
| 角色列表容器 | `public/index.html:6409` `#rm_print_characters_block` |
| 卡片模板 | `public/index.html:7232-7253` `#character_template` |
| 头像基础变量 | `public/style.css:122-126`（50px / 圆角 2px / 圆 50%） |
| 头像样式 | `public/style.css:1406-1459` |
| 卡片容器 | `public/style.css:3284-3293` `.character_select` |
| 名称/描述层级 | `public/style.css:3304-3344` `.ch_name` / `.ch_description` |
| 悬停反馈 | `public/style.css:3384-3388` `background-color: var(--white30a)` |
| 收藏态 | `public/style.css:3469-3480` 金色 outline + 金色名字 |
| 网格态 | `public/css/toggle-dependent.css:60-160` `body.charListGrid` |
| 标签样式 | `public/css/tags.css:46-64` `.tag` |
