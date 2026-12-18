import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { useToast } from '../components/Toast';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import { Button, Card, Loading, EmptyState, FormDialog, MultiSelect, Switch } from '../components/ui';
import {
  applyTableColumns,
  readTableColumns,
  resetTableColumns,
  writeTableColumns,
  type TableColumnDef,
  type TableColumnItem,
  type TableColumnState,
} from '../lib/tableColumns';
import { tableColcfgKey } from '../lib/storage-keys';
import TableColumnSettings from '../components/ui/TableColumnSettings';
import { useColumnResize } from '../components/ui/useColumnResize';
import { Tooltip } from '../components/ui';
import { Columns3 } from 'lucide-react';
import './Groups.css';

interface GroupItem {
  gpt_access?: boolean;
  purge_enabled?: boolean;
  name: string;
  ratio?: number;
  allowed_models?: string[] | string;
  description?: string;
}

interface GroupForm {
  gpt_access?: boolean;
  purge_enabled: boolean;
  name: string;
  ratio: string;
  allowed_models: string[];
  model_mode: 'all' | 'selected';
  description: string;
}

/** 弹窗内的表单错误（区别于页面级 error，直接渲染在表单顶部，不被遮罩挡住） */
type ModalError = string;

/** 计费实际读取的分组倍率表（RatioConfig.group_ratio） */
type GroupRatioMap = Record<string, number>;


const LS_TCOLS = tableColcfgKey('groups');
const GROUPS_KEY = ['groups', 'list'] as const;
const RATIOS_KEY = ['groups', 'ratios'] as const;
/** 列声明 */
const GRP_COL_DEFS: TableColumnDef[] = [
  { key: 'name', label: '分组名称', width: 160, locked: true },
  { key: 'ratio', label: '倍率', align: 'right', width: 100 },
  { key: 'models', label: '允许模型', width: 220 },
  { key: 'desc', label: '描述', width: 260 },
  { key: 'act', label: '操作', width: 140, locked: true },
];

export default function Groups(): JSX.Element {
  // 列设置已迁公共层（tableColumns v2）
  const [colState, setColState] = useState<TableColumnState>(() => readTableColumns(LS_TCOLS, GRP_COL_DEFS));
  const [colPanelOpen, setColPanelOpen] = useState(false);
  const colPanelRef = useRef<HTMLDivElement | null>(null);
  const commitCols = useCallback((next: TableColumnItem[], persist: boolean) => {
    setColState((prev) => {
      const nextState: TableColumnState = { ...prev, items: next };
      if (persist) writeTableColumns(LS_TCOLS, nextState);
      return nextState;
    });
  }, []);
  const resetCols = useCallback(() => setColState(resetTableColumns(LS_TCOLS, GRP_COL_DEFS)), []);
  const appliedCols = useMemo(() => applyTableColumns(colState, GRP_COL_DEFS), [colState]);
  const visibleKeySet = useMemo(() => new Set(appliedCols.map((c) => c.key)), [appliedCols]);
  const colResize = useColumnResize({
    widths: Object.fromEntries(colState.items.filter((i) => i.width != null).map((i) => [i.key, i.width as number])),
    setWidths: (next) => {
      commitCols(
        colState.items.map((i) => {
          const w = next[i.key];
          const defW = GRP_COL_DEFS.find((d) => d.key === i.key)?.width;
          if (w == null || (defW != null && w === defW)) {
            const { width: _drop, ...rest } = i;
            return rest;
          }
          return { ...i, width: w };
        }),
        true,
      );
    },
    defaultWidths: Object.fromEntries(GRP_COL_DEFS.map((d) => [d.key, d.width])),
    lockedKeys: new Set(GRP_COL_DEFS.filter((d) => d.locked).map((d) => d.key)),
    onCommit: () => { /* 落盘已在 setWidths 内做 */ },
  });
  const { t } = useTranslation();
  const addToast = useToast();
  const queryClient = useQueryClient();

  // 分组列表（useQuery；data 恒为数组）
  const groupsQuery = useQuery({
    queryKey: GROUPS_KEY,
    queryFn: async (): Promise<GroupItem[]> => {
      const res = await api.listGroups();
      return (res?.data ?? []) as GroupItem[];
    },
  });
  // 计费倍率表（useQuery；失败静默为空表，与原 `.catch(() => null)` 口径一致）
  const ratiosQuery = useQuery({
    queryKey: RATIOS_KEY,
    queryFn: async (): Promise<GroupRatioMap> => {
      const res = await api.getRatios();
      const ratios = (res?.data ?? {}) as { group_ratio?: GroupRatioMap };
      return ratios.group_ratio ?? {};
    },
  });
  const groups = groupsQuery.data ?? [];
  const groupRatios = ratiosQuery.data ?? {};
  const loading = groupsQuery.isPending;
  const [error, setError] = useState('');
  // 读取失败：写入页面级 error；恢复成功后清掉旧横幅（FE-17 同族）
  useEffect(() => {
    if (groupsQuery.isError) {
      setError(groupsQuery.error instanceof Error ? groupsQuery.error.message : String(groupsQuery.error));
    } else {
      setError('');
    }
  }, [groupsQuery.isError, groupsQuery.error]);

  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);

  const [showModal, setShowModal] = useState(false);
  const [editing, setEditing] = useState<GroupItem | null>(null);
  const [form, setForm] = useState<GroupForm>({ name: '', ratio: '1', purge_enabled: true, allowed_models: [], model_mode: 'all', description: '' });
  const modelsQuery = useQuery({
    queryKey: ['groups', 'model-options'],
    enabled: showModal && form.model_mode === 'selected',
    retry: false,
    queryFn: async () => {
      const res = await api.listModels();
      return [...new Set((res.data ?? []).map(model => model?.id).filter(id => typeof id === 'string' && id.trim()))].sort();
    },
  });
  const [saving, setSaving] = useState(false);
  // 弹窗内错误：渲染在表单顶部，避免页面顶部错误被遮罩挡住看不见
  const [modalError, setModalError] = useState<ModalError>('');
  /** P1-8：倍率表未成功读取时锁住倍率编辑/保存 —— 「没读到原值」不得回填成 1，
   *  否则用户只改描述点保存会把真实倍率（如 ×2）静默删掉（计费口径损坏）。 */
  const [ratioLocked, setRatioLocked] = useState(false);
  const [ratioBaseline, setRatioBaseline] = useState<GroupRatioMap>({});

  const openAdd = () => {
    setEditing(null);
    setForm({ name: '', ratio: '1', purge_enabled: true, allowed_models: [], model_mode: 'all', description: '' });
    setModalError('');
    setRatioLocked(false);
    setRatioBaseline(groupRatios);
    setShowModal(true);
  };

  const openEdit = (g: GroupItem) => {
    setEditing(g);
    setModalError('');
    // P1-8：倍率表没成功读到过（loading/失败）时，原值未知 —— 不回填成 1，
    // 而是锁住倍率字段与保存，等用户重试加载成功后再编辑。
    const ratiosKnown = ratiosQuery.data !== undefined;
    setRatioLocked(!ratiosKnown);
    setRatioBaseline(groupRatios);
    const allowedModels = Array.isArray(g.allowed_models)
      ? g.allowed_models
      : (g.allowed_models || '').split(',').map(name => name.trim()).filter(Boolean);
    setForm({
      gpt_access: g.gpt_access,
      name: g.name || '',
      // 展示计费口径的倍率（RatioConfig），不回退到分组条目上那份不生效的旧值
      ratio: ratiosKnown ? String(groupRatios[g.name] != null ? groupRatios[g.name] : 1) : '',
      allowed_models: allowedModels,
      model_mode: allowedModels.length ? 'selected' : 'all',
      purge_enabled: g.purge_enabled ?? true,
      description: g.description || '',
    });
    setShowModal(true);
  };

  const closeModal = () => {
    setShowModal(false);
    setEditing(null);
  };

  /** Update only this group; never publish a copy of the model map. */
  const syncGroupRatio = async (name: string, expected: number | null, value: number | null) => {
    if (expected === value) return;
    const response = await api.patchRatios({ group_ratio: { [name]: { expected, value } } });
    if (!response.success) throw new Error(t('未能确认倍率配置已保存'));
    void queryClient.invalidateQueries({ queryKey: RATIOS_KEY });
    void queryClient.invalidateQueries({ queryKey: ['pricing', 'public'] });
  };

  // payload 与后端 GroupRequest 对齐
  const handleSave = async () => {
    const groupName = editing?.name ?? form.name.trim();
    if (!groupName) {
      setModalError(t('分组名称为必填项'));
      return;
    }
    if (ratioLocked) {
      // P1-8：没读到原倍率时保存会删掉真实倍率；拒绝并给出可操作的提示。
      setModalError(t('分组倍率尚未成功读取，无法安全保存；请关闭弹窗后重试加载倍率'));
      return;
    }
    const allowedModels = form.model_mode === 'all' ? [] : form.allowed_models;
    if (form.model_mode === 'selected' && !allowedModels.length) {
      setModalError(t('请至少选择一个模型，或明确选择允许全部模型。'));
      return;
    }
    setSaving(true);
    let metadataSaved = false;
    setModalError('');
    try {
      // 倍率 0 是合法值（0 = 该分组不收费），不能用 `Number(x) || 1`：
      // 那会把用户填的 0 静默改成 1（免费组变成原价），而输入框 min="0" 明明允许 0。
      // 非法输入同样不得静默兜底成 1：显式报错。
      const ratioNum = form.ratio.trim() === '' ? 1 : Number(form.ratio);
      if (!Number.isFinite(ratioNum) || ratioNum < 0) {
        setModalError(t('计费倍率必须是不小于 0 的数字'));
        return;
      }
      const ratio = ratioNum;
      const payload = {
        name: groupName,
        ratio,
        allowed_models: allowedModels,
        purge_enabled: form.purge_enabled,
        ...(form.gpt_access !== undefined && form.gpt_access !== editing?.gpt_access ? { gpt_access: form.gpt_access } : {}),
        description: form.description || '',
      };
      const stored = ratioBaseline[payload.name] ?? null;
      const unchanged = editing !== null && ratio === (stored ?? 1);
      const response = editing ? await api.updateGroup(editing.name, payload) : await api.createGroup(payload);
      if (!response.success) throw new Error(response.error?.message || t('分组保存失败'));
      if (payload.gpt_access !== undefined && response.data?.gpt_access !== payload.gpt_access) {
        if (!editing) setEditing({ name: groupName });
        void queryClient.invalidateQueries({ queryKey: GROUPS_KEY });
        setModalError(t('服务器未确认 GPT 权限设置。请重新打开分组核对；不要把本次操作当作已生效。'));
        return;
      }
      metadataSaved = true;
      if (!unchanged && (stored !== null || ratio !== 1)) {
        await syncGroupRatio(payload.name, stored, ratio === 1 ? null : ratio);
      }
      addToast(t('用户分组已保存'));
      closeModal();
      void queryClient.invalidateQueries({ queryKey: GROUPS_KEY });
      void queryClient.invalidateQueries({ queryKey: RATIOS_KEY });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (metadataSaved) {
        // A create may have succeeded before the multiplier save failed.
        if (!editing) setEditing({ name: groupName });
        void queryClient.invalidateQueries({ queryKey: GROUPS_KEY });
        void queryClient.invalidateQueries({ queryKey: RATIOS_KEY });
      }
      setModalError(metadataSaved
        ? t('分组资料已保存，但倍率未确认更新。请重新读取倍率后再试。') + ' ' + message
        : message);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = (name: string) => {
    if (name === 'default') {
      setError(t('不能删除默认分组'));
      return;
    }
    setConfirmState({
      title: t('删除分组'),
      message: `${t('确定删除分组')} ${name}?`,
      confirmText: t('删除'),
      danger: true,
      onConfirm: async () => {
        setError('');
        try {
          await api.deleteGroup(name);
          void queryClient.invalidateQueries({ queryKey: GROUPS_KEY });
          const stored = groupRatios[name] ?? null;
          try {
            if (!ratiosQuery.data) throw new Error(t('倍率配置读取失败'));
            await syncGroupRatio(name, stored, null);
            addToast(t('用户分组已删除'));
          } catch {
            setError(t('分组已删除，但倍率未确认移除。请在高级计费设置检查该名称。'));
          }
          void queryClient.invalidateQueries({ queryKey: RATIOS_KEY });
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      },
    });
  };

  return (
    <div className="groups-shell">
      {/* 嵌入 Settings billing 子标签使用，无独立路由；标题由外层 Tabs 提供 */}
      {error && !(groupsQuery.isError && groups.length === 0) && <div className="error-message">{error}</div>}
      {/* P1-8：倍率表失败不能静默成空表（否则编辑保存会删真实倍率） */}
      {ratiosQuery.isError && (
        <div className="error-message" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span>
            {t('分组倍率读取失败：')}
            {ratiosQuery.error instanceof Error ? ratiosQuery.error.message : String(ratiosQuery.error)}
          </span>
          <button type="button" className="btn btn-outline btn-sm" onClick={() => void ratiosQuery.refetch()}>
            {t('重试')}
          </button>
        </div>
      )}

      <div className="groups-content">
        {loading ? (
          <Loading text={t('加载用户分组')} />
        ) : (
          <Card
            title={`${t('用户组管理')} (${groups.length})`}
            actions={
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <div className="as-colset" ref={colPanelRef} style={{ position: 'relative', display: 'inline-block' }}>
                  <Tooltip label={t('列设置（显隐 / 顺序 / 对齐 / 列宽拖动）')}>
                    <button
                      type="button"
                      className={`btn btn-outline btn-sm${colPanelOpen ? ' as-colset-open' : ''}`}
                      onClick={() => setColPanelOpen((v) => !v)}
                      aria-label={t('列设置')}
                    >
                      <Columns3 size={14} />
                    </button>
                  </Tooltip>
                  {colPanelOpen && (
                    <TableColumnSettings
                      open
                      onClose={() => setColPanelOpen(false)}
                      defs={GRP_COL_DEFS}
                      items={colState.items}
                      onChange={commitCols}
                      onReset={resetCols}
                      anchorRef={colPanelRef}
                    />
                  )}
                </div>
                <Button onClick={openAdd}>{t('+ 新建分组')}</Button>
              </div>
            }
          >
            {groupsQuery.isError && groups.length === 0 ? (
              /* FE-16：读取失败不与「暂无自定义分组」同屏 —— 真实故障不能被空态掩盖 */
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, padding: '32px 0' }}>
                <div className="error-message">{error}</div>
                <button type="button" className="btn btn-outline btn-sm" onClick={() => void groupsQuery.refetch()}>
                  {t('重试')}
                </button>
              </div>
            ) : groups.length === 0 ? (
              <EmptyState
                message={t('暂无自定义分组，使用默认分组 (倍率 1.0)')}
                action={<Button onClick={openAdd}>{t('新建分组')}</Button>}
              />
            ) : (
              <div className="table-wrapper">
                <table>
                  <colgroup>
                    {appliedCols.map((c) => (
                      <col key={c.key} data-col-key={c.key} style={c.width != null ? { width: `${c.width}px` } : undefined} />
                    ))}
                  </colgroup>
                  <thead>
                    <tr>
                      {appliedCols.map((c, idx) => {
                        const grip = colResize.gripProps(c.key, {
                          isLast: idx === appliedCols.length - 1,
                          locked: c.locked,
                          defaultWidth: c.width,
                        });
                        return (
                          <th
                            key={c.key}
                            style={c.width != null ? { width: `${c.width}px` } : undefined}
                          >
                            {t(GRP_COL_DEFS.find((d) => d.key === c.key)?.label ?? c.key)}
                            {c.key !== 'act' && (
                              <span className="as-col-grip" title={t('拖动调整列宽 · 双击还原')} {...grip} />
                            )}
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {groups.map((g) => (
                      <tr key={g.name}>
{visibleKeySet.has('name') && (
                        <td>
                          <strong>{g.name}</strong>
                          {g.name === 'default' && (
                            <span className="default-tag">{t('默认')}</span>
                          )}
                        </td>
)}
{visibleKeySet.has('ratio') && (
                        <td>
                          <span
                            className="ratio-badge"
                            data-high={(groupRatios[g.name] ?? 1) > 1}
                            title={t('计费实际生效的分组倍率')}
                          >
                            ×{groupRatios[g.name] != null ? groupRatios[g.name] : 1}
                          </span>
                        </td>
)}
{visibleKeySet.has('models') && (
                        <td
                          style={{ fontSize: 12, color: 'var(--text-muted)', maxWidth: 300, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                          title={Array.isArray(g.allowed_models) && g.allowed_models.length > 0 ? g.allowed_models.join(', ') : t('全部')}
                        >
                          {Array.isArray(g.allowed_models) && g.allowed_models.length > 0
                            ? g.allowed_models.join(', ')
                            : t('全部')}
                        </td>
)}
{visibleKeySet.has('desc') && (
                        <td style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                          {g.description || '—'}
                        </td>
)}
                        {visibleKeySet.has('act') && (
                        <td>
                          <div className="actions-cell">
                            <button className="btn btn-outline btn-sm" onClick={() => openEdit(g)}>
                              {t('编辑')}
                            </button>
                            {g.name !== 'default' && (
                              <button className="btn btn-danger btn-sm" onClick={() => handleDelete(g.name)}>
                                {t('删除')}
                              </button>
                            )}
                          </div>
                        </td>
                      )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        )}
      </div>

      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />

      {/* 新建/编辑分组表单弹窗：FormDialog 原语接管遮罩/Esc/焦点/保存中态，
          页面只保留表单字段与提交逻辑 */}
      <FormDialog
        open={showModal}
        onClose={closeModal}
        editing={editing}
        title={editing ? t('编辑分组') : t('新建分组')}
        error={modalError}
        saving={saving}
        onSubmit={handleSave}
      >
        <div className="form-group">
          <label>{editing ? t('分组标识（不可修改）') : `${t('分组名称')} *`}</label>
          <input
            className="form-input"
            placeholder={t('例如：vip')}
            value={editing?.name ?? form.name}
            disabled={editing !== null}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
        </div>
        <div className="form-group">
          <label>{t('计费倍率')}</label>
          <input
            className="form-input"
            type="number"
            step="0.01"
            min="0"
            placeholder="1.0"
            value={form.ratio}
            disabled={ratioLocked}
            onChange={(e) => setForm({ ...form, ratio: e.target.value })}
          />
          <span className="form-hint">
            {ratioLocked
              ? t('倍率表读取失败，倍率暂不可编辑；请关闭弹窗后重试加载倍率')
              : t('倍率是系数，不是单价。×1 不变，×0.8 为八折。')}
          </span>
        </div>
        <fieldset className="form-group group-model-access">
          <legend>{t('模型权限')}</legend>
          <div className="group-model-mode">
            <label><input type="radio" name="group-model-mode" checked={form.model_mode === 'all'}
              onChange={() => setForm(prev => ({ ...prev, model_mode: 'all' }))} /> {t('允许全部模型')}</label>
            <label><input type="radio" name="group-model-mode" checked={form.model_mode === 'selected'}
              onChange={() => setForm(prev => ({ ...prev, model_mode: 'selected' }))} /> {t('仅允许所选模型')}</label>
          </div>
          {form.model_mode === 'selected' ? (
            <>
              <MultiSelect value={form.allowed_models} options={modelsQuery.data ?? []}
                onChange={allowed_models => setForm(prev => ({ ...prev, allowed_models }))}
                placeholder={t('搜索或输入对外模型 ID')}
                emptyHint={t('暂无模型候选，可输入完整对外模型 ID 后按回车。')} />
              <span className="form-hint">{t('请选择对外模型名。若某个映射也指向不允许的模型，不要将该映射加入白名单。')}</span>
            </>
          ) : <span className="form-hint">{t('本组不限制模型，后续新增的模型也不受本组白名单限制。')}</span>}
        </fieldset>
        <div className="form-group">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <label htmlFor="group-gpt">{form.name.trim() === 'default' ? t('限制普通用户使用 GPT') : t('套餐解锁 GPT')}</label>
            <Switch id="group-gpt"
              ariaLabel={form.name.trim() === 'default' ? t('限制普通用户使用 GPT') : t('套餐解锁 GPT')}
              checked={form.name.trim() === 'default' ? form.gpt_access === false : form.gpt_access === true}
              onChange={checked => setForm(prev => ({ ...prev, gpt_access: prev.name.trim() === 'default' ? !checked : checked }))} />
          </div>
          <span className="form-hint">{form.name.trim() === 'default'
            ? t('开启后，仅管理员或持有已授权套餐有效额度的用户可调用 GPT，包括映射别名。请先为对应的套餐用户组开启“套餐解锁 GPT”。')
            : t('普通用户 GPT 限制开启时，本组绑定的有效套餐额度可解锁 GPT。仅手动加入本组不会解锁。')}</span>
        </div>
        <div className="form-group">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <label htmlFor="group-purge">{t('破甲控制台')}</label>
            <Switch
              id="group-purge"
              ariaLabel={t('破甲控制台')}
              checked={form.purge_enabled}
              onChange={(purge_enabled) => setForm((prev) => ({ ...prev, purge_enabled }))}
            />
          </div>
          <span className="form-hint">{t('开启后，本组请求将应用全局破甲规则。全局关闭时不生效。')}</span>
        </div>
        <div className="form-group">
          <label>{t('分组描述')}</label>
          <input
            className="form-input"
            placeholder={t('分组描述')}
            value={form.description}
            onChange={(e) => setForm({ ...form, description: e.target.value })}
          />
        </div>
      </FormDialog>
    </div>
  );
}
