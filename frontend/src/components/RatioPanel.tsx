import FilterDisclosure from './ui/FilterDisclosure';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { Download, Plus, RotateCcw, Search, Trash2 } from 'lucide-react';
import { api } from '../api';
import { useToast } from '../components/Toast';
import { Badge, Button, Combobox, Modal, SkeletonList } from '../components/ui';
import { formatPriceNumber } from '../lib/pricingUnits';
import type { ManageView, ManagedModelPrice } from '../types';
import './RatioPanel.css';

/** Advanced model bulk edit; group overrides are available in JSON only. */
interface RatiosState {
  model_ratio: Record<string, number>;
  group_ratio: Record<string, number>;
}

/** 表格里的一行（字符串态，提交时解析） */
interface RatioRow {
  key: string;
  value: string;
}

/** 模型的只读定价上下文（用于「计费类型 / 单价」两列） */
interface PriceInfo {
  type: 'token' | 'count' | 'free';
  input: number;
  output: number;
}

const toRows = (map: Record<string, number>): RatioRow[] =>
  Object.entries(map)
    .map(([key, value]) => ({ key, value: String(value) }))
    .sort((a, b) => a.key.localeCompare(b.key));

const fromRows = (rows: RatioRow[]): Record<string, number> =>
  Object.fromEntries(rows.filter(row => row.key.trim() && row.value.trim())
    .map(row => [row.key.trim(), Number(row.value)]));

type Change = { expected: number | null; value: number | null };
type Patch = { model_ratio: Record<string, Change>; group_ratio: Record<string, Change> };
type Preview = { patch: Patch; modelCount: number; groupCount: number };

function readRatioMap(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid ratios');
  const entries = Object.entries(value);
  const keys = new Set<string>();
  for (const [key, ratio] of entries) {
    const normalized = key.toLowerCase();
    if (!key.trim() || key.trim() !== key || keys.has(normalized)
      || typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0) {
      throw new Error('Invalid ratio entry');
    }
    keys.add(normalized);
  }
  return Object.fromEntries(entries) as Record<string, number>;
}

export function ratioChanges(before: Record<string, number>, after: Record<string, number>): Record<string, Change> {
  const beforeValues = new Map(Object.entries(before));
  const afterValues = new Map(Object.entries(after));
  return Object.fromEntries([...new Set([...beforeValues.keys(), ...afterValues.keys()])]
    .flatMap(key => {
      const expected = beforeValues.get(key) ?? null;
      const value = afterValues.get(key) ?? null;
      return expected === value ? [] : [[key, { expected, value }]];
    }));
}

/** 归一计价类型：未知/缺省按 token（与后端默认一致）。 */
const priceTypeOf = (raw: string | undefined | null): PriceInfo['type'] => {
  if (raw === 'count') return 'count';
  if (raw === 'free') return 'free';
  return 'token';
};

/** 一条额外的只读列（模型倍率表用：计费类型 / 单价） */
interface ExtraCol {
  header: ReactNode;
  width: number;
  render: (row: RatioRow) => ReactNode;
}

interface RatioTableProps {
  title: string;
  namePlaceholder: string;
  hint: string;
  rows: RatioRow[];
  err: string | null;
  options: string[];
  onChange: (index: number, patch: Partial<RatioRow>) => void;
  onAdd: () => void;
  onRemove: (index: number) => void;
  /** 搜索词（按名称，大小写不敏感） */
  query: string;
  onQueryChange: (value: string) => void;
  /** 搜索之外的附加筛选（如「只看非 1.0」） */
  matches?: (row: RatioRow) => boolean;
  /** 只读附加列（模型倍率表：计费类型 / 单价） */
  extraCols?: ExtraCol[];
  /** 工具栏右侧附加控件（分段筛选 / 一键归 1.0） */
  toolbar?: ReactNode;
  emptyHint?: string;
}

/** 表格编辑区（模型/分组共用，模型表多两列只读上下文） */
function RatioTable({
  title,
  namePlaceholder,
  hint,
  rows,
  err,
  options,
  onChange,
  onAdd,
  onRemove,
  query,
  onQueryChange,
  matches,
  extraCols,
  toolbar,
  emptyHint,
}: RatioTableProps): JSX.Element {
  const { t } = useTranslation();

  const q = query.trim().toLowerCase();
  const visible = rows
    .map((row, i) => ({ row, i }))
    .filter(({ row }) => {
      if (q && !row.key.toLowerCase().includes(q)) return false;
      if (matches && !matches(row)) return false;
      return true;
    });

  return (
    <div className="form-group ratio-section">
      <div className="ratio-panel-head">
        <label>{title}</label>
        <Button variant="outline" size="sm" onClick={onAdd} style={{ gap: 4 }}>
          <Plus size={12} /> {t('新增')}
        </Button>
      </div>

      <div className="ratio-toolbar">
        <div className="ratio-search">
          <Search size={13} className="ratio-search-icon" />
          <input
            className="form-input"
            placeholder={t('搜索名称…')}
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            aria-label={t('搜索名称')}
          />
        </div>
        {toolbar}
        <span className="ratio-count">
          {t('显示 {{shown}} / {{total}}', { shown: visible.length, total: rows.length })}
        </span>
      </div>

      {rows.length === 0 ? (
        <p className="ratio-hint ratio-panel-empty">
          {emptyHint ?? t('暂无条目，点「新增」添加。缺省倍率为 1.0。')}
        </p>
      ) : visible.length === 0 ? (
        <p className="ratio-hint ratio-panel-empty">{t('没有匹配的条目。')}</p>
      ) : (
        <div className="table-wrapper ratio-panel-table">
          <table className="ratio-table">
            <colgroup>
              <col />
              <col style={{ width: 120 }} />
              {extraCols?.map((col) => <col key={String(col.header)} style={{ width: col.width }} />)}
              <col style={{ width: 56 }} />
            </colgroup>
            <thead>
              <tr>
                <th>{t('名称')}</th>
                <th>{t('倍率')}</th>
                {extraCols?.map((col) => <th key={String(col.header)}>{col.header}</th>)}
                <th />
              </tr>
            </thead>
            <tbody>
              {visible.map(({ row, i }) => (
                <tr key={i}>
                  <td>
                    <Combobox
                      value={row.key}
                      placeholder={namePlaceholder}
                      options={options}
                      disabledOptions={rows
                        .filter((_, j) => j !== i)
                        .map((r) => r.key.trim())
                        .filter(Boolean)}
                      onChange={(v) => onChange(i, { key: v })}
                    />
                  </td>
                  <td>
                    <input
                      className="form-input ratio-value-input"
                      value={row.value}
                      inputMode="decimal"
                      style={err ? { borderColor: 'rgb(239,68,68)' } : undefined}
                      onChange={(e) => onChange(i, { value: e.target.value })}
                    />
                  </td>
                  {extraCols?.map((col) => (
                    <td key={String(col.header)} className="ratio-ctx-cell">
                      {col.render(row)}
                    </td>
                  ))}
                  <td>
                    <Button
                      variant="danger"
                      size="sm"
                      title={t('删除')}
                      onClick={() => onRemove(i)}
                    >
                      <Trash2 size={12} />
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <span className="form-hint">{hint}</span>
      {err && <span className="form-hint ratio-panel-err">{err}</span>}
    </div>
  );
}

export default function RatioPanel(): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const queryClient = useQueryClient();

  const [error, setError] = useState('');
  const [readFailed, setReadFailed] = useState(false);
  const [ratioLoading, setRatioLoading] = useState(true);
  const [savingRatios, setSavingRatios] = useState(false);

  // 表格主视图
  const [modelRows, setModelRows] = useState<RatioRow[]>([]);
  const [baseline, setBaseline] = useState<RatiosState>();
  const [preview, setPreview] = useState<Preview>();
  const committing = useRef(false);
  const [modelError, setModelError] = useState<string | null>(null);
  const [groupError, setGroupError] = useState<string | null>(null);

  // 搜索 / 筛选
  const [modelQuery, setModelQuery] = useState('');
  const [modelFilter, setModelFilter] = useState<'configured' | 'nonOne'>('configured');

  // 高级模式：JSON 文本
  const [advanced, setAdvanced] = useState(false);
  const [ratioText, setRatioText] = useState('{}');
  const [groupRatioText, setGroupRatioText] = useState('{}');

  // 候选数据：模型目录视图（含别名映射 / 定价）、价格目录、用户分组
  const [manageView, setManageView] = useState<ManageView | null>(null);
  const [priceKeys, setPriceKeys] = useState<string[]>([]);

  /** 拉取下拉候选：失败静默（候选为空时仍可自由输入） */
  const loadOptions = async () => {
    try {
      const res = await api.listManageModels();
      if (res?.data) setManageView(res.data);
    } catch { /* 候选加载失败静默 */ }
    try {
      const res = await api.listPrices();
      const raw = Array.isArray(res) ? res : (res as { data?: Array<{ model?: string }> })?.data;
      if (Array.isArray(raw)) {
        setPriceKeys(raw.map((p) => p?.model).filter((v): v is string => Boolean(v)));
      }
    } catch { /* 候选加载失败静默 */ }

  };

  const applyRatios = useCallback((config: RatiosState) => {
    setBaseline(config);
    setModelRows(toRows(config.model_ratio));
    setRatioText(JSON.stringify(config.model_ratio, null, 2));
    setGroupRatioText(JSON.stringify(config.group_ratio, null, 2));
  }, []);

  const loadRatios = useCallback(async () => {
    setRatioLoading(true);
    setReadFailed(false);
    try {
      const res = await api.getRatios();
      if (!res.success || !res.data) throw new Error('Missing ratio response');
      const model = readRatioMap(res.data.model_ratio);
      const group = readRatioMap(res.data.group_ratio);
      applyRatios({ model_ratio: model, group_ratio: group });
      setError('');
    } catch {
      setReadFailed(true);
    } finally {
      setRatioLoading(false);
    }
  }, [applyRatios]);

  useEffect(() => {
    void loadRatios();
    void loadOptions();
  }, [loadRatios]);

  const updateRow = (index: number, patch: Partial<RatioRow>) => {
    setModelRows(rows => rows.map((row, i) => i === index ? { ...row, ...patch } : row));
    setModelError(null);
  };
  const addRow = () => setModelRows(rows => [...rows, { key: '', value: '1' }]);
  const removeRow = (index: number) => setModelRows(rows => rows.filter((_, i) => i !== index));
  const resetToOne = () => {
    setModelRows(rows => rows.map(row => ({ ...row, value: '1' })));
    setModelError(null);
  };

  /**
   * 模型倍率候选：模型目录 ∪ 全局别名 ∪ 价格目录 ∪ 已配置倍率键（大小写不敏感去重）
   *
   * 别名来源只认**扁平对象** `mappingsFlat`（后端 `view_json` 的
   * `"mappingsFlat": view.mappings`）。后端 T5 起 `mappings` 是**逐条数组**
   * （`MappingView[]`），对它做 `Object.keys` 只会拿到 `"0"/"1"` 下标串，
   * 会被当成模型名塞进候选下拉——既丢全部真别名，又多出假候选。
   * 旧后端没有 `mappingsFlat` 时回落到数组形态取 `alias`。
   */
  const modelOptions = useMemo(() => {
    const seen = new Map<string, string>();
    const push = (name?: string) => {
      const n = name?.trim();
      if (!n) return;
      const k = n.toLowerCase();
      if (!seen.has(k)) seen.set(k, n);
    };
    manageView?.models.forEach((m) => {
      push(m.id);
      m.aliases.forEach(push);
    });
    const flat = manageView?.mappingsFlat;
    if (flat && typeof flat === 'object' && !Array.isArray(flat)) {
      Object.keys(flat).forEach(push);
    } else if (Array.isArray(manageView?.mappings)) {
      manageView.mappings.forEach((entry) => push(entry?.alias));
    }
    priceKeys.forEach(push);
    modelRows.forEach((r) => push(r.key));
    return [...seen.values()].sort((a, b) => a.localeCompare(b));
  }, [manageView, priceKeys, modelRows]);

  /**
   * 模型名/别名 → 只读定价上下文（计费类型 + 单价）。
   *
   * 来源是 `listManageModels` 每条记录上的 `price`（后端 CNY/百万 token，
   * 按次为 CNY/次）。同名模型可能有多个 provider，优先保留带定价的那条；
   * 别名与原始 ID 都登记进表，保证按别名配置的倍率行也能看到单价。
   */
  const priceByKey = useMemo(() => {
    const map = new Map<string, PriceInfo>();
    const put = (name: string | undefined, price: ManagedModelPrice | null | undefined) => {
      const n = name?.trim();
      if (!n || !price) return;
      const k = n.toLowerCase();
      if (!k || map.has(k)) return;
      map.set(k, {
        type: priceTypeOf(price.price_type),
        input: price.input_price,
        output: price.output_price,
      });
    };
    manageView?.models.forEach((m) => {
      put(m.id, m.price);
      m.aliases.forEach((a) => put(a, m.price));
    });
    return map;
  }, [manageView]);

  /** 按 key 渲染计费类型徽章 */
  const renderTypeCell = (row: RatioRow): ReactNode => {
    const info = priceByKey.get(row.key.trim().toLowerCase());
    if (!info) return <span className="ratio-muted">—</span>;
    if (info.type === 'free') return <Badge tone="success">{t('免费')}</Badge>;
    if (info.type === 'count') return <Badge tone="info">{t('按次')}</Badge>;
    return <Badge tone="neutral">{t('按量')}</Badge>;
  };

  /** 按 key 渲染单价（token → CNY/百万；count → CNY/次；free → 免费） */
  const renderPriceCell = (row: RatioRow): ReactNode => {
    const info = priceByKey.get(row.key.trim().toLowerCase());
    if (!info) return <span className="ratio-muted">—</span>;
    if (info.type === 'free') return <span className="ratio-muted">{t('免费')}</span>;
    if (info.type === 'count') {
      return (
        <span className="ratio-price">
          ¥{formatPriceNumber(info.input)}
          <span className="ratio-unit"> /{t('次')}</span>
        </span>
      );
    }
    return (
      <span className="ratio-price">
        ¥{formatPriceNumber(info.input)} / ¥{formatPriceNumber(info.output)}
        <span className="ratio-unit"> /{t('百万')}</span>
      </span>
    );
  };

  const modelExtraCols: ExtraCol[] = [
    { header: t('计费类型'), width: 96, render: renderTypeCell },
    { header: t('单价'), width: 176, render: renderPriceCell },
  ];

  const readModelDraft = (): Record<string, number> | undefined => {
    try {
      if (advanced) return readRatioMap(JSON.parse(ratioText));
      if (modelRows.some(row => !row.key.trim() || !row.value.trim())) throw new Error('Missing value');
      const keys = modelRows.map(row => row.key.trim().toLowerCase());
      if (new Set(keys).size !== keys.length) throw new Error('Duplicate key');
      return readRatioMap(fromRows(modelRows));
    } catch {
      setModelError(advanced ? t('模型倍率 JSON 格式错误') : t('名称不能重复，倍率必须是非负数字'));
      return undefined;
    }
  };

  const readGroupDraft = (): Record<string, number> | undefined => {
    if (!advanced) return baseline?.group_ratio;
    try {
      return readRatioMap(JSON.parse(groupRatioText));
    } catch {
      setGroupError(t('分组倍率 JSON 格式错误'));
      return undefined;
    }
  };

  const previewRatios = (): void => {
    if (!baseline) return;
    setError('');
    const model = readModelDraft();
    const group = readGroupDraft();
    if (!model || !group) return;
    const patch: Patch = {
      model_ratio: ratioChanges(baseline.model_ratio, model),
      group_ratio: ratioChanges(baseline.group_ratio, group),
    };
    const modelCount = Object.keys(patch.model_ratio).length;
    const groupCount = Object.keys(patch.group_ratio).length;
    if (!modelCount && !groupCount) {
      addToast(t('没有需要保存的更改'));
      return;
    }
    setPreview({ patch, modelCount, groupCount });
  };

  const commit = async (): Promise<void> => {
    if (!preview || committing.current) return;
    committing.current = true;
    setSavingRatios(true);
    try {
      const result = await api.patchRatios(preview.patch);
      if (!result.success || !result.data) throw new Error(t('未能确认倍率配置已保存'));
      applyRatios(result.data);
      void queryClient.invalidateQueries({ queryKey: ['groups', 'ratios'] });
      void queryClient.invalidateQueries({ queryKey: ['pricing', 'public'] });
      addToast(t('倍率配置已保存'));
    } catch (err) {
      setError((err as { status?: number })?.status === 409
        ? t('倍率已被其他操作修改，本次未保存。重新读取会丢弃当前草稿。')
        : err instanceof Error ? err.message : String(err));
    } finally {
      committing.current = false;
      setSavingRatios(false);
      setPreview(undefined);
    }
  };

  const exportJson = (): void => {
    const model_ratio = readModelDraft();
    const group_ratio = readGroupDraft();
    if (!model_ratio || !group_ratio) return;
    const blob = new Blob([JSON.stringify({ model_ratio, group_ratio }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'ratios.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  const enterAdvanced = (): void => {
    const model = readModelDraft();
    if (!model) return;
    setRatioText(JSON.stringify(model, null, 2));
    setAdvanced(true);
  };

  const leaveAdvanced = (): void => {
    const model = readModelDraft();
    if (!model) return;
    setModelRows(toRows(model));
    setAdvanced(false);
  };

  if (ratioLoading) {
    return (
      <div className="mm-panel ratio-panel">
        <SkeletonList rows={4} />
      </div>
    );
  }

  return (
    <div className="mm-panel ratio-panel">
      <div className="mm-titlebar">
        <div className="mm-title">
          <span className="mm-title-name">{t('批量调整倍率')}</span>
          <span className="mm-meta">
            {t('倍率是系数，不是单价。×1 不变，×0.8 为八折。')}
          </span>
        </div>
        <div className="mm-head-actions">
          <Button
            variant="outline"
            size="sm"
            onClick={exportJson} disabled={!baseline || savingRatios || readFailed}
            title={t('把当前表格导出为 JSON 文件（导入请用 JSON 高级模式粘贴）')}
            style={{ gap: 4 }}
          >
            <Download size={13} /> {t('导出')}
          </Button>
          <Button variant="outline" size="sm" onClick={advanced ? leaveAdvanced : enterAdvanced} disabled={!baseline || savingRatios || readFailed}>
            {advanced ? t('切换到表格模式') : t('JSON 高级模式')}
          </Button>
          <Button onClick={previewRatios} disabled={!baseline || savingRatios || readFailed}>
            {t('预览更改')}
          </Button>
        </div>
      </div>

      {(error || readFailed) && <div role="alert" className="error-message">{readFailed ? t('倍率配置读取失败') : error}{' '}
        <Button variant="outline" size="sm" onClick={() => void loadRatios()}>{t('重新读取倍率')}</Button>
      </div>}
      {baseline && <p className="ratio-hint">
        {t('单个分组在「用户分组」中编辑；只有 JSON 模式能批量调整分组倍率。')}
      </p>}

      {baseline && (advanced ? (
        <div className="ratio-grid">
          <div className="form-group">
            <label>{t('模型倍率 (JSON)')}</label>
            <textarea
              className="form-input ratio-textarea"
              rows={10}
              value={ratioText}
              onChange={(e) => {
                setRatioText(e.target.value);
                setModelError(null);
              }}
              style={modelError ? { borderColor: 'rgb(239,68,68)' } : undefined}
              placeholder='{"glm-5.2": 1, "deepseek-v3": 0.5}'
            />
            {modelError && <span className="form-hint ratio-panel-err">{modelError}</span>}
          </div>
          <div className="form-group">
            <label>{t('分组倍率 (JSON)')}</label>
            <textarea
              className="form-input ratio-textarea"
              rows={10}
              value={groupRatioText}
              onChange={(e) => {
                setGroupRatioText(e.target.value);
                setGroupError(null);
              }}
              style={groupError ? { borderColor: 'rgb(239,68,68)' } : undefined}
              placeholder='{"default": 1, "vip": 0.8}'
            />
            {groupError && <span className="form-hint ratio-panel-err">{groupError}</span>}
          </div>
        </div>
      ) : (
        <div className="ratio-grid">
          <RatioTable
            title={t('模型倍率')}
            namePlaceholder="gpt-4o"
            hint={t(
              '模型名/别名 → 倍率。候选来自模型目录、别名与价格目录；单个模型的倍率也可在模型目录的定价弹窗里改。'
            )}
            rows={modelRows}
            err={modelError}
            options={modelOptions}
            onChange={updateRow}
            onAdd={addRow}
            onRemove={removeRow}
            query={modelQuery}
            onQueryChange={setModelQuery}
            matches={
              modelFilter === 'nonOne'
                ? (row) => Number(row.value) !== 1
                : undefined
            }
            extraCols={modelExtraCols}
            toolbar={
              <>
                <FilterDisclosure
                  onResetAdvanced={() => setModelFilter('configured')}
                  activeCount={Number(modelFilter === 'nonOne')}>
                  <div className="ratio-seg" role="tablist" aria-label={t('倍率筛选')}>
                    {(
                      [
                        ['configured', '已配倍率'],
                        ['nonOne', '非 1.0'],
                      ] as Array<['configured' | 'nonOne', string]>
                    ).map(([v, label]) => (
                      <button
                        key={v}
                        type="button"
                        className={`ratio-seg-btn${modelFilter === v ? ' active' : ''}`}
                        onClick={() => setModelFilter(v)}
                      >
                        {t(label)}
                      </button>
                    ))}
                  </div>
                </FilterDisclosure>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={resetToOne}
                  title={t('把模型倍率表全部归为 1.0（保存后生效）')}
                  style={{ gap: 4 }}
                >
                  <RotateCcw size={12} /> {t('一键归 1.0')}
                </Button>
              </>
            }
          />
        </div>
      ))}
      <Modal open={Boolean(preview)} onClose={() => setPreview(undefined)}
        disabledClose={savingRatios} title={t('确认调整计费倍率')}
        footer={<>
          <Button variant="outline" disabled={savingRatios} onClick={() => setPreview(undefined)}>{t('取消')}</Button>
          <Button loading={savingRatios} onClick={() => void commit()}>{t('保存倍率配置')}</Button>
        </>}>
        {preview && <p>{t('修改 {{models}} 个模型、{{groups}} 个分组。未更改的倍率保持原样。', {
          models: preview.modelCount, groups: preview.groupCount,
        })}</p>}
      </Modal>
    </div>
  );
}
