import { lazy, Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import { TabPageShell, SkeletonList } from '../components/ui';
import PageHeader from '../components/PageHeader';
import Channels from './Channels';
import GatewayRuntimePanel from '../components/GatewayRuntimePanel';
import './Gateways.css';

// 二级懒加载：非默认 Tab 的重子页各自拆成独立 chunk，不再打进 Gateways 主
// chunk。默认 Tab 对应的 Channels（供应渠道）保持静态引用——它是打开本页即要
// 显示的，避免首次进入多一次 chunk 往返。
const Diagnostics = lazy(() => import('./Diagnostics'));
const PluginAccountPreEnrollments = lazy(() => import('./PluginAccountPreEnrollments'));
const PluginProviderAccounts = lazy(() => import('./PluginProviderAccounts'));

/**
 * 供应渠道 —— 供应渠道 / 健康与熔断 / 插件账号预登记 / 插件账号。
 *
 * Tab 清单（合并史）：
 * - 供应渠道：上游渠道统一列表（API Key 型供应商保存 Key / 模型映射 / 成本价）。
 *   账号池 / 签到 / 独立「网关」Tab 均已下线（后端 account_session / checkin
 *   模块删除），旧 `?tab=accounts|checkin|gateway|upstream` 深链归一回落本 Tab。
 *   网关运行参数改为列表页顶部单行 Status Bar 胶囊栏（只读）。
 * - 健康与熔断：2026-11-07 原独立「系统诊断」页并入（07 E.3）——诊断三件套
 *   （体检摘要/批量测活/熔断器）全部以渠道为粒度，看到问题就在旁边修。
 * - 插件账号预登记：仅管理离线预登记与撤销，不是旧账号池，也不启用渠道。
 *
 * Tab 切换 / URL `?tab=` 深链 / 保活挂载统一由 TabPageShell 原语承接：
 * 首次访问只挂载当前 Tab，切过去才挂载另一个（之后保留在 DOM 里，
 * 切回不重新拉数据、不丢筛选状态）。
 */
type GatewayTab = 'providers' | 'health' | 'plugin-accounts' | 'provider-accounts';

/** 旧 Tab 名兼容：upstream / gateway / accounts / checkin → providers（书签与外链不 404） */
const TAB_ALIASES: Record<string, GatewayTab> = {
  upstream: 'providers',
  gateway: 'providers',
  accounts: 'providers',
  checkin: 'providers',
};

export default function Gateways(): JSX.Element {
  const { t } = useTranslation();

  return (
    <div>
      <PageHeader
        className="gw-header"
        forceLeftWrapper
        title={t('供应渠道')}
        subtitle={t(
          'API Key 型供应商保存 Key / 模型映射 / 成本价。健康页承接体检、测活与熔断器快照。'
        )}
      />

      <TabPageShell<GatewayTab>
        ariaLabel={t('供应渠道')}
        tabsClassName="gw-tabs"
        defaultKey="providers"
        aliases={TAB_ALIASES}
        items={[
          { key: 'providers', label: t('供应渠道') },
          { key: 'health', label: t('健康与熔断') },
          { key: 'plugin-accounts', label: t('插件账号预登记') },
          { key: 'provider-accounts', label: t('插件账号') },
        ]}
        panels={{
          providers: (
            <>
              {/* 网关运行参数：单行 Status Bar 胶囊栏（只读）。
                  编辑入口唯一（系统设置 → 网关），这里不再产生第二份表单。 */}
              <GatewayRuntimePanel compact />
              <Channels embedded />
            </>
          ),
          health: (
            <Suspense fallback={<SkeletonList rows={6} />}>
              <Diagnostics embedded />
            </Suspense>
          ),
          'plugin-accounts': (
            <Suspense fallback={<SkeletonList rows={4} />}>
              <PluginAccountPreEnrollments />
            </Suspense>
          ),
          'provider-accounts': (
            <Suspense fallback={<SkeletonList rows={4} />}>
              <PluginProviderAccounts />
            </Suspense>
          ),
        }}
      />
    </div>
  );
}
