import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { Button, Input, Select } from '../ui';
import './ChannelModelScope.css';

type DraftConnection = {
  channelType: string;
  baseUrl: string;
  apiKey: string;
  // The draft discovery endpoint cannot accept connection-specific headers, URL suffixes,
  // or arbitrary auth configurations. Only preview connections we can represent faithfully.
  hasOverrides: boolean;
  noKey: boolean;
};
type ModelRequest = { channel_type: string; base_url: string; api_key: string; cleanup: false };

const MAX_MODELS = 8192;
const keyOf = (id: string) => id.replace(/[A-Z]/g, c => c.toLowerCase());
const isModelId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 &&
  id.length <= 512 && !id.includes(',') && !Array.from(id).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) && id.trim() === id;

function unique(ids: string[]): string[] {
  const map = new Map<string, string>();
  for (const id of ids) {
    if (!map.has(keyOf(id))) map.set(keyOf(id), id);
  }
  return [...map.values()];
}

/** No saved channel ID; cleanup is always false, so no channel/mapping writes. */
export function draftModelRequest(connection: DraftConnection): ModelRequest | null {
  if (!['openai_compatible', 'anthropic', 'gemini'].includes(connection.channelType) ||
      connection.noKey || connection.hasOverrides || !connection.apiKey.trim()) return null;
  let parsed: URL;
  try { parsed = new URL(connection.baseUrl.trim()); } catch { return null; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash || parsed.search) return null;
  return { channel_type: connection.channelType, base_url: connection.baseUrl.trim(),
    api_key: connection.apiKey, cleanup: false };
}

export default function CustomAccountModelsPane({ connection, selected, onChange, disabled }: {
  connection: DraftConnection; selected: string[]; onChange(next: string[]): void; disabled: boolean;
}) {
  const { t } = useTranslation();
  const {channelType, baseUrl, apiKey, hasOverrides, noKey} = connection;
  const request = useMemo(() => draftModelRequest({channelType, baseUrl, apiKey, hasOverrides, noKey}),
    [channelType, baseUrl, apiKey, hasOverrides, noKey]);
  // In-memory epoch guards late responses after changing the connection or closing the form.
  const epoch = useRef(0);
  const latest = useRef(request);
  if (latest.current !== request) { latest.current = request; epoch.current++; }
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const [fetching, setFetching] = useState(false);
  const [discovered, setDiscovered] = useState<{ epoch: number; ids: string[] } | null>(null);
  const [manual, setManual] = useState('');
  const [manualIds, setManualIds] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'all' | 'selected' | 'unselected'>('all');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => { setNotice(''); setError(''); }, [request]);
  const selectedKeys = new Set(selected.map(keyOf));
  const choices = unique([...selected, ...manualIds, ...(discovered?.epoch === epoch.current ? discovered.ids : [])]);
  const shown = choices.filter(id => keyOf(id).includes(keyOf(search.trim())) &&
    (filter === 'all' || (filter === 'selected') === selectedKeys.has(keyOf(id))));

  const change = (next: string[]): boolean => {
    const models = unique(next);
    if (models.length > MAX_MODELS || models.some(id => !isModelId(id))) {
      setError(t('模型 ID 无效或超出名单上限。')); return false;
    }
    setError(''); onChange(models); return true;
  };
  const add = () => {
    const ids = manual.split(/[\n,]+/).map(id => id.trim()).filter(Boolean);
    if (unique([...manualIds, ...ids]).length > MAX_MODELS) { setError(t('模型 ID 无效或超出名单上限。')); return; }
    if (ids.length && change([...selected, ...ids])) {
      setManualIds(prev => unique([...prev, ...ids]));
      setManual('');
    }
  };
  const fetchModels = async () => {
    if (!request || disabled || inFlight.current) return;
    const version = epoch.current;
    inFlight.current = true;
    setFetching(true); setError(''); setNotice('');
    try {
      const result = await api.fetchChannelModels(request);
      if (!mounted.current || version !== epoch.current) return;
      const ids = result.data?.models;
      if (!result.success || !Array.isArray(ids) || ids.length > MAX_MODELS || ids.some(id => !isModelId(id))) {
        throw new Error('Invalid discovery receipt');
      }
      setDiscovered({epoch: version, ids: unique(ids)});
      setNotice(t('已获取 {{count}} 个模型，请勾选需要的模型。', {count: unique(ids).length}));
    } catch {
      if (mounted.current && version === epoch.current) setError(t('加载失败'));
    } finally {
      inFlight.current = false; if (mounted.current) setFetching(false);
    }
  };
  return <section className="ch-scope ch-scope-picker" aria-label={t('模型清单')}>
    <strong>{t('模型清单')}</strong>
    <p className="ch-scope-note">{t('这里只编辑新建供应商的模型草稿。「保存」后才写入渠道；启用渠道可能对外提供所选模型。不选择模型表示自动发现，并非禁用所有模型。')}</p>
    <div className="ch-scope-meta">
      <Button variant="outline" size="sm" loading={fetching} disabled={disabled || !request}
        onClick={() => void fetchModels()}>{t('获取模型')}</Button>
      <span>{t('已选')} <strong>{selected.length}</strong></span>
    </div>
    {!request && <small>{t('仅支持 HTTPS、单个新密钥及无额外连接特判的 OpenAI、Anthropic、Gemini 草稿获取。其他连接可手动添加模型。')}</small>}
    {notice && <p role="status">{notice}</p>}
    <label>{t('上游模型 ID')}
      <textarea className="form-input" rows={2} value={manual} disabled={disabled}
        onChange={e => setManual(e.target.value)} aria-label={t('上游模型 ID')} />
    </label>
    <Button variant="outline" size="sm" disabled={disabled || !manual.trim()} onClick={add}>{t('添加')}</Button>
    <Input label={t('搜索模型')} value={search} onChange={e => setSearch(e.target.value)} disabled={disabled} />
    <Select value={filter} onChange={e => setFilter(e.target.value as typeof filter)} aria-label={t('模型筛选')} disabled={disabled}>
      <option value="all">{t('全部')}</option><option value="selected">{t('已选')}</option>
      <option value="unselected">{t('未选模型')}</option>
    </Select>
    <div className="ch-scope-actions">
      <Button variant="outline" size="sm" disabled={disabled || !shown.length}
        onClick={() => change([...selected, ...shown])}>{t('选中筛选结果')}</Button>
      <Button variant="outline" size="sm" disabled={disabled || !shown.some(id => selectedKeys.has(keyOf(id)))}
        onClick={() => { const keys = new Set(shown.map(keyOf)); change(selected.filter(id => !keys.has(keyOf(id)))); }}>{t('取消选中筛选结果')}</Button>
    </div>
    {!shown.length && <p>{t('没有匹配的模型')}</p>}
    {!!shown.length && <ul className="ch-scope-models">{shown.map(id => <li key={id}><label>
      <input type="checkbox" checked={selectedKeys.has(keyOf(id))} disabled={disabled}
        onChange={e => change(e.target.checked ? [...selected, id] : selected.filter(item => keyOf(item) !== keyOf(id)))}/>
      <code>{id}</code>
    </label></li>)}</ul>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
