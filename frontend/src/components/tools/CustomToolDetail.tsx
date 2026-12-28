import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { useToast } from '../Toast';
import { Badge, Button, Card, Input, Switch } from '../ui';
import { protocolTone } from './tools-meta';
import type { CustomMcpDetail, CustomSkillDetail, ToolKvMaskedItem, ToolServiceItem } from '../../types';

interface CustomToolDetailProps {
  service: ToolServiceItem;
  onBack: () => void;
  onChanged: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onInstall: () => void;
  onUninstall: () => void;
}

export default function CustomToolDetail({
  service,
  onBack,
  onChanged,
  onEdit,
  onDelete,
  onInstall,
  onUninstall,
}: CustomToolDetailProps): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const isMcp = service.protocol === 'mcp';

  const [mcpDetail, setMcpDetail] = useState<CustomMcpDetail | null>(null);
  const [skillDetail, setSkillDetail] = useState<CustomSkillDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [enabled, setEnabled] = useState(service.enabled);
  const [timeoutDraft, setTimeoutDraft] = useState(String(service.timeout_seconds));
  const [savingTimeout, setSavingTimeout] = useState(false);

  const load = (): void => {
    setLoading(true);
    setError('');
    const call = isMcp ? api.getCustomMcp(service.id) : api.getCustomSkill(service.id);
    call.then((res) => {
      if (isMcp) setMcpDetail((res as { mcp?: CustomMcpDetail }).mcp ?? null);
      else setSkillDetail((res as { skill?: CustomSkillDetail }).skill ?? null);
    }).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : String(err));
    }).finally(() => {
      setLoading(false);
    });
  };

  useEffect(load, [service.id, isMcp]);

  useEffect(() => {
    setEnabled(service.enabled);
    setTimeoutDraft(String(service.timeout_seconds));
  }, [service.enabled, service.timeout_seconds]);

  const toggle = async (next: boolean): Promise<void> => {
    try {
      await api.patchToolService(service.id, { protocol: service.protocol, enabled: next });
      setEnabled(next);
      addToast(t('服务状态已更新'));
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const saveTimeout = async (): Promise<void> => {
    const parsed = Number.parseInt(timeoutDraft, 10);
    if (Number.isNaN(parsed) || (parsed !== 0 && (parsed < 5 || parsed > 600))) {
      addToast(t('超时需为 0（跟随客户端默认）或 5～600 秒'), 'error');
      return;
    }
    setSavingTimeout(true);
    try {
      await api.patchToolService(service.id, { protocol: service.protocol, timeout_seconds: parsed });
      addToast(t('工具执行超时已保存'));
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingTimeout(false);
    }
  };

  const copyText = async (text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      addToast(t('已复制'));
    } catch {
      addToast(t('复制失败，请手动选择后复制'), 'error');
    }
  };

  const title = service.name || mcpDetail?.name || skillDetail?.name || service.id;

  return (
    <div className="mcp-detail">
      <Button variant="outline" size="sm" className="mcp-back" onClick={onBack}>← {t('返回列表')}</Button>
      <Card
        title={
          <span className="mcp-detail-title">
            {title}
            <Badge tone={protocolTone(service.protocol)}>{isMcp ? 'MCP' : 'Skill'}</Badge>
            <Badge tone="info">{t('自定义')}</Badge>
            {mcpDetail && <Badge tone="neutral">{mcpDetail.transport}</Badge>}
            {skillDetail && <Badge tone="neutral">{t('{{count}} 个文件', { count: skillDetail.files.length })}</Badge>}
          </span>
        }
        actions={
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button variant="outline" size="sm" onClick={onEdit}>{isMcp ? t('编辑配置') : t('编辑 Skill')}</Button>
            <Button variant="outline" size="sm" onClick={onInstall}>{t('安装到客户端')}</Button>
            <Button variant="outline" size="sm" onClick={onUninstall}>{t('卸载')}</Button>
            <Button variant="danger" size="sm" onClick={onDelete}>{t('删除')}</Button>
          </div>
        }
      >
        {error && <div className="error-message" style={{ whiteSpace: 'pre-wrap' }}>{error}</div>}
        {loading ? <p>{t('正在加载…')}</p> : (
          <div className="form-group" style={{ gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <span>{t('启用状态')}</span>
              <Switch checked={enabled} onChange={(next) => void toggle(next)} ariaLabel={t('启用 / 停用此服务')} />
              <Badge tone={enabled ? 'success' : 'neutral'}>{enabled ? t('已启用') : t('已停用')}</Badge>
            </div>

            {mcpDetail && (
              <>
                <p className="form-hint">{mcpDetail.description || t('自定义 MCP 直接写入客户端配置，不经网关转发。')}</p>
                <div>
                  <div><strong>{t('服务标识')}：</strong><code>{mcpDetail.server_name}</code></div>
                  {mcpDetail.transport === 'stdio' ? (
                    <div><strong>{t('启动命令')}：</strong><code>{mcpDetail.command} {mcpDetail.args.join(' ')}</code></div>
                  ) : (
                    <div><strong>URL：</strong><code>{mcpDetail.url}</code></div>
                  )}
                </div>
                {mcpDetail.headers.length > 0 && (
                  <div>
                    <strong>{t('请求头（脱敏）')}</strong>
                    {mcpDetail.headers.map((h: ToolKvMaskedItem) => <div key={h.key}><code>{h.key}</code>: <code>{h.masked_value}</code></div>)}
                  </div>
                )}
                {mcpDetail.env.length > 0 && (
                  <div>
                    <strong>{t('环境变量（脱敏）')}</strong>
                    {mcpDetail.env.map((e: ToolKvMaskedItem) => <div key={e.key}><code>{e.key}</code>: <code>{e.masked_value}</code></div>)}
                  </div>
                )}
                <div className="form-group">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <label>{t('客户端配置示例（密钥已替换为掩码占位）')}</label>
                    <Button variant="outline" size="sm" onClick={() => void copyText(JSON.stringify(mcpDetail.snippet_config, null, 2))}>{t('复制')}</Button>
                  </div>
                  <pre className="mcp-snippet">{JSON.stringify(mcpDetail.snippet_config, null, 2)}</pre>
                </div>
                <div className="form-group">
                  <label>{t('工具调用超时（秒，0 为跟随客户端默认，或 5～600）')}</label>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <Input type="number" value={timeoutDraft} onChange={(e) => setTimeoutDraft(e.target.value)} />
                    <Button variant="outline" size="sm" disabled={savingTimeout} onClick={() => void saveTimeout()}>{t('保存')}</Button>
                  </div>
                </div>
              </>
            )}

            {skillDetail && (
              <>
                <div><strong>{t('目录标识')}：</strong><code>{skillDetail.slug}</code></div>
                <div><strong>{t('版本')}：</strong>{skillDetail.version || '—'} · {t('格式')}：{skillDetail.source_kind} · {skillDetail.total_bytes} B</div>
                {skillDetail.description && <p className="form-hint">{skillDetail.description}</p>}
                {skillDetail.package_missing && <div className="error-message">{t('本地包文件缺失，请点击「编辑 Skill」重新上传包。')}</div>}
                <div className="form-group">
                  <label>{t('包含文件（{{count}}）', { count: skillDetail.files.length })}</label>
                  {skillDetail.files.map((f: string) => <div key={f}><code>{f}</code></div>)}
                </div>
                <div className="form-group">
                  <label>{t('SKILL.md 预览')}</label>
                  <pre className="mcp-snippet" style={{ whiteSpace: 'pre-wrap' }}>{skillDetail.skill_md}</pre>
                </div>
              </>
            )}
          </div>
        )}
      </Card>
    </div>
  );
}
