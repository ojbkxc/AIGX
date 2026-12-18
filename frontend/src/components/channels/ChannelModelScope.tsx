import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import type { ChannelItem } from '../../types';
import { adminHttpStatus } from '../../lib/admin-api-message';
import { Button, Drawer, Input } from '../ui';
import './ChannelModelScope.css';

type Mode = 'automatic' | 'manual';
type Scope = Pick<ChannelItem, 'name' | 'models' | 'discovered_models' | 'saved_manual_models' | 'can_edit_model_scope' | 'status'> & { id: string | number };
const keyOf = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
const unique = (ids: string[]): string[] => [...new Map(ids.map((id) => [keyOf(id), id])).values()];
const same = (a: string[], b: string[]): boolean => a.length === b.length && a.every((id, i) => id === b[i]);
const modelsOf = (row: Scope) => row.models ?? [];
const discoveriesOf = (row: Scope) => row.discovered_models ?? [];
const backupOf = (row: Scope) => row.saved_manual_models ?? [];

export function modelScopeDelta(from: string[], to: string[]) {
  const current = new Set(from.map(keyOf));
  const incoming = new Set(to.map(keyOf));
  return {
    added: unique(to).filter((id) => !current.has(keyOf(id))),
    removed: unique(from).filter((id) => !incoming.has(keyOf(id))),
  };
}

export default function ChannelModelScope({ channel, onClose, onSaved }: {
  channel: Scope;
  onClose: () => void;
  onSaved: (row: ChannelItem) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const radio = useId();
  const [baseline, setBaseline] = useState(channel);
  const [mode, setMode] = useState<Mode>(modelsOf(channel).length ? 'manual' : 'automatic');
  const [manual, setManual] = useState(() => unique(modelsOf(channel).length ? modelsOf(channel) : backupOf(channel)));
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const current = modelsOf(baseline);
  const discovered = discoveriesOf(baseline);
  const backup = backupOf(baseline);
  const currentMode = current.length ? 'manual' : 'automatic';
  const chosen = new Set(manual.map(keyOf));
  const q = keyOf(search.trim());
  const choices = unique([...discovered, ...backup, ...current, ...manual]).filter((id) => keyOf(id).includes(q));
  const pending = mode === 'manual' ? manual : [];
  const changed = currentMode !== mode || (mode === 'manual' && !same(current, pending));
  const allowed = mode === 'manual' ? manual.length > 0 && manual.length <= 8192 : discovered.length > 0;
  const delta = modelScopeDelta(currentMode === 'manual' ? current : discovered, mode === 'manual' ? manual : discovered);

  const exact = async (): Promise<ChannelItem> => {
    const response = await api.listChannels({ exact_id: channel.id });
    const row = response.success && response.data?.find((value) => String(value.id) === String(channel.id));
    if (!row || !row.can_edit_model_scope) throw new Error(t('无法重新读取该渠道的模型范围'));
    return row;
  };
  const run = async (work: () => Promise<void>): Promise<void> => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await work();
    } catch (err) {
      if (adminHttpStatus(err) === 409) {
        setStale(true);
        setError(t('渠道配置已变化，请重新载入并核对，未覆盖他人更改。'));
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  const reload = () => void run(async () => {
    const fresh = await exact();
    const configured = modelsOf(fresh);
    setBaseline(fresh);
    setMode(configured.length ? 'manual' : 'automatic');
    setManual(unique(configured.length ? configured : backupOf(fresh)));
    setStale(false);
    setNotice(t('已载入最新配置，原草稿未保存。'));
  });
  const refresh = () => void run(async () => {
    const result = await api.fetchChannelModels({ channel_id: String(channel.id), cleanup: false });
    const fresh = await exact();
    if (!result.success || !Array.isArray(result.data?.models) || !same(result.data.models, discoveriesOf(fresh))) {
      throw new Error(t('未能确认最新上游目录已保存。'));
    }
    if (!same(modelsOf(fresh), current) || !same(backupOf(fresh), backup) || fresh.status !== baseline.status) {
      setStale(true);
      setError(t('渠道配置已变化，请重新载入并核对，未覆盖他人更改。'));
      return;
    }
    setBaseline(fresh);
    setNotice(t('发现记录已刷新，未修改模型范围。'));
  });
  const save = () => void run(async () => {
    if (!changed || !allowed || stale) return;
    const res = await api.patchChannel(channel.id, { set_model_scope: {
      mode, models: pending, expected_models: current, expected_discovered: discovered,
      expected_backup: backup, expected_status: baseline.status ?? '',
    } });
    const updated = res.data;
    if (!res.success || !updated || String(updated.id) !== String(channel.id)
      || !updated.can_edit_model_scope || updated.status !== baseline.status
      || !same(modelsOf(updated), pending)
      || (mode === 'automatic' && current.length > 0 && !same(backupOf(updated), current))) {
      setStale(true);
      throw new Error(t('未能确认模型范围已保存，请重新载入核对。'));
    }
    onSaved(updated);
  });

  return (
    <Drawer open onClose={() => { if (!lock.current) onClose(); }} disabledClose={busy} size="lg"
      title={t('模型范围')} subtitle={channel.name} closeOnOverlayClick={false}
      footer={<>
        <Button variant="outline" disabled={busy} onClick={onClose}>{t('取消')}</Button>
        <Button disabled={busy || stale || !changed || !allowed} onClick={save}>{t('保存模型范围')}</Button>
      </>}>
      <div className="ch-scope">
        <fieldset className="ch-scope-modes" disabled={busy || stale}>
          <legend className="ch-scope-sr">{t('模型范围模式')}</legend>
          <label><input type="radio" name={radio} checked={mode === 'automatic'} onChange={() => setMode('automatic')} />
            <span><strong>{t('自动发现')}</strong><small>{t('不设渠道白名单，以发现目录展示候选。')}</small></span></label>
          <label><input type="radio" name={radio} checked={mode === 'manual'} onChange={() => setMode('manual')} />
            <span><strong>{t('手动名单')}</strong><small>{t('只允许选中的模型使用此渠道。')}</small></span></label>
        </fieldset>
        <div className="ch-scope-meta">
          <span>{t('已发现')} <strong>{discovered.length}</strong> · {t('名单备份')} <strong>{backup.length}</strong></span>
          <Button variant="outline" size="sm" onClick={refresh} disabled={busy || stale}>{t('刷新上游目录')}</Button>
        </div>
        {mode === 'manual' && <section className="ch-scope-picker" aria-label={t('选择手动名单模型')}>
          <Input label={t('搜索模型')} value={search} onChange={(e) => setSearch(e.target.value)} disabled={busy || stale} />
          <div className="ch-scope-meta">
            <span>{t('已选')} <strong>{manual.length}</strong></span>
            <div className="ch-scope-actions">
              <Button variant="outline" size="sm" disabled={busy || stale || !choices.length}
                onClick={() => setManual(unique([...manual, ...choices]))}>{t('选中筛选结果')}</Button>
              <Button variant="outline" size="sm" disabled={busy || stale || !choices.some((id) => chosen.has(keyOf(id)))}
                onClick={() => { const ids = new Set(choices.map(keyOf)); setManual(manual.filter((id) => !ids.has(keyOf(id)))); }}>{t('取消选中筛选结果')}</Button>
            </div>
          </div>
          {!choices.length && <p>{t('没有匹配的模型')}</p>}
          <ul className="ch-scope-models">{choices.map((id) => <li key={id}><label>
            <input type="checkbox" checked={chosen.has(keyOf(id))} disabled={busy || stale}
              onChange={(e) => setManual(e.target.checked ? unique([...manual, id]) : manual.filter((item) => keyOf(item) !== keyOf(id)))} />
            <code>{id}</code></label></li>)}</ul>
        </section>}
        {!allowed && !stale && <p className="ch-scope-note">{mode === 'automatic'
          ? t('切换前请先刷新并取得非空上游目录。') : t('手动名单至少选一个模型。')}</p>}
        {changed && <section className="ch-scope-impact" aria-label={t('影响预览')}>
          <strong>{t('影响预览')}</strong>
          <div className="ch-scope-meta"><span>{t('新增候选')} <strong>{delta.added.length}</strong></span>
            <span>{t('不再匹配')} <strong>{delta.removed.length}</strong></span></div>
          <small>{t('只比较此渠道的模型清单，不改变定价、分组、密钥权限或渠道启停。')}</small>
          {mode === 'automatic' && <small>{t('切换后保留原手动名单，恢复时先核对再保存。')}</small>}
          {delta.added.length + delta.removed.length > 0 && <details>
            <summary>{t('查看影响明细')}</summary>
            {delta.added.length > 0 && <p>{t('新增候选')}：{delta.added.join('、')}</p>}
            {delta.removed.length > 0 && <p>{t('不再匹配')}：{delta.removed.join('、')}</p>}
          </details>}
        </section>}
        {notice && <p role="status">{notice}</p>}
        {error && <p role="alert" className="error-message">{error}</p>}
        {stale && <Button variant="outline" disabled={busy} onClick={reload}>{t('重新载入配置')}</Button>}
      </div>
    </Drawer>
  );
}
