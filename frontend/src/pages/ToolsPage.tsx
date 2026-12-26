// Ported from Agent2API v3.5.0-beta.6 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//
// ToolsPage — MCP & Skills 列表页（管理员专属）。
// 信息结构对照 A2A ui-islands tools-page.tsx / tools-data.ts：
//   Card 内一张 8 列表格（服务名称 / 接入协议 / 状态 / 能力数量 / 版本 /
//   服务入口 / 操作 / 本机接入）+ 全部·Skill·MCP 过滤 + 刷新；
//   点「详情」进入 ToolDetail（内存态切换，不换路由）；安装/卸载走弹窗。
// 配置面板（搜索提供商 / 视觉 / 图片生成）已移入详情页对应 Tab。
//
// 契约锚点：A2A api/tools.rs（/api/tools/servers|install-targets|install-skill|
// install-mcp|uninstall-skill|uninstall-mcp|api-keys|install-info）。
// AIGX 后端由 T7 灌满，未就绪 404 → 降级。

import FilterDisclosure from '../components/ui/FilterDisclosure';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, RefreshCw } from 'lucide-react';
import { api } from '../api';
import { useToast } from '../components/Toast';
import { Badge, Button, Card, EmptyState, Switch, Tabs, Tooltip } from '../components/ui';
import PageHeader from '../components/PageHeader';
import { adminApiMessage, adminHttpStatus } from '../lib/admin-api-message';
import ToolDetail from '../components/tools/ToolDetail';
import ToolInstallDialog from '../components/tools/ToolInstallDialog';
import CustomMcpDialog from '../components/tools/CustomMcpDialog';
import CustomSkillDialog from '../components/tools/CustomSkillDialog';
import CustomToolDetail from '../components/tools/CustomToolDetail';
import ToolDeleteDialog from '../components/tools/ToolDeleteDialog';
import {
  PROTOCOL_LABEL,
  canSelectToolTarget,
  parseToolInstallTargets,
  protocolDesc,
  protocolTone,
  serviceDesc,
  serviceName,
  toolPayload,
} from '../components/tools/tools-meta';
import type { ToolInstallTarget, ToolServiceItem } from '../types';
import './ToolsPage.css';

type ToolTab = 'all' | 'skill' | 'mcp';
type HostProbe = { state: 'loading' | 'unavailable' } | { state: 'ready'; targets: ToolInstallTarget[] };

/**
 * ToolsPage — MCP & Skills 列表。
 *
 * 列表只负责清单与安装/卸载；服务的启停、超时、配置与能力说明都在详情页。
 * 「本机接入」列在 AIGX 恒显示（服务端管理面板，「本机」= 服务器主机）。
 */
export default function ToolsPage(): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();

  const [tab, setTab] = useState<ToolTab>('all');
  const [services, setServices] = useState<ToolServiceItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [notReady, setNotReady] = useState(false);
  const [error, setError] = useState('');
  const [toggling, setToggling] = useState<string | null>(null);
  const [hostProbes, setHostProbes] = useState<Record<string, HostProbe>>({});
  const catalogEpoch = useRef(0);
  const hostProbesInFlight = useRef(new Map<string, symbol>());
  /** 详情态：存 service.key，列表 reload 后从新对象派生，避免快照陈旧 */
  const [detailKey, setDetailKey] = useState<string | null>(null);
  /** 安装/卸载弹窗：{service, mode} */
  const [installTarget, setInstallTarget] = useState<{ service: ToolServiceItem; mode: 'skill' | 'mcp' } | null>(null);
  const [uninstallTarget, setUninstallTarget] = useState<{ service: ToolServiceItem; mode: 'skill' | 'mcp' } | null>(null);
  const [mcpDialog, setMcpDialog] = useState<{ editingId: string | null } | null>(null);
  const [skillDialog, setSkillDialog] = useState<{ editingId: string | null } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ToolServiceItem | null>(null);

  const inspectHost = async (service: ToolServiceItem): Promise<void> => {
    if (loading || toggling === service.key || hostProbesInFlight.current.has(service.key)) return;
    const attempt = Symbol();
    const epoch = catalogEpoch.current;
    const mode = service.protocol === 'skill' ? 'skill' : 'mcp';
    hostProbesInFlight.current.set(service.key, attempt);
    setHostProbes((prev) => ({ ...prev, [service.key]: { state: 'loading' } }));
    let next: HostProbe = { state: 'unavailable' };
    try {
      const res = await api.getToolInstallTargets(service.id, mode);
      const targets = parseToolInstallTargets(res);
      if (targets !== null && (!targets.length || !targets.every((target) => target.probe_failed))) {
        next = { state: 'ready', targets };
      }
    } catch {
      // Keep failures distinct from a successful check with no installed targets.
    }
    if (epoch !== catalogEpoch.current || hostProbesInFlight.current.get(service.key) !== attempt) return;
    hostProbesInFlight.current.delete(service.key);
    setHostProbes((prev) => ({ ...prev, [service.key]: next }));
  };

  const load = useCallback(async (): Promise<void> => {
    const epoch = ++catalogEpoch.current;
    hostProbesInFlight.current.clear();
    setHostProbes({});
    setLoading(true);
    try {
      const res = await api.listToolServices();
      if (epoch !== catalogEpoch.current) return;
      // API 是固定对外的接口，不作为 MCP & Skills 页的协议条目展示
      const payload = toolPayload<ToolServiceItem[]>(res);
      if (!Array.isArray(payload) || (res && typeof res === 'object' && 'success' in res && res.success === false)) {
        throw new Error();
      }
      const rows = payload.filter((row) => row.protocol !== 'api');
      setServices(rows);
      // 详情服务若已消失（后端下线），退回列表
      setDetailKey((current) => (current && rows.some((row) => row.key === current) ? current : null));
      setNotReady(false);
      setError('');
    } catch (err) {
      if (epoch !== catalogEpoch.current) return;
      const is404 = adminHttpStatus(err) === 404;
      setNotReady(is404);
      setError(is404 ? '' : adminApiMessage(err, t('无法读取工具服务列表。'), t));
      setServices([]);
      setDetailKey(null);
    } finally {
      if (epoch === catalogEpoch.current) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
    const inFlight = hostProbesInFlight.current;
    return () => {
      catalogEpoch.current += 1;
      inFlight.clear();
    };
  }, [load]);

  const toggleService = async (service: ToolServiceItem, enabled: boolean): Promise<void> => {
    setToggling(service.key);
    setError('');
    try {
      await api.patchToolService(service.id, { protocol: service.protocol, enabled });
      addToast(t('服务状态已更新'));
      await load();
    } catch (err) {
      addToast(adminApiMessage(err, t('服务状态更新失败。'), t), 'error');
      await load();
    } finally {
      setToggling(null);
    }
  };

  const visible = useMemo(
    () => (tab === 'all' ? services : services.filter((s) => s.protocol === tab)),
    [services, tab],
  );

  const detail = detailKey ? services.find((service) => service.key === detailKey) ?? null : null;
  if (detail) {
    if (detail.custom) {
      return (
        <CustomToolDetail
          service={detail}
          onBack={() => {
            setDetailKey(null);
            void load();
          }}
          onChanged={() => {
            void load();
          }}
          onEdit={() => {
            if (detail.protocol === 'mcp') setMcpDialog({ editingId: detail.id });
            else setSkillDialog({ editingId: detail.id });
          }}
          onDelete={() => setDeleteTarget(detail)}
          onInstall={() => setInstallTarget({ service: detail, mode: detail.protocol === 'skill' ? 'skill' : 'mcp' })}
          onUninstall={() => setUninstallTarget({ service: detail, mode: detail.protocol === 'skill' ? 'skill' : 'mcp' })}
        />
      );
    }
    return (
      <ToolDetail
        service={detail}
        onBack={() => {
          setDetailKey(null);
          void load();
        }}
        onChanged={() => {
          void load();
        }}
        onInstall={() => setInstallTarget({ service: detail, mode: detail.protocol === 'skill' ? 'skill' : 'mcp' })}
      />
    );
  }

  return (
    <div>
      <PageHeader
        forceLeftWrapper
        title={t('MCP & Skills')}
        subtitle={t('将搜索、视觉等能力通过 MCP 或 Skills 接入客户端。')}
      />

      {notReady ? (
        <EmptyState
          icon="🧰"
          message={t('MCP & Skills 后端尚未就绪')}
          action={
            <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
              {t('重试')}
            </Button>
          }
        />
      ) : (
        <>
          <Card
            title={t('工具服务')}
            actions={
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <Button variant="outline" size="sm" onClick={() => setMcpDialog({ editingId: null })}>
                  {t('添加 MCP')}
                </Button>
                <Button variant="outline" size="sm" onClick={() => setSkillDialog({ editingId: null })}>
                  {t('上传 Skill')}
                </Button>
              </div>
            }
          >
            <FilterDisclosure
              onResetAdvanced={() => setTab('all')}
              panelClassName="tp-toolbar"
              activeCount={Number(tab !== 'all')}
              primary={
              <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
                {loading ? <Loader2 size={13} className="tp-spin" /> : <RefreshCw size={13} />}
                {t('刷新')}
              </Button>
              }
            >
              <Tabs<ToolTab>
                ariaLabel={t('接入协议')}
                items={[
                  { key: 'all', label: t('全部') },
                  { key: 'skill', label: 'Skill' },
                  { key: 'mcp', label: 'MCP' },
                ]}
                active={tab}
                onChange={(key) => setTab(key)}
              />
            </FilterDisclosure>

            {error && <div className="error-message" role="alert">{error}</div>}

            {loading && services.length === 0 ? (
              <div className="tp-loading">
                <Loader2 size={14} className="tp-spin" />
                {t('正在加载 MCP & Skills…')}
              </div>
            ) : error ? null : visible.length === 0 ? (
              <EmptyState icon="🧰" message={t('没有匹配的工具服务')} />
            ) : (
              <div className="table-wrapper">
                <table className="dense-table">
                  <thead>
                    <tr>
                      <th>{t('服务名称')}</th>
                      <th>{t('接入协议')}</th>
                      <th>{t('状态')}</th>
                      <th>{t('能力数量')}</th>
                      <th>{t('版本')}</th>
                      <th>{t('服务入口')}</th>
                      <th>{t('操作')}</th>
                      <th>{t('网关主机安装')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visible.map((service) => {
                      const probe = hostProbes[service.key];
                      const available = probe?.state === 'ready' ? probe.targets.filter(canSelectToolTarget) : [];
                      const partial = probe?.state === 'ready' && probe.targets.some((target) => target.probe_failed);
                      const installed = available.filter((target) => target.installed).length;
                      const busy = loading || toggling === service.key;
                      return (
                        <tr key={service.key}>
                          <td data-col={t('服务名称')}>
                            <div className="tp-name">
                              <strong>{service.custom ? (service.name || service.id) : serviceName(t, service.id)}</strong>
                              <span className="tp-name-desc">
                                {service.custom
                                  ? (service.description || (service.transport ? t('自定义 MCP · {{transport}}', { transport: service.transport }) : service.package_name))
                                  : serviceDesc(t, service.id)}
                              </span>
                              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
                                {service.custom && <Badge tone="info">{t('自定义')}</Badge>}
                                {service.custom && service.protocol === 'mcp' && service.transport && (
                                  <Badge tone="neutral">{service.transport}</Badge>
                                )}
                                {service.custom && service.protocol === 'skill' && typeof service.file_count === 'number' && (
                                  <span className="form-hint">{t('{{count}} 个文件', { count: service.file_count })}</span>
                                )}
                                {service.package_missing && <Badge tone="danger">{t('包文件缺失')}</Badge>}
                              </div>
                            </div>
                          </td>
                          <td data-col={t('接入协议')}>
                            <div className="tp-proto">
                              <Badge tone={protocolTone(service.protocol)}>{PROTOCOL_LABEL[service.protocol]}</Badge>
                              <span className="tp-proto-desc">{protocolDesc(t, service.protocol)}</span>
                            </div>
                          </td>
                          <td data-col={t('状态')}>
                            <div className="tp-status">
                              <Badge tone={service.enabled ? 'success' : 'neutral'}>
                                {service.enabled ? t('已启用') : t('已停用')}
                              </Badge>
                              <span className="form-hint">
                                {service.configured === true ? t('配置已就绪') : service.configured === false ? t('配置未就绪') : t('配置状态未知')}
                                {' · '}{t('未验证连通性')}
                              </span>
                              <Switch
                                checked={service.enabled}
                                disabled={busy}
                                onChange={(next) => void toggleService(service, next)}
                                ariaLabel={t('启用 / 停用此服务')}
                              />
                            </div>
                          </td>
                          <td data-col={t('能力数量')}>{service.custom ? '—' : service.capability_count}</td>
                          <td data-col={t('版本')}>
                            {service.version ? <Badge tone="neutral">v{service.version}</Badge> : '—'}
                          </td>
                          <td data-col={t('服务入口')}>
                            {service.endpoint ? <code className="tp-endpoint">{service.endpoint}</code> : '—'}
                          </td>
                          <td data-col={t('操作')}>
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                              <Button variant="outline" size="sm" onClick={() => setDetailKey(service.key)}>
                                {t('详情')}
                              </Button>
                              {service.custom && (
                                <Button variant="outline" size="sm" onClick={() => setDeleteTarget(service)}>
                                  {t('删除')}
                                </Button>
                              )}
                            </div>
                          </td>
                          <td data-col={t('网关主机安装')}>
                            <div className="tp-install-actions">
                              {probe?.state !== 'ready' ? (
                                <>
                                  {probe?.state === 'unavailable' && <span className="form-hint" role="status">{t('探测失败')}</span>}
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    loading={probe?.state === 'loading'}
                                    disabled={busy || probe?.state === 'loading'}
                                    onClick={() => void inspectHost(service)}
                                  >
                                    {probe?.state === 'loading' ? t('正在加载安装目标…')
                                      : probe?.state === 'unavailable' ? t('重试') : t('查看安装状态')}
                                  </Button>
                                </>
                              ) : (
                                <>
                                  <span className="tp-installed-count" role="status">
                                    {partial ? t('部分目标无法读取') : installed > 0
                                      ? t('已接入 {{count}} 个目标', { count: installed }) : available.length
                                        ? t('未安装') : t('当前没有可用的安装目标')}
                                  </span>
                                  {service.enabled && available.length > 0 && (
                                    <Tooltip label={t('写入网关主机上的客户端配置，不会写入当前设备')}>
                                      <Button variant="outline" size="sm" disabled={busy}
                                        onClick={() => setInstallTarget({ service, mode: service.protocol === 'skill' ? 'skill' : 'mcp' })}
                                      >
                                        {installed > 0 ? t('更新') : t('安装')}
                                      </Button>
                                    </Tooltip>
                                  )}
                                  {installed > 0 && (
                                    <Button variant="outline" size="sm" disabled={busy}
                                      onClick={() => setUninstallTarget({ service, mode: service.protocol === 'skill' ? 'skill' : 'mcp' })}
                                    >
                                      {t('卸载')}
                                    </Button>
                                  )}
                                  <Button variant="outline" size="sm" disabled={busy} onClick={() => void inspectHost(service)}>
                                    {t('查看安装状态')}
                                  </Button>
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}

      {installTarget && (
        <ToolInstallDialog
          service={installTarget.service}
          mode={installTarget.mode}
          onClose={() => setInstallTarget(null)}
          onDone={() => {
            void load();
          }}
        />
      )}

      {uninstallTarget && (
        <ToolInstallDialog
          service={uninstallTarget.service}
          mode={uninstallTarget.mode}
          uninstall
          onClose={() => setUninstallTarget(null)}
          onDone={() => {
            void load();
          }}
        />
      )}

      {mcpDialog && (
        <CustomMcpDialog
          editingId={mcpDialog.editingId}
          onClose={() => setMcpDialog(null)}
          onSaved={() => {
            void load();
          }}
        />
      )}

      {skillDialog && (
        <CustomSkillDialog
          editingId={skillDialog.editingId}
          onClose={() => setSkillDialog(null)}
          onSaved={() => {
            void load();
          }}
        />
      )}

      {deleteTarget && (
        <ToolDeleteDialog
          service={deleteTarget}
          onClose={() => setDeleteTarget(null)}
          onDeleted={() => {
            void load();
          }}
        />
      )}
    </div>
  );
}
