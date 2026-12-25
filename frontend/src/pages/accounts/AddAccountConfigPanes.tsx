import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Globe,
  Info,
  KeyRound,
  Layers,
  RefreshCw,
  Shield,
  SlidersHorizontal,
  UserRound,
} from 'lucide-react';
import Switch from '../../components/ui/Switch';
import AccountRpmPolicy from './AccountRpmPolicy';
import AccountUsageDetail from './AccountUsageDetail';
import AccountUsageSchedule from './AccountUsageSchedule';
import { ProxyForm } from './shared/ProxyForm';
import { LimiterSection } from './shared/LimiterSection';
import { dirtyPaneFlags, USER_AGENT_PRESETS, type PreCreateSettingsDraft } from './addwizard/preCreateSettings';
import type { Account } from './types';
import './AddAccountA2aDialog.css';

const LEGACY_PANE_LABELS = ['基本设置', '模型目录', '转发行为', '查询设置', '限流', '网络'] as const;
const A2A_PANE_LABELS = ['登录与凭证', '模型列表', '转发行为', '查询设置', '限制器', '网络'] as const;

const PANE_ICONS = [KeyRound, Layers, SlidersHorizontal, RefreshCw, Shield, Globe] as const;

const PANE_DESCRIPTIONS = [
  '选择登录方式并填写对应凭证。',
  '管理该提供商的模型启用状态；新发现模型默认不自动启用，可按需勾选。',
  '预设账号启用状态、失败换号策略、并发上限及自定义 User-Agent。',
  '预设自动余额刷新间隔、失败重试次数及查询凭证。',
  '创建时即可配置余额或本地用量保护规则。',
  '设置当前账号访问上游时使用的出网代理。',
] as const;

const PANE_SCOPES = [
  '必填项与凭证',
  '提供商级模型列表',
  '账号初始设置',
  '账号初始设置',
  '账号初始设置',
  '账号初始设置',
] as const;

/** Keep discovery/form drafts mounted, but create no per-account API target before the server receipt. */
export default function AddAccountConfigPanes({
  account,
  disabled,
  onSaving,
  children,
  models,
  preCreateDraft,
  onChangePreCreateDraft,
  providerLabel,
  useA2aPaneLabels = false,
  activePaneOverride,
  onActivePaneChange,
}: {
  account: Account | null;
  disabled: boolean;
  onSaving: (busy: boolean) => void;
  children: ReactNode;
  models: ReactNode;
  preCreateDraft?: PreCreateSettingsDraft;
  onChangePreCreateDraft?: (next: PreCreateSettingsDraft) => void;
  /** 左栏底部上下文显示的提供商名称（对齐 A2A `.acct-dlg-rail-context`） */
  providerLabel?: string;
  /** 为 true 时使用 A2A 原版分栏标题（登录与凭证 / 模型列表 / 转发行为 / 查询设置 / 限制器 / 网络） */
  useA2aPaneLabels?: boolean;
  /** 外部强制切换分栏（例如提交前校验失败时跳转至对应分栏） */
  activePaneOverride?: number | null;
  /** 切换分栏时通知外部（例如清除 override） */
  onActivePaneChange?: (index: number) => void;
}) {
  const { t } = useTranslation();
  const [active, setActive] = useState(0);
  const [modelsOpened, setModelsOpened] = useState(false);
  const [saving, setSaving] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const markSaving = useCallback((busy: boolean) => { setSaving(busy); onSaving(busy); }, [onSaving]);
  const ref = useRef<Array<HTMLButtonElement | null>>([]);
  const prefix = useId();
  const blocked = disabled || saving;
  const labels = useA2aPaneLabels ? A2A_PANE_LABELS : LEGACY_PANE_LABELS;

  useEffect(() => {
    if (
      activePaneOverride !== null
      && activePaneOverride !== undefined
      && activePaneOverride >= 0
      && activePaneOverride < labels.length
    ) {
      if (activePaneOverride === 1) setModelsOpened(true);
      setActive(activePaneOverride);
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
    }
  }, [activePaneOverride, labels.length]);

  const change = (index: number) => {
    if (blocked) return;
    if (index === 1) setModelsOpened(true);
    setActive(index);
    onActivePaneChange?.(index);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };

  const route = account?.pre_enroll_account_id;
  const before = <p className="pa-muted">{t('创建账号后，此处才可读取和配置该账号的策略。')}</p>;
  const editable = !!preCreateDraft && !!onChangePreCreateDraft && !account;
  const dirty = editable && preCreateDraft ? dirtyPaneFlags(preCreateDraft) : [false, false, false, false, false, false];
  const patch = (part: Partial<PreCreateSettingsDraft>) => {
    if (preCreateDraft && onChangePreCreateDraft) onChangePreCreateDraft({ ...preCreateDraft, ...part });
  };

  const showRpmWait = Number(preCreateDraft?.maxRpm || '0') > 0;
  const paneTitle = useA2aPaneLabels ? t(A2A_PANE_LABELS[active]) : t(LEGACY_PANE_LABELS[active]);

  return (
    <div className="acct-dlg">
      <aside className="acct-dlg-rail" aria-label={t('添加账号分组')}>
        <div className="acct-dlg-nav-label">{t('添加设置')}</div>
        <div className="acct-dlg-nav" role="tablist" aria-label={t('账号配置')} aria-orientation="vertical">
          {labels.map((label, i) => {
            const Icon = PANE_ICONS[i];
            return (
              <button
                key={label}
                type="button"
                role="tab"
                ref={el => { ref.current[i] = el; }}
                aria-selected={active === i}
                aria-controls={`${prefix}-panel-${i}`}
                id={`${prefix}-tab-${i}`}
                tabIndex={i === active ? 0 : -1}
                disabled={blocked && active !== i}
                className="acct-dlg-nav-item"
                title={t(label)}
                onClick={() => change(i)}
                onKeyDown={event => {
                  const len = labels.length;
                  const next = event.key === 'ArrowLeft' || event.key === 'ArrowUp'
                    ? (i + len - 1) % len
                    : event.key === 'ArrowRight' || event.key === 'ArrowDown'
                      ? (i + 1) % len
                      : event.key === 'Home'
                        ? 0
                        : event.key === 'End'
                          ? len - 1
                          : null;
                  if (next === null || blocked) return;
                  event.preventDefault();
                  change(next);
                  ref.current[next]?.focus();
                }}
              >
                <span className="acct-dlg-nav-icon" aria-hidden="true">
                  <Icon size={15} />
                </span>
                <span className="acct-dlg-nav-text">{t(label)}</span>
                {dirty[i] && (
                  <span className="acct-dlg-dirty-dot" aria-label={t('已调整设置')} />
                )}
              </button>
            );
          })}
        </div>
        {providerLabel && (
          <div className="acct-dlg-rail-context">
            <strong>
              <UserRound size={14} aria-hidden="true" />
              <span>{providerLabel}</span>
            </strong>
            <p>{t('所有设置会在保存时一并生效')}</p>
          </div>
        )}
      </aside>

      <div className="acct-dlg-main">
        <div className="acct-dlg-pane-head">
          <div>
            <h3>{paneTitle}</h3>
            <p>{t(PANE_DESCRIPTIONS[active])}</p>
          </div>
          <span className="acct-dlg-scope">
            <SlidersHorizontal size={13} aria-hidden="true" />
            {t(PANE_SCOPES[active])}
          </span>
        </div>

        <div ref={scrollRef} className="acct-dlg-scroll">
          <div className="acct-dlg-pane">
            {labels.map((label, i) => (
              <section
                key={label}
                role="tabpanel"
                aria-labelledby={`${prefix}-tab-${i}`}
                id={`${prefix}-panel-${i}`}
                hidden={active !== i}
              >
                {i === 0 && children}
                {i === 1 && modelsOpened && models}

                {active === i && i === 2 && (editable && preCreateDraft ? (
                  <>
                    <div className="acct-dlg-group-wrap">
                      <div className="acct-dlg-group-label">{t('转发行为')}</div>
                      <div className="acct-dlg-group">
                        <div className="acct-dlg-row">
                          <div className="acct-dlg-row-text">
                            <span className="acct-dlg-row-title">{t('启用账号')}</span>
                            <span className="acct-dlg-row-desc">{t('关闭后不参与转发，余额查询不受影响。')}</span>
                          </div>
                          <Switch
                            id={`${prefix}-enabled`}
                            ariaLabel={t('启用账号')}
                            checked={preCreateDraft.enabled}
                            disabled={blocked}
                            onChange={next => patch({ enabled: next })}
                          />
                        </div>
                        <div className="acct-dlg-row">
                          <div className="acct-dlg-row-text">
                            <span className="acct-dlg-row-title">{t('失败后允许换号')}</span>
                            <span className="acct-dlg-row-desc">{t('关闭后，该账号转发失败时返回本次错误，不再顺延其他账号。禁用、无凭证和限制器等保护仍生效。')}</span>
                          </div>
                          <Switch
                            id={`${prefix}-route-skip`}
                            ariaLabel={t('失败后允许换号')}
                            checked={preCreateDraft.allowRouteSkip}
                            disabled={blocked}
                            onChange={next => patch({ allowRouteSkip: next })}
                          />
                        </div>
                        <div className="acct-dlg-row">
                          <div className="acct-dlg-row-text">
                            <label htmlFor={`${prefix}-priority`} className="acct-dlg-row-title">{t('优先级')}</label>
                            <span className="acct-dlg-row-desc">{t('数值越小越优先参与调度。')}</span>
                          </div>
                          <input
                            id={`${prefix}-priority`}
                            className="pa-input acct-dlg-num"
                            type="number"
                            value={preCreateDraft.priority}
                            placeholder="0"
                            disabled={blocked}
                            onChange={e => patch({ priority: e.currentTarget.value })}
                          />
                        </div>
                        <div className="acct-dlg-row">
                          <div className="acct-dlg-row-text">
                            <label htmlFor={`${prefix}-conc`} className="acct-dlg-row-title">{t('并发上限')}</label>
                            <span className="acct-dlg-row-desc">{t('达到上限后，将请求交给其他账号。')}</span>
                          </div>
                          <input
                            id={`${prefix}-conc`}
                            className="pa-input acct-dlg-num"
                            type="number"
                            min={0}
                            max={999}
                            value={preCreateDraft.maxConcurrent}
                            placeholder="0"
                            disabled={blocked}
                            onChange={e => patch({ maxConcurrent: e.currentTarget.value })}
                          />
                        </div>
                        <div className="acct-dlg-row">
                          <div className="acct-dlg-row-text">
                            <label htmlFor={`${prefix}-rpm`} className="acct-dlg-row-title">{t('请求速率上限（RPM）')}</label>
                            <span className="acct-dlg-row-desc">{t('每分钟最多发出的请求数（60 秒滑动窗口）；超速时优先切换其他账号，全满后排队等待。')}</span>
                          </div>
                          <input
                            id={`${prefix}-rpm`}
                            className="pa-input acct-dlg-num"
                            type="number"
                            min={0}
                            max={600}
                            value={preCreateDraft.maxRpm}
                            placeholder="0"
                            disabled={blocked}
                            onChange={e => patch({ maxRpm: e.currentTarget.value })}
                          />
                        </div>
                        {showRpmWait && (
                          <div className="acct-dlg-row">
                            <div className="acct-dlg-row-text">
                              <label htmlFor={`${prefix}-rpm-wait`} className="acct-dlg-row-title">{t('超速最长等待（秒）')}</label>
                              <span className="acct-dlg-row-desc">{t('可用账号均达速率上限时的最长排队时长；填 0 表示不等待，直接返回 429。')}</span>
                            </div>
                            <input
                              id={`${prefix}-rpm-wait`}
                              className="pa-input acct-dlg-num"
                              type="number"
                              min={0}
                              max={120}
                              value={preCreateDraft.rpmWaitSeconds}
                              placeholder="0"
                              disabled={blocked}
                              onChange={e => patch({ rpmWaitSeconds: e.currentTarget.value })}
                            />
                          </div>
                        )}
                      </div>
                    </div>
                    <p className="acct-dlg-hint">{t('0 = 不限')}</p>

                    <div className="acct-dlg-group-wrap">
                      <div className="acct-dlg-group-label">{t('请求标识')}</div>
                      <div className="acct-dlg-group">
                        <div className="acct-dlg-block">
                          <label htmlFor={`${prefix}-ua-preset`}>{t('User-Agent 预设')}</label>
                          <select
                            id={`${prefix}-ua-preset`}
                            className="pa-input"
                            value={USER_AGENT_PRESETS.some(p => p.value === preCreateDraft.userAgent) ? preCreateDraft.userAgent : ''}
                            disabled={blocked}
                            onChange={e => patch({ userAgent: e.currentTarget.value })}
                          >
                            {USER_AGENT_PRESETS.map(p => <option key={p.label} value={p.value}>{t(p.label)}</option>)}
                          </select>
                        </div>
                        <div className="acct-dlg-block">
                          <label htmlFor={`${prefix}-ua-custom`}>User-Agent</label>
                          <input
                            id={`${prefix}-ua-custom`}
                            className="pa-input"
                            type="text"
                            value={preCreateDraft.userAgent}
                            disabled={blocked}
                            placeholder="Mozilla/5.0 …"
                            onChange={e => patch({ userAgent: e.currentTarget.value })}
                          />
                          <span className="acct-dlg-row-desc">
                            {t('用于当前账号的对话、余额查询、模型拉取、模型测试、签到及凭证刷新等上游请求。留空使用提供商默认值；可选预置或直接填写。')}
                          </span>
                        </div>
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="acct-dlg-group-wrap">
                    <div className="acct-dlg-group-label">{t('转发行为')}</div>
                    <div className="acct-dlg-group">
                      <div className="acct-dlg-block">
                        {route && account ? (
                          <a
                            className="pa-link"
                            target="_blank"
                            rel="noopener noreferrer"
                            href={`/routing?${new URLSearchParams({ tab: 'plugins', account: route })}`}
                          >
                            {t('前往插件路由配置本渠道的账号顺序')}
                          </a>
                        ) : (
                          <p>{t('此账号未关联模型目录，不能用于渠道派发顺序。')}</p>
                        )}
                        <p className="pa-muted">{t('账号列表顺序不会自动改变真实请求的路由。')}</p>
                      </div>
                    </div>
                  </div>
                ))}

                {active === i && i === 3 && (account ? (
                  <>
                    <AccountUsageDetail account={account} disabled={blocked || account.status !== 'active' || !account.credential.present} />
                    <AccountUsageSchedule account={account} disabled={blocked} onSaving={markSaving} />
                  </>
                ) : editable && preCreateDraft ? (
                  <>
                    <div className="acct-dlg-group-wrap">
                      <div className="acct-dlg-group-label">{t('余额查询')}</div>
                      <div className="acct-dlg-group">
                        <div className="acct-dlg-row">
                          <div className="acct-dlg-row-text">
                            <span className="acct-dlg-row-title">{t('创建后开启定时用量/余额查询')}</span>
                            <span className="acct-dlg-row-desc">{t('按设定周期自动刷新余额与用量快照。')}</span>
                          </div>
                          <Switch
                            id={`${prefix}-usage-enabled`}
                            ariaLabel={t('创建后开启定时用量/余额查询')}
                            checked={(preCreateDraft.usageQuery?.interval_seconds ?? 0) > 0}
                            disabled={blocked}
                            onChange={next => patch({
                              usageQuery: next
                                ? { ...(preCreateDraft.usageQuery ?? {}), interval_seconds: preCreateDraft.usageQuery?.interval_seconds || 3600 }
                                : null,
                            })}
                          />
                        </div>
                        {(preCreateDraft.usageQuery?.interval_seconds ?? 0) > 0 && (
                          <div className="acct-dlg-row">
                            <div className="acct-dlg-row-text">
                              <label htmlFor={`${prefix}-usage-interval`} className="acct-dlg-row-title">{t('查询间隔（秒）')}</label>
                              <span className="acct-dlg-row-desc">{t('最小 30 秒，默认 3600 秒（1 小时）。')}</span>
                            </div>
                            <input
                              id={`${prefix}-usage-interval`}
                              className="pa-input acct-dlg-num"
                              type="number"
                              min={30}
                              max={86400}
                              value={preCreateDraft.usageQuery?.interval_seconds ?? 3600}
                              disabled={blocked}
                              onChange={e => patch({
                                usageQuery: {
                                  ...(preCreateDraft.usageQuery ?? {}),
                                  interval_seconds: Number(e.currentTarget.value),
                                },
                              })}
                            />
                          </div>
                        )}
                        <div className="acct-dlg-row">
                          <div className="acct-dlg-row-text">
                            <label htmlFor={`${prefix}-usage-timeout`} className="acct-dlg-row-title">{t('整轮查询时限（秒）')}</label>
                            <span className="acct-dlg-row-desc">{t('单次用量/余额查询的最长等待时间（15～180 秒）。')}</span>
                          </div>
                          <input
                            id={`${prefix}-usage-timeout`}
                            className="pa-input acct-dlg-num"
                            type="number"
                            min={15}
                            max={180}
                            placeholder="60"
                            value={preCreateDraft.usageQuery?.timeout_seconds ?? ''}
                            disabled={blocked}
                            onChange={e => {
                              const raw = e.currentTarget.value;
                              patch({
                                usageQuery: {
                                  ...(preCreateDraft.usageQuery ?? {}),
                                  timeout_seconds: raw === '' ? undefined : Number(raw),
                                },
                              });
                            }}
                          />
                        </div>
                        <div className="acct-dlg-row">
                          <div className="acct-dlg-row-text">
                            <label htmlFor={`${prefix}-usage-retry`} className="acct-dlg-row-title">{t('失败重试次数')}</label>
                            <span className="acct-dlg-row-desc">{t('查询失败后自动重试的次数（0～10）。')}</span>
                          </div>
                          <input
                            id={`${prefix}-usage-retry`}
                            className="pa-input acct-dlg-num"
                            type="number"
                            min={0}
                            max={10}
                            placeholder="0"
                            value={preCreateDraft.usageQuery?.retry_count ?? ''}
                            disabled={blocked}
                            onChange={e => {
                              const raw = e.currentTarget.value;
                              patch({
                                usageQuery: {
                                  ...(preCreateDraft.usageQuery ?? {}),
                                  retry_count: raw === '' ? undefined : Number(raw),
                                },
                              });
                            }}
                          />
                        </div>
                        <div className="acct-dlg-row">
                          <div className="acct-dlg-row-text">
                            <label htmlFor={`${prefix}-usage-low-bal`} className="acct-dlg-row-title">{t('低余额告警阈值')}</label>
                            <span className="acct-dlg-row-desc">{t('低于此阈值时触发低余额提醒。')}</span>
                          </div>
                          <input
                            id={`${prefix}-usage-low-bal`}
                            className="pa-input acct-dlg-num"
                            type="number"
                            min={0}
                            step="any"
                            placeholder="0"
                            value={preCreateDraft.usageQuery?.low_balance_threshold ?? ''}
                            disabled={blocked}
                            onChange={e => {
                              const raw = e.currentTarget.value;
                              patch({
                                usageQuery: {
                                  ...(preCreateDraft.usageQuery ?? {}),
                                  low_balance_threshold: raw === '' ? undefined : Number(raw),
                                },
                              });
                            }}
                          />
                        </div>
                        <div className="acct-dlg-block">
                          <label htmlFor={`${prefix}-usage-cred-mode`}>{t('查询凭证模式')}</label>
                          <select
                            id={`${prefix}-usage-cred-mode`}
                            className="pa-input"
                            value={preCreateDraft.usageQuery?.credential_mode ?? 'default'}
                            disabled={blocked}
                            onChange={e => {
                              const mode = e.currentTarget.value;
                              patch({
                                usageQuery: {
                                  ...(preCreateDraft.usageQuery ?? {}),
                                  credential_mode: mode,
                                  ...(mode !== 'custom' ? { credential_value: undefined } : {}),
                                },
                              });
                            }}
                          >
                            <option value="default">{t('复用账号登录凭证')}</option>
                            <option value="custom">{t('使用独立查询凭证')}</option>
                          </select>
                        </div>
                        {preCreateDraft.usageQuery?.credential_mode === 'custom' && (
                          <div className="acct-dlg-block">
                            <label htmlFor={`${prefix}-usage-cred-val`}>{t('独立查询凭证')}</label>
                            <input
                              id={`${prefix}-usage-cred-val`}
                              className="pa-input"
                              type="password"
                              autoComplete="off"
                              value={preCreateDraft.usageQuery?.credential_value ?? ''}
                              disabled={blocked}
                              onChange={e => patch({
                                usageQuery: {
                                  ...(preCreateDraft.usageQuery ?? {}),
                                  credential_value: e.currentTarget.value,
                                },
                              })}
                            />
                          </div>
                        )}
                      </div>
                    </div>
                    <p className="acct-dlg-group-note">
                      <Info size={14} aria-hidden="true" />
                      <span>{t('余额读数也是限制器余额规则的数据来源。')}</span>
                    </p>
                  </>
                ) : before)}

                {active === i && i === 4 && (account && route ? (
                  <AccountRpmPolicy account={account} disabled={blocked} onSaving={markSaving} />
                ) : account ? (
                  <p>{t('请先关联模型目录，再配置原生账号 RPM 策略。')}</p>
                ) : editable && preCreateDraft ? (
                  <div className="acct-dlg-group-wrap">
                    <div className="acct-dlg-group-label">{t('限制器')}</div>
                    <div className="acct-dlg-group">
                      <div className="acct-dlg-block">
                        <LimiterSection
                          rules={preCreateDraft.limiters}
                          disabled={blocked}
                          onChange={rules => patch({ limiters: rules })}
                        />
                      </div>
                    </div>
                  </div>
                ) : before)}

                {active === i && i === 5 && (editable && preCreateDraft ? (
                  <div className="acct-dlg-group-wrap">
                    <div className="acct-dlg-group-label">{t('出网代理')}</div>
                    <div className="acct-dlg-group">
                      <div className="acct-dlg-block">
                        <ProxyForm
                          value={preCreateDraft.proxy ?? { mode: 'direct' }}
                          disabled={blocked}
                          onChange={proxy => patch({ proxy })}
                        />
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="acct-dlg-group-wrap">
                    <div className="acct-dlg-group-label">{t('网络')}</div>
                    <div className="acct-dlg-group">
                      <div className="acct-dlg-block">
                        <a className="pa-link" href="/routing?tab=proxy" target="_blank" rel="noopener noreferrer">
                          {t('管理网络代理池')}
                        </a>
                        <p className="pa-muted">{t('此入口不会更改当前账号的代理绑定。')}</p>
                      </div>
                    </div>
                  </div>
                ))}
              </section>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
