import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { getToken } from '../api/auth-session';
import { useToast } from './Toast';
import ModelPicker from './ModelPicker';
import type { AgentSettingsItem } from '../types';
import {
  AGENT_NUMBER_FIELDS, agentNumberValid, agentSettingsPatch, readAgentSettings,
  type AgentNumberField, type AgentReasoning, type AgentSettingsDraft,
} from '../lib/agent-settings-draft';

const RISK_LABEL: Record<string, string> = { readonly: '只读', low: '低危写', high: '高危写（需审批）' };
const NUMBER_LABEL: Record<AgentNumberField, string> = {
  maxTurns: '单次最大轮数', approvalTimeout: '审批超时（秒）', maxHistory: '历史保留条数',
};
type ChannelChoice = { id: string; name: string; enabled: boolean };

type Props = {
  onClose: () => void;
  onStateChange: (dirty: boolean, saving: boolean) => void;
  onSaved: () => void;
};

export default function AgentSettingsPanel({ onClose, onStateChange, onSaved }: Props): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const id = useId();
  const [attempt, setAttempt] = useState(0);
  const [source, setSource] = useState<AgentSettingsDraft | null>(null);
  const [draft, setDraft] = useState<AgentSettingsDraft | null>(null);
  const [tools, setTools] = useState<AgentSettingsItem['tools']>([]);
  const [channels, setChannels] = useState<ChannelChoice[] | null>(null);
  const [effective, setEffective] = useState<string | null | undefined>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const saveLock = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const readRuntime = useCallback(async (valid: () => boolean) => {
    try {
      const response = await api.getAgentConfig();
      if (valid()) setEffective(response.success && response.data ? response.data.effectiveModel : undefined);
    } catch {
      if (valid()) setEffective(undefined);
    }
  }, []);

  useEffect(() => {
    let ignore = false;
    const owner = getToken();
    const valid = () => !ignore && owner === getToken();
    setLoadFailed(false);
    setChannels(null);
    setEffective(undefined);
    void api.getAgentSettings().then((response) => {
      if (!valid()) return;
      const data = response.success ? response.data : undefined;
      const loaded = readAgentSettings(data);
      if (!loaded) { setLoadFailed(true); return; }
      setSource(loaded);
      setDraft(loaded);
      setTools(Array.isArray(data?.tools) ? data.tools : []);
    }).catch(() => { if (valid()) setLoadFailed(true); });
    void api.listChannels().then((response) => {
      if (!valid()) return;
      if (response.success && Array.isArray(response.data)) {
        setChannels(response.data.map((c) => ({ id: String(c.id), name: c.name, enabled: (c.status ?? 'enabled') === 'enabled' })));
      }
    }).catch(() => { /* Readable settings remain usable if the channel list fails. */ });
    void readRuntime(valid);
    return () => { ignore = true; };
  }, [attempt, readRuntime]);

  const patch = source && draft ? agentSettingsPatch(source, draft) : {};
  const dirty = Object.keys(patch).length > 0;
  const invalid = draft
    ? (Object.keys(AGENT_NUMBER_FIELDS) as AgentNumberField[]).some((field) => !agentNumberValid(draft[field], field))
    : false;
  useLayoutEffect(() => { onStateChange(dirty, saving); }, [dirty, saving, onStateChange]);

  const change = <K extends keyof AgentSettingsDraft,>(key: K, value: AgentSettingsDraft[K]): void => {
    setDraft((prev) => prev && { ...prev, [key]: value });
    setSaveFailed(false);
  };

  const save = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!draft || !dirty || invalid || saveLock.current) return;
    const owner = getToken();
    const valid = () => mounted.current && owner === getToken();
    saveLock.current = true;
    setSaving(true);
    setSaveFailed(false);
    try {
      const response = await api.saveAgentSettings(patch);
      if (!valid()) return;
      const data = response.success ? response.data : undefined;
      const accepted = readAgentSettings(data);
      if (!accepted) { setSaveFailed(true); return; }
      setSource(accepted);
      setDraft(accepted);
      setTools(Array.isArray(data?.tools) ? data.tools : []);
      setEffective(undefined);
      onSaved();
      addToast(t('AI 助手设置已保存'));
      void readRuntime(valid);
    } catch {
      if (valid()) setSaveFailed(true);
    } finally {
      saveLock.current = false;
      if (valid()) setSaving(false);
    }
  };

  const savedChannel = draft?.channel ? channels?.find((c) => c.id === draft.channel) : undefined;
  const activeChannels = channels?.filter((c) => c.enabled) ?? [];
  const missingChannel = Boolean(draft?.channel && channels && !savedChannel?.enabled);
  const ticketRunning = Boolean(source?.enabled && source.autoReply);

  return (
    <div className="agent-settings">
      <header className="agent-settings-head">
        <div><h2>{t('AI 助手')}</h2><p>{t('管理 AI 运维的模型、工单和工具权限。')}</p></div>
        <button type="button" className="btn btn-outline btn-sm" onClick={onClose}>{t('关闭')}</button>
      </header>
      {loadFailed ? (
        <div role="alert" className="agent-settings-error">
          <p>{t('AI 助手设置加载失败。重试前不会写入任何配置。')}</p>
          <button type="button" className="btn btn-outline" onClick={() => setAttempt((n) => n + 1)}>{t('重试')}</button>
        </div>
      ) : !draft || !source ? (
        <p role="status" className="loading">{t('加载中')}</p>
      ) : (
        <form onSubmit={(event) => void save(event)} noValidate>
          <fieldset className="agent-settings-fields" disabled={saving}>
            <section className="agent-settings-group" aria-labelledby={id + '-main'}>
              <h3 id={id + '-main'}>{t('运维与工单')}</h3>
              <label className="agent-settings-switch"><input type="checkbox" role="switch" aria-labelledby={id + '-enabled-label'} aria-describedby={id + '-enabled-hint'} checked={draft.enabled} onChange={(e) => change('enabled', e.target.checked)} />
                <span><strong id={id + '-enabled-label'}>{t('启用 AI 运维助理')}</strong><small id={id + '-enabled-hint'}>{t('关闭后，运维与工单自动处理均停用。')}</small></span></label>
              <label className="agent-settings-switch"><input type="checkbox" role="switch" aria-labelledby={id + '-ticket-label'} aria-describedby={id + '-ticket-hint'} checked={draft.autoReply} onChange={(e) => change('autoReply', e.target.checked)} />
                <span><strong id={id + '-ticket-label'}>{t('工单自动处理')}</strong><small id={id + '-ticket-hint'}>{t('只回答常见问题；账务和人工请求转给客服。')}</small></span></label>
              <p className="form-hint">{ticketRunning ? t('已启用工单自动处理') : t('工单自动处理未启用')}</p>
            </section>

            <section className="agent-settings-group" aria-labelledby={id + '-model'}>
              <h3 id={id + '-model'}>{t('模型配置')}</h3>
              <div className="agent-settings-picker">
                <ModelPicker value={draft.model} onChange={(model) => change('model', model)} />
                {draft.model && <button type="button" className="btn btn-outline btn-sm" onClick={() => change('model', '')}>{t('使用自动模型')}</button>}
              </div>
              <p className="form-hint">{draft.model ? t('固定模型') : t('自动选择模型')}</p>
              <p className="form-hint">
                {typeof effective === 'string' && effective
                  ? t('当前生效模型：{{model}}', { model: effective })
                  : effective === null ? t('当前没有生效模型') : t('当前生效模型未确认')}
              </p>
              <label className="form-group">
                <span>{t('思考强度')}</span>
                <select className="form-input" value={draft.effort} onChange={(e) => change('effort', e.target.value as AgentReasoning)}>
                  <option value="off">{t('跟随模型')}</option><option value="low">{t('低')}</option>
                  <option value="medium">{t('中')}</option><option value="high">{t('高')}</option>
                </select>
              </label>
              <p className="form-hint">{t('思考强度只作用于 AI 运维对话。')}</p>
            </section>

            <details className="agent-settings-group agent-settings-advanced">
              <summary>{t('高级设置')}</summary>
              <label className="form-group">
                <span>{t('锁定供应渠道')}</span>
                <select className="form-input" value={draft.channel} onChange={(e) => change('channel', e.target.value)}>
                  <option value="">{t('自动选路')}</option>
                  {draft.channel && !savedChannel?.enabled && <option value={draft.channel}>{savedChannel?.name ?? draft.channel}</option>}
                  {activeChannels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </label>
              {missingChannel && <p role="status" className="form-hint">{t('已锁定渠道不可用，系统不会自动解除锁定。')}</p>}
              <label className="form-group">
                <span>{t('系统提示词（留空使用内置默认）')}</span>
                <textarea className="form-input" rows={4} value={draft.systemPrompt} onChange={(e) => change('systemPrompt', e.target.value)} />
              </label>
              <div className="agent-settings-numbers">
                {(Object.keys(AGENT_NUMBER_FIELDS) as AgentNumberField[]).map((field) => {
                  const [min, max] = AGENT_NUMBER_FIELDS[field];
                  const valid = agentNumberValid(draft[field], field);
                  return <label className="form-group" key={field}><span>{t(NUMBER_LABEL[field])}</span>
                    <input className="form-input" type="number" inputMode="numeric" min={min} max={max} step={1}
                      aria-invalid={!valid} value={draft[field]} onChange={(e) => change(field, e.target.value)} />
                    {!valid && <small>{t('请输入 {{min}} 至 {{max}} 的整数', { min, max })}</small>}
                  </label>;
                })}
              </div>
              <p className="form-hint">{t('审批超时填 0 时使用默认 300 秒。')}</p>
            </details>

            {tools.length > 0 && <details className="agent-settings-group agent-settings-advanced">
              <summary>{t('工具权限')} <small>{tools.filter((tool) => !draft.disabledTools.includes(tool.name)).length} / {tools.length}</small></summary>
              <p className="form-hint">{t('取消勾选后该工具不再下发给模型；高危工具仍会触发人工审批。')}</p>
              <div className="agent-settings-tools">
                {tools.map((tool) => (
                  <label className="agent-settings-switch" key={tool.name}>
                    <input type="checkbox" checked={!draft.disabledTools.includes(tool.name)} onChange={(e) => change('disabledTools', e.target.checked
                      ? draft.disabledTools.filter((name) => name !== tool.name)
                      : [...draft.disabledTools, tool.name].sort())} />
                    <span><strong>{tool.label || tool.name} <small>{t(RISK_LABEL[tool.risk] ?? tool.risk)}</small></strong>
                      {tool.description && <small>{tool.description}</small>}</span>
                  </label>
                ))}
              </div>
            </details>}
          </fieldset>

          <footer className="agent-settings-actions">
            {saveFailed && <p role="alert">{t('未能确认保存。草稿保留，可重试。')}</p>}
            <div className="agent-settings-action-row">
              <span role="status">{dirty ? t('有未保存的修改') : t('无待保存修改')}</span>
              <button className="btn btn-primary" type="submit" disabled={!dirty || invalid || saving}>
                {saving ? t('保存中...') : t('保存更改')}
              </button>
            </div>
          </footer>
        </form>
      )}
    </div>
  );
}
