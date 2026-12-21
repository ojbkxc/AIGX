import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button, Card, EmptyState, SkeletonList, Tabs } from '../../components/ui';
import AsyncCheckinProgress from '../../components/AsyncCheckinProgress';
import PluginAccountCheckin, { fetchCheckinIndex } from '../../components/PluginAccountCheckin';
import type { BatchMonitor } from '../../api/checkinBatch';
import { ProviderRail, type ProviderGroup } from './ProviderRail';
import CenterTab from './CenterTab';
import ScheduleTab from './ScheduleTab';
import MakeupTab from './MakeupTab';
import RecordsTab from './RecordsTab';
import './CheckinCenterPage.css';

export type CheckinIndex = Awaited<ReturnType<typeof fetchCheckinIndex>>;
export type CheckinAccount = CheckinIndex['accounts'][number];
export type CenterTabKey = 'center' | 'schedule' | 'makeup' | 'records';

const TABS: readonly CenterTabKey[] = ['center', 'schedule', 'makeup', 'records'];

/** 旧签到页深链（?tab=history）落到现在唯一的记录视图：records tab。 */
const TAB_ALIASES: Record<string, CenterTabKey> = { history: 'records' };

export function groupByProvider(accounts: CheckinAccount[]): ProviderGroup[] {
  const counts = new Map<string, number>();
  for (const row of accounts) counts.set(row.plugin_id, (counts.get(row.plugin_id) ?? 0) + 1);
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([pluginId, count]) => ({ pluginId, count }));
}

export default function CheckinCenterPage({ batchMonitor }: { batchMonitor?: BatchMonitor } = {}) {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const tabParam = params.get('tab');
  const tab: CenterTabKey = TABS.find(key => key === tabParam)
    ?? (tabParam ? TAB_ALIASES[tabParam] : undefined) ?? 'center';
  const pluginParam = params.get('plugin') ?? 'all';
  const accountId = params.get('account');
  const batchId = params.get('batch');

  const [index, setIndex] = useState<CheckinIndex | null>(null);
  const [failed, setFailed] = useState(false);
  const [generation, reload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    fetchCheckinIndex(controller.signal).then(value => {
      if (!controller.signal.aborted) setIndex(value);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [generation]);

  const update = (patch: Record<string, string | null>) => setParams(current => {
    const next = new URLSearchParams(current);
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) next.delete(key); else next.set(key, value);
    }
    return next;
  }, { replace: true });

  const selectTab = (next: CenterTabKey) => update({ tab: next === 'center' ? null : next, account: null });
  const selectPlugin = (pluginId: string) => update({ plugin: pluginId === 'all' ? null : pluginId, account: null });

  const accounts = index?.accounts ?? [];
  const selected = accountId ? accounts.find(row => row.account_id === accountId) : undefined;
  // 记录 tab 的账号下钻：列表链接随详情打开而卸载，把焦点交给账号标题，
  // 键盘用户不会掉回 body。旧签到页同样只在该视图接管焦点。
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const fromRecords = tab === 'records';
  const selectedAccountId = selected?.account_id;
  useEffect(() => {
    if (fromRecords && selectedAccountId) detailHeading.current?.focus();
  }, [fromRecords, selectedAccountId]);

  // A pinned batch view reads only that job; it is reachable from the records tab or a deep link.
  if (batchId && !accountId) return <div className="checkin-center space-y-4">
    <nav aria-label={t('签到中心')}><Link to="/channels/checkins">{t('返回签到中心')}</Link></nav>
    <h1>{t('签到中心')}</h1>
    <AsyncCheckinProgress monitor={batchMonitor} batchId={batchId} />
  </div>;

  const groups = groupByProvider(accounts);
  const effectivePlugin = pluginParam === 'all' || groups.some(group => group.pluginId === pluginParam) ? pluginParam : 'all';
  const scoped = effectivePlugin === 'all' ? accounts : accounts.filter(row => row.plugin_id === effectivePlugin);

  const tabItems = [
    { key: 'center', label: t('签到中心') },
    { key: 'schedule', label: t('定时签到') },
    { key: 'makeup', label: t('定时补签'), disabled: true },
    { key: 'records', label: t('签到记录') },
  ] as const;

  return <div className="checkin-center space-y-4">
    <nav aria-label={t('供应渠道')} className="checkin-center-breadcrumb">
      <Link to="/channels">{t('供应渠道')}</Link> / <span>{t('签到中心')}</span>
    </nav>
    <header className="checkin-center-head">
      <h1>{t('签到中心')}</h1>
      <Button variant="outline" size="sm" onClick={() => reload(n => n + 1)}>{t('刷新')}</Button>
    </header>
    <p className="checkin-center-note">{t('仅管理员管理上游账号的签到，与客户每日领额度签到完全分离。')}</p>
    <Tabs items={tabItems.map(item => ({ ...item }))} active={tab} onChange={selectTab}
      ariaLabel={t('签到中心')} idPrefix="checkin-center" />
    {failed ? <EmptyState variant="error" message={t('无法读取上游签到状态。')}
      action={<Button variant="outline" size="sm" onClick={() => reload(n => n + 1)}>{t('重新读取签到状态')}</Button>} />
      : !index ? <SkeletonList rows={3} /> : accounts.length === 0 ? <EmptyState variant="guide"
        title={t('暂无上游签到账号')}
        hint={t('在「账号」页绑定插件供应账号后，这里会显示每个账号的签到能力、计划与记录。')}
        footer={<Link className="checkin-center-empty-link" to="/channels?tab=provider-accounts">{t('前往账号页')}</Link>}
        />
        : <div className="checkin-center-body">
          <ProviderRail groups={groups} total={accounts.length} active={effectivePlugin} onSelect={selectPlugin} />
          <div className="checkin-center-panel">
            {selected ? <Card>
              <nav aria-label={t('返回')}><Link to={tab === 'center' ? '/channels/checkins' : `/channels/checkins?tab=${tab}`}>{tab === 'records' ? t('返回签到记录') : t('返回签到中心')}</Link></nav>
              <h2 ref={detailHeading} tabIndex={fromRecords ? -1 : undefined}>{selected.plugin_id} · <code>{selected.account_id}</code></h2>
              <PluginAccountCheckin key={selected.account_id} accountId={selected.account_id} standalone
                showPlan={tab === 'schedule'} showHistory={tab === 'records'} hostAvailable={index.hostAvailable} />
            </Card> : null}
            {/* 各 tab 恒挂载、hidden 切换：下钻账号不清掉记录列表的筛选与已加载页 */}
            <div hidden={tab !== 'records' || Boolean(selected)}>
              <Card>
                <RecordsTab plugins={groups.map(group => group.pluginId)} visible={!selected} />
              </Card>
            </div>
            <div hidden={tab !== 'center' || Boolean(selected)}>
              <Card>
                <CenterTab index={index} scoped={scoped} filter={effectivePlugin} monitor={batchMonitor} />
              </Card>
            </div>
            <div hidden={tab !== 'schedule' || Boolean(selected)}>
              <Card>
                <ScheduleTab index={index} scoped={scoped} />
              </Card>
            </div>
            <div hidden={tab !== 'makeup' || Boolean(selected)}>
              <Card>
                <MakeupTab accounts={scoped} />
              </Card>
            </div>
          </div>
        </div>}
  </div>;
}
