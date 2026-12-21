import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { pluginInstallImpact, type PluginInstallImpact } from '../../api/pluginCenter';

type Entry =
  | { pluginId: string; kind: 'loading' }
  | { pluginId: string; kind: 'error' }
  | { pluginId: string; kind: 'ready'; impact: PluginInstallImpact };

function ImpactFacts({ impact }: { impact: PluginInstallImpact }): JSX.Element {
  const { t } = useTranslation();
  const { total, eligible } = impact.accounts;
  if (total === 0 && impact.public_aliases.length === 0 && impact.routes.length === 0) {
    return <span>{t('未发现绑定账号、公开别名或相关路由。')}</span>;
  }
  const routes = impact.routes
    .map(route => t('{{name}}（{{count}} 个账号）', { name: route.name, count: route.account_count }))
    .join('、');
  return (
    <span>
      {t('绑定账号 {{total}} 个（当前可调度 {{eligible}} 个）', { total, eligible })}
      {impact.public_aliases.length > 0 && <> · {t('公开别名：{{names}}', { names: impact.public_aliases.join('、') })}</>}
      {impact.routes.length > 0 && <> · {t('相关路由：{{routes}}', { routes })}</>}
    </span>
  );
}

/**
 * 停用/卸载前的影响面核对（只读）：绑定账号、公开别名与相关路由。
 * 数据来自 GET /api/plugins/installs/:plugin_id/impact；读取失败只提示，
 * 不阻止操作（服务器执行时仍会做权限与修订校验）。
 */
export default function InstallImpactNotice({ pluginIds }: { pluginIds: string[] }): JSX.Element | null {
  const { t } = useTranslation();
  const key = pluginIds.join(',');
  const [entries, setEntries] = useState<Entry[]>(() => pluginIds.map(pluginId => ({ pluginId, kind: 'loading' })));

  useEffect(() => {
    const ids = key.split(',').filter(Boolean);
    const controller = new AbortController();
    let active = true;
    setEntries(ids.map(pluginId => ({ pluginId, kind: 'loading' })));
    const mark = (pluginId: string, next: Entry): void => {
      setEntries(rows => rows.map(row => row.pluginId === pluginId ? next : row));
    };
    void (async () => {
      for (const pluginId of ids) {
        if (!active || controller.signal.aborted) return;
        try {
          const impact = await pluginInstallImpact(pluginId, controller.signal);
          if (!active) return;
          mark(pluginId, { pluginId, kind: 'ready', impact });
        } catch {
          if (!active) return;
          mark(pluginId, { pluginId, kind: 'error' });
        }
      }
    })();
    return () => { active = false; controller.abort(); };
  }, [key]);

  if (entries.length === 0) return null;

  return (
    <div className="plugin-impact-notice" role="region" aria-label={t('停用与卸载影响')}>
      <p>{t('以下为服务器只读影响评估；停用或卸载不影响原生请求和其他插件。')}</p>
      <ul>
        {entries.map(entry => (
          <li key={entry.pluginId}>
            <strong>{entry.pluginId}</strong>{' '}
            {entry.kind === 'loading' && <span>{t('正在读取账号与路由影响…')}</span>}
            {entry.kind === 'error' && <span>{t('无法读取影响面；仍可继续操作，请先核对账号与路由。')}</span>}
            {entry.kind === 'ready' && <ImpactFacts impact={entry.impact} />}
          </li>
        ))}
      </ul>
    </div>
  );
}
