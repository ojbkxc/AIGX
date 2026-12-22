/**
 * 弹窗（照 A2A PluginsPageDialogs，裁剪到 AIGX 能力）。
 *
 * - `detail`：行详情。原生行 → 给出「校验并安装 / 打开管理页」的审批流入口；
 *   Magpie 行 → 只读浏览，安装/启用禁用 + 「AIGX 当前无 Magpie 脚本宿主」原因（fail-closed）。
 * - `sources`：插件源现状（只读汇总 + 跳转管理页；编辑本身在 `/plugin-installations`）。
 * - `more`：工具栏「批量检查更新 / 更多操作」。检查更新只触发 Magpie 目录刷新；
 *   批量直装被明确驳回（需逐版本审批）。
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { ExternalLink, ShieldAlert, ShieldCheck } from 'lucide-react';
import PluginIcon from '../../components/plugins/PluginIcon';
import { Badge, Button, Modal } from '../../components/ui';
import { refreshPluginSource, type PluginInstall, type PluginSource } from '../../api/pluginCenter';
import type { Resource } from '../../components/plugins/workspace/types';
import type { useMagpieCatalog } from '../../components/plugins/useMagpieCatalog';
import { ecosystemOf, tierOf, type PluginRow } from './mappers';
import type { DialogsState } from './PluginsPage';

export interface PluginsDialogsProps {
  state: DialogsState;
  onClose: () => void;
  sources: Resource<PluginSource[]>;
  installs: Resource<PluginInstall[]>;
  magpie: ReturnType<typeof useMagpieCatalog>;
  actionBusyId?: string | null;
  onToggleEnable?: (row: PluginRow, nextEnabled: boolean) => void;
  onReload: () => void;
}

function installHref(row: PluginRow): string {
  const eco = ecosystemOf(row);
  return `/plugin-installations?ecosystem=${encodeURIComponent(eco)}`
    + `&source=${encodeURIComponent(row.sourceName ?? '')}&entry=${encodeURIComponent(row.entryId)}`;
}

function DetailDialog({
  row, onClose, actionBusyId, onToggleEnable,
}: {
  row: PluginRow;
  onClose: () => void;
  actionBusyId?: string | null;
  onToggleEnable?: (row: PluginRow, nextEnabled: boolean) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const tier = tierOf(row);
  const eco = ecosystemOf(row);
  const isMagpie = row.kind === 'magpie-catalog';
  const canToggle = !isMagpie && row.installed === true && row.installRevision != null && Boolean(onToggleEnable)
    && (row.installState === 'enabled' || row.installState === 'disabled' || row.installState === 'approved');
  const nextEnabled = row.installState !== 'enabled';
  const isBusy = actionBusyId === row.entryId;
  return (
    <Modal open onClose={onClose} title={
      <span className="plugins-inline-identity">
        <PluginIcon pluginId={row.entryId} providerIds={row.providerIds} label={row.name} family={row.family} size={28} />
        <span>{row.name}</span>
      </span>
    } size="md">
      <dl className="plugins-detail-grid">
        <div><dt>{t('来源')}</dt><dd>{eco === 'magpie' ? 'Magpie' : eco === 'a2a' ? 'Agent2API' : (row.sourceName || t('自定义源'))}</dd></div>
        <div><dt>{t('分级')}</dt><dd>{tier === 'official' ? t('官方') : tier === 'recommended' ? t('推荐') : t('社区')}</dd></div>
        <div><dt>{t('版本')}</dt><dd>{row.version ? `v${row.version}` : '—'}</dd></div>
        <div>
          <dt>{t('安装状态')}</dt>
          <dd>{row.installed === true ? t('已安装') : row.installed === false ? t('未安装') : t('安装状态未确认')}</dd>
        </div>
        <div>
          <dt>{t('来源核验')}</dt>
          <dd>
            {row.trust === 'verified'
              ? <span className="plugins-trust"><ShieldCheck size={14} aria-hidden="true" /> {t('来源已核验')}</span>
              : <span className="plugins-trust plugins-trust--warn"><ShieldAlert size={14} aria-hidden="true" /> {t('来源未核验')}</span>}
          </dd>
        </div>
        <div><dt>{t('Star 数')}</dt><dd>{row.stars === null ? t('未知') : row.stars.toLocaleString()}</dd></div>
        <div><dt>{t('下载量')}</dt><dd>{row.downloads === null ? t('未知') : row.downloads.toLocaleString()}</dd></div>
      </dl>

      {isMagpie && (
        <p className="plugins-detail-note" role="note">
          {row.unavailableReason ?? t('AIGX 当前无 Magpie 脚本宿主，仅支持目录浏览与筛选')}
          {row.blockedReasonCode && <code className="plugins-blocked-code">{row.blockedReasonCode}</code>}
        </p>
      )}

      <div className="plugins-detail-actions">
        {isMagpie ? (
          <Button variant="outline" disabled title={row.unavailableReason ?? t('AIGX 当前无 Magpie 脚本宿主')}>
            {t('安装（不可用）')}
          </Button>
        ) : row.family === 'local_collector' || row.family === 'scheduled_task' ? (
          // 采集/定时行不走 provider 校验安装；只提供到对应 section 的安装管理入口。
          null
        ) : row.aigxInstallSupported ? (
          <Link className="btn btn-primary btn-sm" to={installHref(row)}>
            {row.installed === true ? t('打开安装管理') : t('校验并安装')}
            <ExternalLink size={13} aria-hidden="true" />
          </Link>
        ) : (
          <>
            <Button variant="outline" disabled>{t('不可安装')}</Button>
            <span className="form-hint">{row.unavailableReason ?? t('该条目当前没有可安装版本')}</span>
          </>
        )}
        {canToggle && onToggleEnable && (
          <Button
            size="sm"
            variant="outline"
            loading={isBusy}
            disabled={actionBusyId !== null && actionBusyId !== undefined && !isBusy}
            onClick={() => { onClose(); onToggleEnable(row, nextEnabled); }}
          >
            {nextEnabled ? t('启用') : t('停用')}
          </Button>
        )}
        <Link className="btn btn-outline btn-sm" to={row.detailPath ?? '/plugin-installations'}>
          {t('安装管理页')}
        </Link>
      </div>

      <p className="form-hint">
        {t('目录声明不等于已安装或可运行；校验、批准与启用遵循 AIGX 审批流（approved ≠ enabled）。')}
      </p>
    </Modal>
  );
}

function SourcesDialog({ sources, installs, onClose, onReload }: {
  sources: Resource<PluginSource[]>; installs: Resource<PluginInstall[]>; onClose: () => void; onReload: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'status' | 'alert'; text: string } | null>(null);
  const sourceList = sources.kind === 'ready' ? sources.value : [];
  const installCount = installs.kind === 'ready'
    ? installs.value.filter((i) => i.state !== 'uninstalled').length : null;

  const handleRefreshSource = (source: PluginSource) => {
    if (refreshingId) return;
    setRefreshingId(source.id);
    setFeedback(null);
    const controller = new AbortController();
    refreshPluginSource(source.id, source.revision, controller.signal).then(
      () => {
        setFeedback({ tone: 'status', text: t('已刷新目录快照：{{id}}', { id: source.id }) });
        onReload();
      },
      (error: unknown) => {
        const status = typeof error === 'object' && error !== null && 'status' in error
          ? Number((error as { status?: unknown }).status) : NaN;
        setFeedback({
          tone: 'alert',
          text: status === 409
            ? t('插件源修订已变化，请先刷新页面后再试。')
            : t('刷新插件源目录失败：{{id}}', { id: source.id }),
        });
      },
    ).finally(() => setRefreshingId(null));
  };

  return (
    <Modal open onClose={onClose} title={t('插件源')} size="md">
      {feedback && (
        <p role={feedback.tone} className={feedback.tone === 'alert' ? 'plugins-detail-note' : 'form-hint'}>
          {feedback.text}
        </p>
      )}
      {sources.kind === 'loading' && <p role="status">{t('加载中…')}</p>}
      {sources.kind === 'unavailable' && <p role="status">{t('当前部署未启用插件源接口（503）。')}</p>}
      {sources.kind === 'error' && <p role="alert">{t('插件源读取失败。')}</p>}
      {sources.kind === 'ready' && (sourceList.length === 0 ? (
        <p role="status">{t('还没有配置插件源。')}</p>
      ) : (
        <ul className="plugins-source-list">
          {sourceList.map((s) => (
            <li key={s.id} className="plugins-source-item">
              <div className="plugins-source-head">
                <strong>{s.id}</strong>
                <div className="plugins-badges">
                  <Badge tone="neutral">{s.snapshot?.upstream_discovery !== undefined ? 'Agent2API' : t('自定义源')}</Badge>
                  <Button
                    variant="outline"
                    size="xs"
                    loading={refreshingId === s.id}
                    disabled={refreshingId !== null && refreshingId !== s.id}
                    onClick={() => handleRefreshSource(s)}
                  >
                    {t('刷新目录')}
                  </Button>
                </div>
              </div>
              <p className="plugins-source-url">{s.url}</p>
              <p className="form-hint">
                {t('快照条目 {{count}}', { count: s.snapshot?.entries.length ?? 0 })}
                {' · '}{t('修订 {{revision}}', { revision: s.revision })}
              </p>
            </li>
          ))}
        </ul>
      ))}
      {installCount !== null && (
        <p className="form-hint">{t('已安装/待启用记录 {{count}}', { count: installCount })}</p>
      )}
      <p className="form-hint">
        {t('新增、编辑、刷新与删除插件源，以及校验安装，都在安装管理页完成。')}
      </p>
      <div className="plugins-detail-actions">
        <Link className="btn btn-primary btn-sm" to="/plugin-installations">
          {t('前往安装管理')}<ExternalLink size={13} aria-hidden="true" />
        </Link>
      </div>
    </Modal>
  );
}

function MoreDialog({ onClose, magpie, onReload }: {
  onClose: () => void; magpie: ReturnType<typeof useMagpieCatalog>; onReload: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  return (
    <Modal open onClose={onClose} title={t('更多操作')} size="sm">
      <div className="plugins-more">
        <div className="plugins-more-item">
          <div>
            <strong>{t('批量检查更新')}</strong>
            <p className="form-hint">{t('刷新 Magpie 目录并重读安装记录，检查是否存在新版本候选。不会安装任何新版本。')}</p>
          </div>
          <Button variant="outline" size="sm" loading={magpie.refreshing} onClick={() => { magpie.refresh(); onReload(); }}>
            {t('检查更新')}
          </Button>
        </div>
        <div className="plugins-more-item">
          <div>
            <strong>{t('批量安装 / 全部更新')}</strong>
            <p className="form-hint">{t('AIGX 更新需逐版本审批，不支持一键批量安装新版本。请在安装管理页逐个校验并批准。')}</p>
          </div>
          <Button variant="outline" size="sm" disabled title={t('更新需逐版本审批')}>
            {t('需逐版本审批')}
          </Button>
        </div>
        <div className="plugins-more-item">
          <div>
            <strong>{t('插件源与安装管理')}</strong>
            <p className="form-hint">{t('管理自定义插件源、校验安装包、批准并启用在安装管理页。')}</p>
          </div>
          <Link className="btn btn-outline btn-sm" to="/plugin-installations">{t('前往')}</Link>
        </div>
        <div className="plugins-more-item">
          <div>
            <strong>{t('插件总览')}</strong>
            <p className="form-hint">{t('查看所有插件模块与后端端点接入状态。')}</p>
          </div>
          <Link className="btn btn-outline btn-sm" to="/plugin-center">{t('前往')}</Link>
        </div>
        <div className="plugins-more-item">
          <div>
            <strong>{t('兼容矩阵')}</strong>
            <p className="form-hint">{t('查看原包版本、验证结果与当前阻塞原因。')}</p>
          </div>
          <Link className="btn btn-outline btn-sm" to="/plugin-compatibility">{t('前往')}</Link>
        </div>
        <div className="plugins-more-item">
          <div>
            <strong>{t('A2A 插件系统')}</strong>
            <p className="form-hint">{t('查看生命周期、账号、模型、签到与路由实时状态。')}</p>
          </div>
          <Link className="btn btn-outline btn-sm" to="/plugin-system">{t('前往')}</Link>
        </div>
      </div>
    </Modal>
  );
}

export function PluginsDialogs(props: PluginsDialogsProps): JSX.Element | null {
  const { state, onClose, sources, installs, magpie, actionBusyId, onToggleEnable, onReload } = props;
  if (!state) return null;
  if (state.kind === 'detail') {
    return <DetailDialog row={state.row} onClose={onClose} actionBusyId={actionBusyId} onToggleEnable={onToggleEnable} />;
  }
  if (state.kind === 'sources') return <SourcesDialog sources={sources} installs={installs} onClose={onClose} onReload={onReload} />;
  return <MoreDialog onClose={onClose} magpie={magpie} onReload={onReload} />;
}
