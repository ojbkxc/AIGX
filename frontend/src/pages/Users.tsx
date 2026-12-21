import QuotaAmount from '../components/QuotaAmount';
import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useQuotaRate } from '../lib/quotaRate';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router-dom';
import { Search, X, Pencil, Power, PowerOff, MoreHorizontal, KeyRound, Trash2, Columns3, ScrollText, Scale, Plus, Users as UsersIcon } from 'lucide-react';
import { api } from '../api';
import { useToast } from '../components/Toast';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import {
  applyTableColumns,
  readTableColumns,
  resetTableColumns,
  writeTableColumns,
  type TableColumnDef,
  type TableColumnItem,
  type TableColumnState,
} from '../lib/tableColumns';
import { tableColcfgKey, tablePageSizeKey } from '../lib/storage-keys';
import TableColumnSettings from '../components/ui/TableColumnSettings';
import { useColumnResize } from '../components/ui/useColumnResize';
import { TablePaginationFooter, useServerPaging, SERVER_PAGE_SIZES } from '../components/ui/TableShell';
import { Tooltip } from '../components/ui';
import { Button, Card, Input, ListPage, Select, SkeletonTable, FormDialog } from '../components/ui';
import { asArray } from '../lib/utils';
import { formatCurrency, formatDateTime } from '../lib/format';
import QuotaAdjustmentDialog, { type AdjustmentUser, type PendingAdjustment } from '../components/users/QuotaAdjustmentDialog';
import './Users.css';

interface UserItem {
  id: string | number;
  email: string;
  username?: string;
  role?: string;
  group?: string;
  quota?: number;
  used_quota?: number;
  remaining?: number | null;
  status?: string;
  created_at?: number;
  /** 管理员备注 */
  remark?: string;
}

interface GroupItem {
  name?: string;
}

interface UserFormState {
  email: string;
  username: string;
  password: string;
  role: string;
  quota: string;
  status: string;
  group: string;
  remark: string;
}

const EMPTY_FORM: UserFormState = {
  email: '',
  username: '',
  password: '',
  role: 'user',
  quota: '',
  status: 'active',
  group: 'default',
  remark: '',
};

// 公共键与列声明（模块级；[LS] 行操作菜单注释位置原属组件内）
const LS_PSZ = tablePageSizeKey('users');
const LS_TCOLS = tableColcfgKey('users');
/** 用户表列声明（email/操作锁定；配额三列右对齐） */
const USER_COL_DEFS: TableColumnDef[] = [
  { key: 'email', label: '邮箱', width: 220, locked: true },
  { key: 'username', label: '昵称', width: 140 },
  { key: 'remark', label: '备注', width: 140 },
  { key: 'role', label: '角色', align: 'center', width: 90 },
  { key: 'group', label: '分组', width: 100 },
  { key: 'quota', label: '总配额', align: 'right', width: 110 },
  { key: 'used', label: '已用', align: 'right', width: 100 },
  { key: 'remain', label: '剩余配额', align: 'right', width: 110 },
  { key: 'status', label: '状态', align: 'center', width: 80 },
  { key: 'created', label: '创建时间', width: 160 },
  { key: 'act', label: '操作', width: 180, locked: true },
];

export default function Users(): JSX.Element {
  const quotaRate = useQuotaRate();
  const [users, setUsers] = useState<UserItem[]>([]);
  const [groups, setGroups] = useState<GroupItem[]>([]);
  const [me, setMe] = useState<UserItem | null>(null);
  const [contextVersion, setContextVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  /** P2-22：列表请求代次 —— 慢网络下快速翻页/筛选时丢弃过期响应 */
  const loadSeqRef = useRef(0);
  // 首屏整页骨架 / 之后局部骨架的分流由 ListPage 原语内部收敛：首屏无数据时
  // 不渲染工具栏，首次加载结束后翻页/搜索只做局部骨架，工具栏保持挂载
  // （搜索框焦点与输入值不丢）。本页不再自维护 firstLoadRef。
  const [error, setError] = useState('');
  const addToast = useToast();
  const { t, i18n } = useTranslation();
  // A-21：搜索关键字与页码同步进 URL，刷新/分享后保持。
  const [params, setParams] = useSearchParams();
  const initialQuery = params.get('q') ?? '';
  const targetUserId = params.get('user_id') ?? '';

  const groupFilter = targetUserId ? '' : params.get('group') || '';
  const role = params.get('role');
  const roleFilter = !targetUserId && (role === 'admin' || role === 'user') ? role : '';
  const filterUsers = (field: 'role' | 'group', value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(field, value);
    else next.delete(field);
    next.delete('page');
    const term = query.trim();
    if (term) next.set('q', term);
    else next.delete('q');
    setParams(next, { replace: true });
  };
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);

  const [showModal, setShowModal] = useState(false);
  const [editing, setEditing] = useState<UserItem | null>(null);
  const [form, setForm] = useState<UserFormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [adjustmentMode, setAdjustmentMode] = useState<'add' | 'adjust'>('adjust');
  const [adjusting, setAdjusting] = useState<AdjustmentUser | null>(null);
  // Keep exact requests in memory while this page is open, including after closing a dialog.
  const pendingAdjustments = useRef(new Map<string, PendingAdjustment>());
  // 搜索关键字（邮箱/昵称/备注，走后端 keyword 过滤以覆盖全量数据）
  const searchRef = useRef<HTMLInputElement>(null);
  const [composing, setComposing] = useState(false);
  const [query, setQuery] = useState(initialQuery);
  const [keyword, setKeyword] = useState(initialQuery.trim());
  // 分页（服务端真分页）：公共 hook 统一承担越界钳位 / size 变更回第 1 页 /
  // 关键词变化回第 1 页；page/size 发后端，total 由响应回带。
  const { page, setPage, pageSize, size, setSize, total, setTotal, totalPages } = useServerPaging({
    key: LS_PSZ,
    sizes: SERVER_PAGE_SIZES,
    fallback: 20,
    resetDeps: [keyword, targetUserId, groupFilter, roleFilter],
  });

  // 列设置已迁公共层（tableColumns v2）
  const [colState, setColState] = useState<TableColumnState>(() => readTableColumns(LS_TCOLS, USER_COL_DEFS));
  const [colPanelOpen, setColPanelOpen] = useState(false);
  const colPanelRef = useRef<HTMLDivElement | null>(null);
  const commitCols = useCallback((next: TableColumnItem[], persist: boolean) => {
    setColState((prev) => {
      const nextState: TableColumnState = { ...prev, items: next };
      if (persist) writeTableColumns(LS_TCOLS, nextState);
      return nextState;
    });
  }, []);
  const resetCols = useCallback(() => setColState(resetTableColumns(LS_TCOLS, USER_COL_DEFS)), []);
  const appliedCols = useMemo(() => applyTableColumns(colState, USER_COL_DEFS), [colState]);
  const visibleKeySet = useMemo(() => new Set(appliedCols.map((c) => c.key)), [appliedCols]);
  const colAlignMap = useMemo(() => {
    const map = {} as Record<string, string>;
    for (const item of colState.items) map[item.key] = item.align;
    return map;
  }, [colState]);
  const colResize = useColumnResize({
    widths: Object.fromEntries(colState.items.filter((i) => i.width != null).map((i) => [i.key, i.width as number])),
    setWidths: (next) => {
      commitCols(
        colState.items.map((i) => {
          const w = next[i.key];
          const defW = USER_COL_DEFS.find((d) => d.key === i.key)?.width;
          if (w == null || (defW != null && w === defW)) {
            const { width: _drop, ...rest } = i;
            return rest;
          }
          return { ...i, width: w };
        }),
        true,
      );
    },
    defaultWidths: Object.fromEntries(USER_COL_DEFS.map((d) => [d.key, d.width])),
    lockedKeys: new Set(USER_COL_DEFS.filter((d) => d.locked).map((d) => d.key)),
    onCommit: () => { /* 落盘已在 setWidths 内做 */ },
  });

  // 行操作菜单（fixed 挂在 body 层级，逃出 Card/table 的 overflow 裁剪；同渠道/密钥页）
  const [rowMenuId, setRowMenuId] = useState<string | number | null>(null);
  const [rowMenuPos, setRowMenuPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  useEffect(() => {
    if (rowMenuId === null) return;
    const handler = (): void => setRowMenuId(null);
    document.addEventListener('mousedown', handler);
    const scrollHandler = (): void => setRowMenuId(null);
    window.addEventListener('scroll', scrollHandler, true);
    return () => {
      document.removeEventListener('mousedown', handler);
      window.removeEventListener('scroll', scrollHandler, true);
    };
  }, [rowMenuId]);

  const openRowMenu = (e: React.MouseEvent<HTMLButtonElement>, id: string | number): void => {
    e.stopPropagation();
    if (rowMenuId === id) { setRowMenuId(null); return; }
    const rect = e.currentTarget.getBoundingClientRect();
    const menuH = 160; // 菜单预估高度（2 项 + 分隔线）
    const below = window.innerHeight - rect.bottom;
    const top = below < menuH && rect.top > menuH
      ? rect.top - menuH + rect.height
      : rect.bottom + 4;
    setRowMenuPos({ top, left: rect.right });
    setRowMenuId(id);
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, size, keyword, targetUserId, groupFilter, roleFilter]);

  // Table filters should only fetch table data. Account identity and group
  // choices are page context; slow context must not hold up the table.
  const readContext = useCallback(() => {
    setContextVersion((version) => version + 1);
  }, []);
  useEffect(() => {
    let active = true;
    void api.getMe().then((res) => {
      if (active && res?.success === true && res.data?.id != null) setMe(res.data as UserItem);
    }).catch(() => { /* identity-dependent actions stay unavailable until verified */ });
    void api.listGroups().then((res) => {
      if (active && res?.success === true) setGroups(asArray<GroupItem>(res.data, '用户分组'));
    }).catch(() => { /* keep the last known groups or the default group */ });
    return () => { active = false; };
  }, [contextVersion]);

  // 搜索输入防抖：本地 query 立即响应，停顿 300ms 后触发后端 keyword 查询
  // （回第 1 页由 useServerPaging 的 resetDeps:[keyword] 统一处理，无需手动 reset）
  useEffect(() => {
    if (composing) return;
    const timer = window.setTimeout(() => {
      setKeyword(query.trim());
    }, 300);
    return () => window.clearTimeout(timer);
  }, [query, composing]);

  // A-21：URL 里的页码要等首屏总数回来后再设置（useServerPaging 在 total=0 时
  // 会把页码钳到 1，提前设置会被吃掉）。
  const wantedPageRef = useRef<number | null>(null);
  if (wantedPageRef.current === null) {
    const p = Number(params.get('page'));
    wantedPageRef.current = Number.isInteger(p) && p > 1 ? p : 0;
  }
  useEffect(() => {
    const wanted = wantedPageRef.current;
    if (!wanted || loading || total <= 0) return;
    wantedPageRef.current = 0;
    setPage(wanted);
  }, [loading, total, setPage]);

  // A-21 + FE-13：URL ↔ 状态双向同步。
  // - 外部导航（侧栏/Ctrl+K/前进后退）改了 URL → 以 URL 为准重置搜索与页码；
  //   原实现只在首帧读参、随后用旧 state 写回，导航被吞掉。
  // - 本页搜索词/页码变化 → 写回 URL（replace，避免每次输入都压历史）。
  const lastUrlRef = useRef(params.toString());
  useEffect(() => {
    const curStr = params.toString();
    if (curStr !== lastUrlRef.current) {
      lastUrlRef.current = curStr;
      const nextQuery = params.get('q') ?? '';
      const p = Number(params.get('page'));
      const nextPage = Number.isInteger(p) && p > 1 ? p : 1;
      setQuery(nextQuery);
      setKeyword(nextQuery.trim());
      // 直接设置页码（total 已知时无需再等首屏）；越界由 useServerPaging 钳位
      setPage(nextPage);
      return;
    }
    const next = new URLSearchParams(params);
    if (keyword) next.set('q', keyword);
    else next.delete('q');
    if (page > 1) next.set('page', String(page));
    else next.delete('page');
    const nextStr = next.toString();
    if (nextStr !== curStr) {
      lastUrlRef.current = nextStr;
      setParams(next, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyword, page, params, setParams]);

  const load = async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError('');
    try {
      const listRes = await api.listUsers({
        page, size, keyword: targetUserId ? '' : keyword, ...(targetUserId ? { user_id: targetUserId } : {}),
        ...(groupFilter ? { group: groupFilter } : {}),
        ...(roleFilter ? { role: roleFilter } : {}),
      });
      // P2-22：过期响应直接丢弃（否则分页器显示第 3 页、内容是第 2 页）
      if (seq !== loadSeqRef.current) return;
      setUsers(asArray<UserItem>(listRes?.data, '用户列表'));
      setTotal(typeof listRes?.total === 'number' ? (listRes.total as number) : 0);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  };

  const openCreate = () => {
    setEditing(null);
    setForm(EMPTY_FORM);
    setError('');
    setShowModal(true);
  };

  const openEdit = (u: UserItem) => {
    setEditing(u);
    setForm({
      email: u.email || '',
      username: u.username || '',
      password: '',
      role: u.role || 'user',
      quota: '',
      status: u.status || 'active',
      group: u.group || 'default',
      remark: u.remark || '',
    });
    setError('');
    setShowModal(true);
  };

  const closeModal = () => {
    setShowModal(false);
    setEditing(null);
    setError('');
  };

  // Esc / 焦点圈定 / 滚动锁由 FormDialog 原语接管（迁移自手写 overlay）。

  const isValidEmail = (email: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

  const handleSave = async (): Promise<void> => {
    if (!form.email.trim()) {
      addToast(t('邮箱为必填项'), 'error');
      return;
    }
    if (!isValidEmail(form.email.trim())) {
      addToast(t('邮箱格式不正确'), 'error');
      return;
    }
    if (!editing && !form.password) {
      addToast(t('密码为必填项'), 'error');
      return;
    }
    const initialQuota = !editing && form.quota.trim() !== '' ? Number(form.quota) : undefined;
    if (initialQuota !== undefined && (!Number.isSafeInteger(initialQuota) || initialQuota < 0)) {
      addToast(t('初始额度必须为非负整数。'), 'error');
      return;
    }
    setSaving(true);
    setError('');
    try {
      if (editing) {
        const payload: Record<string, string | number> = {
          role: form.role,
          status: form.status,
          group: form.group,
          remark: form.remark.trim(),
        };
        if (form.email.trim() !== editing.email) payload.email = form.email.trim();
        if (form.username.trim()) payload.username = form.username.trim();
        if (form.password) payload.password = form.password;
        await api.updateUser(editing.id, payload);
        addToast(t('用户已更新'));
      } else {
        await api.createUser({
          email: form.email.trim(),
          username: form.username.trim() || undefined,
          password: form.password,
          role: form.role,
          ...(initialQuota !== undefined ? { quota: initialQuota } : {}),
          group: form.group,
          remark: form.remark.trim() || undefined,
        });
        addToast(t('用户已创建'));
      }
      closeModal();
      if (me && editing?.id === me.id) readContext();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  /** 启用/禁用用户（对齐 new-api ManageUser：禁用即时踢下线） */
  const handleToggleStatus = async (u: UserItem) => {
    if (!me) return;
    if (u.id === me.id) {
      addToast(t('不能禁用当前登录的账号'), 'error');
      return;
    }
    const disabling = u.status !== 'disabled';
    setConfirmState({
      title: disabling ? t('禁用用户') : t('启用用户'),
      message: (
        <>
          {disabling ? t('确定禁用用户') : t('确定启用用户')} <strong>{u.email}</strong>？
          {disabling && t('该用户的全部会话将被立即撤销。')}
        </>
      ),
      confirmText: disabling ? t('禁用') : t('启用'),
      danger: disabling,
      onConfirm: async () => {
        setError('');
        // FE-31：失败向上抛，确认框保留并显示错误
        await api.manageUser(String(u.id), disabling ? 'disable' : 'enable');
        addToast(disabling ? t('用户已禁用') : t('用户已启用'));
        await load();
      },
    });
  };

  /** 强制禁用用户 2FA（用户丢失验证器时管理员重置） */
  const handleDisable2FA = (u: UserItem) => {
    setConfirmState({
      title: t('重置两步验证'),
      message: (
        <>
          {t('确定强制禁用用户')} <strong>{u.email}</strong> {t('的两步验证？')}
          {t('该用户的全部会话将被撤销，需重新登录。')}
        </>
      ),
      confirmText: t('强制禁用'),
      danger: true,
      onConfirm: async () => {
        setError('');
        // FE-31：失败向上抛，确认框保留并显示错误
        await api.adminDisable2FA(String(u.id));
        addToast(t('两步验证已重置'));
        await load();
      },
    });
  };

  const handleDelete = (u: UserItem) => {
    // 自我保护：未核实当前账号前不能删除，且不能删除自己。
    if (!me) return;
    if (u.id === me.id) {
      addToast(t('不能删除当前登录的账号'), 'error');
      return;
    }
    setConfirmState({
      title: t('删除用户'),
      message: (
        <>
          {t('确定删除用户')} <strong>{u.email}</strong>？{t('该操作不可撤销。')}
        </>
      ),
      confirmText: t('删除'),
      danger: true,
      onConfirm: async () => {
        setError('');
        // FE-31：失败向上抛，确认框保留并显示错误
        await api.deleteUser(u.id);
        addToast(t('用户已删除'));
        await load();
      },
    });
  };

  const quotaCell = (value: number | null | undefined): JSX.Element | string => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) return '—';
    return (
      <span className="us-quota-cell">
        <QuotaAmount value={value} />
        {quotaRate.rate != null && <small>{t('折合约 {{amount}}', {
          amount: formatCurrency(value / quotaRate.rate, i18n.language, 'CNY'),
        })}</small>}
      </span>
    );
  };
  const canAdjustQuota = (u: UserItem): boolean =>
    pendingAdjustments.current.has(String(u.id)) ||
    (Number.isSafeInteger(u.quota) && Number.isSafeInteger(u.remaining));

  const openAdjustment = (u: UserItem, mode: 'add' | 'adjust' = 'adjust'): void => {
    const pending = pendingAdjustments.current.get(String(u.id));
    setAdjustmentMode(pending ? 'adjust' : mode);
    if (pending) {
      setAdjusting(pending.user);
    } else if (typeof u.quota === 'number' && Number.isSafeInteger(u.quota)
        && typeof u.remaining === 'number' && Number.isSafeInteger(u.remaining)) {
      setAdjusting({ id: u.id, email: u.email, quota: u.quota, remaining: u.remaining });
    }
  };

  const q = query.trim().toLowerCase();
  const visibleUsers = users;

  return (
    <div>
      <ListPage
        title={t('用户管理')}
        subtitle={t('管理系统用户、角色与配额')}
        loading={loading}
        error={error}
        onRetry={() => { readContext(); void load(); }}
        extra={me && (
        <Card bodyClassName="us-current-account">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
            <div>
              <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>{t('当前登录')}</div>
              <div style={{ fontSize: 18, fontWeight: 600, overflowWrap: 'anywhere' }}>{me.email}</div>
              {me.username && <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>{me.username}</div>}
            </div>
            <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap' }}>
              <div>
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{t('角色')}</div>
                <div style={{ fontWeight: 600 }}>{me.role === 'admin' ? t('管理员') : t('普通用户')}</div>
              </div>
              <div>
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{t('剩余配额')}</div>
                <div style={{ fontWeight: 600 }}>{quotaCell(me.remaining)}</div>
              </div>
            </div>
          </div>
        </Card>
        )}
        listTitle={`${t('所有用户')} (${total})`}
        toolbar={
          <div className="us-toolbar">
            <div className="us-search">
              <Search size={16} aria-hidden="true" />
              <input
                ref={searchRef}
                className="form-input"
                aria-label={t('搜索邮箱 / 昵称 / 备注…')}
                placeholder={t('搜索邮箱 / 昵称 / 备注…')}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onCompositionStart={() => setComposing(true)}
                onCompositionEnd={() => setComposing(false)}
                disabled={Boolean(targetUserId)}
              />
              {query && !targetUserId && (
                <button type="button" aria-label={t('清除搜索')} onClick={() => {
                  setQuery('');
                  setKeyword('');
                  searchRef.current?.focus();
                }}>
                  <X size={16} aria-hidden="true" />
                </button>
              )}
            </div>
            {!targetUserId && <>
              <select className="form-input us-scope" aria-label={t('按分组筛选')} value={groupFilter}
                onChange={event => filterUsers('group', event.target.value)}>
                <option value="">{t('全部分组')}</option>
                {[...new Set(['default', ...groups.map(group => group.name), groupFilter].filter(Boolean))].map(name =>
                  <option key={name} value={name}>{name}</option>)}
              </select>
              <select className="form-input us-scope" aria-label={t('按角色筛选')} value={roleFilter}
                onChange={event => filterUsers('role', event.target.value)}>
                <option value="">{t('全部角色')}</option>
                <option value="admin">{t('管理员')}</option>
                <option value="user">{t('普通用户')}</option>
              </select>
            </>}
            {targetUserId && (
              <Button variant="outline" size="sm" onClick={() => {
                const next = new URLSearchParams(params);
                next.delete('user_id');
                next.delete('page');
                setParams(next, { replace: true });
              }}>
                {t('清除筛选')}
              </Button>
            )}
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
                  defs={USER_COL_DEFS}
                  items={colState.items}
                  onChange={commitCols}
                  onReset={resetCols}
                  anchorRef={colPanelRef}
                />
              )}
            </div>
            <Button onClick={openCreate}>{t('+ 新建用户')}</Button>
          </div>
        }
        isEmpty={visibleUsers.length === 0}
        empty={{ message: q ? t('没有匹配的用户') : t('暂无用户'), icon: <UsersIcon size={32} strokeWidth={1.6} aria-hidden="true" /> }}
        skeleton={<SkeletonTable columns={6} rows={5} />}
        footer={
          <TablePaginationFooter
            total={total}
            page={page}
            totalPages={totalPages}
            size={pageSize}
            sizes={SERVER_PAGE_SIZES}
            onSizeChange={setSize}
            onPageChange={setPage}
          />
        }
      >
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
                        className={colAlignMap[c.key] === 'right' ? 'ta-right' : colAlignMap[c.key] === 'center' ? 'ta-center' : undefined}
                      >
                        {t(USER_COL_DEFS.find((d) => d.key === c.key)?.label ?? c.key)}
                        {c.key !== 'act' && c.key !== 'email' && (
                          <span className="as-col-grip" title={t('拖动调整列宽 · 双击还原')} {...grip} />
                        )}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {visibleUsers.map((u) => (
                  <tr key={u.id}>
                    {visibleKeySet.has('email') && (
                    <td><strong>{u.email}</strong></td>
                    )}
                    {visibleKeySet.has('username') && (
                    <td>{u.username || '—'}</td>
                    )}
                    {visibleKeySet.has('remark') && (
                    <td>{u.remark || '—'}</td>
                    )}
                    {visibleKeySet.has('role') && (
                    <td>{u.role === 'admin' ? t('管理员') : t('普通用户')}</td>
                    )}
                    {visibleKeySet.has('group') && (
                    <td>{u.group || 'default'}</td>
                    )}
                    {visibleKeySet.has('quota') && (
                    <td>{u.quota == null ? '∞' : quotaCell(u.quota)}</td>
                    )}
                    {visibleKeySet.has('used') && (
                    <td>{quotaCell(u.used_quota)}</td>
                    )}
                    {visibleKeySet.has('remain') && (
                    <td>{quotaCell(u.remaining)}</td>
                    )}
                    {visibleKeySet.has('status') && (
                    <td>
                      <span className={
                        u.status === 'active' ? 'badge badge-success'
                          : u.status === 'disabled' ? 'badge badge-danger'
                            : 'badge'
                      }>
                        {u.status === 'active' ? t('启用') : u.status === 'disabled' ? t('禁用') : (u.status || '—')}
                      </span>
                    </td>
                    )}
                    {visibleKeySet.has('created') && (
                    <td>{formatDateTime(u.created_at, i18n.language)}</td>
                    )}
                    {visibleKeySet.has('act') && (
                    <td>
                      <div className="us-actions">
                        <button
                          type="button"
                          className="us-icon-btn us-quota-add"
                          title={pendingAdjustments.current.has(String(u.id)) ? t('继续未确认的额度调整') : t('加额度')}
                          disabled={!canAdjustQuota(u)}
                          onClick={() => openAdjustment(u, 'add')}
                        >
                          {pendingAdjustments.current.has(String(u.id)) ? (
                            <>{t('重试调整')}</>
                          ) : <><Plus size={14} aria-hidden="true" />{t('加额度')}</>}
                        </button>
                        <button
                          type="button"
                          className="us-icon-btn"
                          title={t('编辑')}
                          onClick={() => openEdit(u)}
                        >
                          <Pencil size={15} />
                        </button>
                        <button
                          type="button"
                          className={`us-icon-btn ${u.status !== 'disabled' ? 'us-danger-hover' : ''}`}
                          title={u.status === 'disabled' ? t('启用') : t('禁用')}
                          onClick={() => void handleToggleStatus(u)}
                          disabled={!me || u.id === me.id}
                        >
                          {u.status === 'disabled' ? <PowerOff size={15} /> : <Power size={15} />}
                        </button>
                        <div className="us-row-menu">
                          <button
                            type="button"
                            className="us-icon-btn"
                            title={t('更多操作')}
                            onClick={(e) => openRowMenu(e, u.id)}
                          >
                            <MoreHorizontal size={15} />
                          </button>
                        </div>
                      </div>
                    </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
      </ListPage>

      {/* 行操作菜单（fixed 挂在 body 层级，逃出 Card/table 的 overflow 裁剪） */}
      {rowMenuId !== null && (() => {
        const u = visibleUsers.find((row) => row.id === rowMenuId);
        if (!u) return null;
        const isSelf = me != null && u.id === me.id;
        return (
          <div
            className="us-row-menu-panel us-row-menu-fixed"
            style={{ top: rowMenuPos.top, left: rowMenuPos.left }}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => { setRowMenuId(null); openAdjustment(u); }}
              disabled={!canAdjustQuota(u)}
            >
              <Scale size={14} />
              {pendingAdjustments.current.has(String(u.id)) ? t('继续未确认的额度调整') : t('调整用户额度')}
            </button>
            <Link to={`/wallet-ledger/${encodeURIComponent(String(u.id))}`} onClick={() => setRowMenuId(null)}>
              <ScrollText size={14} />
              {t('查看额度流水')}
            </Link>
            <button type="button" onClick={() => { setRowMenuId(null); handleDisable2FA(u); }}>
              <KeyRound size={14} />
              {t('重置2FA')}
            </button>
            <div className="us-row-menu-sep" />
            <button
              type="button"
              className="us-row-menu-danger"
              onClick={() => { setRowMenuId(null); handleDelete(u); }}
              disabled={!me || isSelf}
              title={isSelf ? t('不能删除当前登录的账号') : undefined}
            >
              <Trash2 size={14} />
              {t('删除')}
            </button>
          </div>
        );
      })()}

      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />

      {adjusting && (
        <QuotaAdjustmentDialog
          key={String(adjusting.id)}
          user={adjusting}
          mode={adjustmentMode}
          initialPending={pendingAdjustments.current.get(String(adjusting.id))}
          onPending={(next) => {
            if (next) pendingAdjustments.current.set(String(adjusting.id), next);
            else pendingAdjustments.current.delete(String(adjusting.id));
          }}
          onClose={() => setAdjusting(null)}
          onSaved={(receipt) => {
            // The server receipt is durable; do not briefly show the pre-adjustment amount.
            if (!receipt.replayed) {
              setUsers((current) => current.map((row) => String(row.id) === String(receipt.user_id)
                ? { ...row, quota: receipt.quota, remaining: receipt.remaining } : row));
            }
            void load();
          }}
        />
      )}

      {showModal && (
        <FormDialog
          open={showModal}
          onClose={closeModal}
          title={editing ? t('编辑用户') : t('新建用户')}
          editing={editing}
          onSubmit={handleSave}
          saving={saving}
          // P1-6：把保存失败渲染进弹窗（页面级错误条会被遮罩挡住，用户看不到）
          error={error || undefined}
          submitLabel={t('保存')}
        >
          <Input
            label={`${t('邮箱')} *`}
            placeholder="user@example.com"
            value={form.email}
            onChange={(e) => setForm({ ...form, email: e.target.value })}
            autoFocus
          />
          <Input
            label={t('昵称')}
            hint={t('(可选)')}
            placeholder={t('显示名称')}
            value={form.username}
            onChange={(e) => setForm({ ...form, username: e.target.value })}
          />
          <Input
            label={editing ? `${t('密码')} (${t('留空则不修改')})` : `${t('密码')} *`}
            type="password"
            value={form.password}
            onChange={(e) => setForm({ ...form, password: e.target.value })}
          />
          <Select
            label={t('角色')}
            value={form.role}
            onChange={(e) => setForm({ ...form, role: e.target.value })}
          >
            <option value="user">{t('普通用户')}</option>
            <option value="admin">{t('管理员')}</option>
          </Select>
          <Select
            label={t('分组')}
            value={form.group}
            onChange={(e) => setForm({ ...form, group: e.target.value })}
          >
            <option value="default">default</option>
            {groups.filter((g) => g.name && g.name !== 'default').map((g) => (
              <option key={g.name} value={g.name}>{g.name}</option>
            ))}
          </Select>
          {!editing && (
            <Input
              label={t('初始额度（可选）')}
              type="number"
              min={0}
              step={1}
              value={form.quota}
              onChange={(e) => setForm({ ...form, quota: e.target.value })}
              hint={t('单位：额度')}
            />
          )}
          <Input
            label={t('用户备注')}
            hint={t('(可选)')}
            placeholder={t('备注')}
            value={form.remark}
            onChange={(e) => setForm({ ...form, remark: e.target.value })}
          />
          {editing && (
            <Select
              label={t('状态')}
              value={form.status}
              onChange={(e) => setForm({ ...form, status: e.target.value })}
            >
              <option value="active">{t('启用')}</option>
              <option value="disabled">{t('禁用')}</option>
            </Select>
          )}
        </FormDialog>
      )}
    </div>
  );
}
