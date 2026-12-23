/**
 * 生效优先级切换对话框（对齐 Agent2API v3.6.1 `routing-priority-dialog.tsx`）。
 *
 * 在「会话粘滞」与「消耗顺序」两条规则之间排序：排在上面的规则先生效。
 * - 会话粘滞 > 消耗顺序 → `priority = 'sticky'`（亲和命中置顶，默认）
 * - 消耗顺序 > 会话粘滞 → `priority = 'consumption'`（命中非首位时让位）
 *
 * 与上游同口径的两点：
 * 1. **只有两档**（谁在上谁生效），不是四条规则的自由拖拽 —— 上移 / 下移
 *    实际就是切换这两个值，故这里用上下箭头而非可拖拽列表；
 * 2. 会话粘滞停用（sticky = off / turn）时该行置灰：此时「粘滞优先」没有
 *    实际意义，让用户一眼看出它不参与。
 *
 * AIGX 的弹窗外壳沿用 `.modal-overlay` 体系（与 routing-group-dialogs 一致），
 * 调用点只改草稿，真正落盘由页面「保存档案」负责（与 A2A 同款：对话框里
 * 不直接 save）。
 */
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp, ListOrdered } from 'lucide-react';
import type { RoutingPriority } from '../../types';
type RuleItem = 'sticky' | 'consumption';

/** 缺省 / 未知值 → `sticky`（与后端 `from_id` 同口径）。 */
export function normalizeRoutePriority(value?: string | null): RoutingPriority {
  return value === 'consumption' ? 'consumption' : 'sticky';
}

/** 优先级档位 → 摘要文案（A2A `prioritySummaryText`）。 */
export function prioritySummaryText(
  priority: RoutingPriority | null | undefined,
  sticky: string | null | undefined,
  t: (key: string) => string,
): string {
  if (sticky === 'off' || sticky === 'turn') return t('仅按消耗顺序');
  return normalizeRoutePriority(priority) === 'consumption'
    ? t('消耗顺序 > 会话粘滞')
    : t('会话粘滞 > 消耗顺序');
}

/**
 * 卡片上的优先级摘要行（对齐 A2A `RoutingPriorityRow`）：图标 + 标签 + 摘要徽标 + 调整。
 * 本层未表态（`undefined` / `null` 且有全局值）时显示「继承全局：…」。
 */
export function RoutingPriorityRow({
  priority,
  globalPriority,
  sticky,
  disabled,
  onOpen,
}: {
  priority?: RoutingPriority | null;
  globalPriority?: RoutingPriority;
  sticky?: string | null;
  disabled?: boolean;
  onOpen(): void;
}): JSX.Element {
  const { t } = useTranslation();
  const inherited = globalPriority !== undefined && !priority;
  const text = prioritySummaryText(priority || globalPriority, sticky, t);
  return (
    <div className="rt-priority-summary">
      <ListOrdered size={14} aria-hidden="true" />
      <span>{t('生效优先级')}</span>
      <span className="rt-priority-summary-value">
        {inherited ? t('继承全局：{{value}}', { value: text }) : text}
      </span>
      <button type="button" className="rt-link-btn" disabled={disabled} onClick={onOpen}>
        {t('调整')}
      </button>
    </div>
  );
}

export function RoutingPriorityDialog({
  title,
  value,
  globalValue,
  sticky,
  onChange,
  onClose,
}: {
  /** 面板标题里的作用域名（全局默认 / 模型名 / 组名） */
  title: string;
  /** 本层当前值；`null` / `undefined` = 本层未表态（继承） */
  value: RoutingPriority | null | undefined;
  /** 全局现值（用于「恢复跟随全局」与继承提示；无则不显示） */
  globalValue?: RoutingPriority;
  /** 会话粘滞档位（off / turn 时置灰「会话粘滞」行） */
  sticky?: string | null;
  /** 切换结果：`undefined` = 恢复跟随全局（仅在有 globalValue 时可用） */
  onChange(next: RoutingPriority | undefined): void;
  onClose(): void;
}): JSX.Element {
  const { t } = useTranslation();
  const stickyOn = sticky !== 'off' && sticky !== 'turn';
  const active = normalizeRoutePriority(value ?? globalValue);
  const order: RuleItem[] = active === 'consumption' ? ['consumption', 'sticky'] : ['sticky', 'consumption'];

  const move = (index: number, delta: number): void => {
    const to = index + delta;
    if (to < 0 || to >= order.length) return;
    const next = [...order];
    const [moved] = next.splice(index, 1);
    next.splice(to, 0, moved);
    // 排在上面的那条规则生效：top = 'sticky' → sticky 优先，反之 consumption。
    onChange(next[0] === 'sticky' ? 'sticky' : 'consumption');
  };

  const infoOf = (key: RuleItem): { title: string; desc: string } =>
    key === 'consumption'
      ? { title: t('消耗顺序'), desc: t('按临期积分、余额等排序选号；队首变化时可主动切号') }
      : {
          title: t('会话粘滞'),
          desc: stickyOn
            ? t('同一对话继续用上一轮账号，优先保持缓存')
            : t('当前已停用'),
        };

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`${t('生效优先级')} · ${title}`}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="modal" style={{ maxWidth: 480, width: '92%' }} onClick={(event) => event.stopPropagation()}>
        <div className="modal-header">
          <h3>
            <ListOrdered size={16} aria-hidden="true" style={{ marginRight: 6, verticalAlign: '-3px' }} />
            {t('生效优先级')} · {title}
          </h3>
          <button type="button" className="modal-close" aria-label={t('关闭')} onClick={onClose}>
            ×
          </button>
        </div>
        <div className="modal-body">
          <p className="rt-config-note">
            {t('在可用健康账号之间，按从上到下的顺序决定先听哪条规则。')}
          </p>
          <div className="rt-priority-list">
            {order.map((key, index) => {
              const info = infoOf(key);
              const muted = key === 'sticky' && !stickyOn;
              return (
                <div key={key} className={`rt-priority-row${muted ? ' is-muted' : ''}`}>
                  <span className="rt-priority-num">{index + 1}</span>
                  <div className="rt-priority-copy">
                    <b>{info.title}</b>
                    <small>{info.desc}</small>
                  </div>
                  <div className="rt-priority-arrows">
                    <button
                      type="button"
                      className="rt-link-btn"
                      disabled={index === 0}
                      aria-label={t('提高优先级')}
                      onClick={() => move(index, -1)}
                    >
                      <ArrowUp size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="rt-link-btn"
                      disabled={index === order.length - 1}
                      aria-label={t('降低优先级')}
                      onClick={() => move(index, 1)}
                    >
                      <ArrowDown size={14} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
          <p className="rt-config-note rt-priority-baseline">
            {t('账号禁用、限流冷却、限制器与故障保护始终最先生效。')}
          </p>
        </div>
        <div className="modal-footer">
          {globalValue !== undefined && value != null ? (
            <button type="button" className="btn btn-secondary" onClick={() => onChange(undefined)}>
              {t('恢复跟随全局')}
            </button>
          ) : null}
          <button type="button" className="btn btn-primary" onClick={onClose}>
            {t('完成')}
          </button>
        </div>
      </div>
    </div>
  );
}
