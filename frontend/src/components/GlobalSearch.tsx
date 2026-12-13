import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Search, CornerDownLeft, Satellite, Users, KeyRound, FileText, Boxes, X, SlidersHorizontal } from 'lucide-react';
import { api } from '../api';
import { isAdmin } from '../lib/utils';
import { matchConfigEntries } from '../lib/config-index';
import { searchDestination, type SearchEntity } from '../lib/search-destinations';

export interface SearchNavItem {
  path: string;
  labelKey: string;
  adminOnly?: boolean;
  /** 仅非管理员可见（与侧栏 hideForAdmin 同口径；如「我的订单」） */
  hideForAdmin?: boolean;
}

interface GlobalSearchProps {
  open: boolean;
  onClose: () => void;
  navItems: SearchNavItem[];
}

/**
 * GlobalSearch — Ctrl+K 命令面板式全局搜索。
 * - 页面导航：本地即时匹配菜单项（任何角色）。
 * - 实体搜索：管理员搜渠道/用户/令牌；普通用户仅搜本人令牌。
 * - 点击结果跳转对应管理页；Esc 关闭；↑↓ 键盘选择。
 */
export default function GlobalSearch({ open, onClose, navItems }: GlobalSearchProps): JSX.Element | null {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const admin = isAdmin();
  const [query, setQuery] = useState('');
  const [channels, setChannels] = useState<Array<{ id?: string; name?: string; base_url?: string }>>([]);
  const [users, setUsers] = useState<Array<{ id?: string | number; email?: string; username?: string; role?: string }>>([]);
  const [tokens, setTokens] = useState<Array<{ id?: string; name?: string; group?: string }>>([]);
  const [models, setModels] = useState<Array<{ id?: string; owned_by?: string }>>([]);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // 打开前记住触发焦点元素，关闭时归还
  const triggerRef = useRef<Element | null>(null);
  /** FE-15：用户搜索走后端 keyword（原实现只拉默认前 20 个，第 21 个以后永久搜不到） */
  const userSeqRef = useRef(0);

  // 打开时清空 + 聚焦 + 按角色加载实体数据 + 锁 body 滚动
  useEffect(() => {
    if (!open) return undefined;
    triggerRef.current = document.activeElement;
    setQuery('');
    setActive(0);
    setUsers([]);
    setChannels([]);
    setTokens([]);
    setModels([]);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const id = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => {
      window.clearTimeout(id);
      document.body.style.overflow = previousOverflow;
      (triggerRef.current as HTMLElement | null)?.focus?.();
      triggerRef.current = null;
      setQuery('');
    };
  }, [open, admin]);

  // 只导航时无需下载实体，输入关键词后再加载。
  const wantsEntities = open && !!query.trim();
  useEffect(() => {
    if (!wantsEntities) return;
    let disposed = false;
    if (admin) {
      api.listChannels().then((res) => {
        if (!disposed) setChannels(Array.isArray(res?.data) ? res.data : []);
      }).catch(() => {});
    }
    api.listTokens(admin).then((res) => {
      if (!disposed) setTokens(Array.isArray(res?.data)
        ? res.data.map(({ id, name, group }) => ({ id, name, group: typeof group === 'string' ? group : undefined }))
        : []);
    }).catch(() => {});
    api.listModels().then((res) => {
      if (!disposed) setModels(Array.isArray(res?.data) ? res.data : []);
    }).catch(() => {});
    return () => { disposed = true; };
  }, [wantsEntities, admin]);

  // FE-15：搜索词变化时向后端按 keyword 查用户（防抖；只认最后一次响应）
  const q0 = query.trim();
  useEffect(() => {
    const seq = ++userSeqRef.current;
    setUsers([]);
    if (!open || !admin || !q0) return undefined;
    const timer = window.setTimeout(() => {
      api.listUsers({ page: 1, page_size: 50, keyword: q0 })
        .then((res) => {
          if (seq !== userSeqRef.current) return;
          setUsers(Array.isArray(res?.data) ? res.data : []);
        })
        .catch(() => {
          if (seq === userSeqRef.current) setUsers([]);
        });
    }, 250);
    return () => {
      userSeqRef.current += 1;
      window.clearTimeout(timer);
    };
  }, [open, admin, q0]);

  // Ctrl/Cmd+K 打开（由父级 Sidebar 转发 onClose，这里只负责唤起）
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const q = query.trim().toLowerCase();

  // 页面导航命中（本地，任何角色）；角色过滤与侧栏同口径：
  // 管理员不见 hideForAdmin（「我的订单」→ 走「订单管理」），普通用户不见 adminOnly。
  const pageHits = useMemo(() => {
    const items = admin
      ? navItems.filter((n) => !n.hideForAdmin)
      : navItems.filter((n) => !n.adminOnly);
    return q ? items.filter((n) => t(n.labelKey).toLowerCase().includes(q)) : items;
  }, [q, navItems, t, admin]);

  // 配置项命中（管理员）：查询词不落在任何**页名**上时，仍要能找到折在
  // 二级/三级 Tab 里的配置。典型场景：用户搜「易支付」「github」「linuxdo」——
  // 这三个词在侧栏一级菜单里根本不存在（那一层只有「套餐兑换」），
  // 在改之前只能搜出「无匹配结果」，于是结论是「这个配置线上没有」。
  // 空查询不铺配置项：Ctrl+K 刚打开时列全部导航页已经够看，再叠十几条配置会淹掉
  // 用户真正要的那一行。只有开始输入词才把配置面接进来。
  const configHits = useMemo(() => {
    if (!admin || !q) return [];
    return matchConfigEntries(q, t, true);
  }, [q, t, admin]);

  // 实体命中（管理员：渠道/用户/令牌；普通用户：仅本人令牌；模型任何登录用户可见）
  const hits = useMemo(() => {
    if (!q) return { channel: [], user: [], token: [], model: [] };
    const match = (fields: Array<string | undefined>): boolean => fields.filter(Boolean).join(' ').toLowerCase().includes(q);
    const channel = admin ? channels.filter((c) => searchDestination('channel', c.id, admin) && match([c.name, c.base_url])) : [];
    // FE-15：users 已由后端按 keyword 过滤（含备注字段），这里不再二次过滤，
    // 否则备注命中的用户会被本地字段集（无 remark）丢掉。
    const user = admin ? users.filter((u) => searchDestination('user', u.id, admin)) : [];
    const token = tokens.filter((k) => searchDestination('token', k.id, admin) && match([k.name, k.group]));
    const model = models.filter((m) => searchDestination('model', m.id, admin) && match([m.id, m.owned_by]));
    return { channel, user, token, model };
  }, [q, channels, users, tokens, models, admin]);

  type Row =
    | { kind: 'page'; path: string; title: string; sub: string }
    | { kind: 'config'; path: string; title: string; sub: string }
    | { kind: 'entity'; entity: SearchEntity; path: string; title: string; sub: string };
  const rows: Row[] = useMemo(() => {
    const out: Row[] = [];
    for (const p of pageHits) out.push({ kind: 'page', path: p.path, title: t(p.labelKey), sub: t('页面') });
    for (const c of configHits) out.push({ kind: 'config', path: c.path, title: t(c.label), sub: t(c.hint) });
    for (const c of hits.channel.slice(0, 8)) out.push({ kind: 'entity', entity: 'channel', path: searchDestination('channel', c.id, admin) ?? '/channels', title: c.name || '—', sub: c.base_url || t('供应商') });
    for (const u of hits.user.slice(0, 8)) out.push({ kind: 'entity', entity: 'user', path: searchDestination('user', u.id, admin) ?? '/users', title: u.email || u.username || '—', sub: u.role || t('用户') });
    for (const m of hits.model.slice(0, 8)) out.push({ kind: 'entity', entity: 'model', path: searchDestination('model', m.id, admin) ?? '/model-manage', title: m.id || '—', sub: m.owned_by || t('模型') });
    for (const k of hits.token.slice(0, 8)) out.push({ kind: 'entity', entity: 'token', path: searchDestination('token', k.id, admin) ?? '/keys', title: k.name || '—', sub: k.group || t('令牌') });
    return out;
  }, [pageHits, configHits, hits, t, admin]);

  useEffect(() => { setActive(0); }, [q]);
  useEffect(() => {
    setActive((index) => Math.min(index, Math.max(0, rows.length - 1)));
  }, [rows.length]);

  const go = (row: Row | undefined): void => {
    if (!row) return;
    onClose();
    navigate(row.path);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || rows.length === 0) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, rows.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
    else if (e.key === 'Enter') { e.preventDefault(); go(rows[active]); }
  };

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${active}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  if (!open) return null;

  const groupLabel = (i: number): string | null => {
    // 分组标题挂在每组**第一行**上。空查询时 pageHits 是全部页面、其后没有任何
    // 实体行；此时若仍按「页面有命中」判第一条，配置组标题就再也不会出现。
    // 判据统一成「该组非空且 i 正好落在该组首行」，与各组长度无关地成立。
    // FE-15：实体组只渲染前 8 条，组起点必须按**截断后**的长度算 ——
    // 用未截断的命中数会把后续组标题挂到错行或永远不出现。
    const LIMIT = 8;
    const pStart = 0;
    const pEnd = pStart + pageHits.length;
    const cfgStart = pEnd;
    const cfgEnd = cfgStart + configHits.length;
    const cStart = cfgEnd;
    const cEnd = cStart + Math.min(hits.channel.length, LIMIT);
    const uEnd = cEnd + Math.min(hits.user.length, LIMIT);
    const mEnd = uEnd + Math.min(hits.model.length, LIMIT);
    if (i === pStart && pageHits.length > 0) return t('页面');
    if (i === cfgStart && configHits.length > 0) return t('配置项');
    if (i === cStart && hits.channel.length > 0) return t('供应商');
    if (i === cEnd && hits.user.length > 0) return t('用户');
    if (i === uEnd && hits.model.length > 0) return t('模型');
    if (i === mEnd && hits.token.length > 0) return t('令牌');
    return null;
  };

  return (
    <div className="global-search-overlay" onClick={onClose} role="dialog" aria-modal="true" aria-label={t('全局搜索')}>
      <div className="global-search-panel" onClick={(e) => e.stopPropagation()}>
        <div className="global-search-input-row">
          <Search size={16} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={t('搜索页面、配置项、供应商、模型、用户、令牌…')}
            aria-label={t('全局搜索')}
          />
          <button type="button" className="global-search-close" onClick={onClose} aria-label={t('关闭')}>
            <X size={14} />
          </button>
        </div>
        <div className="global-search-results" ref={listRef}>
          {rows.length === 0 ? (
            <div className="global-search-empty">{t('无匹配结果')}</div>
          ) : (
            rows.map((row, i) => (
              <div key={`${row.kind}-${row.title}-${i}`}>
                {groupLabel(i) && <div className="global-search-group">{groupLabel(i)}</div>}
                <button
                  type="button"
                  className={`global-search-item ${i === active ? 'active' : ''}`}
                  data-idx={i}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => go(row)}
                >
                  {row.kind === 'page' ? (
                    <FileText size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                  ) : row.kind === 'config' ? (
                    <SlidersHorizontal size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                  ) : row.entity === 'channel' ? (
                    <Satellite size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                  ) : row.entity === 'user' ? (
                    <Users size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                  ) : row.entity === 'model' ? (
                    <Boxes size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                  ) : (
                    <KeyRound size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                  )}
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{row.title}</span>
                  <span className="sub">{row.sub}</span>
                  {i === active && <CornerDownLeft size={12} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
                </button>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
