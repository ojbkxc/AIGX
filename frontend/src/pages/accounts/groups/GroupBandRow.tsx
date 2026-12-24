import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, MoreHorizontal, Plus, Settings } from 'lucide-react';
import ProviderIcon from '../ProviderIcon';
import { ensureGroupsI18n } from './groupsI18n';

ensureGroupsI18n();

export type GroupAction =
  | 'enable'
  | 'disable'
  | 'batch'
  | 'export'
  | 'add-account'
  | 'group-settings'
  | 'toggle-collapse';

export type GroupBandRowProps = {
  provider: string;
  label: string;
  total: number;
  enabledCount: number;
  disabledCount: number;
  limitedCount: number;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  pickedCount: number;
  onPickAll: (next: boolean) => void;
  statsLoading?: boolean;
  groupBalance?: { totalText: string; lowRatioText?: string; partial?: boolean } | null;
  onAction: (action: GroupAction) => void;
  /** 表格列数（默认 10，与账号表列数一致）。 */
  colSpan?: number;
  /** 可选：当前生效的排序规则摘要（点击进分组设置）。 */
  sortSummary?: string;
  /** 可选：组顺位（1 起），传入时显示「第 N 顺位」。 */
  rank?: number;
};

export default function GroupBandRow({
  provider, label, total, enabledCount, disabledCount, limitedCount,
  collapsed, onToggleCollapsed, pickedCount, onPickAll,
  statsLoading = false, groupBalance = null, onAction,
  colSpan = 10, sortSummary, rank,
}: GroupBandRowProps) {
  const { t } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onDown = (event: globalThis.MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  const pickAreaClick = (event: ReactMouseEvent) => event.stopPropagation();
  const runAction = (action: GroupAction) => {
    setMenuOpen(false);
    onAction(action);
  };

  const onNameKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      onToggleCollapsed();
    }
  };

  return (
    <tr className="pa-band pa-group-band" data-provider={provider}>
      <td colSpan={colSpan}>
        <div className="pa-band-inner pa-group-band-inner" style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px', padding: '6px 10px' }}>
          <span onClick={pickAreaClick}>
            <input
              type="checkbox"
              aria-label={t('全选本组账号')}
              checked={total > 0 && pickedCount >= total}
              ref={node => { if (node) node.indeterminate = pickedCount > 0 && pickedCount < total; }}
              onChange={event => onPickAll(event.target.checked)}
            />
          </span>

          <div
            role="button"
            tabIndex={0}
            className="pa-band-toggle pa-group-band-name"
            aria-expanded={!collapsed}
            aria-label={t('{{label}}（点击折叠或展开本组）', { label })}
            onClick={() => onToggleCollapsed()}
            onKeyDown={onNameKeyDown}
            style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
          >
            {collapsed ? <ChevronRight size={14} aria-hidden /> : <ChevronDown size={14} aria-hidden />}
            <ProviderIcon provider={provider} label={label} className="pa-band-logo" />
            <strong>{label}</strong>
          </div>

          {rank !== undefined ? <span className="pa-muted">{t('第 {{rank}} 顺位', { rank })}</span> : null}

          <span className="pa-group-stats" style={{ display: 'inline-flex', gap: '6px', flexWrap: 'wrap' }}>
            <span className="pa-band-badge" data-stat="total" style={{ fontSize: '12px' }}>{t('总数 {{count}}', { count: total })}</span>
            <span className="pa-band-badge" data-stat="enabled" style={{ fontSize: '12px' }}>{t('启用 {{count}}', { count: enabledCount })}</span>
            <span className="pa-band-badge" data-stat="disabled" style={{ fontSize: '12px' }}>{t('禁用 {{count}}', { count: disabledCount })}</span>
            <span className="pa-band-badge" data-stat="limited" style={{ fontSize: '12px' }}>{t('限流 {{count}}', { count: limitedCount })}</span>
          </span>
          {statsLoading ? <span className="pa-muted" role="status">{t('统计中…')}</span> : null}

          {groupBalance ? (
            <span className="pa-group-balance-text" data-testid="group-balance-text">
              {t('可用')} <strong>{groupBalance.totalText}</strong>
              {groupBalance.lowRatioText ? <> · {t('最低比例')} <strong>{groupBalance.lowRatioText}</strong></> : null}
              {groupBalance.partial ? (
                <span
                  role="img"
                  aria-label={t('部分读数')}
                  title={t('部分读数：还有账号未查询到余额，合计仅包含已查到的账号')}
                  style={{ marginLeft: '4px', color: 'var(--warning-color, #b45309)' }}
                >
                  ⚠
                </span>
              ) : null}
            </span>
          ) : null}

          {sortSummary ? (
            <button type="button" className="pa-band-badge" title={t('当前排序规则：{{rules}}', { rules: sortSummary })}
              onClick={event => { event.stopPropagation(); onAction('group-settings'); }}>
              {sortSummary}
            </button>
          ) : null}

          <span style={{ flex: 1 }} />

          <button type="button" className="btn btn-ghost btn-xs" title={t('组内添加账号')} aria-label={t('组内添加账号')}
            onClick={event => { event.stopPropagation(); runAction('add-account'); }}>
            <Plus size={14} aria-hidden />
          </button>
          <button type="button" className="btn btn-ghost btn-xs" title={t('分组设置')} aria-label={t('分组设置')}
            onClick={event => { event.stopPropagation(); runAction('group-settings'); }}>
            <Settings size={14} aria-hidden />
          </button>

          <div className="pa-more" ref={menuRef} onClick={pickAreaClick}>
            <button type="button" className="btn btn-outline btn-xs" title={t('本组操作')} aria-label={t('本组操作')}
              aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen(value => !value)}>
              <MoreHorizontal size={14} aria-hidden />
            </button>
            {menuOpen && (
              <div className="pa-more-menu" role="menu" aria-label={t('本组操作')}>
                <button type="button" role="menuitem" className="pa-more-item" onClick={() => runAction('enable')}>
                  {t('整组启用（{{count}}）', { count: total })}
                </button>
                <button type="button" role="menuitem" className="pa-more-item" onClick={() => runAction('disable')}>
                  {t('整组禁用（{{count}}）', { count: total })}
                </button>
                <button type="button" role="menuitem" className="pa-more-item" onClick={() => runAction('batch')}>
                  {t('批量本组')}
                </button>
                <button type="button" role="menuitem" className="pa-more-item" onClick={() => runAction('export')}>
                  {t('导出本组')}
                </button>
                <button type="button" role="menuitem" className="pa-more-item" onClick={() => runAction('add-account')}>
                  {t('组内添加账号')}
                </button>
                <button type="button" role="menuitem" className="pa-more-item" onClick={() => runAction('group-settings')}>
                  {t('分组设置')}
                </button>
                <div className="pa-more-sep" role="separator" />
                <button type="button" role="menuitem" className="pa-more-item" onClick={() => runAction('toggle-collapse')}>
                  {collapsed ? t('展开本组') : t('折叠本组')}
                </button>
              </div>
            )}
          </div>
        </div>
      </td>
    </tr>
  );
}
