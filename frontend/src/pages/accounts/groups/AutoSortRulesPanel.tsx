import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp, Plus, RotateCcw, Save, Trash2 } from 'lucide-react';
import Button from '../../../components/ui/Button';
import Select from '../../../components/ui/Select';
import {
  applyProviderAccountSorting, failureStatus, getAccountSorting, saveAccountSorting,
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
  members?: string[];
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
  if (key === 'expiry') return t('凭据到期时间');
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

export default function AutoSortRulesPanel({ provider, providers, members, onApplied, onSaved }: AutoSortRulesPanelProps) {
  const { t } = useTranslation();
  const [drafts, setDrafts] = useState<Record<string, ProviderDraft>>({});
  const [targetProvider, setTargetProvider] = useState(provider ?? (providers?.[0] || ''));
  const [revision, setRevision] = useState(0);
  const [accountOrder, setAccountOrder] = useState<Record<string, string[]>>({});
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
        setRevision(snapshot.rules.revision);
        setAccountOrder(snapshot.account_order);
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
  const defaults = members ? DEFAULT_SORT_RULES.filter(rule => isSupportedKey(rule.key)) : DEFAULT_SORT_RULES;
  const rows: SortRuleDraft[] = active?.rules ?? defaults.map(rule => ({ ...rule }));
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
        revision: current[targetProvider]?.revision ?? revision,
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
    const expected = revision;
    setBusyKey(providerKey);
    setErrors(current => ({ ...current, [providerKey]: '' }));
    setNotices(current => ({ ...current, [providerKey]: '' }));
    try {
      // 后端规则键只接受 manual/priority/expiry：不支持的规则保留在界面草稿并明确提示，
      // 提交给后端时过滤掉不支持的键，避免整批 400；unsupported_keys 再按服务端回执合并。
      const compatible = rulesToSave.filter(rule => isSupportedKey(rule.key)) as AccountSortRule[];
      const snapshot = await saveAccountSorting(new AbortController().signal, {
        expected_revision: expected,
        provider: providerKey,
        rules: compatible,
      });
      const receipt = snapshot.rules.rules[providerKey];
      if (snapshot.rules.revision !== expected + 1 || !Array.isArray(receipt) || receipt.length !== compatible.length
        || !compatible.every((r, i) => receipt[i]?.key === r.key && receipt[i]?.direction === r.direction && receipt[i]?.enabled === r.enabled)) {
        throw new Error('Invalid saved sorting receipt');
      }
      setRevision(snapshot.rules.revision);
      setAccountOrder(snapshot.account_order);
      const savedNormalized = normalizeRules(receipt);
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
    await save(providerKey, drafts[providerKey]?.rules ?? defaults);
  };

  const handleApply = async (providerKey: string) => {
    setBusyKey(`apply:${providerKey}`);
    setErrors(current => ({ ...current, [providerKey]: '' }));
    try {
      const ids = accountOrder[providerKey];
      if (!ids?.length || (members && (members.length !== ids.length || members.some((id, i) => id !== ids[i])))) return;
      const updated = await applyProviderAccountSorting(new AbortController().signal, providerKey, revision, ids);
      setAccountOrder(current => ({ ...current, [providerKey]: updated }));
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
    <section className="pa-auto-sort-panel" aria-label={t('提供商显示排序规则')}>
      <div className="pa-auto-sort-head" style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
        <h4 style={{ margin: 0 }}>{t('提供商显示排序规则')}</h4>
        {!provider && knownProviders.length > 0 && (
          <Select aria-label={t('选择排序提供商')} value={targetProvider} onChange={event => setTargetProvider(event.target.value)}>
            {knownProviders.map(item => <option key={item} value={item}>{item}</option>)}
          </Select>
        )}
        {!targetProvider && (
          <input aria-label={t('提供商名称')} placeholder={t('提供商 ID')} value={targetProvider}
            onChange={event => setTargetProvider(event.target.value)} />
        )}
        <Button size="sm" variant="ghost" onClick={load} disabled={loading || !!busyKey}>{t('重新读取')}</Button>
      </div>
      <p className="pa-muted">{t('保存不会改变账号顺序。应用仅调整当前提供商的显示顺序，不修改派发优先级。')}</p>

      {loading && <p role="status">{t('读取排序规则中…')}</p>}
      {loadError && (
        <div role="alert">
          {t('读取排序规则失败：{{error}}', { error: loadError })}
          <Button size="sm" variant="outline" onClick={load}>{t('重试')}</Button>
        </div>
      )}

      {!loading && !loadError && panelList.map(key => {
        const draft = drafts[key];
        const list = key === targetProvider ? rows : (draft?.rules ?? defaults);
        const ids = accountOrder[key];
        const complete = !!ids?.length && (!members || (members.length === ids.length && members.every((id, i) => id === ids[i])));
        const saved = draft?.savedRules ?? [];
        const canApply = complete && saved.some(rule => rule.enabled && isSupportedKey(rule.key))
          && !saved.some(rule => rule.enabled && (rule.key === 'manual' || rule.key === 'priority') && rule.direction === 'desc')
          && JSON.stringify(saved) === JSON.stringify(list) && !conflicts[key];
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
                      {(['expiry', 'balance', 'createdAt', 'manual', 'priority'] as SortRuleKey[]).filter(option => !members || isSupportedKey(option)).map(option => (
                        <option key={option} value={option}>{ruleName(option, t)}</option>
                      ))}
                    </Select>
                    <Select aria-label={t('规则方向 {{name}}', { name: ruleName(rule.key, t) })} value={rule.direction}
                      onChange={event => updateRule(index, { direction: event.target.value as 'asc' | 'desc' })}>
                      <option value="asc">{directionLabel(rule.key, 'asc', t)}</option>
                      <option value="desc" disabled={rule.key === 'manual' || rule.key === 'priority'}>{directionLabel(rule.key, 'desc', t)}</option>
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
            {!complete && <p className="pa-muted">{t('仅可应用到完整且顺序未变的提供商账号列表。')}</p>}
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <Button size="sm" variant="outline" onClick={() => mutateRows([...list, { key: 'priority', direction: 'asc', enabled: true }])}>
                <Plus size={12} aria-hidden /> {t('添加规则')}
              </Button>
              <Button size="sm" variant="outline" onClick={() => mutateRows(defaults.map(rule => ({ ...rule, enabled: rule.key === 'expiry' })))}>
                <RotateCcw size={12} aria-hidden /> {t('恢复默认')}
              </Button>
              <Button size="sm" variant="primary" disabled={busyKey !== '' || !!conflicts[key]} onClick={() => void handleSave(key)}>
                <Save size={12} aria-hidden /> {busyKey === key ? t('保存中…') : t('保存规则')}
              </Button>
              <Button size="sm" variant="outline" disabled={busyKey !== '' || !canApply} onClick={() => void handleApply(key)}>
                {t('立即按规则排序')}
              </Button>
            </div>
          </div>
        );
      })}
    </section>
  );
}
