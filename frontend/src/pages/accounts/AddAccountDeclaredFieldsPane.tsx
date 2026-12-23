import { useTranslation } from 'react-i18next';
import Skeleton from '../../components/ui/Skeleton';
import type { DeclaredMethod } from './addAccountDeclaredFields';
import { UNSUPPORTED_FIELDS } from './addAccountDeclaredFields';

/**
 * 添加账号第二步的「登录声明」预览（只读）。
 *
 * 字段是**插件自己声明的**，值（含密码/令牌）只能在创建账号后的授权面板里填——
 * 预览区任何输入都不会被提交，所以这里不摆输入框，避免「填了却没生效」。
 * 见 `addAccountDeclaredFields.ts` 里对 A2A 字段种类的取舍说明。
 */
export default function DeclaredLoginFields({ state }: {
  state: { kind: 'loading' | 'unknown' } | { kind: 'error' } | { kind: 'ready'; methods: DeclaredMethod[] };
}) {
  const { t } = useTranslation();
  return (
    <section className="pa-declared" aria-label={t('该插件声明的登录字段')}>
      <h4>{t('该插件声明的登录字段')}</h4>
      <p className="pa-muted">
        {t('字段由插件声明：这里只列出创建账号后要填的内容，实际输入在「开始登录」时进行，凭据只提交给服务端。')}
      </p>
      {state.kind === 'loading' && <Skeleton />}
      {state.kind === 'unknown' && (
        <p role="status">{t('暂时读不到该插件的登录声明；创建后仍可在账号行里发起登录。')}</p>
      )}
      {state.kind === 'error' && (
        <p role="status">{t('暂时读不到该插件的登录声明；创建后仍可在账号行里发起登录。')}</p>
      )}
      {state.kind === 'ready' && state.methods.length === 0 && (
        <p role="status">{t('该插件没有声明登录方式；创建后可按插件文档手动导入凭据。')}</p>
      )}
      {state.kind === 'ready' && state.methods.length > 0 && (
        <ul className="pa-declared-methods">
          {state.methods.map(method => (
            <li key={`${method.kind}:${method.label}`} className="pa-declared-method">
              <strong>{method.label}</strong>
              <span className="pa-muted">{method.kind}</span>
              {method.availability === 'unavailable' && (
                <span className="pa-dispatch pa-dispatch-blocked">
                  {method.reason ? `${t('不可用')} · ${method.reason}` : t('不可用')}
                </span>
              )}
              {method.fields.length === 0
                ? <p className="pa-muted">{t('此方式不需要填写字段（在浏览器里完成授权）。')}</p>
                : (
                  <ul className="pa-declared-fields">
                    {method.fields.map(field => (
                      <li key={field.key}>
                        <span>{field.label}</span>
                        {field.required
                          ? <span className="pa-muted"> {t('必填')}</span>
                          : <span className="pa-muted"> {t('可选')}</span>}
                        {field.secret && <span className="pa-muted">{` · ${t('敏感输入')}`}</span>}
                        {field.options && (
                          <span className="pa-muted">{` · ${t('下拉选项')}：${field.options.map(option => option.label).join(' / ')}`}</span>
                        )}
                        {field.dependsOn && (
                          <span className="pa-muted">
                            {` · ${t('仅在「{{field}}」取指定值时出现', { field: field.dependsOn })}`}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
            </li>
          ))}
        </ul>
      )}
      <details className="pa-declared-unsupported">
        <summary>{t('这个向导不支持的字段')}</summary>
        <ul>{UNSUPPORTED_FIELDS.map(item => <li key={item}>{t(item)}</li>)}</ul>
        <p className="pa-muted">
          {t('这些字段 AIGX 的账号数据模型里没有对应位置：备注名与分组请在创建后到「账号设置」里填，其余请在该插件自身的配置里设置。')}
        </p>
      </details>
    </section>
  );
}
