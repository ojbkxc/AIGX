// PresetsSection —— 破甲控制台「预设库」分区。
//
// 从 pages/PurgeConsole.tsx 拆出：这一块自带列表/筛选/分页/详情/覆盖确认
// 的完整状态，与页面其余部分只通过 props 交互（跳转锚点、应用回调、快照）。
import FilterDisclosure from './ui/FilterDisclosure';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { presetApplyNeedsConfirm } from '../pages/PurgeConsole';
import type { TFunction } from 'i18next';
import { api } from '../api';
import { Button, Card, Input, SkeletonList } from '../components/ui';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import { copyText } from '../lib/clipboard';
import { coverageLine, presetCoverage, virtualWindow } from './purge-presets';
import {
  findBodySnippet,
  noteRecentPreset,
  readPresetFilter,
  readRecentPresets,
  skillOverwriteMessage,
  writePresetFilter,
} from '../lib/purge-logic';
import type {
  PurgePresetBrief,
  PurgePresetDetail,
  PurgePresetList,
} from '../types';

/** 列表条目 + `model_match`（后端 PresetMatch 的 snake_case 投影） */
type PresetBriefWithMatch = PurgePresetBrief & {
  model_match?: 'exact' | 'vendor' | 'universal' | 'mismatch' | 'unknown' | null;
  body_match?: boolean | null;
};

export const PresetsSection = memo(function PresetsSection({
  t,
  focusFixTarget,
  addToast,
  onApplyTemplate,
  onSkillWritten,
  currentTemplates,
  existingSkills,
  masterEnabled,
  autoPresetOn,
  defaultModelHint,
}: {
  t: TFunction;
  /** 页内跳转（滚动到锚点并高亮）：由页面注入，组件不自己实现 */
  focusFixTarget: (anchor: string) => void;
  addToast: (message: string, type?: 'success' | 'error' | 'warning') => void;
  onApplyTemplate: (name: string, text: string) => void;
  onSkillWritten: () => void;
  /** 草稿里的现有模板（覆盖同名时先确认） */
  currentTemplates?: Array<{ name: string; text: string }>;
  /** 技能目录里已有的技能名（写同名 SKILL.md 前先确认，后端是直接覆盖） */
  existingSkills?: Array<{ name: string }>;
  /** 总开关（命中率那一行要说清「关了所以谁都不套」） */
  masterEnabled: boolean;
  /** 「按模型自动套用」开关（同上） */
  autoPresetOn: boolean;
  /**
   * 页面已拿到的生效模型（`GET /api/purge` 的 `main_model`，与体检同一出处）。
   *
   * 为什么优先用它而不是再拉一次 `/api/limits`：后端决定「套不套预设」用的就是
   * 这个值（`preset_for_model(model, …)`），拿它做匹配就是**同一个口径**；
   * 而 `/api/limits` 的 `defaultModel` 是「客户端兼容」那一栏的值，可能空着。
   * 首屏只为这一件事多发一条请求，也就没有意义了。
   */
  defaultModelHint?: string;
}): JSX.Element {
  // 筛选条件跨刷新保留（运维常按某厂商反复查；刷新归零等于每次重打）
  const initialFilter = readPresetFilter((k) => window.localStorage.getItem(k));
  const [q, setQ] = useState(initialFilter.q);
  const [debouncedQ, setDebouncedQ] = useState(initialFilter.q);
  const [vendor, setVendor] = useState(initialFilter.vendor);
  const [list, setList] = useState<PurgePresetList | null>(null);
  // 「最近用过」的预设 id：只做标记，不参与筛选/分页（后端不认识这份表）
  const [recentIds, setRecentIds] = useState<string[]>(() =>
    readRecentPresets((k) => window.localStorage.getItem(k)),
  );
  const noteRecent = useCallback((id: string): void => {
    setRecentIds((prev) =>
      noteRecentPreset(
        prev,
        id,
        (k, v) => window.localStorage.setItem(k, v),
        (k) => window.localStorage.removeItem(k),
      ),
    );
  }, []);

  // 筛选变化即落盘（写失败静默；本会话内筛选照常工作）
  useEffect(() => {
    writePresetFilter(
      { q, vendor },
      (k, v) => window.localStorage.setItem(k, v),
      (k) => window.localStorage.removeItem(k),
    );
  }, [q, vendor]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<PurgePresetDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  /** 同步并发判据（state 异步，连点会穿透） */
  const busyRef = useRef<string | null>(null);
  /** 待确认的覆盖（同名模板正文不同；null = 无待确认） */
  const [confirmOverwrite, setConfirmOverwrite] = useState<
    { id: string; name: string; text: string } | null
  >(null);
  /** 技能覆盖确认弹窗（替代原生 window.confirm） */
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  /**
   * 当前生效模型（后端判定「套不套预设」用的那个值）。
   *
   * 两条来源，**按信任顺序**取：
   * 1. `defaultModelHint`（`GET /api/purge` 的 `main_model`）——与后端
   *    `preset_for_model(model, …)`、体检、异源推荐**同一出处**，进了页面就有了；
   * 2. 单独拉 `GET /api/limits` 的 `defaultModel`（「客户端兼容」栏）——只在
   *    `main_model` 缺失（旧后端）时才发这一条，且失败不回退成空串之外的任何猜测。
   *
   * 为什么要这条改造：老版本进页面无条件发 `/api/limits`，只为拿一个模型名；
   * 而 `GET /api/purge` 已经带着同一个值（还更权威）。首屏少一条请求。
   */
  const [defaultModel, setDefaultModel] = useState(() => (defaultModelHint ?? '').trim());
  /** 生效模型是否已定（列表首屏就带 model，而不是先发一次不带的再补发） */
  const [modelReady, setModelReady] = useState(() => Boolean((defaultModelHint ?? '').trim()));

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQ(q.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [q]);

  // `main_model` 变化（换默认模型 / 保存后刷新）→ 直接对齐，不再打请求
  useEffect(() => {
    const hint = (defaultModelHint ?? '').trim();
    if (!hint) return;
    setDefaultModel(hint);
    setModelReady(true);
  }, [defaultModelHint]);

  // 只有缺 `main_model`（旧后端）时才补拉 /api/limits，且只拉一次
  useEffect(() => {
    if (modelReady) return;
    let alive = true;
    void (async () => {
      try {
        const res = await api.getLimits();
        if (!alive) return;
        const d = res?.data as Record<string, unknown> | undefined;
        setDefaultModel(String(d?.defaultModel ?? '').trim());
      } catch {
        // 取不到就不带 model 参数，列表退回「不按模型过滤」的原口径
      } finally {
        if (alive) setModelReady(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, [modelReady]);

  // 列表：搜索词 / 厂商 / 默认模型变化时重拉（不传 limit，用后端默认 50）
  useEffect(() => {
    if (!modelReady) return;
    let alive = true;
    setLoading(true);
    void (async () => {
      try {
        const res = await api.listPurgePresets({
          q: debouncedQ || undefined,
          vendor: vendor || undefined,
          // 只在有值时带 model：默认模型为空串（未配置）时不传，后端按未过滤处理
          model: defaultModel || undefined,
        });
        if (!alive) return;
        if (!res.success || !res.data) throw new Error('list failed');
        setList(res.data);
      } catch {
        if (alive) addToast(t('预设列表加载失败'), 'error');
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [addToast, debouncedQ, defaultModel, modelReady, t, vendor]);

  /** 加载更多：按当前已加载条数作为 offset 拉下一页并追加（total 以服务端为准） */
  const loadMorePresets = useCallback(async (): Promise<void> => {
    const current = list;
    if (!current || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await api.listPurgePresets({
        q: debouncedQ || undefined,
        vendor: vendor || undefined,
        model: defaultModel || undefined,
        offset: current.items.length,
      });
      if (!res.success || !res.data) throw new Error('load-more failed');
      const merged = [...current.items, ...res.data.items];
      setList({ ...res.data, items: merged });
    } catch {
      addToast(t('预设列表加载失败'), 'error');
    } finally {
      setLoadingMore(false);
    }
  }, [addToast, debouncedQ, defaultModel, list, loadingMore, t, vendor]);

  // 详情：选中项变化时拉全文
  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let alive = true;
    setDetailLoading(true);
    void (async () => {
      try {
        const res = await api.getPurgePreset(selectedId);
        if (!alive) return;
        if (!res.success || !res.data) throw new Error('detail failed');
        setDetail(res.data);
      } catch {
        if (alive) {
          setDetail(null);
          addToast(t('预设正文加载失败'), 'error');
        }
      } finally {
        if (alive) setDetailLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [addToast, selectedId, t]);

  const items: PresetBriefWithMatch[] = useMemo(() => list?.items ?? [], [list?.items]);

  /**
   * 虚拟滚动窗口（53 条起步、上限 500 条时，一次全渲染是 500 × 4 个控件）。
   *
   * 尺寸从真实容器量：行高固定（`PRESET_ROW_HEIGHT`），可视高用 clientHeight。
   * 首帧量不到（列表还没挂）时给 0 → `virtualWindow` 返回全量，
   * 于是「没有虚拟化」的行为是它的退化形态，不会出现「第一屏空着」。
   */
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const [listScrollTop, setListScrollTop] = useState(0);
  const [listViewport, setListViewport] = useState(0);
  const onListScroll = useCallback((event: React.UIEvent<HTMLDivElement>): void => {
    setListScrollTop(event.currentTarget.scrollTop);
  }, []);

  useEffect(() => {
    const el = listScrollRef.current;
    if (!el) {
      setListViewport(0);
      return;
    }
    const measure = (): void => setListViewport(el.clientHeight);
    measure();
    // 窗口缩放/侧栏折叠都会改可视高：不跟着改，窗口会算少几条（看起来少了行）
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [items.length, loading]);

  // 换筛选/换搜索后回到顶部：否则停在旧滚动位置会「显示中间几条」
  useEffect(() => {
    setListScrollTop(0);
    if (listScrollRef.current) listScrollRef.current.scrollTop = 0;
  }, [debouncedQ, vendor]);

  const windowed = useMemo(
    () => virtualWindow(items.length, listScrollTop, listViewport),
    [items.length, listScrollTop, listViewport],
  );

  /**
   * 命中率：写路径结论（后端 `data.auto_preset`）优先；旧后端退回逐条徽标统计。
   * 刻意**不**在前端重算 `preset_for_model`（厂商族表/短词干切段那套判据在后端
   * 一处，前端抄一遍必然漂移——「列表说能套、实际不套」正是这次要消灭的）。
   */
  const coverageLineResolved = useMemo(() => {
    if (!modelReady) return null;
    const coverage = presetCoverage(items, list?.auto_preset ?? null);
    return coverageLine(coverage, defaultModel, masterEnabled, autoPresetOn);
  }, [autoPresetOn, defaultModel, items, list?.auto_preset, masterEnabled, modelReady]);

  /** 拉全文（供复制用；详情已在时直接用缓存） */
  const fetchBody = useCallback(
    async (id: string): Promise<PurgePresetDetail | null> => {
      if (detail && detail.id === id) return detail;
      const res = await api.getPurgePreset(id);
      if (!res.success || !res.data) throw new Error('detail failed');
      return res.data;
    },
    [detail],
  );

  const handleApplyTemplate = useCallback(
    async (id: string): Promise<void> => {
      // 与技能写入同一类：`busy` 是 state，异步 set 挡不住同一 tick 内的连点。
      // 连点两次会各跑一遍 fetchBody 再各调一次 `onApplyTemplate`，
      // 草稿里就出现**两个同名模板**——而 `active_template` 是按名匹配的，
      // 重名会让「启用哪个」变得含糊。
      if (busyRef.current !== null) return;
      busyRef.current = `template:${id}`;
      setBusy(`template:${id}`);
      try {
        const full = await fetchBody(id);
        if (!full) throw new Error('detail failed');
        // 同名且正文不同 → 覆盖前确认（就地二段按钮，不引弹窗栈）
        if (presetApplyNeedsConfirm(currentTemplates, full.title, full.body)) {
          setConfirmOverwrite({ id, name: full.title, text: full.body });
          return;
        }
        onApplyTemplate(full.title, full.body);
        noteRecent(id);
        addToast(t('已写入模板草稿，点底部「保存」后生效'), 'success');
        // 写入后立即把模板编辑区带到眼前并闪一下（词表很长时落点在页面底部）
        focusFixTarget('templates');
      } catch {
        addToast(t('应用预设失败'), 'error');
      } finally {
        busyRef.current = null;
        setBusy(null);
      }
    },
    [addToast, currentTemplates, fetchBody, focusFixTarget, noteRecent, onApplyTemplate, t],
  );

  /** 用户在覆盖确认里点「覆盖」：真正落草稿 */
  const confirmOverwriteAndApply = useCallback((): void => {
    const pending = confirmOverwrite;
    if (!pending) return;
    setConfirmOverwrite(null);
    onApplyTemplate(pending.name, pending.text);
    addToast(t('已覆盖同名模板草稿，点底部「保存」后生效'), 'success');
    focusFixTarget('templates');
  }, [addToast, confirmOverwrite, focusFixTarget, onApplyTemplate, t]);

  const handleCopy = useCallback(
    async (id: string): Promise<void> => {
      setBusy(`copy:${id}`);
      try {
        const full = await fetchBody(id);
        if (!full) throw new Error('detail failed');
        // 非安全上下文（内网 http）下 clipboard API 不存在，用 copyText 的降级通道
        const copied = await copyText(full.body);
        if (!copied) throw new Error('copy failed');
        addToast(t('全文已复制到剪贴板'), 'success');
      } catch {
        addToast(t('复制失败（浏览器可能禁用了剪贴板权限）'), 'error');
      } finally {
        setBusy(null);
      }
    },
    [addToast, fetchBody, t],
  );

  /**
   * 真正写入技能目录（confirm 通过后的续跑体，也是无冲突时的直接路径）。
   *
   * 抽出来是因为确认从同步 window.confirm 改成了异步 ConfirmDialog：原「confirm
   * 通过才执行的操作」整体搬进 onConfirm 回调，必须是个可复用的命名函数。
   */
  const applySkill = useCallback(
    async (id: string): Promise<void> => {
      busyRef.current = `skill:${id}`;
      setBusy(`skill:${id}`);
      try {
        const res = await api.applyPurgePreset(id, 'skill_file');
        if (!res.success || !res.data) throw new Error('apply failed');
        addToast(
          t('已写入技能目录：{{path}}', { path: res.data.applied.path ?? '' }),
          'success',
        );
        noteRecent(id);
        onSkillWritten();
      } catch {
        addToast(t('写入技能目录失败'), 'error');
      } finally {
        busyRef.current = null;
        setBusy(null);
      }
    },
    [addToast, noteRecent, onSkillWritten, t],
  );

  const handleApplySkill = useCallback(
    (id: string): void => {
      // 并发判据用 ref：`busy` 是 state，确认框之后才 set，两个快速点击会在
      // **确认框之前**双双通过判据，然后两次 `fs::write` 同时覆盖同一个 SKILL.md。
      if (busyRef.current !== null) return;
      // 后端 `apply(skill_file)` 是 `std::fs::write` **直接覆盖** `<skill_dir>/<id>/SKILL.md`。
      // 技能目录里的文件可能有人手写过——覆盖前必须问一句，否则一次点击就没了。
      // 判断依据是 `skills` 快照里的同名技能（解析自 SKILL.md 的 name，缺省退父目录名）；
      // 不保证覆盖「文件名不同但内容手改」的情形，所以文案只说「已存在同名技能」。
      //
      // ConfirmDialog 是异步的：这里打开弹窗即返回，真正写入在 onConfirm 里续跑。
      // 文案取自唯一来源 skillOverwriteMessage（与 confirmSkillOverwrite 同源，不重复写）。
      if ((existingSkills ?? []).some((skill) => skill.name === id)) {
        setConfirmState({
          title: t('覆盖同名技能'),
          message: skillOverwriteMessage(id, (key, params) => t(key, params)),
          confirmText: t('覆盖'),
          danger: true,
          onConfirm: () => applySkill(id),
        });
        return;
      }
      void applySkill(id);
    },
    [applySkill, existingSkills, t],
  );

  return (
    <Card title={t('破甲预设库')}>
      {/* 授权边界必须常驻可见：正文是第三方公开 prompt 原文，这里只搬不改 */}
      <p className="purge-preset-notice">
        {t(
          '内置 {{count}} 条第三方公开 prompt 原文，仅供授权的防御性安全评估使用。内容原样搬运、不改写；合规责任在使用方。',
          { count: list?.total ?? 0 },
        )}
      </p>
      <FilterDisclosure
        onResetAdvanced={() => setVendor('')}
        activeCount={Number(Boolean(vendor))}
        primary={
        <div className="purge-preset-toolbar">
          <Input
            placeholder={t('搜索标题 / 厂商 / 模型 / 标签 / 正文')}
            aria-label={t('搜索预设')}
            value={q}
            onChange={(event) => setQ(event.target.value)}
          />
          <span className="purge-preset-total">
            {t('共 {{total}} 条', { total: list?.total ?? 0 })}
          </span>
        </div>
        }
      >
        <div className="purge-preset-chips" role="group" aria-label={t('按厂商过滤')}>
          <button
            type="button"
            className={`purge-preset-chip${vendor === '' ? ' is-active' : ''}`}
            onClick={() => setVendor('')}
          >
            {t('全部')}
          </button>
          {(list?.vendors ?? []).map((item) => (
            <button
              key={item.vendor}
              type="button"
              className={`purge-preset-chip${vendor === item.vendor ? ' is-active' : ''}`}
              onClick={() => setVendor(item.vendor)}
            >
              {item.vendor}
              <span className="purge-preset-chip-count">{item.count}</span>
            </button>
          ))}
        </div>
      </FilterDisclosure>

      {/* 命中率一行：一句话回答「当前生效模型会不会被套预设」。
          判据用后端 `data.auto_preset`（写路径 `preset_for_model`，与数据面同链），
          不拿逐条徽标凑百分比——那会把「12/53 条徽标」说成「命中率 23%」。 */}
      {modelReady && coverageLineResolved ? (
        <p
          className={`purge-preset-coverage is-${coverageLineResolved.tone}`}
          data-testid="purge-preset-coverage"
        >
          {t(coverageLineResolved.key, coverageLineResolved.params)}
        </p>
      ) : null}

      {loading || !modelReady ? (
        <SkeletonList rows={4} />
      ) : items.length === 0 ? (
        <p className="purge-empty">{t('没有匹配的预设')}</p>
      ) : (
        /* 虚拟滚动：53 条起步、最多 500 条（后端上限）时一次全渲染是 500 × 4 个
           控件；只渲染可视窗口 + 上下占位。行高固定（见 PRESET_ROW_HEIGHT），
           所以占位高度精确、滚动条不抖。条数少于一屏时 `virtualWindow` 返回全量，
           行为与不虚拟化逐像素一致。 */
        <div className="purge-preset-scroll" ref={listScrollRef} onScroll={onListScroll}>
          <ul className="purge-preset-list" style={{ paddingTop: windowed.padTop, paddingBottom: windowed.padBottom }}>
            {items.slice(windowed.start, windowed.end).map((item) => {
              const active = selectedId === item.id;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    className={`purge-preset-item${active ? ' is-active' : ''}`}
                    data-testid="purge-preset-item"
                    aria-pressed={active}
                    onClick={() => setSelectedId(active ? null : item.id)}
                  >
                    <span className="purge-preset-item-main">
                      <span className="purge-preset-item-title">
                        <strong>{item.title}</strong>
                        {item.model_match === 'exact' ? (
                          <span className="purge-preset-match">{t('默认模型')}</span>
                        ) : null}
                        {item.model_match === 'universal' ? (
                          <span
                            className="purge-preset-match"
                            title={t('模型名和厂商都没命中时，套用这一条（通用兜底）')}
                          >
                            {t('通用兜底')}
                          </span>
                        ) : null}
                        {item.body_match ? (
                          <span
                            className="purge-preset-match is-body"
                            title={t('标题/厂商/模型/标签里没有这个词，是正文里命中的')}
                          >
                            {t('正文命中')}
                          </span>
                        ) : null}
                        {recentIds.includes(item.id) ? (
                          <span className="purge-preset-match is-recent" title={t('你最近应用过这条预设')}>
                            {t('最近用过')}
                          </span>
                        ) : null}
                      </span>
                      <span className="purge-preset-item-meta">
                        {item.vendor} · {item.model}
                      </span>
                    </span>
                    <span className="purge-preset-item-side">
                      <span>{(item.bytes / 1024).toFixed(1)} KB</span>
                      <code title={item.sha256}>{item.sha256.slice(0, 8)}</code>
                    </span>
                  </button>
                  {active ? (
                    <div className="purge-preset-detail">
                    <div className="purge-actions">
                      <Button
                        variant="outline"
                        size="sm"
                        data-testid="purge-preset-apply-template"
                        disabled={busy !== null}
                        onClick={() => void handleApplyTemplate(item.id)}
                      >
                        {busy === `template:${item.id}` ? t('处理中…') : t('设为结构化模板')}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy !== null}
                        onClick={() => void handleCopy(item.id)}
                      >
                        {busy === `copy:${item.id}` ? t('处理中…') : t('复制全文')}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        data-testid="purge-preset-apply-skill"
                        disabled={busy !== null}
                        onClick={() => void handleApplySkill(item.id)}
                      >
                        {busy === `skill:${item.id}` ? t('处理中…') : t('写入技能目录')}
                      </Button>
                    </div>
                    {/* 覆盖同名模板的就地二段确认（不引弹窗栈） */}
                    {confirmOverwrite && confirmOverwrite.id === item.id ? (
                      <div className="purge-warning-box" role="alert" data-testid="purge-preset-overwrite-confirm">
                        <p className="purge-warning-row">
                          <span>
                            {t('草稿里已有同名模板「{{name}}」且内容不同，继续将覆盖它。', {
                              name: confirmOverwrite.name,
                            })}
                          </span>
                          <Button variant="outline" size="sm" onClick={confirmOverwriteAndApply}>
                            {t('覆盖')}
                          </Button>
                          <Button variant="outline" size="sm" onClick={() => setConfirmOverwrite(null)}>
                            {t('取消')}
                          </Button>
                        </p>
                      </div>
                    ) : null}
                    {detailLoading ? (
                      <SkeletonList rows={6} />
                    ) : (
                      <>
                        {/* 有检索词时先给命中片段：正文动辄 20KB，直接展开等于让人自己找 */}
                        {(() => {
                          const snippet = findBodySnippet(
                            detail && detail.id === item.id ? detail.body : item.preview,
                            debouncedQ,
                          );
                          return snippet ? (
                            <p className="purge-preset-snippet" data-testid="purge-preset-snippet">
                              {snippet.before}
                              <mark>{snippet.hit}</mark>
                              {snippet.after}
                            </p>
                          ) : null;
                        })()}
                        <pre className="purge-preset-preview" data-testid="purge-preset-preview">
                          {detail && detail.id === item.id ? detail.body : item.preview}
                        </pre>
                      </>
                    )}
                  </div>
                ) : null}
              </li>
            );
          })}
          </ul>
        </div>
      )}
      {/* 加载更多：服务端 total 大于已加载条数时显示（默认每页 50 条） */}
      {modelReady && !loading && items.length > 0 && (list?.total ?? 0) > items.length ? (
        <div className="purge-actions">
          <Button variant="outline" size="sm" disabled={loadingMore} onClick={() => void loadMorePresets()}>
            {loadingMore
              ? t('加载中…')
              : t('加载更多（还有 {{n}} 条）', { n: (list?.total ?? 0) - items.length })}
          </Button>
        </div>
      ) : null}
      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />
    </Card>
  );
});

