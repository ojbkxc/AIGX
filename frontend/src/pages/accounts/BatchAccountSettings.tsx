import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../components/ui/Button';
import Input from '../../components/ui/Input';
import Select from '../../components/ui/Select';
import { batchAccountName } from './batchAccountIdentity';
import { ACCOUNT_CONCURRENCY_MAX } from './configTypes';
import { copyableRules, planSettings, saveSettingsBatch, type BatchDraft, type ConfigVerb, type LimiterMode, type Outcome } from './settings/batch';
import LimiterSection from './shared/LimiterSection';
import ProxyForm from './shared/ProxyForm';
import type { Account } from './types';

export type RunConfigBatch = (action: (signal: AbortSignal) => Promise<string | void>) => Promise<string | void>;

const labels: Record<Outcome, string> = {
  saved: '已保存', unchanged: '无需更改', conflict: '账号或策略已变化，未保存',
  unknown: '提交未确认。请重新读取，不会自动重试。', unsent: '未提交',
};
const modeLabels: Record<LimiterMode, string> = {
  append: '追加规则', replace: '替换全部规则', enable: '启用全部规则', disable: '停用全部规则', clear: '清空全部规则',
};
const initial: BatchDraft = {
  proxy: { mode: 'direct' }, concurrency: '', interval: '', timeout: '', retries: '',
  mode: 'append', rules: [],
};

type Props = {
  verb: ConfigVerb;
  accounts: Account[];
  visible: Account[];
  masked: boolean;
  ordinals: ReadonlyMap<string, number>;
  disabled: boolean;
  onBusy: (busy: boolean) => void;
  run: RunConfigBatch;
};

export default function BatchAccountSettings({ verb, accounts, visible, masked, ordinals, disabled, onBusy, run }: Props) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(initial);
  const [preview, setPreview] = useState('');
  const [error, setError] = useState('');
  const [summary, setSummary] = useState('');
  const [progress, setProgress] = useState<number | null>(null);
  const [results, setResults] = useState<{ account: Account; ordinal?: number; outcome: Outcome }[]>([]);
  const inFlight = useRef(false);
  const stopped = useRef(false);
  const busy = disabled || progress !== null;
  const name = (account: Account, ordinal = ordinals.get(account.id)) => batchAccountName(account, masked, ordinal);
  const scope = JSON.stringify(accounts.map(a => [a.tenant_id, a.id, a.provider, a.channel_id, a.source_lock,
    a.generation, a.revision, a.status, masked, name(a)]));
  useEffect(() => {
    setPreview(''); setError('');
    if (inFlight.current) stopped.current = true;
  }, [scope]);
  useEffect(() => () => { stopped.current = true; }, []);
  const change = (next: Partial<BatchDraft>) => {
    setDraft(d => ({ ...d, ...next }));
    setPreview(''); setResults([]); setError('');
  };
  const plan = preview === scope ? planSettings(accounts, verb, draft) : null;
  const steps = Array.isArray(plan) ? plan : [];
  const count = steps.filter(s => !s.unchanged).length;
  const destructive = verb === 'limiters' && (draft.mode === 'clear' || draft.mode === 'replace');

  const canCopyRules = verb === 'limiters' && (draft.mode === 'append' || draft.mode === 'replace');
  const templates = canCopyRules || verb === 'usageQuery' ? visible.filter(a =>
    a.status !== 'revoked' && a.tenant_id === accounts[0]?.tenant_id &&
    (canCopyRules ? !!copyableRules(a) : !!a.usageQuery)) : [];
  function copyFrom(account: Account) {
    if (canCopyRules) {
      const rules = copyableRules(account);
      if (rules) change({ rules: rules.map(rule => ({ ...rule })) });
    } else if (account.usageQuery) {
      const { interval_seconds, timeout_seconds, retry_count } = account.usageQuery;
      change({ interval: String(interval_seconds ?? ''), timeout: String(timeout_seconds ?? ''), retries: String(retry_count ?? '') });
    }
  }

  async function save() {
    if (busy || !count || inFlight.current) return;
    inFlight.current = true; stopped.current = false;
    setPreview(''); setProgress(0); onBusy(true);
    try {
      const failure = await run(async signal => {
        const outcomes = await saveSettingsBatch(signal, steps, () => stopped.current, setProgress);
        if (signal.aborted) return;
        setResults(steps.map(({ account }, i) => ({ account, ordinal: ordinals.get(account.id), outcome: outcomes[i] })));
        setDraft(initial);
        const saved = outcomes.filter(o => o === 'saved').length;
        const unchanged = outcomes.filter(o => o === 'unchanged').length;
        const unsent = outcomes.filter(o => o === 'unsent').length;
        const message = t('已保存 {{saved}}，无需更改 {{unchanged}}，冲突或未确认 {{failed}}，未提交 {{unsent}}。', {
          saved, unchanged, failed: outcomes.length - saved - unchanged - unsent, unsent,
        });
        setSummary(message);
        return message;
      });
      if (failure) setError(failure);
    } catch {
      setError(t('无法确认操作结果，请先核对列表再试。'));
    } finally {
      inFlight.current = false; onBusy(false); setProgress(null);
    }
  }

  return <section className="pa-batch-settings">
    {templates.length > 0 && <Select label={t('复制自账号')} disabled={busy} value=""
      onChange={e => { const source = templates[Number(e.target.value)]; if (e.target.value && source) copyFrom(source); }}>
      <option value="">{t('仅填入草稿，确认后才会保存')}</option>
      {templates.map((a, i) => <option key={a.id} value={i}>{name(a)}</option>)}
    </Select>}
    {verb === 'concurrency' && <Input label={t('并发上限（0 = 不限，0~999）')} aria-label={t('并发上限数值')}
      type="number" min={0} max={ACCOUNT_CONCURRENCY_MAX} step={1} value={draft.concurrency} disabled={busy}
      onChange={e => change({ concurrency: e.target.value })} />}
    {verb === 'proxy' && <ProxyForm batch value={draft.proxy} showTest disabled={busy}
      onChange={proxy => change({ proxy })} />}
    {verb === 'usageQuery' && <div className="pa-batch-settings-fields">
      <Input type="number" label={t('查询间隔（秒，0 为关闭自动查询）')} aria-label={t('查询间隔秒数')}
        min={0} max={86400} step={1} value={draft.interval} disabled={busy} onChange={e => change({ interval: e.target.value })} />
      <Input type="number" label={t('超时（秒）')} aria-label={t('超时秒数')}
        min={15} max={180} step={1} value={draft.timeout} disabled={busy} onChange={e => change({ timeout: e.target.value })} />
      <Input type="number" label={t('失败重试次数')} aria-label={t('重试次数')}
        min={0} max={10} step={1} value={draft.retries} disabled={busy} onChange={e => change({ retries: e.target.value })} />
    </div>}
    {verb === 'limiters' && <>
      <Select label={t('规则应用方式')} aria-label={t('限流规则模式')} value={draft.mode} disabled={busy}
        onChange={e => change({ mode: e.target.value as LimiterMode })}>
        {Object.entries(modeLabels).map(([mode, label]) => <option key={mode} value={mode}>{t(label)}</option>)}
      </Select>
      {canCopyRules && <LimiterSection batch rules={draft.rules}
        onChange={rules => change({ rules })} disabled={busy} />}
    </>}
    <p className="pa-muted">{t('逐个保存，不会回滚已保存的账号。遇到冲突或结果未确认时，停止提交后续账号。')}</p>
    {progress !== null ? <>
      <p role="status">{t('进度：已完成 {{done}} / {{total}}', { done: progress, total: accounts.length })}</p>
      <Button variant="outline" size="sm" onClick={() => { stopped.current = true; }}>{t('停止后续操作（已发出的请求仍会完成）')}</Button>
    </> : <>
      <Button size="sm" disabled={!accounts.length || busy} variant="outline" onClick={() => {
        setPreview(scope); setResults([]); setError('');
      }}>{t('预览变更')}</Button>
      {typeof plan === 'string' && <p role="alert" className="pa-batchdlg-danger">{t(plan)}</p>}
      {steps.length > 0 && <div role="group" aria-label={t('二次确认')} className="pa-batch-settings">
        <ul className="pa-batchdlg-list">
          {steps.map(({ account, unchanged }) => <li key={account.id}>
            <strong>{name(account)}</strong>
            {unchanged ? t('无需更改') : verb === 'limiters' ? t(modeLabels[draft.mode]) : t('待确认')}
          </li>)}
        </ul>
        {count > 0 && destructive && <p className="pa-batchdlg-danger" role="alert">
          {t('原有规则将全部移除，包括多条件规则。')}
        </p>}
        {count > 0 && <Button size="sm" variant={destructive ? 'danger' : 'primary'} disabled={busy}
          onClick={() => void save()}>{t('确认修改 {{count}} 个账号', { count })}</Button>}
      </div>}
    </>}
    {error && <p role="alert">{error}</p>}
    {!!results.length && <p role="status">{summary}</p>}
    {!!results.length && <ul className="pa-batchdlg-list" aria-label={t('批量操作结果')} aria-live="polite">
      {results.map(({ account, ordinal, outcome }) => <li key={account.id}>
        <strong>{name(account, ordinal)}</strong>
        <span className={outcome === 'unknown' || outcome === 'conflict' ? 'pa-batchdlg-danger' : ''}>{t(labels[outcome])}</span>
      </li>)}
    </ul>}
  </section>;
}
