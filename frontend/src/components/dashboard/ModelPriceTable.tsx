/**
 * 用户侧模型价格表（业主原话：「用户的角度登陆后我都没看每个模型的价格呀」）。
 *
 * ## 数据从哪来（不新建路由，理由写在这里免得后人再造一条）
 *
 * 后端**已有** `GET /api/models/available`（`channels.rs::handle_available_models`，
 * 走 `verify_user`，登录即读），它比 `/v1/models` 多带价格。三个口径要点：
 *
 * 1. **清单本身就等于「能用的模型」**：该端点过 `retain_priced_models`，而它与
 *    数据面门禁 `ensure_model_priced` **同一判据**（`pricing_store.get_price(..).is_some()`）。
 *    所以「表里没有某模型」= 「调它会被拒」（`model_not_priced`），这正是用户要的
 *    真实可售清单 —— 未定价的模型不显示，也**绝不替它编价格**。
 * 2. **免费模型是「有定价、按 0 计费」**（`price_type = "free"`），与「未定价」不同：
 *    它会出现在清单里，价格列显示「免费」而不是 0 —— 0 会让用户以为「填错了」。
 *    token 型但输入/输出全 0 且无缓存价的模型同样按 0 计费，也显示「免费」。
 * 3. **按次计价**（`price_type = "count"`）时以 `count_price`（CNY/次）为准；
 *    未配置时显示「按固定额度」（与 /pricing 同口径，不回退 `input_price`）。
 *    `output_price` 不参与计费，不能把两个数并排当「输入/输出单价」展示。
 *
 * ## 单位（2026-12 重标定后）
 *
 * 后端 `price_input` / `price_output` / `price_cache` 现为 **CNY / 百万 token**
 * （`count` 型为 **CNY / 次**），与界面口径一致。因此这里**直接展示原值**：
 * 不 ×1000、不 ×汇率。币种符号恒为 **¥**（价格本就是人民币）。
 * 后端仍随清单下发 `price_unit:'cny_per_million'` / `fx_usd_cny`，本表保守读取但
 * **不再参与换算**（`fx` 参数保留仅为兼容调用方签名，不再使用）。
 */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../api';
import { Button, EmptyState, Loading } from '../ui';
import { formatPriceNumber } from '../../lib/pricingUnits';
import type { ModelInfo } from '../../types';
import './ModelPriceTable.css';

/** 价格条目的计价方式（后端 `price_type` 的三态，`ModelPrice::is_free` 同源） */
type PriceType = 'token' | 'count' | 'free';

/** `/api/models/available` 的价格字段（后端 json! 逐字给出；老后端可能没有） */
interface PricedModel extends ModelInfo {
  price_input?: number;
  price_output?: number;
  price_cache?: number | null;
  /** 按次价（CNY / 次）：count 型模型按次套餐的真实计费依据；未配置为 null */
  count_price?: number | null;
  price_type?: string;
}

/** 把一行模型规整成可展示的价格读数（纯函数，单测直接喂）。
 *
 * 单位已是 CNY / 百万（count 为 CNY/次），直接展示原值，不做任何换算。
 * `_fx` 参数保留仅为兼容既有调用签名，已不参与计算。
 *
 * `billingMode` 决定 count 型模型展示哪套每次价（PP-02）：
 * - `token`（按量套餐）：数据面对 count 型恒按 `price_input/次` 扣 → 展示按量每次价；
 * - `count`（按次套餐）：优先 `count_price`，未配置 → 「按固定额度」。
 */
export function priceRowOf(
  m: PricedModel,
  _fx: number,
  billingMode: 'token' | 'count' = 'token',
): {
  /** 计价方式（未知/缺省按 token，与后端 `default_price_type` 一致） */
  type: PriceType;
  /** 界面单位符号：恒为 ¥（价格本就是人民币） */
  currency: string;
  /** 输入价（每百万 token；按次计价时为 null） */
  input: string;
  /** 输出价（每百万 token；按次计价时为 null） */
  output: string;
  /** 缓存读价（每百万 token；未配置为 null —— 不是 0） */
  cache: string | null;
  /** 按次计价的单价（每次调用；count 套餐口径） */
  perCall: string | null;
  /** count 型在按量套餐下的每次价（= price_input，元/次） */
  perCallVolume: string | null;
  /** 当前用户套餐下 count 型实际每次价（null = 按固定额度） */
  perCallEffective: string | null;
  /** 该行是否按 0 计费（免费） */
  free: boolean;
} {
  const raw = (m.price_type ?? 'token').toLowerCase();
  // 值域收敛到三态：后端 `upsert_price` 已拒未知值（`pricing/mod.rs` 有校验），
  // 这里兜的是「老后端/脏数据」——未知值按 token 展示而不是显示成「免费」。
  const type: PriceType = raw === 'free' ? 'free' : raw === 'count' ? 'count' : 'token';
  const currency = '¥';

  if (type === 'free') {
    return {
      type,
      currency,
      input: '0',
      output: '0',
      cache: null,
      perCall: null,
      perCallVolume: null,
      perCallEffective: null,
      free: true,
    };
  }
  if (type === 'count') {
    // 按次：`count_price`（CNY/次）是 count 套餐价；按量套餐则按 `price_input/次` 扣。
    const cp = m.count_price;
    const perCall =
      cp != null && Number.isFinite(Number(cp)) && Number(cp) >= 0
        ? formatPriceNumber(Number(cp))
        : null;
    const inputNum = Number(m.price_input ?? 0);
    const perCallVolume = Number.isFinite(inputNum)
      ? formatPriceNumber(inputNum)
      : null;
    return {
      type,
      currency,
      input: '',
      output: '',
      cache: null,
      perCall,
      perCallVolume,
      perCallEffective: billingMode === 'count' ? perCall : perCallVolume,
      free: false,
    };
  }
  const inputNum = Number(m.price_input ?? 0);
  const outputNum = Number(m.price_output ?? 0);
  // 缓存价与 /pricing 同口径：null 与 0 都视为「未配置」（显示「—」），不显示 ¥0。
  const cacheNum = m.price_cache == null ? null : Number(m.price_cache);
  const cache =
    cacheNum != null && Number.isFinite(cacheNum) && cacheNum > 0
      ? formatPriceNumber(cacheNum)
      : null;
  // token 型输入/输出全 0 且无缓存价 = 实际按 0 计费（有定价条目、价格为零）。
  // 展示为「免费」而不是 ¥0，避免客户误以为价格填错或模型不可用。
  // **双计价例外**：token 价全 0 但配了正按次价（count_price > 0）的模型不是
  // 免费 —— 按次套餐仍会扣费，标「免费」会误导客户。
  const countNum = m.count_price == null ? 0 : Number(m.count_price);
  const free =
    inputNum === 0 && outputNum === 0 && cache == null && !(Number.isFinite(countNum) && countNum > 0);
  return {
    type,
    currency,
    input: formatPriceNumber(inputNum),
    output: formatPriceNumber(outputNum),
    cache,
    perCall: null,
    perCallVolume: null,
    perCallEffective: null,
    free,
  };
}

/** 价格表本体：按模型名搜索 + 排序 + 单位说明。登录用户可见（未定价模型已在后端剔除）。 */
export default function ModelPriceTable(): JSX.Element {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');

  const modelsQ = useQuery({
    queryKey: ['models', 'available', 'price-table'],
    queryFn: async () => {
      const res = await api.listModels();
      return {
        rows: (Array.isArray(res?.data) ? res.data : []) as PricedModel[],
        // 当前用户计费类型（后端顶层字段；旧后端缺失按按量降级）
        billingMode: (res?.user_billing_mode === 'count' ? 'count' : 'token') as
          | 'token'
          | 'count',
      };
    },
    staleTime: 60_000,
  });

  const rows = useMemo<PricedModel[]>(() => modelsQ.data?.rows ?? [], [modelsQ.data]);
  const billingMode = modelsQ.data?.billingMode ?? 'token';

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q
      ? rows.filter((m) => m.id.toLowerCase().includes(q) || (m.owned_by ?? '').toLowerCase().includes(q))
      : rows;
    // 稳定排序：先按供应商（同家模型聚在一起），再按名字 —— 用户找「我惯用的那家」
    // 比按字母翻全表快。名字比较用 localeCompare 让 `GLM-4` / `glm-4` 相邻。
    return [...list].sort(
      (a, b) =>
        (a.owned_by ?? '').localeCompare(b.owned_by ?? '') || a.id.localeCompare(b.id),
    );
  }, [rows, query]);

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 10 }}>
        <input
          className="input"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('搜索模型或供应商')}
          aria-label={t('搜索模型或供应商')}
          style={{ maxWidth: 280 }}
        />
        <span className="docs-note" style={{ margin: 0 }}>
          {t('单位：¥ / 百万 Token（按次计价的模型显示每次价格）')}
        </span>
      </div>

      {modelsQ.isPending ? (
        <Loading text={t('加载模型价格')} />
      ) : modelsQ.isError ? (
        <EmptyState
          message={t('价格表加载失败')}
          action={<Button size="sm" onClick={() => void modelsQ.refetch()}>{t('重试')}</Button>}
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          message={
            query
              ? t('没有匹配「{{q}}」的模型', { q: query })
              : t('暂无可用模型：管理员尚未为任何模型配置价格')
          }
        />
      ) : (
        <>
          <p className="docs-note" style={{ marginTop: 0 }}>
            {t('只列出已定价的模型 —— 未定价的模型调用会被拒绝（错误码 model_not_priced），因此不在此表且不提供报价。')}
          </p>
          <div className="table-wrapper mpt-wrap">
            <table className="top-rank-table mpt-table" style={{ width: '100%' }}>
              <colgroup>
                <col className="mpt-col-model" />
                <col className="mpt-col-supplier" />
                <col className="mpt-col-price" />
                <col className="mpt-col-price" />
                <col className="mpt-col-cache" />
                <col className="mpt-col-mode" />
              </colgroup>
              <thead>
                <tr>
                  <th>{t('模型')}</th>
                  <th>{t('供应商')}</th>
                  <th className="num">{t('输入价')}</th>
                  <th className="num">{t('输出价')}</th>
                  <th className="num">{t('缓存读价')}</th>
                  <th>{t('计价方式')}</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((m) => {
                  const p = priceRowOf(m, 1, billingMode);
                  return (
                    <tr key={m.id}>
                      <td className="mpt-c-model" data-col={t('模型')} title={m.id}>
                        {m.id}
                      </td>
                      <td
                        className="mpt-c-supplier"
                        data-col={t('供应商')}
                        title={m.owned_by || undefined}
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {m.owned_by || '—'}
                      </td>
                      {p.type === 'count' ? (
                        <>
                          <td className="num" colSpan={2} data-col={`${t('输入价')} / ${t('输出价')}`}>
                            {p.perCallEffective == null ? (
                              <span>{t('按固定额度')}</span>
                            ) : (
                              <>
                                {p.currency}
                                {p.perCallEffective}
                                <span className="pct-hint"> /{t('次')}</span>
                              </>
                            )}
                            <span className="pct-hint">
                              {' '}
                              · {billingMode === 'count' ? t('按次套餐') : t('按量套餐')}
                            </span>
                          </td>
                          <td className="num" data-col={t('缓存读价')}>—</td>
                        </>
                      ) : p.free ? (
                        <td className="num" colSpan={3} data-col={`${t('输入价')} / ${t('输出价')}`}>
                          {t('免费')}
                        </td>
                      ) : (
                        <>
                          <td className="num" data-col={t('输入价')}>
                            {p.currency}
                            {p.input}
                          </td>
                          <td className="num" data-col={t('输出价')}>
                            {p.currency}
                            {p.output}
                          </td>
                          <td className="num" data-col={t('缓存读价')}>
                            {p.cache == null ? '—' : `${p.currency}${p.cache}`}
                          </td>
                        </>
                      )}
                      <td data-col={t('计价方式')}>
                        {t(p.free && p.type !== 'free' ? '免费' : modelPriceTagLabel(p.type))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="docs-note">
            {t('行数为 {{n}}：这份清单与网关实际可调用的模型一致（同一判据剔除未定价项）。', {
              n: filtered.length,
            })}
          </p>
        </>
      )}
    </div>
  );
}

/** 计价方式的中文键（值域只这三种，集中一处便于 i18n 扫描与新增时两处同改） */
function modelPriceTagLabel(type: PriceType): string {
  return type === 'free' ? '免费' : type === 'count' ? '按次' : '按 Token';
}