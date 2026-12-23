import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ProviderAccountRow, ProviderGroup } from './mappers';

export function AccountProviderFilter({ groups, value, onChange }: {
  groups: ProviderGroup[]; value: string[]; onChange: (next: string[]) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const host = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!host.current?.contains(event.target as Node)) { setOpen(false); setQuery(''); }
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  const shown = groups.filter(group => group.provider.toLowerCase().includes(query.trim().toLowerCase()));
  return <div className="pa-provider-filter" ref={host} onKeyDown={event => {
    if (open && event.key === 'Escape') { event.stopPropagation(); setOpen(false); setQuery(''); trigger.current?.focus(); }
  }}>
    <button className="pa-input pa-provider-trigger" type="button" ref={trigger} aria-expanded={open}
      aria-label={t('按提供商筛选')} onClick={() => { setOpen(!open); setQuery(''); }}>
      {t('按提供商筛选')} · {value.length || t('全部')}
    </button>
    {open && <fieldset className="pa-provider-options"><legend>{t('按提供商筛选')}</legend>
      <input type="search" className="form-input pa-input" aria-label={t('搜索提供商')} value={query}
        onChange={event => setQuery(event.target.value)} />
      <button type="button" className="btn btn-xs btn-ghost" onClick={() => onChange([])} disabled={!value.length}>{t('清除筛选')}</button>
      {shown.map(group => <label key={group.provider}><input type="checkbox" aria-label={group.provider}
        checked={value.includes(group.provider)} onChange={event => onChange(event.target.checked
          ? [...value, group.provider] : value.filter(id => id !== group.provider))} /> {group.provider} ({group.total})</label>)}
      {!shown.length && <p role="status">{t('没有匹配的提供商')}</p>}
    </fieldset>}
  </div>;
}

/** Local display window only: selection, ranks and operations still use the full fetched snapshot. */
export function accountPageWindow<A>(rows: ProviderAccountRow<A>[], collapsed: ReadonlySet<string>, offset: number, end: number) {
  let start = 0;
  return rows.flatMap(row => {
    if (collapsed.has(row.provider)) return [{ ...row, pageMembers: [] as A[] }];
    const pageMembers = row.accounts.slice(Math.max(0, offset - start), Math.max(0, end - start));
    start += row.accounts.length;
    return pageMembers.length ? [{ ...row, pageMembers }] : [];
  });
}

export function useAccountWindow(scope: string, total: number) {
  const [size, setSize] = useState(50);
  const [continuous, setContinuous] = useState(false);
  const [cursor, setCursor] = useState({ scope, page: 0 });
  const pages = Math.max(1, Math.ceil(total / size));
  const page = Math.min(cursor.scope === scope ? cursor.page : 0, pages - 1);
  const move = (index: number) => setCursor({ scope, page: Math.min(Math.max(index, 0), pages - 1) });
  return { size, continuous, page, pages, move,
    offset: continuous ? 0 : page * size, end: Math.min(total, (page + 1) * size),
    resize: (next: number) => { setSize(next); move(0); },
    switchMode: () => { setContinuous(!continuous); move(0); },
  };
}
export function AccountWindowControls({ win, total }: { win: ReturnType<typeof useAccountWindow>; total: number }) {
  const { t } = useTranslation();
  const sentinel = useRef<HTMLButtonElement>(null);
  const latest = useRef(win); latest.current = win;
  useEffect(() => {
    if (!win.continuous || !sentinel.current || win.end >= total || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer.disconnect(); latest.current.move(latest.current.page + 1); }
    });
    observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [total, win.continuous, win.end]);
  return <nav aria-label={t('分页导航')} className="pa-local-pager">
    <label>{t('每页条数')} <select className="form-input pa-pager-select" value={win.size} onChange={event => win.resize(Number(event.target.value))}>
      {[25, 50, 100, 200].map(size => <option key={size}>{size}</option>)}
    </select></label>
    <label><input type="checkbox" checked={win.continuous} onChange={win.switchMode} /> {t('连续显示已加载的账号')}</label>
    <output>{win.offset + 1}–{win.end} / {total}</output>
    {win.continuous ? win.end < total && <button ref={sentinel} type="button" className="btn btn-xs btn-outline" onClick={() => win.move(win.page + 1)}>{t('加载更多')}</button>
      : <><button type="button" className="btn btn-xs btn-outline" disabled={!win.page} onClick={() => win.move(win.page - 1)}>{t('上一页')}</button>
        <button type="button" className="btn btn-xs btn-outline" disabled={win.page + 1 >= win.pages} onClick={() => win.move(win.page + 1)}>{t('下一页')}</button></>}
  </nav>;
}
