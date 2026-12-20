import type { TableColumnDef } from './tableColumns';

/** 公共层列声明（定义在 COL_DEFAULT_ALIGN 之后；见下方 MM_COL_DEFS） */

/** 可显隐的列（check / model / act 锁定不可关，但可拖动排序） */
type ColKey = 'fingerprint' | 'rate' | 'price' | 'visibility' | 'source' | 'budget' | 'caps' | 'alias';
/**
 * 全部表格列（含锁定列）——默认渲染顺序与默认宽度对齐 Agent2API models-panel-state.ts
 * 的 COLUMNS（check / model / fingerprint / rate / pricing / visibility / source /
 * budget / caps / alias / act，顺序即默认渲染顺序）。
 *
 * `fingerprint`「行为指纹」列对齐 A2A models-cells.tsx 的 `case 'fingerprint'`：
 * 展示该 (provider, model) 最近一次固化到服务端的指纹结论（点击查看详情 / 重新检测），
 * 非对话模型显示 `—`。
 *
 * `visibility` 列与筛选档位都按 A2A 落地：后端 `ManageModel.visibility`（`"hidden"` /
 * `"shown"`，缺省 = 无判据）由 `src/model/manage.rs` 从元信息覆盖读出来，前端按
 * hidden → 不展示、shown/visible → 可见、其余 → 未声明归一，与 A2A 同一口径。
 */
export type AnyCol = 'check' | ColKey | 'model' | 'act';
const COL_ORDER: AnyCol[] = ['check', 'model', 'fingerprint', 'rate', 'price', 'visibility', 'source', 'budget', 'caps', 'alias', 'act'];
/** 列宽：弹性列对齐 Agent2API page-gateway.css（`.c-*`），**操作列回到 px 定宽**。
 *  A2A 的 act=11% 放得下是因为它操作列按钮更少更小；AIGX 是三颗按钮（测试/定价/删除），
 *  11%≈90px 装不下 ~145px 内容 → 「测试」向左溢出进映射列、真人点不到（verify 实测）。
 *  act=170px 定宽（td 内宽 150px ≥ 按钮 ~145px）；% 列之和 ≈ (表宽−act)/表宽
 *  （822px 视口下 act 170 → % 之和 79%），余量给唯一的弹性富余列 alias。见 §9。 */
/**
 * 列宽：**逐列照 Agent2API page-gateway.css 的 `.c-*`**（v3.5.1 实测值，合计 100%）：
 * check 3.5 / model 14.5 / fingerprint 9 / rate 6 / pricing 10.5 / visibility 6 /
 * source 5.5 / budget 9.5 / caps 11 / alias 16 / act 定宽 292px。
 *
 * **act 例外，用 292px 定宽**：A2A 的 act 只有「测试/指纹/删除」小按钮，8.5% 够；
 * AIGX 操作列是「测试 / 指纹检测 / 查看定价关联」三颗文字按钮 + 自定义删除图标
 * （约 268px，另加 td 横向 padding 20px），百分比会让内容向左溢出进映射列。
 * 其余列的超宽部分由 `.mm-table-wrap` 横向滚动兜住 —— 与 A2A「列宽是绝对量、
 * 装不下就滚」同一条取舍（见 ui/table-columns.js 模块头）。
 */
export const COL_DEFAULT_W: Record<AnyCol, string> = {
  check: '3.5%',
  model: '14.5%',
  // 行为指纹（对齐 A2A：model 之后紧邻；宽度取 9%，从 alias 里让出同等份额保持合计 91.5%）
  fingerprint: '9%',
  rate: '6%',
  price: '10.5%',
  visibility: '6%',
  source: '5.5%',
  budget: '9.5%',
  caps: '11%',
  alias: '16%',
  // 唯一不由 A2A 数值决定的列：A2A 的 act 只有「测试/指纹/删除」三颗小按钮，8.5% 够用；
  // AIGX 为「测试 / 指纹检测 / 查看定价关联」三颗文字按钮 + 自定义删除图标，约 268px，
  // 加上 td 横向 padding 20px 需 ≥288px；不够会让内容向左溢出进映射列（Playwright 报
  // subtree intercepts pointer events）。这里用 292px 定宽：桌面端装得下、窄屏由
  // .mm-table-wrap 横向滚动兜住（移动端卡片内按钮换行并放大到 44px 触控目标）。
  act: '292px',
};
/** 锁定列：恒显示（表不能没有勾选框 / 模型名 / 操作），但可参与拖序 */
const LOCKED_COLS: AnyCol[] = ['check', 'model', 'act'];
/** 列设置面板显示的列名（锁定列也要有名字） */
const COL_PANEL_LABEL: Record<AnyCol, string> = {
  check: '选择',
  model: '上游模型',
  fingerprint: '行为指纹',
  rate: '倍率',
  price: '计价',
  visibility: '可见性',
  source: '来源',
  budget: '上下文 / 输出',
  caps: '能力',
  alias: '模型映射',
  act: '操作',
};

/** 列对齐三档（对齐 Agent2API table-col-settings 的 ALIGNS） */
export type Align = 'left' | 'center' | 'right';
/** 各列的默认对齐 = 现有 CSS 的观感（勾居中，其余左对齐），视觉不突变 */
export const COL_DEFAULT_ALIGN: Record<AnyCol, Align> = {
  check: 'center',
  model: 'left',
  fingerprint: 'left',
  rate: 'left',
  price: 'left',
  visibility: 'left',
  source: 'left',
  budget: 'left',
  caps: 'left',
  alias: 'left',
  // A2A 的 act 列 align: 'right'（表头 `className='r'`、单元格 cellClass 透传）
  act: 'right',
};

/** 公共层列声明：默认宽沿用 COL_DEFAULT_W（px 列参与列宽拖拽记忆，百分比列不参与） */
export const MM_COL_DEFS: TableColumnDef[] = COL_ORDER.map((key) => {
  const raw = COL_DEFAULT_W[key];
  const px = raw.endsWith('px') ? Number(raw.slice(0, -2)) : undefined;
  return {
    key,
    label: COL_PANEL_LABEL[key],
    align: COL_DEFAULT_ALIGN[key],
    ...(px != null && Number.isFinite(px) ? { width: px } : {}),
    ...(LOCKED_COLS.includes(key) ? { locked: true } : {}),
  };
});
