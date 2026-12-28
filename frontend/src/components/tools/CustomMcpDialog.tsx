import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { useToast } from '../Toast';
import { Button, FormDialog, Input, Select, Textarea } from '../ui';
import type { CustomMcpPayload, ToolCustomTransport, ToolKvInput } from '../../types/a2a';
import { parseMcpJsonSnippet, validateCustomMcpPayload, type ParsedMcpCandidate } from './mcp-json-parse';

interface KvRow {
  key: string;
  value: string;
  keep: boolean;
  hint?: string;
}

function rowsToPayload(rows: KvRow[]): ToolKvInput[] {
  return rows
    .filter((row) => row.key.trim())
    .map((row) => (row.keep && !row.value
      ? { key: row.key.trim(), keep: true }
      : { key: row.key.trim(), value: row.value }));
}

interface CustomMcpDialogProps {
  editingId?: string | null;
  onClose: () => void;
  onSaved: () => void;
}

export default function CustomMcpDialog({ editingId, onClose, onSaved }: CustomMcpDialogProps): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const isEdit = Boolean(editingId);

  const [tab, setTab] = useState<'form' | 'json'>('form');
  const [loading, setLoading] = useState(isEdit);
  const [serverName, setServerName] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [transport, setTransport] = useState<ToolCustomTransport>('http');
  const [url, setUrl] = useState('');
  const [headers, setHeaders] = useState<KvRow[]>([]);
  const [command, setCommand] = useState('');
  const [argsText, setArgsText] = useState('');
  const [env, setEnv] = useState<KvRow[]>([]);
  const [cwd, setCwd] = useState('');
  const [timeoutSeconds, setTimeoutSeconds] = useState('60');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const [jsonText, setJsonText] = useState('');
  const [candidates, setCandidates] = useState<ParsedMcpCandidate[]>([]);
  const [jsonError, setJsonError] = useState('');

  useEffect(() => {
    if (!editingId) return;
    let alive = true;
    setLoading(true);
    api.getCustomMcp(editingId)
      .then((res) => {
        if (!alive) return;
        const mcp = res.mcp;
        if (!mcp) {
          setError(t('未找到该自定义 MCP'));
          return;
        }
        setServerName(mcp.server_name);
        setName(mcp.name);
        setDescription(mcp.description);
        setTransport(mcp.transport);
        setUrl(mcp.url);
        setHeaders(mcp.headers.map((h: { key: string; masked_value: string }) => ({ key: h.key, value: '', keep: true, hint: h.masked_value })));
        setCommand(mcp.command);
        setArgsText(mcp.args.join('\n'));
        setEnv(mcp.env.map((e: { key: string; masked_value: string }) => ({ key: e.key, value: '', keep: true, hint: e.masked_value })));
        setCwd(mcp.cwd);
        setTimeoutSeconds(String(mcp.timeout_seconds));
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [editingId, t]);

  const buildPayload = (): CustomMcpPayload => {
    const timeoutNum = Number.parseInt(timeoutSeconds, 10);
    return {
      server_name: serverName.trim(),
      name: name.trim(),
      description: description.trim(),
      transport,
      url: transport === 'stdio' ? '' : url.trim(),
      headers: transport === 'stdio' ? [] : rowsToPayload(headers),
      command: transport === 'stdio' ? command.trim() : '',
      args: transport === 'stdio' ? argsText.split('\n').map((s) => s.trim()).filter(Boolean) : [],
      env: transport === 'stdio' ? rowsToPayload(env) : [],
      cwd: transport === 'stdio' ? cwd.trim() : '',
      timeout_seconds: Number.isNaN(timeoutNum) ? 60 : timeoutNum,
    };
  };

  const submit = async (): Promise<void> => {
    setError('');
    const payload = buildPayload();
    const seconds = payload.timeout_seconds ?? 60;
    if (seconds !== 0 && (seconds < 5 || seconds > 600)) {
      setError(t('超时需为 0（跟随客户端默认）或 5～600 秒'));
      return;
    }
    const invalid = validateCustomMcpPayload(payload, t);
    if (invalid) {
      setError(invalid);
      return;
    }
    setSaving(true);
    try {
      if (editingId) {
        await api.updateCustomMcp(editingId, payload);
        addToast(t('自定义 MCP 已更新'));
      } else {
        await api.createCustomMcp(payload);
        addToast(t('自定义 MCP 已添加'));
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const parseJson = (): void => {
    const res = parseMcpJsonSnippet(jsonText, t);
    if (res.error) {
      setCandidates([]);
      setJsonError(res.error);
      return;
    }
    setJsonError('');
    setCandidates(res.items);
  };

  const importSelected = async (): Promise<void> => {
    const chosen = candidates.filter((item) => item.selected);
    if (!chosen.length) {
      setJsonError(t('请至少勾选一条要导入的 MCP 配置'));
      return;
    }
    setSaving(true);
    setJsonError('');
    const failed: string[] = [];
    let okCount = 0;
    for (const item of chosen) {
      try {
        await api.createCustomMcp(item.payload);
        okCount += 1;
      } catch (err) {
        failed.push(`${item.server_name}：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    setSaving(false);
    if (okCount > 0) {
      addToast(t('已导入 {{count}} 个自定义 MCP', { count: okCount }));
      onSaved();
    }
    if (failed.length) {
      setJsonError(failed.join('\n'));
      setCandidates((prev) => prev.filter((item) => item.selected && failed.some((f) => f.startsWith(`${item.server_name}：`))));
    } else {
      onClose();
    }
  };

  const renderKvEditor = (rows: KvRow[], setRows: (next: KvRow[]) => void, isHeader: boolean): JSX.Element => (
    <div className="form-group">
      <label>{isHeader ? t('请求头（Headers）') : t('环境变量（Env）')}</label>
      {rows.map((row, index) => (
        <div key={`${index}-${row.key}`} style={{ display: 'flex', gap: 8, marginBottom: 6, flexWrap: 'wrap' }}>
          <Input
            value={row.key}
            placeholder={isHeader ? 'Authorization' : 'API_KEY'}
            onChange={(e) => setRows(rows.map((r, i) => (i === index ? { ...r, key: e.target.value, keep: false } : r)))}
            aria-label={t('配置项名称')}
          />
          <Input
            type="password"
            value={row.value}
            placeholder={row.hint ? t('已保存 {{hint}}，留空保留原值', { hint: row.hint }) : t('配置值')}
            onChange={(e) => setRows(rows.map((r, i) => (i === index ? { ...r, value: e.target.value } : r)))}
            aria-label={t('配置项值')}
          />
          <Button variant="ghost" size="sm" onClick={() => setRows(rows.filter((_, i) => i !== index))}>
            {t('移除')}
          </Button>
        </div>
      ))}
      <Button variant="outline" size="sm" onClick={() => setRows([...rows, { key: '', value: '', keep: false }])}>
        {isHeader ? t('添加请求头') : t('添加环境变量')}
      </Button>
      <span className="form-hint">{t('值加密存储；详情与接口只显示掩码。')}</span>
    </div>
  );

  return (
    <FormDialog
      open
      onClose={onClose}
      title={isEdit ? t('编辑自定义 MCP') : t('添加自定义 MCP')}
      size="lg"
      onSubmit={tab === 'json' && !isEdit ? importSelected : submit}
      saving={saving || loading}
      error={error}
      submitLabel={tab === 'json' && !isEdit ? t('导入所选') : t('保存')}
    >
      {loading ? (
        <p>{t('正在加载…')}</p>
      ) : (
        <div className="form-group" style={{ gap: 12 }}>
          {!isEdit && (
            <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
              <Button variant={tab === 'form' ? 'primary' : 'outline'} size="sm" onClick={() => setTab('form')}>
                {t('单条填表')}
              </Button>
              <Button variant={tab === 'json' ? 'primary' : 'outline'} size="sm" onClick={() => setTab('json')}>
                {t('粘贴 JSON 批量导入')}
              </Button>
            </div>
          )}

          {tab === 'json' && !isEdit ? (
            <>
              <div className="form-group">
                <label>{t('粘贴 MCP 配置 JSON')}</label>
                <Textarea
                  rows={8}
                  value={jsonText}
                  onChange={(e) => setJsonText(e.target.value)}
                  placeholder='{"mcpServers": {"my-mcp": {"command": "npx", "args": ["-y", "pkg"]}}}'
                />
              </div>
              <div>
                <Button variant="outline" size="sm" onClick={parseJson}>{t('解析 JSON')}</Button>
              </div>
              {jsonError && <div className="error-message" style={{ whiteSpace: 'pre-wrap' }}>{jsonError}</div>}
              {candidates.length > 0 && (
                <div style={{ maxHeight: 240, overflow: 'auto', border: '1px solid var(--border, #e5e7eb)', borderRadius: 6, padding: 8 }}>
                  {candidates.map((item, idx) => (
                    <div key={item.server_name} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                      <input
                        type="checkbox"
                        checked={item.selected}
                        onChange={(e) => setCandidates(candidates.map((c, i) => (i === idx ? { ...c, selected: e.target.checked } : c)))}
                        aria-label={t('选择导入此服务')}
                      />
                      <Input
                        value={item.server_name}
                        onChange={(e) => {
                          const nextName = e.target.value;
                          setCandidates(candidates.map((c, i) => (i === idx
                            ? { ...c, server_name: nextName, payload: { ...c.payload, server_name: nextName } }
                            : c)));
                        }}
                        aria-label={t('服务标识')}
                      />
                      <span className="form-hint">{item.payload.transport} · {item.payload.transport === 'stdio' ? item.payload.command : item.payload.url}</span>
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <>
              <div className="form-group">
                <label>{t('服务标识（写入客户端的键名）')} *</label>
                <Input value={serverName} disabled={isEdit} onChange={(e) => setServerName(e.target.value)} placeholder="context7" />
              </div>
              <div className="form-group">
                <label>{t('显示名称')}</label>
                <Input value={name} onChange={(e) => setName(e.target.value)} />
              </div>
              <div className="form-group">
                <label>{t('简介')}</label>
                <Input value={description} onChange={(e) => setDescription(e.target.value)} />
              </div>
              <div className="form-group">
                <label>{t('传输协议')}</label>
                <Select value={transport} onChange={(e) => setTransport(e.target.value as ToolCustomTransport)}>
                  <option value="http">HTTP (Streamable HTTP)</option>
                  <option value="stdio">{t('本地命令（stdio）')}</option>
                  <option value="sse">SSE</option>
                </Select>
              </div>
              {transport !== 'stdio' ? (
                <>
                  <div className="form-group">
                    <label>{t('服务地址 URL')} *</label>
                    <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/mcp" />
                  </div>
                  {renderKvEditor(headers, setHeaders, true)}
                </>
              ) : (
                <>
                  <div className="form-group">
                    <label>{t('启动命令')} *</label>
                    <Input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" />
                  </div>
                  <div className="form-group">
                    <label>{t('命令参数（每行一个）')}</label>
                    <Textarea rows={3} value={argsText} onChange={(e) => setArgsText(e.target.value)} />
                  </div>
                  {renderKvEditor(env, setEnv, false)}
                  <div className="form-group">
                    <label>{t('工作目录（可选）')}</label>
                    <Input value={cwd} onChange={(e) => setCwd(e.target.value)} />
                  </div>
                </>
              )}
              <div className="form-group">
                <label>{t('超时秒数（0 为跟随客户端默认，或 5～600）')}</label>
                <Input type="number" value={timeoutSeconds} onChange={(e) => setTimeoutSeconds(e.target.value)} />
              </div>
              <p className="form-hint">{t('自定义 MCP 直接写入网关主机的客户端配置文件，不经本网关转发，也不需要网关 API Key。')}</p>
            </>
          )}
        </div>
      )}
    </FormDialog>
  );
}
