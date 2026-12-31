import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../../components/ui/Button';
import type { AccountLimiterRule, LimiterSectionProps } from '../configTypes';
import LimiterConditionDialog from './LimiterConditionDialog';
import {
  kindLabel,
  ruleConditionSummary,
  ruleMetricSummary,
} from './limiterFormat';
import { ensureSharedI18n } from './sharedI18n';
import './forms.css';

function newRuleTemplate(): AccountLimiterRule {
  const id = `lim_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  // 新规则默认建 Token 窗口规则（5 小时 100,000），用户可在弹窗里改类型。
  return { id, enabled: true, kind: 'token', threshold: 100_000, window_seconds: 18_000, condition: null };
}

export function LimiterSection({ rules, onChange, disabled = false, batch = false }: LimiterSectionProps) {
  const { t } = useTranslation();
  ensureSharedI18n();

  const [editing, setEditing] = useState<{ index: number; initial: AccountLimiterRule } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const enabledCount = rules.filter(rule => rule.enabled).length;

  const toggleEnabled = (index: number, enabled: boolean): void => {
    if (disabled) return;
    onChange(rules.map((rule, i) => (i === index ? { ...rule, enabled } : rule)));
  };

  const removeRule = (id: string): void => {
    if (disabled) return;
    onChange(rules.filter(rule => rule.id !== id));
    setConfirmDeleteId(null);
  };

  const confirmSave = (rule: AccountLimiterRule): void => {
    if (!editing) return;
    if (editing.index < 0) {
      onChange([...rules, rule]);
    } else {
      onChange(rules.map((item, i) => (i === editing.index ? rule : item)));
    }
    setEditing(null);
  };

  return (
    <section className="aigx-limiter-section" aria-label={t('限流')}>
      <div className="aigx-limiter-toolbar">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={() => setEditing({ index: -1, initial: newRuleTemplate() })}
        >
          {t('添加限制器')}
        </Button>
      </div>
      <p className="aigx-proxy-muted">
        {t('每条规则独立判定：命中 Token 窗口、请求次数或低余额阈值时触发保护。点击「添加限制器」新增规则。')}
      </p>

      {rules.length === 0 ? (
        <p className="aigx-limiter-muted">
          {t('还没有限制规则：账号照常参与转发，不设置额外的额度保护。点击「添加限制器」创建第一条规则。')}
        </p>
      ) : (
        <div className="aigx-limiter-list" style={{ display: 'grid', gap: 10 }}>
          {rules.map((rule, index) => {
            const confirmId = `${rule.id}-${index}`;
            return (
              <div key={rule.id || index} className="aigx-limiter-card" data-rule-id={rule.id}>
                <div className="aigx-limiter-head">
                  <label className="aigx-limiter-check">
                    <input
                      type="checkbox"
                      checked={rule.enabled}
                      disabled={disabled}
                      aria-label={`${t('启用')} ${index + 1}`}
                      onChange={event => toggleEnabled(index, event.currentTarget.checked)}
                    />
                    <span className="aigx-proxy-muted">{rule.enabled ? t('启用') : t('已停用')}</span>
                  </label>
                  <span className="aigx-limiter-tag">{kindLabel(rule.kind, t)}</span>
                  <span className="aigx-limiter-summary">{ruleMetricSummary(rule, t)}</span>
                  <span className="aigx-limiter-spacer" />
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={disabled}
                    onClick={() => {
                      setConfirmDeleteId(null);
                      setEditing({ index, initial: rule });
                    }}
                  >
                    {t('编辑')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="danger"
                    disabled={disabled}
                    onClick={() => setConfirmDeleteId(confirmId)}
                  >
                    {t('删除')}
                  </Button>
                </div>
                <div className="aigx-limiter-muted">
                  {t('条件')}：{ruleConditionSummary(rule, t)}
                </div>
                {confirmDeleteId === confirmId && (
                  <div className="aigx-limiter-actions" role="alertdialog" aria-label={t('确认删除')}>
                    <span className="aigx-proxy-error">{t('确认删除')}？（{kindLabel(rule.kind, t)} · {ruleMetricSummary(rule, t)}）</span>
                    <Button type="button" size="sm" variant="danger" disabled={disabled} onClick={() => removeRule(rule.id)}>
                      {t('确认删除')}
                    </Button>
                    <Button type="button" size="sm" variant="outline" onClick={() => setConfirmDeleteId(null)}>
                      {t('取消')}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {!batch && <div className="aigx-limiter-default">
        <strong style={{ fontSize: 13 }}>{t('默认限制器')}</strong>
        <p className="aigx-proxy-muted">
          {t('A2A 的提供商默认限制器会在未显式配置规则时兜底（通常为余额低于阈值时跳过请求，Cline 免费池除外）。此处展示的是当前账号的规则配置快照，实时触发状态由服务端运行时统计。')}
        </p>
        <p className="aigx-proxy-muted">
          {t('当前共')} {rules.length} {t('条规则，启用')} {enabledCount} {t('条')}
          {rules.length > 0 ? `：${rules.map(rule => kindLabel(rule.kind, t)).join('、')}` : ''}
        </p>
      </div>}

      {editing ? (
        <LimiterConditionDialog
          batch={batch}
          open
          isNew={editing.index < 0}
          initial={editing.initial}
          onCancel={() => setEditing(null)}
          onConfirm={confirmSave}
        />
      ) : null}
    </section>
  );
}

export default LimiterSection;
