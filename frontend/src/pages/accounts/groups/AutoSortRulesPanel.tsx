import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp, Plus, RotateCcw, Save, Trash2 } from 'lucide-react';
import Button from '../../../components/ui/Button';
import Select from '../../../components/ui/Select';
import {
  applyAccountSorting, failureStatus, getAccountSorting, saveAccountSorting,
  type AccountSortRule,
} from '../api';
import { ensureGroupsI18n } from './groupsI18n';

ensureGroupsI18n();

export type SortRuleKey = AccountSortRule['key'] | 'balance' | 'createdAt';
export type SortRuleDraft = { key: SortRuleKey; direction: 'asc' | 'desc'; enabled: boolean };

export type AutoSortRulesPanelProps = {
  /** 指定 provider 时只编辑这一家；省略时展示后端已有的全部 provider（空列表可输入新 provider）。 */
  provider?: string;
  providers?: string[];
  onApplied?: () => void;
  onSaved?: (provider: string) => void;
};

const BACKEND_KEYS = new Set<SortRuleKey>(['manual', 'priority', 'expiry']);

export const DEFAULT_SORT_RULES: SortRuleDraft[] = [
  { key: 'expiry', direction: 'asc', enabled: false },
  { key: 'balance', direction: 'desc', enabled: false },
  { key: 'createdAt', direction: 'asc', enabled: false },
];

function normalizeRules(raw: unknown): SortRuleDraft[] {
  if (!Array.isArray(raw)) return DEFAULT_SORT_RULES.map(rule => ({ ...rule }));
  return raw.map(entry => {
    const row = entry as { key?: string; direction?: string; enabled?: boolean };
    const key: SortRuleKey = (['manual', 'priority', 'expiry', 'balance', 'createdAt'] as string[]).includes(String(row?.key))
      ? (row.key as SortRuleKey) : 'manual';
    return { key, direction: row.direction === 'desc' ? 'desc' : 'asc', enabled: Boolean(row.enabled) };
  });
}

function isSupportedKey(key: SortRuleKey): boolean {
  return BACKEND_KEYS.has(key);
}

function directionLabel(key: SortRuleKey, dir: 'asc' | 'desc', t: (k: string) => string): string {
  if (key === 'expiry') return dir === 'asc' ? t('最快到期优先') : t('最晚到期优先');
  if (key === 'balance') return dir === 'asc' ? t('余额小优先') : t('余额大优先');
  if (key === 'createdAt') return dir === 'asc' ? t('最早添加优先') : t('最新添加优先');
  if (key === 'priority') return dir === 'asc' ? t('优先级从高到低') : t('优先级从低到高');
  return dir === 'asc' ? t('按手动顺序') : t('按手动顺序倒序');
}

function ruleName(key: SortRuleKey, t: (k: string) => string): string {
  if (key === 'expiry') return t('积分/到期时间');
  if (key === 'balance') return t('可用余额');
  if (key === 'createdAt') return t('添加时间');
  if (key === 'priority') return t('优先级');
  return t('手动顺序');
}

type ProviderDraft = {
  revision: number;
  rules: SortRuleDraft[];
  savedRules: SortRuleDraft[];
  unsupported: string[];
};

export default function AutoSortRulesPanel({ provider, providers, onApplied, onSaved }: AutoSortRulesPanelProps) {
  const { t } = useTranslation();
  const [drafts, setDrafts] = useState<Record<string, ProviderDraft>>({});
  const [targetProvider, setTargetProvider] = useState(provider ?? (providers?.[0] || ''));
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [busyKey, setBusyKey] = useState<string>('');
  const [conflicts, setConflicts] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notices, setNotices] = useState<Record<string, string>>({});
  const request = useRef<AbortController | null>(null);

  const load = () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setLoadError('');
    getAccountSorting(controller.signal).then(
      snapshot => {
        if (controller.signal.aborted) return;
        const next: Record<string, ProviderDraft> = {};
        for (const key of Object.keys(snapshot.rules.rules)) {
          const normalized = normalizeRules(snapshot.rules.rules[key]);
          next[key] = {
            revision: snapshot.rules.revision,
            rules: normalized,
            savedRules: normalized.map(rule => ({ ...rule })),
            unsupported: snapshot.rules.unsupported_keys,
          };
        }
        setDrafts(next);
        setConflicts({});
        if (provider) setTargetProvider(provider);
        else setTargetProvider(current => current || Object.keys(next)[0] || providers?.[0] || '');
      },
      error => {
        if (controller.signal.aborted) return;
        setLoadError(error instanceof Error ? error.message : String(error));
      },
    ).finally(() => { if (!controller.signal.aborted) setLoading(false); });
  };

  useEffect(() => {
    load();
    return () => request.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (provider) setTargetProvider(provider);
  }, [provider]);

  const knownProviders = Array.from(new Set([
    ...(providers ?? []),
    ...Object.keys(drafts),
    ...(targetProvider ? [targetProvider] : []),
  ]));

  const active = drafts[targetProvider];
  const rows: SortRuleDraft[] = active?.rules ?? DEFAULT_SORT_RULES.map(rule => ({ ...rule }));
  const unsupportedSet = new Set([
    ...(!isSupportedKey('balance') ? ['balance'] : []),
    ...(!isSupportedKey('createdAt') ? ['createdAt'] : []),
    ...(active?.unsupported ?? []),
  ]);

  const isUnsupportedRule = (key: SortRuleKey) => !isSupportedKey(key) || unsupportedSet.has(key);

  const mutateRows = (next: SortRuleDraft[]) => {
    setDrafts(current => ({
      ...current,
      [targetProvider]: {
        revision: current[targetProvider]?.revision ?? 0,
        unsupported: current[targetProvider]?.unsupported ?? [],
        savedRules: current[targetProvider]?.savedRules ?? [],
        rules: next,
      },
    }));
  };

  const updateRule = (index: number, patch: Partial<SortRuleDraft>) => {
    mutateRows(rows.map((row, idx) => (idx === index ? { ...row, ...patch } : row)));
  };
  const moveRule = (index: number, delta: -1 | 1) => {
    const to = index + delta;
    if (to < 0 || to >= rows.length) return;
    const next = [...rows];
    const [moved] = next.splice(index, 1);
    next.splice(to, 0, moved);
    mutateRows(next);
  };

  const save = async (providerKey: string, rulesToSave: SortRuleDraft[]) => {
    const revision = drafts[providerKey]?.revision ?? 0;
    setBusyKey(providerKey);
    setErrors(current => ({ ...current, [providerKey]: '' }));
    setNotices(current => ({ ...current, [providerKey]: '' }));
    try {
      // 后端规则键只接受 manual/priority/expiry：不支持的规则保留在界面草稿并明确提示，
      // 提交给后端时过滤掉不支持的键，避免整批 400；unsupported_keys 再按服务端回执合并。
      const compatible = rulesToSave.filter(rule => isSupportedKey(rule.key)) as AccountSortRule[];
      const snapshot = await saveAccountSorting(new AbortController().signal, {
        expected_revision: revision,
        provider: providerKey,
        rules: compatible,
      });
      const savedNormalized = normalizeRules(snapshot.rules.rules[providerKey] ?? compatible);
      // 本地草稿里不属于后端支持的规则保留在界面并明确标注不生效，不静默丢弃。
      const localOnly = rulesToSave.filter(rule => !isSupportedKey(rule.key));
      const mergedRules = [...savedNormalized, ...localOnly];
      setDrafts(current => ({
        ...current,
        [providerKey]: {
          revision: snapshot.rules.revision,
          rules: mergedRules,
          savedRules: mergedRules.map(rule => ({ ...rule })),
          unsupported: snapshot.rules.unsupported_keys,
        },
      }));
      setConflicts(current => ({ ...current, [providerKey]: false }));
      const serverUnsupported = snapshot.rules.unsupported_keys.length > 0 ? snapshot.rules.unsupported_keys.join('、') : '';
      if (localOnly.length > 0 || serverUnsupported) {
        const names = Array.from(new Set([...localOnly.map(rule => rule.key), ...snapshot.rules.unsupported_keys]));
        setNotices(current => ({
          ...current,
          [providerKey]: t('服务端暂不支持按以下规则自动执行：{{keys}}（规则已保留在列表中，但不会由服务端执行）', { keys: names.join('、') }),
        }));
      } else {
        setNotices(current => ({ ...current, [providerKey]: t('排序规则已保存') }));
      }
      onSaved?.(providerKey);
      return true;
    } catch (error) {
      if (failureStatus(error) === 409) {
        setConflicts(current => ({ ...current, [providerKey]: true }));
        setErrors(current => ({
          ...current,
          [providerKey]: t('排序规则已被其他操作修改（版本冲突），请刷新最新规则后再保存。'),
        }));
      } else {
        setErrors(current => ({
          ...current,
          [providerKey]: t('保存排序规则失败：{{error}}', { error: error instanceof Error ? error.message : String(error) }),
        }));
      }
      return false;
    } finally {
      setBusyKey('');
    }
  };

  const handleSave = async (providerKey: string) => {
    if (!providerKey) return;
    await save(providerKey, drafts[providerKey]?.rules ?? DEFAULT_SORT_RULES);
  };

  const handleApply = async (providerKey: string) => {
    setBusyKey(`apply:${providerKey}`);
    setErrors(current => ({ ...current, [providerKey]: '' }));
    try {
      // 若当前草稿未保存，先保存再应用，避免把旧规则落库当成新规则。
      await applyAccountSorting(new AbortController().signal);
      onApplied?.();
      setNotices(current => ({ ...current, [providerKey]: t('已按当前已保存规则立即排序') }));
    } catch (error) {
      setErrors(current => ({
        ...current,
        [providerKey]: t('立即排序失败：{{error}}', { error: error instanceof Error ? error.message : String(error) }),
      }));
    } finally {
      setBusyKey('');
    }
  };

  const panelList = targetProvider ? [targetProvider] : knownProviders;

  return (
    <section className="pa-auto-sort-panel" aria-label={t('自动消耗排序规则')}>
      <div className="pa-auto-sort-head" style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
        <h4 style={{ margin: 0 }}>{t('自动消耗排序规则')}</h4>
        {!provider && knownProviders.length > 0 && (
          <Select aria-label={t('选择排序提供商')} value={targetProvider} onChange={event => setTargetProvider(event.target.value)}>
            {knownProviders.map(item => <option key={item} value={item}>{item}</option>)}
          </Select>
        )}
        {!targetProvider && (
          <input aria-label={t('提供商名称')} placeholder={t('提供商 ID')} value={targetProvider}
            onChange={event => setTargetProvider(event.target.value)} />
        )}
        <Button size="sm" variant="ghost" onClick={load} disabled={loading}>{t('重新读取')}</Button>
      </div>
      <p className="pa-muted">{t('按规则从上到下依次比较；开启自动排序后建议不要手动拖动组内顺序。')}</p>

      {loading && <p role="status">{t('读取排序规则中…')}</p>}
      {loadError && (
        <div role="alert">
          {t('读取排序规则失败：{{error}}', { error: loadError })}
          <Button size="sm" variant="outline" onClick={load}>{t('重试')}</Button>
        </div>
      )}

      {!loading && panelList.map(key => {
        const draft = drafts[key];
        const list = key === targetProvider ? rows : (draft?.rules ?? DEFAULT_SORT_RULES);
        const localUnsupported = list.filter(rule => !isSupportedKey(rule.key)).map(rule => rule.key);
        const serverUnsupported = (draft?.unsupported ?? []).filter(k => list.some(r => r.key === k));
        const unsupportedLabels = Array.from(new Set([...localUnsupported, ...serverUnsupported]));
        return (
          <div key={key} className="pa-auto-sort-group" data-provider={key} style={{ marginBottom: '12px' }}>
            <strong>{key}</strong>
            {unsupportedLabels.length > 0 && (
              <div role="note" className="pa-warning-text" data-testid={`unsupported-notice-${key}`} style={{ color: 'var(--warning-color, #b45309)' }}>
                {t('服务端暂不支持按以下规则自动执行：{{keys}}', { keys: unsupportedLabels.map(item => ruleName(item as SortRuleKey, t)).join('、') })}
              </div>
            )}
            <ul style={{ listStyle: 'none', padding: 0, margin: '6px 0' }}>
              {list.map((rule, index) => {
                const unsupported = isUnsupportedRule(rule.key);
                return (
                  <li key={`${rule.key}-${index}`} data-rule-key={rule.key}
                    style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 0', opacity: rule.enabled ? 1 : 0.65, flexWrap: 'wrap' }}>
                    <span className="pa-muted">{index + 1}.</span>
                    <input type="checkbox" checked={rule.enabled} aria-label={t('启用规则 {{name}}', { name: ruleName(rule.key, t) })}
                      onChange={event => updateRule(index, { enabled: event.target.checked })} />
                    <Select aria-label={t('规则类型')} value={rule.key}
                      onChange={event => updateRule(index, { key: String(event.target.value) as SortRuleKey })}>
                      {(['expiry', 'balance', 'createdAt', 'manual', 'priority'] as SortRuleKey[]).map(option => (
                        <option key={option} value={option}>{ruleName(option, t)}</option>
                      ))}
                    </Select>
                    <Select aria-label={t('规则方向 {{name}}', { name: ruleName(rule.key, t) })} value={rule.direction}
                      onChange={event => updateRule(index, { direction: event.target.value as 'asc' | 'desc' })}>
                      <option value="asc">{directionLabel(rule.key, 'asc', t)}</option>
                      <option value="desc">{directionLabel(rule.key, 'desc', t)}</option>
                    </Select>
                    {unsupported && (
                      <span className="pa-unsupported-tag" title={t('服务端暂不支持按此规则自动执行')}>
                        {t('服务端暂不支持按此规则自动执行')}
                      </span>
                    )}
                    <Button size="xs" variant="ghost" disabled={index === 0} aria-label={t('上移规则 {{name}}', { name: ruleName(rule.key, t) })}
                      title={t('提高优先级')} onClick={() => moveRule(index, -1)}><ArrowUp size={12} aria-hidden /></Button>
                    <Button size="xs" variant="ghost" disabled={index === list.length - 1} aria-label={t('下移规则 {{name}}', { name: ruleName(rule.key, t) })}
                      title={t('降低优先级')} onClick={() => moveRule(index, 1)}><ArrowDown size={12} aria-hidden /></Button>
                    <Button size="xs" variant="ghost" aria-label={t('删除规则 {{name}}', { name: ruleName(rule.key, t) })}
                      title={t('删除规则')} onClick={() => mutateRows(list.filter((_, idx) => idx !== index))}>
                      <Trash2 size={12} aria-hidden />
                    </Button>
                  </li>
                );
              })}
            </ul>
            <p className="pa-muted">{t('手动顺序兜底：以上规则结果相同时保持手动拖拽顺序。')}</p>
            {conflicts[key] && (
              <div role="alert">
                <p>{errors[key]}</p>
                <Button size="sm" variant="outline" onClick={load}>{t('刷新最新规则')}</Button>
              </div>
            )}
            {errors[key] && !conflicts[key] && <p role="alert">{errors[key]}</p>}
            {notices[key] && <p role="status">{notices[key]}</p>}
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <Button size="sm" variant="outline" onClick={() => mutateRows([...list, { key: 'priority', direction: 'asc', enabled: true }])}>
                <Plus size={12} aria-hidden /> {t('添加规则')}
              </Button>
              <Button size="sm" variant="outline" onClick={() => mutateRows(DEFAULT_SORT_RULES.map(rule => ({ ...rule, enabled: rule.key === 'expiry' })))}>
                <RotateCcw size={12} aria-hidden /> {t('恢复默认')}
              </Button>
              <Button size="sm" variant="primary" disabled={busyKey !== ''} onClick={() => void handleSave(key)}>
                <Save size={12} aria-hidden /> {busyKey === key ? t('保存中…') : t('保存规则')}
              </Button>
              <Button size="sm" variant="outline" disabled={busyKey !== ''} onClick={() => void handleApply(key)}>
                {t('立即按规则排序')}
              </Button>
            </div>
          </div>
        );
      })}
    </section>
  );
}
