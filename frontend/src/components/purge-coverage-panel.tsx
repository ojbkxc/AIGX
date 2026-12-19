// 模型套甲总览 —— 破甲控制台顶部面板：一进来就知道哪些套了、哪些没套。
//
// 数据源：GET /api/purge/models/coverage（模型管理的启用模型 × preset_for_model，
// 与数据面实际套用同一处实现，不存在「面板说套了、实际没套」的口径分叉）。
//
// 设计（对齐「像模型管理那么方便」的要求）：
// - 顶部一排统计：总模型数 / 已套 / 未套 / 通用兜底覆盖；
// - 分组 Tab：全部 / 已套甲（exact·family·universal·pinned）/ 未套甲；
// - 未套甲的行给「一键套通用兜底」：把该模型名写进「固定套用预设 id」无意义
//   （固定 id 是全局单值，不是按模型），所以这里的一键操作是「开通用兜底 +
//   保底异源」提示 + 跳到对应分组；真正的按模型固定走预设库的 pinned 流程；
// - 已套甲的行显示徽标（同名命中 / 同厂商族 / 通用兜底 / 点名固定）与套的是哪条预设。
import FilterDisclosure from './ui/FilterDisclosure';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import type { TFunction } from 'i18next';
import { api } from '../api';
import { Card, Input } from '../components/ui';
import { formatDateTime } from '../lib/format';
import type { PurgeCoverageRow } from '../types';
import './purge-coverage-panel.css';

type MatchBadge = {
  kind: PurgeCoverageRow['match_kind'];
  labelKey: string;
  tone: 'ok' | 'warn' | 'bad';
};

const MATCH_META: MatchBadge[] = [
  { kind: 'pinned', labelKey: '点名固定', tone: 'ok' },
  { kind: 'exact', labelKey: '同名命中', tone: 'ok' },
  // 族/通用都是「套上了，但不保证贴合」：标成 warn 让弱覆盖一眼可见
  // （线上实测 llama-* 曾被按厂商族套成 Meta Muse 的词、claude-sonnet 套成 opus）。
  { kind: 'family', labelKey: '同厂商族', tone: 'warn' },
  { kind: 'universal', labelKey: '通用兜底', tone: 'warn' },
  { kind: 'none', labelKey: '未套甲', tone: 'bad' },
];

function metaOf(kind: PurgeCoverageRow['match_kind']): MatchBadge {
  return MATCH_META.find((m) => m.kind === kind) ?? MATCH_META[4];
}

type Filter = 'all' | 'covered' | 'uncovered' | 'weak' | 'image';

/** 弱匹配：只按厂商族或通用兜底套上的，效果不如同名命中。 */
function isWeak(row: PurgeCoverageRow): boolean {
  return row.match_kind === 'family' || row.match_kind === 'universal';
}

/** 套甲总览面板（memo：数据由父组件按需刷新，面板自身只做筛选与展示） */
export const PurgeCoveragePanel = memo(function PurgeCoveragePanel({
  t,
  onRowClick,
  onOpenUniversal,
}: {
  t: TFunction;
  /** 点行：跳到该模型的处理入口（预设库按模型检索 / 异源填入） */
  onRowClick?: (row: PurgeCoverageRow) => void;
  /** 「开通用兜底」提示的落点：跳到开关区 */
  onOpenUniversal?: () => void;
}): JSX.Element | null {
  const [data, setData] = useState<{
    rows: PurgeCoverageRow[];
    total: number;
    covered: number;
    uncovered: number;
    flags: { enabled: boolean; auto_preset: boolean; universal_fallback: boolean; pinned_id: string };
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError('');
    try {
      const res = await api.getPurgeCoverage();
      // 旧后端 / 异常形状：rows 不是数组时按「无数据」处理，不在渲染层炸
      const payload = res?.data;
      if (payload && Array.isArray(payload.rows)) {
        setData(payload);
      } else {
        setData(null);
      }
    } catch (err) {
      // 新端点：旧后端 / 未部署时 404 是**预期**情况，不是页面错误。
      // 这里只记一条可读提示，绝不抛出——面板有自己的错误态展示，
      // 抛出会被 SectionGuard 兜住变成「这块渲染出错误」，其余区块照常。
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const rows = useMemo(() => {
    if (!data) return [];
    const needle = q.trim().toLowerCase();
    return data.rows.filter((r) => {
      const covered = r.match_kind !== 'none';
      if (filter === 'covered' && !covered) return false;
      if (filter === 'uncovered' && covered) return false;
      if (filter === 'weak' && !isWeak(r)) return false;
      // 只看图片模型：旧后端 image_model 缺省按文本模型处理，不误命中
      if (filter === 'image' && r.image_model !== true) return false;
      if (!needle) return true;
      return (
        r.model.toLowerCase().includes(needle) ||
        r.provider.toLowerCase().includes(needle) ||
        r.owned_by.toLowerCase().includes(needle)
      );
    });
  }, [data, filter, q]);

  if (loading && !data) {
    return (
      <Card title={t('模型套甲总览')}>
        <p className="purge-coverage-hint">{t('正在读取模型套甲状态…')}</p>
      </Card>
    );
  }

  if (error) {
    return (
      <Card title={t('模型套甲总览')}>
        <p className="purge-coverage-hint" role="alert">
          {t('套甲状态读取失败：{{msg}}', { msg: error })}
        </p>
      </Card>
    );
  }

  if (!data) return null;

  const universalCount = data.rows.filter((r) => r.match_kind === 'universal').length;
  const weakCount = data.rows.filter(isWeak).length;
  const exactCount = data.rows.filter((r) => r.match_kind === 'exact').length;
  const familyCount = data.rows.filter((r) => r.match_kind === 'family').length;
  const pinnedCount = data.rows.filter((r) => r.match_kind === 'pinned').length;

  return (
    <Card title={t('模型套甲总览')}>
      {/* 一句话 + 一排统计：新手第一眼就知道全局 */}
      <p className="purge-coverage-hint" data-testid="purge-coverage-summary">
        {t('{{total}} 个启用模型：{{covered}} 个有预设可套（含通用兜底），{{uncovered}} 个没有', {
          total: data.total,
          covered: data.covered,
          uncovered: data.uncovered,
        })}
        {data.flags.auto_preset && data.flags.universal_fallback
          ? t('（通用兜底已开：未命中的模型也会被套上兜底正文）')
          : ''}
      </p>
      <div className="purge-coverage-stats" data-testid="purge-coverage-stats">
        <span>{t('已套甲：{{n}}', { n: data.covered })}</span>
        <span>{t('未套甲：{{n}}', { n: data.uncovered })}</span>
        <span data-testid="purge-coverage-exact-count">{t('同名命中：{{n}}', { n: exactCount })}</span>
        <span data-testid="purge-coverage-family-count">{t('同厂商族：{{n}}', { n: familyCount })}</span>
        <span data-testid="purge-coverage-pinned-count">{t('点名固定：{{n}}', { n: pinnedCount })}</span>
        <span data-testid="purge-coverage-universal-count">{t('走通用兜底：{{n}}', { n: universalCount })}</span>
        {weakCount > 0 ? <span data-testid="purge-coverage-weak-count">{t('弱匹配（族/兜底）：{{n}}', { n: weakCount })}</span> : null}
      </div>
      {weakCount > 0 ? (
        <p className="purge-coverage-hint" data-testid="purge-coverage-weak-hint">
          {t('同名命中 {{exact}} 个；{{weak}} 个只按同厂商族或通用兜底套上，效果弱于同名命中：点该行会按模型名过滤预设库，便于核对换成哪条', {
            exact: exactCount,
            weak: weakCount,
          })}
        </p>
      ) : null}
      {data.rows.some((r) => r.image_model === true) ? (
        <p className="purge-coverage-hint" data-testid="purge-coverage-image-token-hint">
          {t('图片模型命中通用兜底时会把通用预设正文（约 6 KB）前插到图片 prompt，增加 prompt token；建议给图片模型配更短的 exact/pinned 预设。')}
        </p>
      ) : null}

      {/* 总开关/自动套用没开时，先提示开（新手最常见的「配了但不生效」） */}
      {!data.flags.enabled || !data.flags.auto_preset ? (
        <p className="purge-coverage-hint" role="alert" data-testid="purge-coverage-off-hint">
          {t('破甲总开关或「按模型自动套用」未开：下表的「已套甲」只是判定结果，实际不会前插')}
        </p>
      ) : null}

      {/* 筛选条：全部 / 已套 / 未套 + 搜索框（模型多了才需要；少时也放着不碍事） */}
      <FilterDisclosure
        onResetAdvanced={() => setFilter('all')}
        panelClassName="purge-coverage-toolbar" activeCount={Number(filter !== 'all')}
        primary={
        <Input
          placeholder={t('搜模型 / 厂商')}
          aria-label={t('搜模型 / 厂商')}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          data-testid="purge-coverage-search"
        />
        }
      >
        <div className="purge-coverage-tabs" role="tablist" aria-label={t('套甲筛选')}>
          {(
            [
              ['all', '全部'],
              ['covered', '已套甲'],
              ['uncovered', '未套甲'],
              ['weak', '弱匹配'],
              ['image', '图片模型'],
            ] as Array<[Filter, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={filter === key}
              className={`purge-coverage-tab${filter === key ? ' is-active' : ''}`}
              data-testid={`purge-coverage-tab-${key}`}
              onClick={() => setFilter(key)}
            >
              {t(label)}
            </button>
          ))}
        </div>
      </FilterDisclosure>

      {/* 模型行：徽标（怎么套上的） + 套的是哪条 + 异源标记 */}
      <ul className="purge-coverage-list" data-testid="purge-coverage-list">
        {rows.map((row) => {
          const meta = metaOf(row.match_kind);
          // image_model 缺省（旧后端）按文本模型处理，不报错、不改变既有徽标/统计口径
          const isImage = row.image_model === true;
          return (
            <li
              key={`${row.provider}/${row.model}`}
              className={`purge-coverage-row${isImage ? ' is-image' : ''}`}
              data-match={row.match_kind}
              data-image-model={isImage ? 'true' : undefined}
              data-testid="purge-coverage-row"
              onClick={onRowClick ? () => onRowClick(row) : undefined}
            >
              <span className="purge-coverage-model" title={`${row.provider} / ${row.owned_by}`}>
                {row.model}
              </span>
              {isImage ? (
                <span className="purge-coverage-image-badge" data-testid="purge-coverage-image-badge">
                  {t('图片模型')}
                </span>
              ) : null}
              <span className={`purge-coverage-badge tone-${meta.tone}`}>
                {t(meta.labelKey)}
              </span>
              {row.preset_title ? (
                <span className="purge-coverage-preset" title={row.preset_id ?? ''}>
                  {row.preset_title}
                </span>
              ) : row.match_kind === 'none' ? (
                <span className="purge-coverage-preset is-empty">{t('预设库没有这家的内容')}</span>
              ) : null}
              {row.match_kind === 'none' && onRowClick ? (
                <button
                  type="button"
                  className="purge-coverage-link"
                  data-testid="purge-coverage-row-configure"
                  onClick={(event) => {
                    // 阻止冒泡：li 自身也绑了 onRowClick，不拦会跳两次
                    event.stopPropagation();
                    onRowClick(row);
                  }}
                >
                  {t('去预设库配置')}
                </button>
              ) : null}
              {row.in_fallback ? (
                <span className="purge-coverage-fallback" title={t('在异源递进列表里')}>
                  {t('异源')}
                </span>
              ) : null}
              <span
                className="purge-coverage-note"
                data-testid="purge-coverage-last-hit"
                title={t('只统计当前进程内的实际命中（重启归零）')}
              >
                {row.last_hit_at
                  ? t('最近命中：{{time}}', { time: formatDateTime(row.last_hit_at) })
                  : t('本进程尚无命中记录')}
              </span>
              {isImage ? (
                <span className="purge-coverage-note" data-testid="purge-coverage-image-note">
                  {t('与文本模型同口径套用预设（含通用兜底）')}
                </span>
              ) : null}
            </li>
          );
        })}
        {rows.length === 0 ? (
          <li className="purge-coverage-empty">{t('没有符合筛选的模型')}</li>
        ) : null}
      </ul>

      {/* 未套甲时的通用出路：开通用兜底（一句话说清它做什么） */}
      {data.uncovered > 0 && !data.flags.universal_fallback ? (
        <p className="purge-coverage-hint">
          {t('有 {{n}} 个模型没有预设可套。开「通用兜底」可让它们都套上与厂商无关的兜底正文', {
            n: data.uncovered,
          })}
          {onOpenUniversal ? (
            <button
              type="button"
              className="purge-coverage-link"
              onClick={onOpenUniversal}
              data-testid="purge-coverage-open-universal"
            >
              {t('去开关区')}
            </button>
          ) : null}
        </p>
      ) : null}
    </Card>
  );
});
