/**
 * ProxyPool — 路由代理面板（嵌入路由工作台，标题由外层分类提供；
 * 对照 Agent2API「网络代理」页 + ds2api 代理管理）。
 *
 * 集中管理一组命名代理（http/https/socks5），账号池的 proxy 字段用
 * `pool:<id>` / `rotate` / `rotate:<id>,<id>` 编码引用它们（改一处、
 * 多账号生效）；每条可独立做连通性测试（结果记入条目，重启后仍可见）。
 */
import FilterDisclosure from '../components/ui/FilterDisclosure';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Globe, Loader2, Pencil, Plus, RefreshCw, Search, SlidersHorizontal, Trash2 } from 'lucide-react';
import { api } from '../api';
import { proxyPoolItems } from '../api/endpoints/tickets';
import { useToast } from '../components/Toast';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import { Button, EmptyState, Input, Loading, Modal, Select, Switch } from '../components/ui';
import type { ProxyPoolItem } from '../types';
import './ProxyPool.css';

/** 新建 / 编辑表单形状 */
interface EntryForm {
  id: string;
  name: string;
  protocol: string;
  host: string;
  port: string;
  username: string;
  /** 编辑时留空 = 保留旧密码（后端口径） */
  password: string;
}

const EMPTY_FORM: EntryForm = {
  id: '',
  name: '',
  protocol: 'http',
  host: '',
  port: '',
  username: '',
  password: '',
};

/** 状态筛选口径（对齐 Agent2API proxies-page.tsx 的 `stateOf`） */
type ProxyStateFilter = 'all' | 'ok' | 'fail' | 'none' | 'off';

function proxyState(item: ProxyPoolItem): Exclude<ProxyStateFilter, 'all'> {
  if (!item.enabled) return 'off';
  const last = item.lastTest ?? null;
  if (!last || !last.tested_at) return 'none';
  return last.success ? 'ok' : 'fail';
}

function fmtTestedAt(value: number | null | undefined): string {
  if (!value || !Number.isFinite(value)) return '—';
  const ms = value < 1e11 ? value * 1000 : value;
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return '—';
  }
}

const PROXY_KEY = ['proxyPool', 'list'] as const;
const SETTINGS_KEY = ['proxyPool', 'settings'] as const;
const EMPTY_PROXY_ITEMS: ProxyPoolItem[] = [];

export default function ProxyPool(): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const queryClient = useQueryClient();

  // 代理池列表（useQuery；data 恒为数组，读取失败渲染错误态 + 重试）
  const proxyQuery = useQuery({
    queryKey: PROXY_KEY,
    queryFn: async (): Promise<ProxyPoolItem[]> => {
      const res = await api.listProxyPool();
      // P2-2：扁平 {success, items}（兼容未来 data.items 信封），归一化单点收敛
      return proxyPoolItems(res);
    },
  });
  useEffect(() => {
    if (proxyQuery.isError) {
      addToast((proxyQuery.error as Error)?.message || t('加载代理池失败'), 'error');
    }
  }, [proxyQuery.isError, proxyQuery.error, addToast, t]);

  const items = proxyQuery.data ?? EMPTY_PROXY_ITEMS;
  const loading = proxyQuery.isPending;

  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<EntryForm>(EMPTY_FORM);
  const [testingIds, setTestingIds] = useState<Set<string>>(new Set());
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  // 连通性测试设置（A2A GET/POST /api/proxies/settings）
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsUrl, setSettingsUrl] = useState('');
  const [settingsDefault, setSettingsDefault] = useState('');
  const [settingsError, setSettingsError] = useState('');
  // 筛选（A2A 代理池页的 搜索 / 协议 / 状态 三件套）：纯前端派生，不改接口
  const [keyword, setKeyword] = useState('');
  const [protocolFilter, setProtocolFilter] = useState('all');
  const [stateFilter, setStateFilter] = useState<ProxyStateFilter>('all');

  // 连通性测试设置（按需读取：settingsOpen 时启用；每次打开 refetch 拿最新值）
  const settingsQuery = useQuery({
    queryKey: SETTINGS_KEY,
    queryFn: () => api.proxySettings(),
    enabled: settingsOpen,
  });
  // settings 返回新数据（打开/重开 refetch）时同步到本地可编辑副本（渲染期同步，ref 守卫）
  const settingsSyncedRef = useRef<unknown>(null);
  if (settingsQuery.data && settingsQuery.data !== settingsSyncedRef.current) {
    settingsSyncedRef.current = settingsQuery.data;
    const data = settingsQuery.data.data;
    setSettingsUrl(data?.testUrl ?? '');
    setSettingsDefault(data?.defaults?.testUrl ?? '');
  }
  useEffect(() => {
    if (settingsQuery.isError) {
      setSettingsError((settingsQuery.error as Error)?.message || t('加载代理设置失败'));
    }
  }, [settingsQuery.isError, settingsQuery.error, t]);

  /** 把 mutation 返回的整份池写回缓存（后端每次写操作都回完整 items，省一次重取） */
  const writeItems = (next: ProxyPoolItem[]): void => {
    queryClient.setQueryData(PROXY_KEY, next);
  };

  // 新建 / 编辑代理
  const submitMutation = useMutation({
    mutationFn: (payload: Record<string, unknown>) =>
      payload.id ? api.updateProxyEntry(payload) : api.createProxyEntry(payload),
    onSuccess: (res, payload) => {
      writeItems(proxyPoolItems(res));
      setShowForm(false);
      addToast(payload.id ? t('代理已更新') : t('代理已创建'), 'success');
    },
    onError: (err) => addToast((err as Error).message || t('保存失败'), 'error'),
  });

  // 启用 / 停用
  const toggleMutation = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => api.enableProxyEntry(id, enabled),
    onSuccess: (res) => writeItems(proxyPoolItems(res)),
    onError: (err) => addToast((err as Error).message || t('操作失败'), 'error'),
  });

  // 删除
  const removeMutation = useMutation({
    mutationFn: (id: string) => api.removeProxyEntry(id),
    onSuccess: (res) => {
      writeItems(proxyPoolItems(res));
      addToast(t('已删除'), 'success');
    },
    onError: (err) => addToast((err as Error).message || t('删除失败'), 'error'),
  });

  // 同步 EasyClash
  const syncClashMutation = useMutation({
    mutationFn: () => api.syncClashProxyPool(),
    onSuccess: (res) => {
      writeItems(proxyPoolItems(res));
      if (res?.syncError) addToast(`${t('同步失败')}：${res.syncError}`, 'error');
      else addToast(t('已同步 {{n}} 条变更', { n: res?.changes ?? 0 }), 'success');
    },
    onError: (err) => addToast((err as Error).message || t('同步失败'), 'error'),
  });

  // 保存连通性测试设置
  const saveSettingsMutation = useMutation({
    mutationFn: (testUrl: string) => api.saveProxySettings({ testUrl }),
    onSuccess: (res) => {
      setSettingsUrl(res?.data?.testUrl ?? '');
      addToast(t('连通性测试设置已保存'), 'success');
      setSettingsOpen(false);
    },
    onError: (err) => setSettingsError((err as Error).message || t('保存失败')),
  });

  const openCreate = () => {
    setForm(EMPTY_FORM);
    setShowForm(true);
  };

  const openSettings = (): void => {
    setSettingsOpen(true);
    setSettingsError('');
    void settingsQuery.refetch();
  };

  const saveSettings = (e: FormEvent) => {
    e.preventDefault();
    const url = settingsUrl.trim();
    if (url && !/^https?:\/\//i.test(url)) {
      setSettingsError(t('测试网址要以 http:// 或 https:// 开头'));
      return;
    }
    setSettingsError('');
    saveSettingsMutation.mutate(url);
  };

  const openEdit = (entry: ProxyPoolItem) => {
    setForm({
      id: entry.id,
      name: entry.name,
      protocol: entry.protocol || 'http',
      host: entry.host,
      port: String(entry.port ?? ''),
      username: entry.username ?? '',
      // 密码不回传：留空提交 = 保留旧值（表单提示已说明）
      password: '',
    });
    setShowForm(true);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    submitMutation.mutate({
      id: form.id || undefined,
      name: form.name.trim(),
      protocol: form.protocol,
      host: form.host.trim(),
      port: Number(form.port),
      username: form.username.trim(),
      password: form.password,
    });
  };

  const toggleEnabled = (entry: ProxyPoolItem) => {
    toggleMutation.mutate({ id: entry.id, enabled: !entry.enabled });
  };

  const testEntry = async (entry: ProxyPoolItem) => {
    setTestingIds((prev) => new Set(prev).add(entry.id));
    try {
      const res = await api.testProxyEntry(entry.id);
      if (res.items) writeItems(res.items);
      if (res.success) {
        addToast(t('出口可用') + (res.ip ? `（IP ${res.ip}）` : ''), 'success');
      } else {
        addToast(`${t('测试失败')}：${res.error ?? ''}`, 'error');
      }
    } catch (err) {
      addToast((err as Error).message || t('测试失败'), 'error');
    } finally {
      setTestingIds((prev) => {
        const next = new Set(prev);
        next.delete(entry.id);
        return next;
      });
    }
  };

  const removeEntry = (entry: ProxyPoolItem) => {
    setConfirmState({
      title: t('删除代理'),
      message: t('确认删除代理「{{name}}」？引用它的账号会解析失败并回退报错。', { name: entry.name }),
      confirmText: t('删除'),
      danger: true,
      onConfirm: async () => {
        try {
          await removeMutation.mutateAsync(entry.id);
        } catch {
          /* 失败已由 mutation onError toast 提示 */
        } finally {
          setConfirmState(null);
        }
      },
    });
  };

  const copyReference = async (entry: ProxyPoolItem) => {
    try {
      await navigator.clipboard.writeText(`pool:${entry.id}`);
      addToast(t('已复制引用编码 pool:{{id}}', { id: entry.id }), 'success');
    } catch {
      addToast(`pool:${entry.id}`, 'warning');
    }
  };

  const testing = (id: string) => testingIds.has(id);

  /**
   * 手动同步 Clash Verge 出口（对齐 A2A「同步 EasyClash」）。
   *
   * 后端 `POST /api/proxy-pool/sync-clash` 回整份池 + `changes`（本次变更条数）
   * + `syncError`（Clash 没装 / 配置解析失败的说明，null = 成功）。同步失败时
   * 池本身不变，所以只提示原因、不改列表。
   */
  const syncClash = (): void => {
    syncClashMutation.mutate();
  };

  /** 协议候选：只列池里真出现过的协议，避免筛出一个恒空的选项 */
  const protocols = useMemo(
    () => [...new Set(items.map((item) => item.protocol || 'http'))].sort(),
    [items],
  );

  const stateCounts = useMemo(() => {
    const counts: Record<Exclude<ProxyStateFilter, 'all'>, number> = { ok: 0, fail: 0, none: 0, off: 0 };
    for (const item of items) counts[proxyState(item)] += 1;
    return counts;
  }, [items]);

  const shown = useMemo(() => {
    const query = keyword.trim().toLowerCase();
    return items.filter((item) => {
      if (protocolFilter !== 'all' && (item.protocol || 'http') !== protocolFilter) return false;
      if (stateFilter !== 'all' && proxyState(item) !== stateFilter) return false;
      if (!query) return true;
      return [item.name, item.host, item.protocol, String(item.port), item.username ?? '']
        .join(' ')
        .toLowerCase()
        .includes(query);
    });
  }, [items, keyword, protocolFilter, stateFilter]);

  const filtersActive = keyword.trim() !== '' || protocolFilter !== 'all' || stateFilter !== 'all';
  const clearFilters = (): void => {
    setKeyword('');
    setProtocolFilter('all');
    setStateFilter('all');
  };

  const stateOptions: Array<{ value: ProxyStateFilter; label: string; count: number }> = [
    { value: 'all', label: t('全部'), count: items.length },
    { value: 'ok', label: t('可用'), count: stateCounts.ok },
    { value: 'fail', label: t('失败'), count: stateCounts.fail },
    { value: 'none', label: t('未检测'), count: stateCounts.none },
    { value: 'off', label: t('已禁用'), count: stateCounts.off },
  ];

  return (
    <div className="proxy-panel">
      <div className="proxy-titlebar">
        <div className="proxy-title">
          <h2 className="proxy-title-name">{t('网络代理')}</h2>
          <span className="proxy-panel-desc">
            {t('在这里管理出口代理和检测连接。已有绑定不会因入口移动而改变。')}
          </span>
          <span className="proxy-meta">
            {t('共 {{n}} 条', { n: items.length })}
            {' · '}
            {t('可用')} {stateCounts.ok}
            {' · '}
            {t('失败')} {stateCounts.fail}
            {' · '}
            {t('未检测')} {stateCounts.none}
            {' · '}
            {t('已禁用')} {stateCounts.off}
          </span>
        </div>
        <div className="proxy-head-actions proxy-toolbar">
          <Button variant="primary" size="sm" onClick={openCreate} style={{ gap: 6 }}>
            <Plus size={13} /> {t('新建代理')}
          </Button>
          <Button variant="outline" size="sm" onClick={openSettings} style={{ gap: 6 }}>
            <SlidersHorizontal size={13} /> {t('连通性测试设置')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => syncClash()}
            disabled={syncClashMutation.isPending}
            style={{ gap: 6 }}
          >
            {syncClashMutation.isPending ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
            {t('同步 EasyClash')}
          </Button>
          <Button variant="outline" size="sm" onClick={() => void proxyQuery.refetch()} style={{ gap: 6 }}>
            <RefreshCw size={13} /> {t('刷新')}
          </Button>
        </div>
      </div>

      {!loading && items.length > 0 ? (
        <FilterDisclosure
          onResetAdvanced={() => {
            setStateFilter('all');
            setProtocolFilter('all');
          }}
          panelClassName="proxy-filters" activeCount={[stateFilter !== 'all', protocolFilter !== 'all'].filter(Boolean).length}
          primary={<>
              <div className="proxy-search">
                <Search size={13} className="proxy-search-icon" />
                <input
                  className="form-input"
                  type="search"
                  value={keyword}
                  placeholder={t('搜索名称 / 地址 / 端口')}
                  aria-label={t('搜索代理')}
                  onChange={(e) => setKeyword(e.target.value)}
                />
              </div>
          </>}
        >
          <div className="proxy-seg" role="tablist" aria-label={t('按状态筛选')}>
            {stateOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                className={`proxy-seg-btn${stateFilter === option.value ? ' active' : ''}`}
                onClick={() => setStateFilter(option.value)}
              >
                {option.label}（{option.count}）
              </button>
            ))}
          </div>
          <select
            className="form-input proxy-mini-select"
            value={protocolFilter}
            onChange={(e) => setProtocolFilter(e.target.value)}
            aria-label={t('按协议筛选')}
          >
            <option value="all">{t('全部协议')}</option>
            {protocols.map((protocol) => (
              <option key={protocol} value={protocol}>
                {protocol.toUpperCase()}
              </option>
            ))}
          </select>

          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!filtersActive}
            onClick={clearFilters}
          >
            {t('清空筛选')}
          </Button>
        </FilterDisclosure>
      ) : null}

      {loading ? (
        <div className="proxy-body">
          <Loading />
        </div>
      ) : proxyQuery.isError ? (
        /* FE-28：加载失败渲染持久错误态 + 重试（原来只剩 3 秒 toast，随后像「空池」） */
        <div className="proxy-body" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
          <div className="error-message">
            {(proxyQuery.error as Error)?.message || t('加载代理池失败')}
          </div>
          <Button variant="outline" size="sm" onClick={() => void proxyQuery.refetch()}>
            {t('重试')}
          </Button>
        </div>
      ) : items.length === 0 ? (
        <div className="proxy-body">
          <EmptyState icon="🌐" message={t('还没有代理')} />
        </div>
      ) : shown.length === 0 ? (
        <div className="proxy-body">
          <EmptyState
            icon="🌐"
            message={t('没有匹配当前筛选的出口')}
            action={
              <Button variant="secondary" size="sm" onClick={clearFilters}>
                {t('清空筛选')}
              </Button>
            }
          />
        </div>
      ) : (
        <div className="proxy-table-wrap">
          <table className="proxy-table">
            <colgroup>
              <col style={{ width: '21%' }} />
              <col style={{ width: '7%' }} />
              <col style={{ width: '23%' }} />
              <col style={{ width: '9%' }} />
              <col style={{ width: '7%' }} />
              <col style={{ width: '18%' }} />
              <col style={{ width: '15%' }} />
            </colgroup>
            <thead>
              <tr>
                <th>{t('名称')}</th>
                <th>{t('协议')}</th>
                <th>{t('主机')}</th>
                <th>{t('用户名')}</th>
                <th>{t('启用')}</th>
                <th>{t('状态')}</th>
                <th className="ta-right">{t('操作')}</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((entry) => {
                const last = entry.lastTest ?? null;
                const fromClash = entry.source === 'clash';
                const tested = Boolean(last && last.tested_at);
                const statusLabel = !entry.enabled
                  ? t('已禁用')
                  : tested
                    ? (last?.success ? t('可用') : t('失败'))
                    : t('未检测');
                const statusClass = !entry.enabled
                  ? 'off'
                  : tested
                    ? (last?.success ? 'ok' : 'bad')
                    : 'none';
                const testedAt = tested ? fmtTestedAt(last?.tested_at) : '';
                const statusDetail = tested
                  ? last?.success
                    ? `${last?.ip || '—'} · ${last?.duration_ms ?? 0}ms · ${t('检测于 {{time}}', { time: testedAt })}`
                    : `${t('测试失败')}：${last?.error || t('连接失败')} · ${t('检测于 {{time}}', { time: testedAt })}`
                  : t('未检测');
                return (
                  <tr key={entry.id} className={`proxy-row${entry.enabled ? '' : ' proxy-off'}`}>
                    <td>
                      <div className="proxy-name">
                        <span className="proxy-name-text">{entry.name}</span>
                        <span className="proxy-name-sub">
                          {fromClash ? <span className="proxy-src-tag">{t('只读：在 EasyClash 里改')}</span> : null}
                          {entry.usedBy && entry.usedBy.length > 0 ? (
                            <span className="proxy-usedby">
                              {t('{{count}} 个账号引用', { count: entry.usedBy.length })}
                            </span>
                          ) : null}
                        </span>
                      </div>
                    </td>
                    <td>
                      <span className="proxy-proto">{(entry.protocol || 'http').toUpperCase()}</span>
                    </td>
                    <td>
                      <span className="proxy-addr">
                        {entry.protocol}://{entry.host}:{entry.port}
                      </span>
                    </td>
                    <td>
                      <span className="proxy-user">
                        {entry.username || '—'}
                        {entry.has_password ? (
                          <span className="proxy-auth-flag" title={t('密码')}>
                            •••
                          </span>
                        ) : null}
                      </span>
                    </td>
                    <td>
                      <Switch
                        checked={entry.enabled}
                        onChange={() => toggleEnabled(entry)}
                        ariaLabel={t('启用 {{name}}', { name: entry.name })}
                      />
                    </td>
                    <td>
                      <div className="proxy-status-cell">
                        <span className={`proxy-badge ${statusClass}`}>{statusLabel}</span>
                        {tested ? (
                          <span className="proxy-status-sub" title={statusDetail}>
                            {statusDetail}
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td>
                      <div className="proxy-actions">
                        <button
                          type="button"
                          className="proxy-act-btn icon-only"
                          onClick={() => testEntry(entry)}
                          disabled={testing(entry.id)}
                          title={t('测试')}
                          aria-label={t('测试')}
                        >
                          {testing(entry.id) ? (
                            <Loader2 size={12} className="spin" />
                          ) : (
                            <Globe size={12} />
                          )}
                        </button>
                        <button
                          type="button"
                          className="proxy-act-btn icon-only"
                          onClick={() => copyReference(entry)}
                          title={t('复制')}
                          aria-label={t('复制')}
                        >
                          <Copy size={12} />
                        </button>
                        {fromClash ? null : (
                          <button
                            type="button"
                            className="proxy-act-btn icon-only"
                            onClick={() => openEdit(entry)}
                            title={t('编辑代理')}
                            aria-label={t('编辑代理')}
                          >
                            <Pencil size={12} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="proxy-act-btn danger icon-only"
                          onClick={() => removeEntry(entry)}
                          title={t('删除代理')}
                          aria-label={t('删除代理')}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <Modal
        open={settingsOpen}
        onClose={() => {
          if (!saveSettingsMutation.isPending) setSettingsOpen(false);
        }}
        closeOnOverlayClick={!saveSettingsMutation.isPending}
        size="md"
        title={t('连通性测试设置')}
        footer={(
          <>
            <Button
              type="button"
              variant="outline"
              style={{ marginRight: 'auto' }}
              onClick={() => {
                setSettingsUrl('');
                setSettingsError('');
              }}
            >
              {t('恢复默认')}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => setSettingsOpen(false)}
              disabled={saveSettingsMutation.isPending}
            >
              {t('取消')}
            </Button>
            <Button
              type="submit"
              form="proxy-settings-form"
              disabled={saveSettingsMutation.isPending}
            >
              {saveSettingsMutation.isPending && <Loader2 size={14} className="spin" />} {t('保存设置')}
            </Button>
          </>
        )}
      >
        <form id="proxy-settings-form" onSubmit={saveSettings} className="proxy-form">
          <Input
            label={t('测试目标网址')}
            placeholder={settingsDefault}
            value={settingsUrl}
            onChange={(e) => setSettingsUrl(e.target.value)}
          />
          <span className="form-hint">
            {t('通过代理访问该网址，检查是否能收到 HTTP 响应。留空沿用网关默认值。')}
          </span>
          {settingsError && <span className="form-hint proxy-form-error">❌ {settingsError}</span>}
        </form>
      </Modal>

      <Modal
        open={showForm}
        onClose={() => {
          if (!submitMutation.isPending) setShowForm(false);
        }}
        closeOnOverlayClick={!submitMutation.isPending}
        size="md"
        title={form.id ? t('编辑代理') : t('新建代理')}
        footer={(
          <>
            <Button
              type="button"
              variant="outline"
              onClick={() => setShowForm(false)}
              disabled={submitMutation.isPending}
            >
              {t('取消')}
            </Button>
            <Button type="submit" form="proxy-entry-form" disabled={submitMutation.isPending}>
              {submitMutation.isPending && <Loader2 size={14} className="spin" />} {t('保存')}
            </Button>
          </>
        )}
      >
        <form id="proxy-entry-form" onSubmit={submit} className="proxy-form">
          <div className="proxy-form-row">
            <Input
              label={t('名称')}
              placeholder={t('如：香港节点')}
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              required
            />
            <div className="form-group">
              <label>{t('协议')}</label>
              <Select
                value={form.protocol}
                onChange={(e) => setForm({ ...form, protocol: e.target.value })}
              >
                <option value="http">http</option>
                <option value="https">https</option>
                <option value="socks5">socks5</option>
                <option value="socks5h">socks5h</option>
              </Select>
              <span className="form-hint">
                {t('socks5 与 socks5h 均可：socks5 会按 socks5h（DNS 在代理端解析）处理')}
              </span>
            </div>
          </div>
          <div className="proxy-form-row">
            <Input
              label={t('主机')}
              placeholder="127.0.0.1"
              value={form.host}
              onChange={(e) => setForm({ ...form, host: e.target.value })}
              required
            />
            <Input
              label={t('端口')}
              placeholder="8080"
              type="number"
              min={1}
              max={65535}
              value={form.port}
              onChange={(e) => setForm({ ...form, port: e.target.value })}
              required
            />
          </div>
          <div className="proxy-form-row">
            <Input
              label={t('用户名（可选）')}
              value={form.username}
              onChange={(e) => setForm({ ...form, username: e.target.value })}
            />
            <Input
              label={t('密码（可选）')}
              type="password"
              hint={form.id ? t('留空保留当前密码') : undefined}
              value={form.password}
              onChange={(e) => setForm({ ...form, password: e.target.value })}
            />
          </div>
        </form>
      </Modal>

      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />
    </div>
  );
}
