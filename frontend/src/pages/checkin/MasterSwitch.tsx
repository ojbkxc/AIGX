import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Switch } from '../../components/ui';
import { updateCheckinSettings, type CheckinSettings } from '../../api/checkinSettings';
import type { CheckinIndex } from './types';

/**
 * 「定时签到」tab 顶部的自动执行总控（照 A2A ScheduleTab 的 ck-sched-master-pill）。
 *
 * 三态：
 *   - 执行中 / 已暂停：只反映后端 auto master switch（default 开启）；
 *   - 关闭后：后台按计划派发全部停摆，但手动单签、批量执行与平台级计划单独
 *     启停不受影响 —— 所以副文案必须写清楚「不影响手动」。
 *
 * 切换用 PUT /api/plugins/checkins/settings。切换失败不伪造新状态：保持旧值、
 * 给出错误。settings 缺省（老后端）视为开启。
 */
export default function CheckinMasterSwitch({ index, onChanged }: {
  index: CheckinIndex;
  onChanged?: (settings: CheckinSettings) => void;
}) {
  const { t } = useTranslation();
  const [settings, setSettings] = useState<CheckinSettings>(index.settings ?? { auto_enabled: true, updated_utc_ms: 0 });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const inflight = useRef<AbortController | null>(null);
  // 轮询和保存可交错返回，旧索引不能覆盖已确认的设置。
  useEffect(() => {
    const next = index.settings;
    if (next) setSettings(current => next.updated_utc_ms >= current.updated_utc_ms ? next : current);
  }, [index.settings]);
  useEffect(() => () => inflight.current?.abort(), []);

  const toggle = async (next: boolean) => {
    if (inflight.current) return;
    const controller = new AbortController();
    inflight.current = controller;
    setBusy(true);
    setNotice('');
    try {
      const saved = await updateCheckinSettings(controller.signal, next);
      if (controller.signal.aborted) return;
      setSettings(current => saved.updated_utc_ms >= current.updated_utc_ms ? saved : current);
      onChanged?.(saved);
    } catch (error) {
      if (controller.signal.aborted) return;
      const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined;
      setNotice(status === 401 || status === 403
        ? t('权限不足：仅管理员可以切换自动签到总开关。')
        : t('切换未确认，请刷新后核对。'));
    } finally {
      if (!controller.signal.aborted) {
        inflight.current = null;
        setBusy(false);
      }
    }
  };

  const enabled = settings.auto_enabled;
  return <div className="ck-sched-master">
    <Switch checked={enabled} disabled={busy} ariaLabel={t('自动执行总开关')}
      onChange={(next) => void toggle(next)} />
    <div className="ck-sched-master-meta">
      <Badge tone={enabled ? 'success' : 'neutral'}>{enabled ? t('自动执行已开启') : t('已暂停')}</Badge>
      <span className="ck-sched-master-hint">
        {enabled
          ? t('按下方计划自动派发签到；点击开关可暂停。')
          : t('已暂停：不再按计划自动执行；手动单签与批量执行不受影响。')}
      </span>
    </div>
    {notice && <p role="alert" className="ck-warn">{notice}</p>}
  </div>;
}
