import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router-dom';
import { Badge, Button, Card, EmptyState, SkeletonList, Tabs } from '../../components/ui';
import AsyncCheckinProgress from '../../components/AsyncCheckinProgress';
import PluginAccountCheckin from '../../components/PluginAccountCheckin';
import { readCheckinSchedule } from '../../components/PluginAccountCheckin';
import { deriveDailyCheckinStatus } from '../../lib/checkinAccountStatus';
import CheckinVoucherCard from '../../components/CheckinVoucherCard';
import { ProviderRail } from './ProviderRail';
import CenterTab from './CenterTab';
import RegistryCheckinDirectory from './RegistryCheckinDirectory';
import { matchesRegistryTarget, registryAccountFromQuery } from '../../lib/registryCheckinNavigation';
import ScheduleTab from './ScheduleTab';
import MakeupTab from './MakeupTab';
import RecordsTab from './RecordsTab';
import { CHECKIN_TABS, groupAccounts, participates, readMasterEnabled, useCheckinIndex, type CheckinAccount, type CheckinIndex, type CheckinTabKey } from './types';
import { accountIsDone, formatShort, needsCheckinReconcile } from './shared';

function nextWindowRunMs(accounts: CheckinAccount[]): number | null {
  let best: number | null = null;
  for (const row of accounts) {
    const cal = row.calendar_window && typeof row.calendar_window === 'object'
      ? row.calendar_window as Record<string, unknown> : null;
    if (!cal || cal.enabled !== true) continue;
    const next = cal.next && typeof cal.next === 'object' ? cal.next as Record<string, unknown> : null;
    const at = next && typeof next.at_utc_ms === 'number' && Number.isFinite(next.at_utc_ms) ? next.at_utc_ms : null;
    if (at !== null && (best === null || at < best)) best = at;
  }
  return best;
}
import { checkinBatchMonitor } from '../../api/checkinBatchMonitor';
import './CheckinCenterPage.css';

const ENABLED_SCHEDULE = new Set(['legacy_active', 'window_active']);

/** 总览指标（一条紧凑横条，四格，照 A2A CheckinStats：点击切 tab）。 */
function Stats({ index, accounts, onTab }: { index: CheckinIndex; accounts: CheckinAccount[]; onTab: (t: CheckinTabKey) => void }) {
  const { t } = useTranslation();
  const done = accounts.filter(accountIsDone).length;
  const scheduled = accounts.filter(row => ENABLED_SCHEDULE.has(readCheckinSchedule(row).state)).length;
  const manual = accounts.filter(needsCheckinReconcile).length;
  const cell = (label: string, value: number, foot: string, to: CheckinTabKey) =>
    <button type="button" className="ck-metric ck-metric-link" onClick={() => onTab(to)}>
      <span className="ck-metric-label">{label}</span>
      <span className="ck-metric-value">{accounts.length > 0 ? value : <span className="ck-pending">—</span>}</span>
      <span className="ck-metric-foot">{foot}</span>
    </button>;
  const masterOn = readMasterEnabled(index);
  const nextRun = nextWindowRunMs(accounts);
  const outOfScope = accounts.filter(row => !row.account_active || row.capability.state !== 'supported' || !participates(row)).length;
  return <div className="ck-metrics">
    {cell(t('今日签到'), done, outOfScope > 0 ? t('共 {{n}} 个账号 · 不参与 {{m}} 个', { n: accounts.length, m: outOfScope }) : t('共 {{n}} 个账号', { n: accounts.length }), 'center')}
    {cell(t('定时签到'), scheduled,
      masterOn
        ? (nextRun !== null ? t('下次窗口 {{time}}', { time: formatShort(nextRun) }) : t('已开启计划的账号数'))
        : t('总开关已关闭 · {{n}} 个账号已开启计划', { n: scheduled }), 'schedule')}
    {cell(t('待核对'), manual, t('结果待核对，不会自动补签'), 'makeup')}
    {cell(t('签到记录'), index.accounts.length === 0 ? 0 : accounts.reduce((sum, row) => sum + row.history_count, 0), t('保留事件数（含核对与配置变更）'), 'records')}
  </div>;
}

/** 顶栏自动签到徽标（照 A2A AutoBadge：执行中 / 已暂停 / 已开启）。 */
function AutoBadge({ index, accounts }: { index: CheckinIndex | null; accounts: CheckinAccount[] }) {
  const { t } = useTranslation();
  if (accounts.length === 0) return null;
  // 总开关关闭时，无论账号级计划怎样都显示「已暂停」（照 A2A AutoBadge）。
  if (!readMasterEnabled(index)) return <Badge>{t('自动执行已暂停')}</Badge>;
  const enabledAccounts = accounts.filter(row =>
    row.account_active && participates(row)
    && row.capability.state === 'supported'
    && ENABLED_SCHEDULE.has(readCheckinSchedule(row).state));
  if (enabledAccounts.length === 0) return <Badge>{t('自动执行已暂停')}</Badge>;
  const pendingPlatforms = new Set(
    enabledAccounts
      .filter(row => deriveDailyCheckinStatus(row) !== 'done')
      .map(row => row.plugin_id),
  );
  const pending = pendingPlatforms.size;
  return <Badge tone={pending > 0 ? 'info' : 'success'}>
    {pending > 0 ? t('还有 {{n}} 个平台未执行', { n: pending }) : t('自动执行已开启')}
  </Badge>;
}

export default function CheckinCenterPage({ batchMonitor = checkinBatchMonitor }: { batchMonitor?: import('../../api/checkinBatch').BatchMonitor } = {}) {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();

  const tabParam = params.get('tab');
  // 旧深链 `?tab=history` 归一到现在唯一的记录视图：records tab。
  const tab: CheckinTabKey = CHECKIN_TABS.find(key => key === tabParam)
    ?? (tabParam === 'history' ? 'records' : undefined)
    ?? 'center';
  const pluginParam = params.get('plugin') ?? '';
  const accountId = params.get('account');
  const batchId = params.get('batch');
  const pinnedRegistry = params.has('registry_account');
  const batchOnly = !!batchId && !accountId && !pinnedRegistry;
  const { index, failed, reload, reloadIndexOnly, generation } = useCheckinIndex(!batchOnly);

  const update = (patch: Record<string, string | null>) => setParams(current => {
    const next = new URLSearchParams(current);
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) next.delete(key); else next.set(key, value);
    }
    return next;
  }, { replace: true });

  // 账号和批次是同一次下钻的上下文，单留 batch 会重新进入批次详情。
  const clearDetail = {
    account: null, account_plugin: null, batch: null, registry_account: null,
    tenant: null, provider: null, generation: null,
  };
  const selectTab = (next: CheckinTabKey) => update({ ...clearDetail, tab: next === 'center' ? null : next });
  const selectPlugin = (id: string) => update({ ...clearDetail, plugin: id || null });
  /** 返回列表时保留当前供应商筛选（`?plugin=`），不丢筛选条件。 */
  const listHref = (tabKey: CheckinTabKey): string => {
    const query = new URLSearchParams();
    if (tabKey !== 'center') query.set('tab', tabKey);
    if (pluginParam) query.set('plugin', pluginParam);
    const suffix = query.toString();
    return suffix ? `/channels/checkins?${suffix}` : '/channels/checkins';
  };

  const accounts = index?.accounts ?? [];
  const target = pinnedRegistry && !params.has('account') && !params.has('batch') ? registryAccountFromQuery(params) : null;
  const registry = index?.registryAccounts;
  const pinned = target && registry?.find(row => matchesRegistryTarget({ ...row, id: row.provider_account_id }, target));
  // A records query may explicitly override the sidebar's provider. Its detail
  // pins the returned enrollment + provider; the sidebar remains the return context.
  const recordPlugin = tab === 'records' ? params.get('account_plugin') : null;
  const detailPlugin = recordPlugin ?? pluginParam;
  // A batch receipt's manual handoff is intentionally ?account=…&batch=….
  // The batch parameter is navigation context, not authority; the enrollment
  // must still exist in the current index with the exact requested plugin.
  const selected = accountId && !pinnedRegistry && recordPlugin !== ''
    ? accounts.find(row => row.account_id === accountId && (!detailPlugin || row.plugin_id === detailPlugin))
    : undefined;
  // 记录 tab 的账号下钻：列表随详情打开而隐藏，把焦点交给账号标题，键盘用户不会掉回 body。
  const detailHeading = useRef<HTMLHeadingElement | null>(null);
  const fromRecords = tab === 'records';
  const selectedAccountId = selected?.account_id;
  useEffect(() => {
    if (fromRecords && selectedAccountId) detailHeading.current?.focus();
  }, [fromRecords, selectedAccountId]);

  // A pinned batch view reads only that job (deep link from records / async progress).
  if (batchOnly) return <div className="ck-page">
    <nav aria-label={t('签到中心')}><Link to="/channels/checkins">{t('返回签到中心')}</Link></nav>
    <h1>{t('签到中心')}</h1>
    <AsyncCheckinProgress monitor={batchMonitor} batchId={batchId} />
  </div>;

  // A registry deep link is read-only. Do not mount legacy execution/history
  // components (or show another account's controls) before verifying its identity.
  if (pinnedRegistry) return <div className="ck-page">
    <nav aria-label={t('返回')}><Link to="/channels/checkins">{t('返回签到中心')}</Link></nav>
    <div className="ck-title-row"><h1>{t('签到中心')}</h1>
      <Button variant="ghost" size="sm" onClick={reload}>{t('刷新')}</Button></div>
    {failed ? <EmptyState variant="error" message={t('无法读取上游签到状态。')} /> : !index ? <SkeletonList rows={2} /> :
      pinned ? <RegistryCheckinDirectory rows={[pinned]} enrollments={accounts} focused /> :
        <EmptyState variant="error" message={registry === undefined ? t('当前服务器未提供插件账号签到关联。') : t('未找到匹配的插件账号，请返回账号页重新打开。')}
          action={<Link to="/channels?tab=provider-accounts">{t('前往账号页')}</Link>} />}
  </div>;

  if (index && params.has('account') && !selected) return <div className="ck-page">
    <h1>{t('签到中心')}</h1>
    <EmptyState variant="error" message={t('未找到该上游账号。')}
      action={<Link to={listHref(tab)}>{fromRecords ? t('返回签到记录') : t('返回签到中心')}</Link>} />
  </div>;

  const groups = groupAccounts(accounts, registry);
  const activePlugin = pluginParam || '';
  const scoped = activePlugin ? accounts.filter(row => row.plugin_id === activePlugin) : accounts;
  const railTotal = { done: groups.reduce((s, g) => s + g.doneCount, 0), all: accounts.length, registryCount: registry?.length };

  const tabItems = [
    { key: 'center' as const, label: t('签到中心') },
    { key: 'schedule' as const, label: t('定时签到') },
    { key: 'makeup' as const, label: t('定时补签') },
    { key: 'records' as const, label: t('签到记录') },
  ];

  return <div className="ck-page">
    <header className="ck-page-head">
      <div className="ck-title-row">
        <h1>{t('签到中心')}</h1>
        <div className="ck-page-actions">
          <AutoBadge index={index} accounts={accounts} />
          <Button variant="ghost" size="sm" onClick={() => reload()}>{t('刷新')}</Button>
        </div>
      </div>
      <p className="ck-page-note">{t('仅管理员管理上游账号的签到，与客户每日领额度签到完全分离。')}</p>
      {failed && index && <p role="alert" className="ck-warn">{t('刷新失败，显示上次数据')}</p>}
    </header>

    {index && accounts.length > 0 && <Stats index={index} accounts={accounts} onTab={selectTab} />}

    <div className="ck-task-row">
      <Tabs items={tabItems} active={tab} onChange={selectTab} ariaLabel={t('签到功能分类')} idPrefix="ck-tab" />
    </div>

    {failed && !index ? <EmptyState variant="error" message={t('无法读取上游签到状态。')}
      action={<Button variant="outline" size="sm" onClick={() => reload()}>{t('重试')}</Button>} />
      : !index ? <SkeletonList rows={3} />
        : accounts.length === 0 && !registry?.length ? <EmptyState variant="guide" title={t('还没有可签到的账号')}
            hint={t('签到能力由插件提供。请先到「插件」页安装提供商插件，并在「账号」页添加并启用账号，这里会自动出现。')}
            footer={<Link className="ck-empty-link" to="/channels?tab=provider-accounts">{t('前往账号页')}</Link>} />
          : <fieldset className="ck-split" disabled={failed}>
            {accountId && !selected && <div className="ck-task-panel-wrap"><p role="alert">{t('未找到该账号（可能已删除或链接参数有误）。')}</p></div>}
            <ProviderRail groups={groups} total={railTotal} selected={activePlugin} onSelect={selectPlugin} />
            <div className="ck-panel-stack">
              {tab === 'center' && !accountId && !!registry?.length && <RegistryCheckinDirectory key={activePlugin}
                rows={activePlugin ? registry.filter(row => row.plugin_id === activePlugin) : registry} enrollments={accounts} />}
              {selected && <Card className="ck-task-panel">
                <nav aria-label={t('返回')} className="ck-detail-back">
                  <Link to={listHref(tab)}>
                    {tab === 'records' ? t('返回签到记录') : t('返回签到中心')}
                  </Link>
                </nav>
                <h2 ref={detailHeading} tabIndex={fromRecords ? -1 : undefined}>{selected.current_display_name && <>{selected.current_display_name} · </>}{selected.plugin_id} · <code>{selected.account_id}</code></h2>
                <PluginAccountCheckin key={selected.account_id + ':' + generation} accountId={selected.account_id} standalone
                  showPlan={tab === 'schedule'} showHistory={tab === 'records'} hostAvailable={index.hostAvailable}
                  onChanged={reloadIndexOnly} />
              </Card>}
              {/* 各 tab 恒挂载、hidden 切换：记录下钻不清掉筛选、已加载页与键盘焦点。 */}
              <div role="tabpanel" id="ck-tab-panel-records" aria-labelledby="ck-tab-tab-records"
                hidden={tab !== 'records' || Boolean(selected)}>
                <Card className="ck-task-panel-wrap">
                  <RecordsTab accounts={accounts} plugins={groups.map(group => group.id).sort()} visible={!selected}
                    pluginContext={activePlugin} onChanged={reloadIndexOnly}
                    initialFilters={{
                      outcome: params.get('outcome') ?? '',
                      from: params.get('from') ?? '',
                      to: params.get('to') ?? '',
                      keyword: params.get('kw') ?? '',
                    }} />
                </Card>
              </div>
              <div role="tabpanel" id="ck-tab-panel-center" aria-labelledby="ck-tab-tab-center"
                hidden={tab !== 'center' || Boolean(selected)}>
                <Card className="ck-task-panel-wrap">
                  <CenterTab index={index} scoped={scoped} filter={activePlugin} monitor={batchMonitor} onChanged={reloadIndexOnly} />
                </Card>
              </div>
              <div role="tabpanel" id="ck-tab-panel-schedule" aria-labelledby="ck-tab-tab-schedule"
                hidden={tab !== 'schedule' || Boolean(selected)}>
                <Card className="ck-task-panel-wrap">
                  <ScheduleTab index={index} scoped={scoped} generation={generation} visible={tab === 'schedule' && !selected && !failed}
                    activePlugin={activePlugin} onSelectPlugin={selectPlugin} onChanged={reloadIndexOnly} />
                </Card>
              </div>
              <div role="tabpanel" id="ck-tab-panel-makeup" aria-labelledby="ck-tab-tab-makeup"
                hidden={tab !== 'makeup' || Boolean(selected)}>
                <Card className="ck-task-panel-wrap">
                  <MakeupTab index={index} scoped={scoped} stale={failed} activePlugin={activePlugin} onChanged={reloadIndexOnly} />
                </Card>
              </div>
            </div>
          </fieldset>}

    {/* 福利兑换码浮卡（A2A v3.7.5 checkin-voucher-card）：无有效活动/离线时自行隐藏，不占布局 */}
    <CheckinVoucherCard />

    {/* 降级口径（蓝图 §6/§10）：A2A 有、AIGX provider 未提供的能力不渲染，页面级一处说明。 */}
    <p className="ck-degrade-note">{t('说明：新手福利、活动福利、成长任务、保活与旅行等能力由提供商插件申报，AIGX 当前部署未提供，故此处不显示。')}</p>
  </div>;
}
