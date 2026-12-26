import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import { displayName } from './mappers';
import { apiExport } from './settings/apiAccess';
import type { AccountConfigPatch, SaveAccountConfig } from './configTypes';
import LimiterSection from './shared/LimiterSection';
import ProxyForm from './shared/ProxyForm';
import type { Account } from './types';
import { AccountUsageWindowPane } from './AccountSettingsPanes';
import BasicSettingsPane from './settings/BasicSettingsPane';
import CredentialSettingsPane from './settings/CredentialSettingsPane';
import ExportSettingsPane from './settings/ExportSettingsPane';
import LimiterRpmPane from './settings/LimiterRpmPane';
import ProviderSettingsPane from './settings/ProviderSettingsPane';
import RevealCredentialsModal from './settings/RevealCredentialsModal';
import UsageSettingsPane from './settings/UsageSettingsPane';
import type { SettingsDraft, SettingsTabId } from './settings/draft';
import {
  FIELD_TAB,
  buildConfigChanges,
  concurrencyDefaultOf,
  dirtyTabsOf,
  draftFromAccount,
  isNewerSettingsReceipt,
  verifySavedFields,
} from './settings/draft';
import { ensureSettingsI18n, translateWithVars } from './settings/settingsI18n';
import './accounts.css';

export type AccountSettingsDialogProps = {
  account: Account | null;
  pending: boolean;
  /** 已有自定义分组（供输入建议，不强制选择）。 */
  groups?: string[];
  onClose: () => void;
  /** 兼容旧调用方：当仅备注/分组变更且默认 PATCH 接口不可用时回调。 */
  onSaveMeta: (account: Account, label: string, group: string) => void;
  /** 页面级顺序保存（先存备注/分组、再用回执执行启停）；传入且改动仅限这三项时优先调用。 */
  onSaveSettings?: (account: Account, label: string, group: string, enabled: boolean) =>
    Promise<{ ok: true; account: Account } | { ok: false; message: string; account?: Account }>;
  onLogin: (account: Account) => void;
  onRenew: (account: Account) => void;
  onRevoke: (account: Account) => void;
  /** 物理删除账号（不可恢复）；不传就不渲染删除入口。 */
  onDelete?: (account: Account) => void;
  onLinkCatalog: (account: Account) => void;
  /** A2A 设置「基本信息」里的启用开关（AIGX 走 /enable 与 /disable）。 */
  onSaveEnabled?: (account: Account, enabled: boolean) => void | Promise<void>;
  /** 跨分区配置保存并回执确认后通知父级刷新。 */
  onSaved?: (account: Account) => void;
  /** 页面侧导出回调（可选；默认弹窗内走 exportAccountFiles 真实下载）。 */
  onExport?: (account: Account) => void;
  /** 页面侧查看凭据回调（可选；默认弹窗内走 probe + reveal 流程）。 */
  onReveal?: (account: Account) => void;
  /** 跨分区统一保存入口（含 expected_revision）；不传则内部默认调 updateAccountConfig。 */
  onSaveConfig?: SaveAccountConfig;
  /** provider 声明的默认并发（用于「0 = 按本家默认 N」提示）。 */
  concurrencyDefault?: number;
  /** 显式声明后端是否支持 allowRouteSkip（默认按账号视图是否带该字段判断）。 */
  supportsAllowRouteSkip?: boolean;
  /** 账号在打开设置后已被删除（ST41）时渲染明确提示。 */
  missing?: boolean;
};

type TabDef = { id: SettingsTabId; label: string };

const TABS: TabDef[] = [
  { id: 'basic', label: '基本信息' },
  { id: 'proxy', label: '代理' },
  { id: 'rpm', label: '限流' },
  { id: 'limiter', label: '限制器' },
  { id: 'query', label: '查询' },
  { id: 'credential', label: '凭据' },
  { id: 'provider', label: '提供商' },
  { id: 'usage', label: '用量窗口' },
  { id: 'export', label: '导出' },
];

function tabLabel(id: SettingsTabId): string {
  return TABS.find(tab => tab.id === id)?.label ?? '基本信息';
}

/**
 * 账号「设置」弹窗：按 A2A 设置页签全量复刻（基本信息/代理/限流/限制器/查询/凭据/提供商/用量窗口/导出）。
 * 所有页签共用一个草稿，底部统一一次保存（PATCH 聚合脏字段），页签上标脏点；
 * 保存失败或后端未回显持久化字段时留在弹窗并切到对应页签，不谎报成功。
 */
export default function AccountSettingsDialog(props: AccountSettingsDialogProps) {
  ensureSettingsI18n();
  if (!props.account) {
    if (props.missing) return <MissingAccountDialog onClose={props.onClose} />;
    return null;
  }
  return <SettingsDialogBody key={JSON.stringify([props.account.tenant_id, props.account.provider, props.account.id, props.account.generation])} {...props} account={props.account} />;
}

function MissingAccountDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <Modal
      open
      onClose={onClose}
      title={t('账号设置')}
      size="md"
      footer={<Button type="button" variant="outline" onClick={onClose}>{t('关闭')}</Button>}
    >
      <p>{t('账号不存在，请刷新后重试。')}</p>
    </Modal>
  );
}

function SettingsDialogBody(props: AccountSettingsDialogProps & { account: Account }) {
  const {
    account: initialAccount, pending, groups = [], onClose, onSaveMeta, onSaveSettings, onLogin, onRenew, onRevoke,
    onDelete, onLinkCatalog, onSaveEnabled, onSaved, onExport, onSaveConfig, concurrencyDefault, supportsAllowRouteSkip,
  } = props;
  const { t } = useTranslation();
  ensureSettingsI18n();
  const [saved, setSaved] = useState<Account>(initialAccount);
  const [draft, setDraft] = useState<SettingsDraft>(() => draftFromAccount(initialAccount));
  const [pane, setPane] = useState<SettingsTabId>('basic');
  const [discard, setDiscard] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveBlocked, setSaveBlocked] = useState(false);
  const [rpmSaving, setRpmSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  const [revealOpen, setRevealOpen] = useState(false);
  const [usageReload, setUsageReload] = useState(0);
  const [usageFields, setUsageFields] = useState<{ key: string; fields: Record<string, unknown> | null } | null>(null);

  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const saveAbort = useRef<AbortController | null>(null);
  const id = useId();
  const groupListId = `${id}-group-options`;

  const usageScope = JSON.stringify([saved.id, saved.provider, saved.generation, saved.revision, usageReload]);
  useEffect(() => {
    if (pane !== 'usage') return;
    const readFn = apiExport('getAccountDetailReadings');
    if (!readFn) return;
    let live = true;
    const controller = new AbortController();
    void readFn(controller.signal, saved).then(readings => {
      if (live && !controller.signal.aborted) setUsageFields({ key: usageScope, fields: readings.usageFields });
    }).catch(() => {
      if (live && !controller.signal.aborted) setUsageFields({ key: usageScope, fields: null });
    });
    return () => { live = false; controller.abort(); };
  }, [pane, usageScope, saved]);

  useEffect(() => () => { saveAbort.current?.abort(); }, []);

  const patchDraft = (patch: Partial<SettingsDraft>) => {
    setDraft(current => ({ ...current, ...patch }));
    setStatus(null);
    if (discard) setDiscard(false);
  };

  const concDefault = concurrencyDefaultOf(saved, concurrencyDefault);
  const changes = buildConfigChanges(saved, draft, concDefault, supportsAllowRouteSkip);
  const dirtyMap = dirtyTabsOf(saved, draft, supportsAllowRouteSkip);
  const dirtyCount = Object.values(dirtyMap).filter(Boolean).length;
  const isDirty = dirtyCount > 0;
  const routeSkipSupported = supportsAllowRouteSkip ?? Object.prototype.hasOwnProperty.call(saved, 'allowRouteSkip');
  const routeSkipChanged = draft.allowRouteSkip !== ((saved as Account & { allowRouteSkip?: boolean }).allowRouteSkip !== false);

  const interactionBusy = saving || rpmSaving || pending || saveBlocked;
  const requestClose = () => {
    if (saving) return;
    if (isDirty) setDiscard(true);
    else onClose();
  };

  const handleSave = async () => {
    if (interactionBusy) return;
    setStatus(null);
    if (changes.tab) {
      setErrors(changes.errors);
      setPane(changes.tab);
      const firstError = Object.values(changes.errors)[0] ?? t('保存结果未确认，请刷新后核对设置');
      setStatus({
        ok: false,
        text: translateWithVars(t, '保存失败（{{section}}）：{{message}}', {
          section: t(tabLabel(changes.tab)),
          message: t(firstError),
        }),
      });
      return;
    }

    const dirtyFields = changes.dirtyFields;
    const configPatch: Omit<AccountConfigPatch, 'expected_revision'> & { allowRouteSkip?: boolean } = { ...changes.patch };
    const enabledChanged = dirtyFields.includes('enabled');

    if (!routeSkipSupported && routeSkipChanged) {
      setPane('basic');
      setStatus({ ok: false, text: t('当前后端未提供失败后换号开关的保存字段，勾选仅保留在草稿中，保存时会如实提示未生效。') });
      return;
    }
    if (!isDirty && !Object.keys(configPatch).length) return;

    const updateConfigFn = apiExport('updateAccountConfig');
    const onlyBasicMeta = Object.keys(configPatch).every(key => key === 'label' || key === 'group');
    if (enabledChanged && Object.keys(configPatch).every(key => key === 'enabled') && onSaveEnabled) {
      setErrors({});
      setSaving(true);
      const controller = new AbortController();
      saveAbort.current = controller;
      try {
        await onSaveEnabled(saved, draft.enabled);
        if (controller.signal.aborted) return;
        const nextSaved: Account = { ...saved, status: draft.enabled ? 'active' : 'disabled' };
        setSaved(nextSaved);
        onSaved?.(nextSaved);
        onClose();
      } catch (error) {
        if (!controller.signal.aborted) {
          setStatus({ ok: false, text: error instanceof Error ? error.message : String(error) });
        }
      } finally {
        if (!controller.signal.aborted) setSaving(false);
      }
      return;
    }
    if (Object.keys(configPatch).length === 0 && !enabledChanged) {
      // 备注/分组单独改动且外部给了 onSaveMeta 时优先走它（保持页面既有回调兼容）；
      // 跨分区多字段统一走一次 PATCH 避免 expected_revision 并发冲突。
      if (onSaveMeta || !updateConfigFn) {
        onSaveMeta(saved, draft.label, draft.group);
        setSaved(current => ({ ...current, label: draft.label.trim() || null, group: draft.group.trim() || null }));
        setStatus({ ok: true, text: t('账号元数据已提交保存。') });
        return;
      }
    }

    setErrors({});
    setSaving(true);
    const controller = new AbortController();
    saveAbort.current = controller;
    try {
      if (onlyBasicMeta && onSaveSettings) {
        const outcome = await onSaveSettings(saved, draft.label.trim(), draft.group.trim(), draft.enabled);
        if (controller.signal.aborted) return;
        if (!outcome) throw new Error(t('保存结果未确认，请刷新后核对设置'));
        if (!outcome.ok) {
          // Metadata was committed but the second write was not confirmed. Keep
          // the receipt and draft visible; do not replay against an ambiguous state.
          if (outcome.account) {
            setSaved(outcome.account);
            setSaveBlocked(true);
          }
          setPane('basic');
          setStatus({ ok: false, text: outcome.message });
          return;
        }
        setSaved(outcome.account);
        onClose();
        return;
      }
      if (enabledChanged && !onSaveEnabled) throw new Error(t('保存结果未确认，请刷新后核对设置'));
      let result: unknown;
      if (onSaveConfig) {
        result = await onSaveConfig({ expected_revision: saved.revision, ...configPatch } as AccountConfigPatch);
      } else if (updateConfigFn) {
        result = await updateConfigFn(controller.signal, saved, configPatch);
      } else {
        // 无默认保存接口时，label/group 交给 onSaveMeta，其余字段如实报不支持。
        if (configPatch.label !== undefined || configPatch.group !== undefined) {
          onSaveMeta(saved, draft.label, draft.group);
        }
        const unsupported = Object.keys(configPatch).filter(key => key !== 'label' && key !== 'group');
        if (unsupported.length) {
          const firstField = unsupported[0]!;
          const targetTab = FIELD_TAB[firstField] ?? 'basic';
          setPane(targetTab);
          setStatus({
            ok: false,
            text: translateWithVars(t, '保存失败（{{section}}）：{{message}}', {
              section: t(tabLabel(targetTab)),
              message: translateWithVars(t, '当前后端不支持保存以下字段：{{fields}}', { fields: unsupported.join(', ') }),
            }),
          });
          return;
        }
      }
      if (controller.signal.aborted) return;

      // 核对服务端回执确实持久化了提交的字段；若后端忽略/不支持某字段则报未确认，绝不谎报。
      const verify = verifySavedFields(result, configPatch);
      if (!verify.ok) {
        const missingField = verify.missing[0] ?? 'label';
        const targetTab = FIELD_TAB[missingField] ?? pane;
        setPane(targetTab);
        setStatus({
          ok: false,
          text: translateWithVars(t, '保存失败（{{section}}）：{{message}}', {
            section: t(tabLabel(targetTab)),
            message: `${t('保存未生效或结果未确认（服务端未返回已更新的字段）')} (${verify.missing.join(', ')})`,
          }),
        });
        return;
      }

      if (!isNewerSettingsReceipt(result, saved)) throw new Error(t('保存结果未确认，请刷新后核对设置'));
      const nextSaved = result;
      setSaved(nextSaved);
      if (enabledChanged && onSaveEnabled) {
        try { await onSaveEnabled(nextSaved, draft.enabled); }
        catch {
          if (controller.signal.aborted) return;
          setSaveBlocked(true);
          setPane('basic');
          setStatus({ ok: false, text: `${t(draft.enabled ? '启用' : '停用')} · ${t('保存结果未确认，请刷新后核对设置')}` });
          return;
        }
        if (controller.signal.aborted) return;
      }
      setDraft(current => ({ ...current, credentialDraft: '' }));
      setUsageReload(n => n + 1);
      setStatus({ ok: true, text: t('账号设置已保存') });
      onSaved?.(nextSaved);
      onClose();
    } catch (error) {
      if (controller.signal.aborted) return;
      // 保存失败：留在弹窗，尝试从错误信息或当前脏字段定位分区。
      const message = error instanceof Error ? error.message : String(error);
      const lower = message.toLowerCase();
      const matchedField = Object.keys(FIELD_TAB).find(field => lower.includes(field.toLowerCase()));
      const fallbackField = Object.keys(configPatch)[0] ?? dirtyFields[0] ?? 'label';
      const targetTab = FIELD_TAB[matchedField ?? fallbackField] ?? 'basic';
      setPane(targetTab);
      setStatus({
        ok: false,
        text: translateWithVars(t, '保存失败（{{section}}）：{{message}}', {
          section: t(tabLabel(targetTab)),
          message,
        }),
      });
    } finally {
      if (!controller.signal.aborted) setSaving(false);
      if (saveAbort.current === controller) saveAbort.current = null;
    }
  };

  const dirtyHint = isDirty
    ? <p className="pa-dirty-hint" role="status">{t('概览页有未保存修改，请先保存或放弃后再执行此操作。')}</p>
    : null;

  const footer = (
    <div className="pa-settings" style={{ width: '100%', gap: 6 }}>
      <div className="pa-login-actions" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <div role="status" style={{ fontSize: 12.5 }}>
          {status
            ? <span style={{ color: status.ok ? 'var(--success-text, #15803d)' : 'var(--danger, #b91c1c)' }}>{status.text}</span>
            : saving
              ? <span>{t('正在保存…')}</span>
              : isDirty
                ? <span>{translateWithVars(t, '{{count}} 个分区有未保存的更改', { count: dirtyCount })}</span>
                : <span className="pa-muted">{t('没有未保存的更改')}</span>}
        </div>
        <span className="pa-muted" style={{ fontSize: 12 }}>{t('各分区的更改将统一保存')}</span>
      </div>
      {discard && isDirty && (
        <div className="pa-login-actions" style={{ alignItems: 'center' }}>
          <span role="status">{t('未保存')}</span>
          <span className="pa-muted">{t('所有分区中尚未保存的修改都会被放弃。')}</span>
          <Button type="button" variant="ghost" size="sm" onClick={() => setDiscard(false)}>{t('继续编辑')}</Button>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>{t('放弃修改')}</Button>
        </div>
      )}
      <div className="pa-login-actions" style={{ justifyContent: 'flex-end' }}>
        <Button type="button" variant="ghost" disabled={saving || rpmSaving} onClick={requestClose}>{t('关闭')}</Button>
        <Button
          type="button"
          variant="primary"
          loading={saving}
          disabled={!isDirty || interactionBusy}
          onClick={() => void handleSave()}
        >
          {saving ? t('保存中…') : t('保存账号信息')}
        </Button>
      </div>
    </div>
  );

  return (
    <>
      <Modal
        open
        onClose={requestClose}
        title={`${t('账号设置')} · ${displayName({ ...saved, label: draft.label.trim() || null })}`}
        size="lg"
        disabledClose={saving || rpmSaving}
        footer={footer}
      >
        <div className="pa-settings">
          <div role="tablist" aria-label={t('账号设置')} className="pa-login-actions">
            {TABS.map((tab, index) => {
              const dirty = Boolean(dirtyMap[tab.id]);
              return (
                <button
                  type="button"
                  role="tab"
                  key={tab.id}
                  disabled={rpmSaving || saving}
                  id={`${id}-tab-${tab.id}`}
                  aria-controls={`${id}-panel-${tab.id}`}
                  aria-selected={pane === tab.id}
                  data-tab={tab.id}
                  data-dirty={dirty ? 'true' : 'false'}
                  ref={element => { tabRefs.current[index] = element; }}
                  tabIndex={pane === tab.id ? 0 : -1}
                  className={`btn btn-sm ${pane === tab.id ? 'btn-primary' : 'btn-ghost'}`}
                  title={dirty ? t('有未保存的修改') : tab.label}
                  onClick={() => setPane(tab.id)}
                  onKeyDown={event => {
                    const last = TABS.length - 1;
                    const next = event.key === 'ArrowRight'
                      ? (index + 1) % TABS.length
                      : event.key === 'ArrowLeft'
                        ? (index + last) % TABS.length
                        : event.key === 'Home' ? 0 : event.key === 'End' ? last : null;
                    if (next === null) return;
                    event.preventDefault();
                    setPane(TABS[next]!.id);
                    tabRefs.current[next]?.focus();
                  }}
                >
                  {t(tab.label)}
                  {dirty && (
                    <span aria-hidden="true" style={{ marginLeft: 4, color: 'var(--danger, #dc2626)' }}>•</span>
                  )}
                </button>
              );
            })}
          </div>

          {TABS.map(tab => (
            <section
              key={tab.id}
              role="tabpanel"
              aria-label={t(tab.label)}
              id={`${id}-panel-${tab.id}`}
              aria-labelledby={`${id}-tab-${tab.id}`}
              hidden={pane !== tab.id}
            >
              {pane === tab.id && tab.id === 'basic' && (
                <BasicSettingsPane
                  account={saved}
                  draft={draft}
                  onChange={patchDraft}
                  disabled={interactionBusy}
                  groups={groups}
                  groupListId={groupListId}
                  errors={errors}
                  concurrencyDefault={concDefault}
                  supportsAllowRouteSkip={supportsAllowRouteSkip}
                />
              )}
              {pane === tab.id && tab.id === 'proxy' && (
                <div className="pa-settings">
                  <ProxyForm
                    value={draft.proxy}
                    onChange={next => patchDraft({ proxy: next })}
                    disabled={interactionBusy}
                    showTest
                  />
                  {errors.proxy && <p role="alert" className="pa-dirty-hint">{t(errors.proxy)}</p>}
                  {(() => {
                    const proxyError = (saved.proxy as unknown as { error?: unknown } | null | undefined)?.error;
                    return typeof proxyError === 'string' && proxyError
                      ? <p role="alert" className="pa-dirty-hint">{translateWithVars(t, '当前代理不可用：{{error}}（不会自动改为直连）', { error: proxyError })}</p>
                      : null;
                  })()}
                  <p className="pa-muted">{t('代理只作用于当前账号，不改变其他账号的出网方式。')}</p>
                </div>
              )}
              {pane === tab.id && tab.id === 'rpm' && (
                <LimiterRpmPane
                  account={saved}
                  draft={draft}
                  onChange={patchDraft}
                  disabled={interactionBusy}
                  errors={errors}
                  onSaving={setRpmSaving}
                />
              )}
              {pane === tab.id && tab.id === 'limiter' && (
                <div className="pa-settings">
                  <LimiterSection
                    rules={draft.limiters}
                    onChange={next => patchDraft({ limiters: next })}
                    disabled={interactionBusy}
                  />
                  <p className="pa-muted">{t('没有规则或全部停用时不限制；限制器规则保存在账号配置 limiters 字段中。')}</p>
                </div>
              )}
              {pane === tab.id && tab.id === 'query' && (
                <UsageSettingsPane
                  account={saved}
                  draft={draft}
                  onChange={patchDraft}
                  disabled={interactionBusy}
                  dirty={isDirty}
                  error={errors.usageQuery}
                  onCredentialCleared={confirmed => {
                    setSaved(confirmed);
                    setDraft(draftFromAccount(confirmed));
                    onSaved?.(confirmed);
                  }}
                  onSaving={setRpmSaving}
                />
              )}
              {pane === tab.id && tab.id === 'credential' && (
                <CredentialSettingsPane
                  account={saved}
                  pending={pending}
                  disabled={interactionBusy}
                  dirty={isDirty}
                  onLogin={onLogin}
                  onRenew={onRenew}
                  onRevoke={onRevoke}
                  onDelete={onDelete}
                  onReveal={() => setRevealOpen(true)}
                  onCredentialImported={() => { /* 页面轮询会自动刷新 */ }}
                />
              )}
              {pane === tab.id && tab.id === 'provider' && (
                <ProviderSettingsPane
                  account={saved}
                  dirty={isDirty}
                  disabled={interactionBusy}
                  dirtyHint={dirtyHint}
                  onLinkCatalog={onLinkCatalog}
                />
              )}
              {pane === tab.id && tab.id === 'usage' && (
                <AccountUsageWindowPane
                  account={saved}
                  usage={usageFields?.key === usageScope ? usageFields.fields ?? undefined : undefined}
                />
              )}
              {pane === tab.id && tab.id === 'export' && (
                <ExportSettingsPane
                  account={saved}
                  dirty={isDirty}
                  disabled={interactionBusy}
                  onExportCallback={onExport}
                  onReveal={() => setRevealOpen(true)}
                />
              )}
            </section>
          ))}
        </div>
      </Modal>
      <RevealCredentialsModal open={revealOpen} account={saved} onClose={() => setRevealOpen(false)} />
    </>
  );
}
