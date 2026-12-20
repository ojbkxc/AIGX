import { useTranslation } from 'react-i18next';
import { Badge, Button } from '../../ui';
import RuntimeCapacityPanel from '../RuntimeCapacityPanel';
import { MAINTENANCE_SETTINGS_PATH } from '../../../lib/settings-navigation';
import type { WorkspacePanelProps } from './types';

const UPDATE_SETTINGS_PATH = '/settings?tab=about&section=settings-sec-update';
const NETWORK_SETTINGS_PATH = '/settings?tab=gateway&section=settings-sec-network';

type UnavailableRow = { key: string; label: string; reason: string };

export default function SettingsPanel({ onOpenPanel }: WorkspacePanelProps): JSX.Element {
  const { t } = useTranslation();

  const unavailable: UnavailableRow[] = [
    {
      key: 'bun',
      label: t('Bun 运行时'),
      reason: t('后端没有 /api/plugins/scripts/runtime* 或等价的 Bun 运行时检测/选择/保存接口，无法配置或测试 Bun 路径。'),
    },
    {
      key: 'check-plan',
      label: t('检查计划（间隔）'),
      reason: t('后端没有 /api/plugins/settings，无法设置插件检查间隔或更新通道；系统级自动维护在「系统设置 → 维护」页。'),
    },
    {
      key: 'auto-update',
      label: t('自动更新插件'),
      reason: t('后端没有插件级自动更新开关或接口；目录检查与版本检查由系统自动维护任务记录，不等于自动安装或升级。'),
    },
    {
      key: 'third-party',
      label: t('第三方 WASM 控制器（prepare/confirm）'),
      reason: t('后端没有 /api/plugins/third-party/* 接口；第三方包目前只能通过自定义 HTTPS 源校验安装（未签名需显式确认），没有独立的准备/确认流程。'),
    },
    {
      key: 'startup',
      label: t('启动诊断'),
      reason: t('后端没有插件启动状态/诊断接口，无法显示加载阶段、耗时、host lastError 或重试。'),
    },
    {
      key: 'pack-admin',
      label: t('包管理面板（ZCode 验证码池 / Cline 伪装头）'),
      reason: t('后端没有对应的插件专属设置接口；不伪造这些管理面板。'),
    },
  ];

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2>{t('运行与设置')}</h2>
          <p className="form-hint">
            {t('只接入 AIGX 后端真实提供的设置；未提供的能力逐项标注不可用，并给出可用的系统级入口。')}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => onOpenPanel('sources')}>{t('插件源管理')}</Button>
          <Button variant="outline" size="sm" onClick={() => onOpenPanel('file-inspect')}>{t('文件与离线检查')}</Button>
        </div>
      </header>

      <section className="space-y-2" aria-label={t('运行容量')}>
        <h2>{t('运行容量')} <code>GET/PATCH /api/plugins/capacity</code></h2>
        <RuntimeCapacityPanel />
      </section>

      <section className="space-y-2" aria-label={t('可用的系统级入口')}>
        <h2>{t('可用的系统级入口')}</h2>
        <ul className="space-y-1 text-sm">
          <li>
            <a href={UPDATE_SETTINGS_PATH}>{t('系统更新设置（更新通道 / 自动检查）')}</a>
            <span className="form-hint"> · {t('系统级设置，不是插件级更新通道')}</span>
          </li>
          <li>
            <a href={NETWORK_SETTINGS_PATH}>{t('出网代理设置')}</a>
            <span className="form-hint"> · {t('系统级网关设置，不是插件专属代理')}</span>
          </li>
          <li>
            <a href={MAINTENANCE_SETTINGS_PATH}>{t('自动维护（插件目录检查 / 维护快照）')}</a>
            <span className="form-hint"> · {t('维护快照页展示真实检查结果；不宣称自动升级')}</span>
          </li>
        </ul>
      </section>

      <section className="space-y-2" aria-label={t('当前不可用的插件设置')}>
        <h2>{t('当前不可用的插件设置')}</h2>
        <ul className="space-y-2">
          {unavailable.map(row => (
            <li key={row.key} className="card">
              <div className="card-body space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <strong>{row.label}</strong>
                  <Badge tone="warning">{t('不可用')}</Badge>
                </div>
                <p className="form-hint">{row.reason}</p>
              </div>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
