import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Eye, EyeOff } from 'lucide-react';
import { MAX_NAME_LENGTH } from './builtinFormConfigs';
import { validateProxyDraft, type WizardExtrasValue, type WizardProxyDraft } from './builtinSubmit';
import './addwizard.css';

export type AddWizardExtrasProps = {
  value: WizardExtrasValue;
  onChange: (next: WizardExtrasValue) => void;
  disabled?: boolean;
  /** 是否展示浏览器打开方式（自定义 API 渠道不涉及网页授权窗口，默认 true）。 */
  showBrowserMode?: boolean;
  /** 外部传入共享代理表单时的插槽（如上层实现 ../shared/ProxyForm 后传入）。 */
  proxySlot?: React.ReactNode;
  /** 自定义代理表单的渲染回调（优先级高于内置直连/自定义代理控件）。 */
  renderProxyForm?: (proxy: WizardProxyDraft, onProxyChange: (next: WizardProxyDraft) => void) => React.ReactNode;
  /** 外层标题（折叠面板标题）。 */
  summary?: string;
  /** 覆盖底部 UA/代理持久化说明（例如自定义 API 渠道支持写入 UA）。 */
  note?: string;
};

export const defaultExtrasValue = (): WizardExtrasValue => ({
  name: '',
  userAgent: '',
  proxy: { mode: 'direct' },
  browserMode: 'external',
});

/**
 * 添加表单通用高级选项（折叠面板）：备注名（上限 100）、User-Agent、代理选择、浏览器打开方式。
 *
 * 诚实口径：
 * - 备注名在插件账号创建后会通过 PATCH label 持久化；自定义 API 渠道写入渠道名称。
 * - AIGX 后端插件账号运行器当前不支持保存 userAgent / proxy（PATCH 501），这里在说明里写清，不假装保存。
 * - Web 网关没有桌面壳的内嵌浏览器窗口，「内嵌窗口」选项禁用并说明；授权页在新标签页打开。
 */
export default function AddWizardExtras({
  value, onChange, disabled, showBrowserMode = true, proxySlot, renderProxyForm, summary, note,
}: AddWizardExtrasProps) {
  const { t } = useTranslation();
  const id = useId();
  const [open, setOpen] = useState(true);
  const [showUa, setShowUa] = useState(false);
  const [proxyTouched, setProxyTouched] = useState(false);
  const proxyError = proxyTouched ? validateProxyDraft(value.proxy) : undefined;

  const patch = (part: Partial<WizardExtrasValue>) => onChange({ ...value, ...part });

  return (
    <details className="pa-wiz-extras" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="pa-wiz-extras-summary">{summary ? t(summary) : t('通用选项（备注名 / User-Agent / 代理）')}</summary>
      <div className="pa-wiz-extras-body">
        <label className="pa-wiz-field" htmlFor={`${id}-name`}>
          <span className="pa-wiz-label">{t('备注名（可选）')}</span>
          <input
            id={`${id}-name`}
            className="pa-input"
            type="text"
            value={value.name}
            maxLength={MAX_NAME_LENGTH}
            disabled={disabled}
            placeholder={t('留空则由服务端使用凭证里的账号名（最多 100 字）')}
            onChange={e => patch({ name: e.target.value })}
          />
          <small className="pa-wiz-hint">{value.name.length}/{MAX_NAME_LENGTH}</small>
        </label>

        <label className="pa-wiz-field" htmlFor={`${id}-ua`}>
          <span className="pa-wiz-label">{t('User-Agent（可选）')}</span>
          <span className="pa-wiz-secret-wrap">
            <input
              id={`${id}-ua`}
              className="pa-input"
              type={showUa ? 'text' : 'password'}
              autoComplete="off"
              value={value.userAgent}
              disabled={disabled}
              placeholder="Mozilla/5.0 …（可留空）"
              onChange={e => patch({ userAgent: e.target.value })}
            />
            <button
              type="button" className="pa-wiz-eye" disabled={disabled}
              aria-label={showUa ? t('隐藏 User-Agent') : t('显示 User-Agent')}
              onClick={() => setShowUa(v => !v)}
            >
              {showUa ? <EyeOff size={15} aria-hidden /> : <Eye size={15} aria-hidden />}
            </button>
          </span>
        </label>

        <div className="pa-wiz-field">
          <span className="pa-wiz-label">{t('代理')}</span>
          {proxySlot ?? (renderProxyForm
            ? renderProxyForm(value.proxy, next => patch({ proxy: next }))
            : (
              <div className="pa-wiz-proxy">
                <div className="pa-wiz-proxy-modes" role="radiogroup" aria-label={t('代理方式')}>
                  <label>
                    <input
                      type="radio" name={`${id}-proxy-mode`} value="direct"
                      checked={value.proxy.mode === 'direct'} disabled={disabled}
                      onChange={() => patch({ proxy: { mode: 'direct' } })}
                    />
                    {t('直连（不使用代理）')}
                  </label>
                  <label>
                    <input
                      type="radio" name={`${id}-proxy-mode`} value="custom"
                      checked={value.proxy.mode === 'custom'} disabled={disabled}
                      onChange={() => patch({ proxy: { mode: 'custom', url: value.proxy.url ?? '' } })}
                    />
                    {t('自定义代理')}
                  </label>
                </div>
                {value.proxy.mode === 'custom' && (
                  <input
                    type="text" className="pa-input" aria-label={t('自定义代理地址')}
                    placeholder="http://127.0.0.1:7890 或 socks5://…"
                    value={value.proxy.url ?? ''} disabled={disabled}
                    onBlur={() => setProxyTouched(true)}
                    onChange={e => patch({ proxy: { mode: 'custom', url: e.target.value } })}
                  />
                )}
                {proxyError && <p role="alert" className="pa-wiz-error">{t(proxyError)}</p>}
              </div>
            ))}
          <small className="pa-wiz-hint">
            {note
              ? t(note)
              : t('说明：当前 AIGX 插件账号运行器不持久化自定义 User-Agent 与账号级代理（后端返回不支持），填写后会在提交结果中如实提示。')}
          </small>
        </div>

        {showBrowserMode && (
          <div className="pa-wiz-field">
            <span className="pa-wiz-label">{t('打开方式')}</span>
            <div className="pa-wiz-proxy-modes" role="radiogroup" aria-label={t('授权页打开方式')}>
              <label>
                <input
                  type="radio" name={`${id}-browser`} value="external"
                  checked={value.browserMode === 'external'} disabled={disabled}
                  onChange={() => patch({ browserMode: 'external' })}
                />
                {t('浏览器新标签页 / 系统浏览器')}
              </label>
              <label title={t('AIGX 当前是 Web 网关，没有桌面内嵌窗口壳，内嵌窗口不可用')}>
                <input
                  type="radio" name={`${id}-browser`} value="embedded"
                  checked={value.browserMode === 'embedded'} disabled={true}
                />
                {t('内嵌窗口（Web 端不可用）')}
              </label>
            </div>
            <small className="pa-wiz-hint">{t('将在新标签页中打开授权页；完成后按提示回到本页继续。')}</small>
          </div>
        )}
      </div>
    </details>
  );
}
