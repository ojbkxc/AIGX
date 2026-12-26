import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import Button from '../../components/ui/Button';
import AccountQuotaWindows from './AccountQuotaWindows';
import AccountUsageHistory from './AccountUsageHistory';
import {readQuotaWindows} from './readQuotaWindows';
import type { Account } from './types';

/**
 * 账号设置弹窗里「AIGX 后端没有对应能力」的只读页（对照 A2A accounts-settings-dialog 的
 * 代理 / 限流 / 用量窗口 / 导出 分组）。
 *
 * 原则：**缺后端能力就只读说明，不伪造操作**。每个页都写清「现在能做什么、为什么这里不能
 * 做、该去哪儿做」，不摆一个点了没反应的表单。
 */

/** 限流页：A2A 有按模型的条件规则；AIGX 仅支持原生对话实际尝试数的 RPM 策略。 */
export default function AccountLimiterPane() {
  const { t } = useTranslation();
  return (
    <section className="pa-settings" aria-label={t('限流')}>
      <h3>{t('限流')}</h3>
      <p>{t('按模型限流（RPM / TPM / 并发 / 余额阈值等条件规则）AIGX 尚无保存接口，这里不提供设置。')}</p>
      <p><Link className="pa-link" to="/routing?tab=plugins">{t('前往插件路由配置账号顺序')}</Link></p>
    </section>
  );
}

/** 代理页：A2A 有账号级代理表单；AIGX 没有账号级代理字段。 */
export function AccountProxyPane({ account }: { account: Account }) {
  const { t } = useTranslation();
  const lock = account.source_lock;
  return (
    <section className="pa-settings" aria-label={t('代理')}>
      <h3>{t('代理')}</h3>
      <dl className="pa-row-detail">
        <div><dt>{t('账号级出网代理')}</dt><dd>{t('尚未支持')}</dd></div>
        <div><dt>{t('当前生效')}</dt><dd>{t('由插件运行时决定，AIGX 无法读取或覆盖该账号的出网代理')}</dd></div>
      </dl>
      <p>
        <Link className="pa-link" to="/routing?tab=proxy">{t('管理网络代理池')}</Link>
        {' · '}{t('当前后端没有账号级代理字段，此处不绑定账号；插件运行时也无法验证此账号是否经过指定代理。')}
      </p>
      <p className="pa-muted">
        {t('来源插件')}：<code>{lock.id}@{lock.version}</code>
        {' · '}{t('若需要为单个账号指定代理，请在该插件自身的配置里设置。')}
      </p>
    </section>
  );
}

export type UsageWindow = { key: string; label: string; value: string };

/** 把后端读数里的额度字段读成「标签 → 值」；读不到就不显示这一档，绝不补 0。 */
export function usageWindowsOf(
  usage: Record<string, unknown> | undefined,
  t: (key: string) => string,
): UsageWindow[] {
  if (!usage || typeof usage !== 'object') return [];
  const num = (value: unknown): number | undefined => {
    let v = value;
    if (typeof v === 'string' && v.length <= 32 && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v)) v = Number(v);
    return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  };
  const out: UsageWindow[] = [];
  const push = (key: string, label: string, value: unknown): void => {
    const n = num(value);
    if (n !== undefined) out.push({ key, label: t(label), value: String(n) });
  };
  push('balance', '余额', usage.balance);
  push('remaining', '剩余', usage.remaining ?? usage.totalLeft ?? usage.available);
  push('used', '已用', usage.used);
  push('limit', '总额', usage.limit);
  return out;
}

/** 用量窗口页：只读展示该账号最近一次读数里真实给出的额度字段。 */
export function AccountUsageWindowPane({ account, usage, reason, readStatus = 'ready', onReload }: {
  account: Account;
  usage?: Record<string, unknown>;
  reason?: string;
  readStatus?: 'loading' | 'ready' | 'error';
  onReload?: () => void;
}) {
  const { t } = useTranslation();
  const windows = usageWindowsOf(usage, t);
  const periods = readQuotaWindows(usage?.windows);
  const unit = typeof usage?.unit === 'string' ? usage.unit : undefined;
  return (
    <section className="pa-settings" aria-label={t('用量窗口')}>
      <h3>{t('用量窗口')}</h3>
      <p>{t('仅显示上次单账号查询保存的读数。各窗口可能重叠，不作合计；重新读取不会请求上游。')}</p>
      {onReload && <button type="button" className="btn btn-secondary" disabled={readStatus === 'loading'} onClick={onReload}>{t('重新读取')}</button>}
      {readStatus === 'loading' ? <p role="status">{t('读取中…')}</p>
        : readStatus === 'error' ? <p role="alert">{t('读取失败，请稍后重试。')}</p> : windows.length > 0 || periods.length > 0 ? (
        <>
        <dl className="pa-row-detail">
          {windows.map(item => <div key={item.key}><dt>{item.label}</dt><dd>{item.value}</dd></div>)}
          {unit && <div><dt>{t('单位')}</dt><dd>{unit}</dd></div>}
        </dl>
        <AccountQuotaWindows rows={periods}/></>
      ) : (
        <p className="pa-muted">
          {reason ? `${t('暂不支持')} · ${reason}` : t('还没有该账号的额度读数；在「查询」页执行一次「余额 / 用量查询」。')}
        </p>
      )}
      <AccountUsageHistory account={account} />
      <p className="pa-muted">{account.provider} · <code>{account.id}</code></p>
    </section>
  );
}

/** 导出页：元数据导出（批量条）+ 服务端 export-files / reveal-credentials（accounts-api 契约）。 */
export function AccountExportPane({ account, onExport, onReveal }: {
  account: Account;
  onExport?: (account: Account) => void;
  onReveal?: (account: Account) => void;
}) {
  const { t } = useTranslation();
  return (
    <section className="pa-settings" aria-label={t('导出')}>
      <h3>{t('导出')}</h3>
      <dl className="pa-row-detail">
        <div><dt>{t('账号元数据导出')}</dt><dd>{t('可用：在账号列表勾选后，用批量条上的「导出已选账号信息（不含凭据）」')}</dd></div>
        <div><dt>{t('服务端导出接口')}</dt><dd>{t('可用：导出单个账号文件（含服务端已保存的凭据，需二次确认）')}</dd></div>
        <div><dt>{t('查看凭据')}</dt><dd>{t('可用：查看服务端保存的凭据明文（先探测再确认，明文只在弹窗里显示）')}</dd></div>
      </dl>
      <div className="pa-login-actions">
        <Button size="sm" variant="outline" disabled={!onExport} onClick={() => onExport?.(account)}>{t('导出账号')}</Button>
        <Button size="sm" variant="outline" disabled={!onReveal} onClick={() => onReveal?.(account)}>{t('查看凭据')}</Button>
      </div>
      <p className="pa-muted">{t('导出文件包含登录凭证，可直接用于登录。请妥善保管，不要外传或上传到公共位置。')}</p>
    </section>
  );
}
