import { useId } from 'react';
import { useTranslation } from 'react-i18next';

export const magpieCapabilities = [
  ['middleware', '网关中间件与请求钩子', 'gateway-middleware.md'],
  ['routing', '池路由策略', 'gateway-middleware.md'],
  ['tools', '插件工具', 'plugin-tools.md'],
  ['pages', '插件扩展页面', 'plugin-runtime.md'],
  ['agents', 'Agent 适配器', 'plugin-runtime.md'],
] as const;

type Capability = typeof magpieCapabilities[number][0];
export type MagpieCompatibility = Readonly<Partial<Record<Capability, 'unsupported' | 'verified'>>>;

export function MagpieCapabilityInventory({ compatibility }: { compatibility?: MagpieCompatibility }) {
  const id = useId();
  const { t } = useTranslation();
  return <section aria-labelledby={id} className="compat-summary-card space-y-2">
    <h3 id={id}>{t('喜鹊扩展能力')}</h3>
    <p>{t('这些是上游文档中的扩展类型，不代表 AIGX 已支持。')}</p>
    <dl>{magpieCapabilities.map(([id, label, file]) => {
      const status = compatibility?.[id];
      return <div key={id}>
        <dt><a href={`https://github.com/yetone/magpie/blob/31ab9f6762cef473cd32fcd26acc41c91a40665f/docs/subsystems/${file}`} target="_blank" rel="noopener noreferrer">{t(label)}</a></dt>
        <dd>{status === 'verified' ? t('兼容已验证') : status === 'unsupported' ? t('不支持') : t('AIGX 尚未验证')}</dd>
      </div>;
    })}</dl>
  </section>;
}
