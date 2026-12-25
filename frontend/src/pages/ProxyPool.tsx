/**
 * ProxyPool — 路由代理面板（嵌入路由工作台，标题由外层分类提供；
 * 对照 Agent2API「网络代理」页 + ds2api 代理管理）。
 *
 * 集中管理一组命名代理（http/https/socks5），账号池的 proxy 字段用
 * `pool:<id>` / `rotate` / `rotate:<id>,<id>` 编码引用它们（改一处、
 * 多账号生效）；每条可独立做连通性测试（结果记入条目，重启后仍可见）。
 * 支持批量导入、批量测试、批量删除（clash 镜像条目只读跳过）与列设置。
 */
import FilterDisclosure from '../components/ui/FilterDisclosure';
import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Columns3, Copy, Globe, Loader2, Pencil, Plus, RefreshCw, Search, SlidersHorizontal, Trash2 } from 'lucide-react';
import { api } from '../api';
import { proxyPoolItems } from '../api/endpoints/tickets';
import { useToast } from '../components/Toast';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import { Button, EmptyState, Input, Loading, Modal, Select, Switch } from '../components/ui';
import TableColumnSettings from '../components/ui/TableColumnSettings';
import { Tooltip } from '../components/ui';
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
import { copyText } from '../lib/clipboard';
import { parseProxyList, proxyAddress, type ProxyImportDraft, type ProxyImportIssue } from '../lib/proxy-import';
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

/** 与 A2A `canRemoveItem` 同口径：clash 镜像条目只读不可删 */
export function canRemoveProxyItem(item: ProxyPoolItem): boolean {
  if (typeof item.deletable === 'boolean') return item.deletable;
  return item.source !== 'clash';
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
const LS_TCOLS = tableColcfgKey('proxyPool');
const EMPTY_PROXY_ITEMS: ProxyPoolItem[] = [];

/** 代理池表列声明（对照 A2A `proxies-columns.ts` PROXY_COLUMNS） */
const PROXY_COL_DEFS: TableColumnDef[] = [
  { key: 'select', label: '选择', align: 'center', width: 36, locked: true },
  { key: 'name', label: '名称', width: 200 },
  { key: 'protocol', label: '协议', width: 90 },
  { key: 'addr', label: '地址', width: 220 },
  { key: 'user', label: '用户名', width: 120 },
  { key: 'state', label: '启用', align: 'center', width: 80 },
  { key: 'status', label: '最近检测', width: 240 },
  { key: 'actions', label: '操作', align: 'right', width: 170, locked: true },
];

type AddMode = 'single' | 'batch';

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
  const [addMode, setAddMode] = useState<AddMode>('single');
  const [form, setForm] = useState<EntryForm>(EMPTY_FORM);
  const [testingIds, setTestingIds] = useState<Set<string>>(new Set());
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  // 批量选择 / 批量测试 / 批量删除
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
  // 连通性测试设置（A2A GET/POST /api/proxies/settings）
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsUrl, setSettingsUrl] = useState('');
  const [settingsDefault, setSettingsDefault] = useState('');
  const [settingsError, setSettingsError] = useState('');
  // 筛选（A2A 代理池页的 搜索 / 协议 / 状态 三件套）：纯前端派生，不改接口
  const [keyword, setKeyword] = useState('');
  const [protocolFilter, setProtocolFilter] = useState('all');
  const [stateFilter, setStateFilter] = useState<ProxyStateFilter>('all');
  // 列设置（A2A wbColSettings）
  const [colState, setColState] = useState<TableColumnState>(() => readTableColumns(LS_TCOLS, PROXY_COL_DEFS));
  const [colPanelOpen, setColPanelOpen] = useState(false);
  const colPanelRef = useRef<HTMLDivElement | null>(null);
  const commitCols = (next: TableColumnItem[], persist: boolean): void => {
    setColState((prev) => {
      const nextState: TableColumnState = { ...prev, items: next };
      if (persist) writeTableColumns(LS_TCOLS, nextState);
      return nextState;
    });
  };
  const resetCols = (): void => {
    setColState(resetTableColumns(LS_TCOLS, PROXY_COL_DEFS));
  };
  const appliedCols = useMemo(() => applyTableColumns(colState, PROXY_COL_DEFS), [colState]);

  // 表单内「测试出口」（测未保存草稿）
  const [draftTesting, setDraftTesting] = useState(false);
  const [draftStatus, setDraftStatus] = useState<{ kind: 'info' | 'ok' | 'err'; text: string } | null>(null);

  // 批量添加编辑器状态
  const [batchInput, setBatchInput] = useState('');
  const [batchRows, setBatchRows] = useState<ProxyImportDraft[]>([]);
  const [batchIssues, setBatchIssues] = useState<ProxyImportIssue[]>([]);
  const [batchPicked, setBatchPicked] = useState<Set<number>>(new Set());
  const [batchEditBusy, setBatchEditBusy] = useState<'save' | 'test' | ''>('');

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

  // 条目消失时同步剔除勾选（与 A2A `accept` 同口径）
  useEffect(() => {
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      const alive = new Set(items.map((item) => item.id));
      let changed = false;
      const next = new Set<string>();
      prev.forEach((id) => {
        if (alive.has(id)) next.add(id);
        else changed = true;
      });
      return changed ? next : prev;
    });
  }, [items]);

  const openCreate = () => {
    setForm(EMPTY_FORM);
    setAddMode('single');
    setDraftStatus(null);
    setDraftTesting(false);
    setBatchInput('');
    setBatchRows([]);
    setBatchIssues([]);
    setBatchPicked(new Set());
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
    setAddMode('single');
    setDraftStatus(null);
    setDraftTesting(false);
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

  /** 单条连通性测试；返回测试结论供批量测试汇总（不静默吞失败） */
  const runSingleTest = async (entry: ProxyPoolItem): Promise<{ success: boolean; saveError?: string | null }> => {
    setTestingIds((prev) => new Set(prev).add(entry.id));
    try {
      const res = await api.testProxyEntry(entry.id);
      if (res.items) writeItems(res.items);
      if (res.success) {
        addToast(t('出口可用') + (res.ip ? `（IP ${res.ip}）` : ''), 'success');
      } else {
        addToast(`${t('测试失败')}：${res.error ?? ''}`, 'error');
      }
      return { success: Boolean(res.success), saveError: res.saveError };
    } catch (err) {
      addToast((err as Error).message || t('测试失败'), 'error');
      return { success: false };
    } finally {
      setTestingIds((prev) => {
        const next = new Set(prev);
        next.delete(entry.id);
        return next;
      });
    }
  };

  const testEntry = async (entry: ProxyPoolItem) => {
    if (batchBusy) return;
    await runSingleTest(entry);
  };

  const removeEntry = (entry: ProxyPoolItem) => {
    if (!canRemoveProxyItem(entry)) {
      addToast(t('该代理正在与 EasyClash 同步，不能删除（请到 EasyClash 里删）'), 'error');
      return;
    }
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

  const batchTest = async (targets: ProxyPoolItem[]): Promise<void> => {
    if (batchBusy || !targets.length) return;
    setBatchBusy(true);
    setBatchProgress({ done: 0, total: targets.length });
    let ok = 0;
    let failed = 0;
    let saveError = '';
    try {
      for (const [index, item] of targets.entries()) {
        setBatchProgress({ done: index, total: targets.length });
        setTestingIds((prev) => new Set(prev).add(item.id));
        try {
          const res = await api.testProxyEntry(item.id);
          if (res.items) writeItems(res.items);
          if (res.success) ok += 1;
          else failed += 1;
          if (res.saveError && !saveError) saveError = res.saveError;
        } catch {
          failed += 1;
        } finally {
          setTestingIds((prev) => {
            const next = new Set(prev);
            next.delete(item.id);
            return next;
          });
        }
      }
    } finally {
      setBatchBusy(false);
      setBatchProgress(null);
    }
    addToast(
      failed
        ? t('批量测试完成：{{ok}} 个可用、{{failed}} 个失败（共 {{total}} 个）', { ok, failed, total: targets.length })
        : t('批量测试完成：{{ok}} 个可用（共 {{total}} 个）', { ok, total: targets.length }),
      failed ? 'error' : 'success',
    );
    if (saveError) addToast(t('部分测试结果没能记下：{{reason}}', { reason: saveError }), 'error');
  };

  const prepareBatchRemove = (): { deletable: ProxyPoolItem[]; skipped: number } => {
    const picked = items.filter((item) => selected.has(item.id));
    const deletable = picked.filter((item) => canRemoveProxyItem(item));
    return { deletable, skipped: picked.length - deletable.length };
  };

  const removeBatch = (targets: ProxyPoolItem[], skipped: number): void => {
    if (!targets.length) return;
    setConfirmState({
      title: t('批量删除代理'),
      message: t('确定删除选中的 {{count}} 个代理？{{names}}{{skipText}}', {
        count: targets.length,
        names: targets.slice(0, 5).map((item) => item.name).join('、'),
        skipText: skipped > 0 ? t('；另有 {{n}} 条 EasyClash 同步条目将跳过', { n: skipped }) : '',
      }),
      confirmText: t('删除'),
      danger: true,
      onConfirm: async () => {
        setBatchBusy(true);
        setBatchProgress({ done: 0, total: targets.length });
        let done = 0;
        let failed = 0;
        let firstError = '';
        let latestItems: ProxyPoolItem[] | undefined;
        for (const [index, item] of targets.entries()) {
          setBatchProgress({ done: index, total: targets.length });
          try {
            const res = await api.removeProxyEntry(item.id);
            latestItems = proxyPoolItems(res);
            done += 1;
          } catch (err) {
            failed += 1;
            if (!firstError) firstError = (err as Error)?.message || String(err);
          }
        }
        setBatchBusy(false);
        setBatchProgress(null);
        if (latestItems) writeItems(latestItems);
        else await queryClient.invalidateQueries({ queryKey: PROXY_KEY });
        setSelected(new Set());
        addToast(
          failed
            ? t('已删除 {{done}} 个代理，{{failed}} 个失败（{{reason}}）', { done, failed, reason: firstError })
            : t('已删除 {{n}} 个代理', { n: done }),
          failed ? 'error' : 'success',
        );
        setConfirmState(null);
      },
    });
  };

  const copyTextValue = async (text: string, okMsg: string) => {
    const ok = await copyText(text);
    addToast(ok ? okMsg : text, ok ? 'success' : 'warning');
  };

  const copyReference = (entry: ProxyPoolItem) =>
    copyTextValue(`pool:${entry.id}`, t('已复制引用编码 pool:{{id}}', { id: entry.id }));

  const copyAddress = (entry: ProxyPoolItem) =>
    copyTextValue(`${entry.protocol}://${entry.host}:${entry.port}`, t('已复制地址'));

  // ── 表单内测试未保存草稿（A2A testDraftProxy） ──
  const testDraft = async (): Promise<void> => {
    const host = form.host.trim();
    const port = Number(form.port);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      setDraftStatus({ kind: 'err', text: t('请填写有效的主机与 1-65535 端口') });
      return;
    }
    setDraftTesting(true);
    setDraftStatus({ kind: 'info', text: t('正在连接上游…') });
    try {
      const res = await api.testProxyDraft({
        source: 'custom',
        protocol: form.protocol,
        host,
        port,
        username: form.username.trim(),
        password: form.password,
      });
      const result = res?.data;
      const durMs = result?.duration_ms;
      const suffix = typeof durMs === 'number' && durMs >= 0
        ? (durMs < 1000 ? `${Math.round(durMs)}ms` : `${(durMs / 1000).toFixed(1)}s`)
        : '';
      if (result?.success) {
        setDraftStatus({
          kind: 'ok',
          text: `${t('出口可用')}${result.ip ? `（IP ${result.ip}）` : ''}${suffix ? ` · ${suffix}` : ''}`,
        });
      } else {
        setDraftStatus({ kind: 'err', text: result?.error || t('连接失败') });
      }
    } catch (err) {
      setDraftStatus({ kind: 'err', text: (err as Error)?.message || t('测试失败') });
    } finally {
      setDraftTesting(false);
    }
  };

  // ── 批量添加（A2A ProxyBatchEditor 等价：解析 → 勾选 → 测试/保存） ──
  const parseBatchInput = (): void => {
    const result = parseProxyList(batchInput, batchRows, t);
    setBatchRows((prev) => [...prev, ...result.items]);
    setBatchPicked((prev) => {
      const next = new Set(prev);
      for (let i = 0; i < result.items.length; i += 1) next.add(batchRows.length + i);
      return next;
    });
    setBatchInput(result.remaining);
    setBatchIssues(result.issues);
    addToast(
      t('已识别 {{n}} 条代理，跳过 {{duplicates}} 条重复地址', { n: result.items.length, duplicates: result.duplicates }),
      result.issues.length > 0 ? 'error' : 'success',
    );
  };

  const testBatchDrafts = async (): Promise<void> => {
    const targets = batchRows
      .map((draft, index) => ({ draft, index }))
      .filter(({ index }) => batchPicked.has(index));
    if (!targets.length) return;
    setBatchEditBusy('test');
    let ok = 0;
    for (const [idx, { draft }] of targets.entries()) {
      setBatchProgress({ done: idx, total: targets.length });
      try {
        const res = await api.testProxyDraft({
          source: 'custom',
          protocol: draft.protocol,
          host: draft.host,
          port: draft.port,
          username: draft.username,
          password: draft.password,
        });
        if (res?.data?.success) ok += 1;
      } catch {
        /* 计失败 */
      }
    }
    setBatchProgress(null);
    setBatchEditBusy('');
    addToast(
      t('批量测试完成：{{ok}} 个可用、{{failed}} 个失败（共 {{total}} 个）', {
        ok,
        failed: targets.length - ok,
        total: targets.length,
      }),
      ok === targets.length ? 'success' : 'error',
    );
  };

  const saveBatchDrafts = async (): Promise<void> => {
    const targets = batchRows
      .map((draft, index) => ({ draft, index }))
      .filter(({ index }) => batchPicked.has(index));
    if (!targets.length) return;
    if (targets.some(({ draft }) => !draft.name.trim())) {
      addToast(t('请填写代理名称'), 'error');
      return;
    }
    setBatchEditBusy('save');
    try {
      const res = await api.importProxyPool(targets.map(({ draft }) => ({ ...draft, name: draft.name.trim() })));
      writeItems(proxyPoolItems(res));
      const report = res.report;
      const addedIdx = new Set((report?.added ?? []).map((a) => a.index));
      const dupIdx = new Set(report?.duplicates ?? []);
      const errByLocalIdx = new Map((report?.errors ?? []).map((e) => [e.index, e.error]));
      const finishedLocal = new Set<number>();
      targets.forEach(({ index }, localPos) => {
        if (addedIdx.has(localPos) || dupIdx.has(localPos)) finishedLocal.add(index);
      });
      setBatchRows((prev) => prev.filter((_, index) => !finishedLocal.has(index)));
      setBatchPicked(new Set());
      const message = t('批量添加完成：新增 {{added}} 条，重复 {{duplicates}} 条，失败 {{failed}} 条', {
        added: report?.added.length ?? 0,
        duplicates: report?.duplicates.length ?? 0,
        failed: report?.errors.length ?? 0,
      });
      if ((report?.errors.length ?? 0) > 0) {
        const firstErr = errByLocalIdx.get(0) || report?.errors[0]?.error || '';
        addToast(`${message}${firstErr ? `：${firstErr}` : ''}`, 'error');
      } else {
        addToast(message, 'success');
      }
      if ((report?.added.length ?? 0) > 0 && (report?.errors.length ?? 0) === 0) {
        setShowForm(false);
      }
    } catch (err) {
      addToast((err as Error).message || t('批量添加失败'), 'error');
    } finally {
      setBatchEditBusy('');
    }
  };

  const testing = (id: string) => testingIds.has(id);
  const locked = batchBusy || testingIds.size > 0 || syncClashMutation.isPending;

  /**
   * 手动同步 Clash Verge 出口（对齐 A2A「同步 EasyClash」）。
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

  const allShownPicked = shown.length > 0 && shown.every((item) => selected.has(item.id));
  const selectedItems = useMemo(() => items.filter((item) => selected.has(item.id)), [items, selected]);

  const togglePickAll = (checked: boolean): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const item of shown) {
        if (checked) next.add(item.id);
        else next.delete(item.id);
      }
      return next;
    });
  };

  const togglePickOne = (id: string): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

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

  const renderCell = (colKey: string, entry: ProxyPoolItem): JSX.Element | null => {
    const last = entry.lastTest ?? null;
    const fromClash = entry.source === 'clash';
    const deletable = canRemoveProxyItem(entry);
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
    switch (colKey) {
      case 'select':
        return (
          <td className="col-select">
            <input
              type="checkbox"
              checked={selected.has(entry.id)}
              disabled={locked}
              onChange={() => togglePickOne(entry.id)}
              aria-label={t('勾选「{{name}}」', { name: entry.name })}
            />
          </td>
        );
      case 'name':
        return (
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
        );
      case 'protocol':
        return (
          <td>
            <span className="proxy-proto">{(entry.protocol || 'http').toUpperCase()}</span>
          </td>
        );
      case 'addr':
        return (
          <td>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <span className="proxy-addr">
                {entry.protocol}://{entry.host}:{entry.port}
              </span>
              <button
                type="button"
                className="proxy-act-btn icon-only"
                onClick={() => void copyAddress(entry)}
                title={t('复制地址')}
                aria-label={t('复制地址')}
              >
                <Copy size={12} />
              </button>
            </div>
          </td>
        );
      case 'user':
        return (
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
        );
      case 'state':
        return (
          <td>
            <Switch
              checked={entry.enabled}
              onChange={() => toggleEnabled(entry)}
              ariaLabel={t('启用 {{name}}', { name: entry.name })}
            />
          </td>
        );
      case 'status':
        return (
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
        );
      case 'actions':
        return (
          <td>
            <div className="proxy-actions">
              <button
                type="button"
                className="proxy-act-btn icon-only"
                onClick={() => void testEntry(entry)}
                disabled={locked || testing(entry.id)}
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
                onClick={() => void copyReference(entry)}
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
                  disabled={locked}
                >
                  <Pencil size={12} />
                </button>
              )}
              {deletable ? (
                <button
                  type="button"
                  className="proxy-act-btn danger icon-only"
                  onClick={() => removeEntry(entry)}
                  title={t('删除代理')}
                  aria-label={t('删除代理')}
                  disabled={locked}
                >
                  <Trash2 size={12} />
                </button>
              ) : null}
            </div>
          </td>
        );
      default:
        return null;
    }
  };

  const footerNode = showForm ? (
    addMode === 'batch' ? (
      <>
        <Button type="button" variant="outline" style={{ marginRight: 'auto' }} disabled={Boolean(batchEditBusy)}
          onClick={() => setShowForm(false)}>
          {t('关闭')}
        </Button>
        <Button type="button" variant="outline" disabled={Boolean(batchEditBusy) || batchPicked.size === 0}
          onClick={() => void testBatchDrafts()}>
          {batchEditBusy === 'test' && batchProgress
            ? t('测试中 {{done}}/{{total}}', { done: batchProgress.done, total: batchProgress.total })
            : t('批量测试（{{n}}）', { n: batchPicked.size })}
        </Button>
        <Button type="button" disabled={Boolean(batchEditBusy) || batchPicked.size === 0}
          onClick={() => void saveBatchDrafts()}>
          {batchEditBusy === 'save' ? t('保存中…') : t('批量添加（{{n}}）', { n: batchPicked.size })}
        </Button>
      </>
    ) : (
      <>
        <Button
          type="button"
          variant="outline"
          onClick={() => setShowForm(false)}
          disabled={submitMutation.isPending || draftTesting}
          style={{ marginRight: 'auto' }}
        >
          {t('取消')}
        </Button>
        <Button type="button" variant="outline" disabled={submitMutation.isPending || draftTesting}
          onClick={() => void testDraft()}>
          {draftTesting ? t('测试中…') : t('测试出口')}
        </Button>
        <Button type="submit" form="proxy-entry-form" disabled={submitMutation.isPending || draftTesting}>
          {submitMutation.isPending && <Loader2 size={14} className="spin" />} {t('保存')}
        </Button>
      </>
    )
  ) : undefined;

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
          <Button variant="primary" size="sm" onClick={openCreate} style={{ gap: 6 }} disabled={locked}>
            <Plus size={13} /> {t('新建代理')}
          </Button>
          <Button variant="outline" size="sm" onClick={openSettings} style={{ gap: 6 }}>
            <SlidersHorizontal size={13} /> {t('连通性测试设置')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => syncClash()}
            disabled={syncClashMutation.isPending || batchBusy || testingIds.size > 0}
            style={{ gap: 6 }}
          >
            {syncClashMutation.isPending ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
            {t('同步 EasyClash')}
          </Button>
          <Button variant="outline" size="sm" onClick={() => void proxyQuery.refetch()} style={{ gap: 6 }} disabled={locked}>
            <RefreshCw size={13} /> {t('刷新')}
          </Button>
          <div className="as-colset" ref={colPanelRef} style={{ position: 'relative', display: 'inline-block' }}>
            <Tooltip label={t('列设置')}>
              <Button
                variant="outline"
                size="sm"
                aria-label={t('列设置')}
                onClick={() => setColPanelOpen((v) => !v)}
              >
                <Columns3 size={14} />
              </Button>
            </Tooltip>
            {colPanelOpen && (
              <TableColumnSettings
                open
                onClose={() => setColPanelOpen(false)}
                defs={PROXY_COL_DEFS}
                items={colState.items}
                onChange={commitCols}
                onReset={resetCols}
                anchorRef={colPanelRef}
              />
            )}
          </div>
        </div>
      </div>

      {selectedItems.length > 0 ? (
        <div className="proxy-batch-bar" role="region" aria-label={t('批量操作')}>
          <span>{t('已选')} {selectedItems.length} {t('个')}</span>
          <Button type="button" variant="outline" size="sm" disabled={locked}
            onClick={() => void batchTest(selectedItems)}>
            {batchBusy && batchProgress
              ? t('测试中 {{done}}/{{total}}', { done: batchProgress.done, total: batchProgress.total })
              : t('批量测试')}
          </Button>
          <Button type="button" variant="danger" size="sm" disabled={locked}
            onClick={() => {
              const { deletable, skipped } = prepareBatchRemove();
              if (!deletable.length) {
                addToast(t('选中的 {{n}} 条正在与 EasyClash 同步，不能删除（请到 EasyClash 里删）', { n: skipped }), 'error');
                return;
              }
              removeBatch(deletable, skipped);
            }}>
            {t('批量删除')}
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => setSelected(new Set())}>
            {t('取消选择')}
          </Button>
        </div>
      ) : null}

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
              {appliedCols.map((c) => (
                <col key={c.key} data-col-key={c.key} style={c.width != null ? { width: `${c.width}px` } : undefined} />
              ))}
            </colgroup>
            <thead>
              <tr>
                {appliedCols.map((c) => (
                  <th
                    key={c.key}
                    style={c.width != null ? { width: `${c.width}px` } : undefined}
                    className={c.align === 'right' ? 'ta-right' : undefined}
                  >
                    {c.key === 'select' ? (
                      <input
                        type="checkbox"
                        checked={allShownPicked}
                        onChange={(e) => togglePickAll(e.target.checked)}
                        aria-label={t('全选当前筛选出的出口')}
                      />
                    ) : (
                      t(PROXY_COL_DEFS.find((d) => d.key === c.key)?.label ?? c.key)
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((entry) => (
                <tr key={entry.id} className={`proxy-row${entry.enabled ? '' : ' proxy-off'}`}>
                  {appliedCols.map((c) => (
                    <Fragment key={c.key}>{renderCell(c.key, entry)}</Fragment>
                  ))}
                </tr>
              ))}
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
          if (!submitMutation.isPending && !draftTesting && !batchEditBusy) setShowForm(false);
        }}
        closeOnOverlayClick={!submitMutation.isPending && !draftTesting && !batchEditBusy}
        size={addMode === 'batch' && !form.id ? 'lg' : 'md'}
        title={form.id ? t('编辑代理') : t('新建代理')}
        footer={footerNode}
      >
        {!form.id ? (
          <div style={{ display: 'flex', gap: 8, marginBottom: 12 }} role="group" aria-label={t('新增方式')}>
            {(['single', 'batch'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                disabled={submitMutation.isPending || draftTesting || Boolean(batchEditBusy)}
                className={`proxy-seg-btn${addMode === mode ? ' active' : ''}`}
                onClick={() => setAddMode(mode)}
              >
                {mode === 'single' ? t('单个添加') : t('批量添加')}
              </button>
            ))}
          </div>
        ) : null}

        {addMode === 'batch' && !form.id ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <p className="form-hint">
              {t('每行一条代理地址，支持 http/socks5、user:password@ 认证与 {名称} 备注，最多 500 条。解析后可修改名称并测试。')}
            </p>
            <textarea
              className="form-input"
              rows={5}
              value={batchInput}
              placeholder={'http://127.0.0.1:7890 {香港 HTTP 出口}\nsocks5://user:pass@10.0.0.2:1080'}
              onChange={(e) => setBatchInput(e.target.value)}
              aria-label={t('批量代理文本')}
            />
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <Button type="button" variant="outline" size="sm" disabled={Boolean(batchEditBusy) || !batchInput.trim()}
                onClick={parseBatchInput}>
                {t('解析')}
              </Button>
              {batchRows.length > 0 ? (
                <span className="form-hint">{t('已解析 {{n}} 条（勾选 {{m}} 条）', { n: batchRows.length, m: batchPicked.size })}</span>
              ) : null}
            </div>
            {batchIssues.length > 0 ? (
              <div className="error-message" role="alert" style={{ maxHeight: 120, overflow: 'auto' }}>
                {batchIssues.slice(0, 10).map((issue) => (
                  <div key={issue.line}>{t('第 {{line}} 行：{{error}}', { line: issue.line, error: issue.error })}</div>
                ))}
              </div>
            ) : null}
            {batchRows.length > 0 ? (
              <div style={{ maxHeight: 280, overflow: 'auto' }}>
                <table className="proxy-table">
                  <thead>
                    <tr>
                      <th style={{ width: 32 }} />
                      <th>{t('名称')}</th>
                      <th>{t('地址')}</th>
                      <th>{t('启用')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {batchRows.map((draft, index) => (
                      <tr key={`${draft.host}-${draft.port}-${index}`}>
                        <td>
                          <input
                            type="checkbox"
                            checked={batchPicked.has(index)}
                            aria-label={t('选择第 {{n}} 条代理', { n: index + 1 })}
                            onChange={() => setBatchPicked((prev) => {
                              const next = new Set(prev);
                              if (next.has(index)) next.delete(index);
                              else next.add(index);
                              return next;
                            })}
                          />
                        </td>
                        <td>
                          <input
                            className="form-input"
                            value={draft.name}
                            onChange={(e) => setBatchRows((prev) => prev.map((row, i) => (
                              i === index ? { ...row, name: e.target.value } : row
                            )))}
                          />
                        </td>
                        <td>
                          <span className="proxy-addr">{proxyAddress(draft)}</span>
                        </td>
                        <td>
                          <Switch
                            checked={draft.enabled}
                            onChange={() => setBatchRows((prev) => prev.map((row, i) => (
                              i === index ? { ...row, enabled: !row.enabled } : row
                            )))}
                            ariaLabel={t('启用')}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>
        ) : (
          <form id="proxy-entry-form" onSubmit={submit} className="proxy-form">
            {draftStatus ? (
              <div className={draftStatus.kind === 'err' ? 'error-message' : 'form-hint'} role="status">
                {draftStatus.text}
              </div>
            ) : null}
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
        )}
      </Modal>

      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />
    </div>
  );
}
