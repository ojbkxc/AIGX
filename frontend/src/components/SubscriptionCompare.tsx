import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from './ui';
import './SubscriptionCompare.css';

export interface ComparePlan {
  id: string;
  name: string;
  price?: number;
  durationText: string;
  quotaText: string;
  resetText: string;
  usageRatioText: string | null;
  upgradeGroup?: string;
}

export interface CompareCell {
  id: string;
  name: string;
  priceText: string;
  duration: string;
  quota: string;
  reset: string;
  usageRatio: string;
  upgradeGroup: string;
}

export const COMPARE_MAX = 3;

/**
 * 纯函数：把套餐格式化成一列对比数据。只做投影，不做任何业务判断。
 */
export function toCompareCell(plan: ComparePlan, priceText: string): CompareCell {
  return {
    id: plan.id,
    name: plan.name,
    priceText,
    duration: plan.durationText,
    quota: plan.quotaText,
    reset: plan.resetText,
    usageRatio: plan.usageRatioText ?? '—',
    upgradeGroup: plan.upgradeGroup || '—',
  };
}

/**
 * 钱包页「套餐对比」：把 2–3 个订阅套餐并排成一张表，只列真实存在的字段。
 * 默认收起，点「对比套餐」才展开；勾选超过 COMPARE_MAX 时提示而不是静默丢弃。
 */
export default function SubscriptionCompare({
  plans,
  priceOf,
}: {
  plans: ComparePlan[];
  priceOf: (plan: ComparePlan) => string;
}): JSX.Element | null {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [warn, setWarn] = useState('');

  const byId = useMemo(() => new Map(plans.map((p) => [p.id, p])), [plans]);
  const cells = useMemo(
    () => picked.map((id) => byId.get(id)).filter((p): p is ComparePlan => Boolean(p)).map((p) => toCompareCell(p, priceOf(p))),
    [picked, byId, priceOf],
  );

  if (plans.length < 2) return null;

  const toggle = (id: string): void => {
    setPicked((prev) => {
      if (prev.includes(id)) {
        setWarn('');
        return prev.filter((x) => x !== id);
      }
      if (prev.length >= COMPARE_MAX) {
        setWarn(t('最多对比 {{n}} 个套餐，请先取消一个。', { n: COMPARE_MAX }));
        return prev;
      }
      setWarn('');
      return [...prev, id];
    });
  };

  return (
    <div className="sub-compare">
      <Button variant="outline" size="sm" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {open ? t('收起对比') : t('对比套餐')}
      </Button>
      {open && (
        <div className="sub-compare-body">
          <div className="sub-compare-picker" role="group" aria-label={t('选择要对比的套餐')}>
            {plans.map((p) => (
              <label key={p.id} className="sub-compare-option">
                <input type="checkbox" checked={picked.includes(p.id)} onChange={() => toggle(p.id)} />
                <span>{p.name}</span>
              </label>
            ))}
          </div>
          {warn && <p role="alert" className="sub-compare-warn">{warn}</p>}
          {cells.length < 2 ? (
            <p className="sub-compare-hint">{t('请至少选择两个套餐进行对比。')}</p>
          ) : (
            <div className="table-wrapper table-wrapper-scroll">
              <table className="dense-table sub-compare-table">
                <thead>
                  <tr>
                    <th>{t('对比项')}</th>
                    {cells.map((c) => <th key={c.id}>{c.name}</th>)}
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>{t('价格')}</td>
                    {cells.map((c) => <td key={c.id}>{c.priceText}</td>)}
                  </tr>
                  <tr>
                    <td>{t('时长')}</td>
                    {cells.map((c) => <td key={c.id}>{c.duration}</td>)}
                  </tr>
                  <tr>
                    <td>{t('订阅配额')}</td>
                    {cells.map((c) => <td key={c.id}>{c.quota}</td>)}
                  </tr>
                  <tr>
                    <td>{t('周期重置')}</td>
                    {cells.map((c) => <td key={c.id}>{c.reset}</td>)}
                  </tr>
                  <tr>
                    <td>{t('用量倍率')}</td>
                    {cells.map((c) => <td key={c.id}>{c.usageRatio}</td>)}
                  </tr>
                  <tr>
                    <td>{t('专属分组')}</td>
                    {cells.map((c) => <td key={c.id}>{c.upgradeGroup}</td>)}
                  </tr>
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
