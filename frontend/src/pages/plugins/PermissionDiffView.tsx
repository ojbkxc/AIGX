/**
 * WASM 能力与权限差异视图（对齐 A2A plugins-third-party-dialog.tsx 的 32 项能力口径）。
 * 展示可读能力标签、白名单域名、声明域、根目录桶，并相对已装版本高亮新增权限。
 */
import { useTranslation } from 'react-i18next';
import { Badge } from '../../components/ui';
import type { PermissionSet } from '../../api/pluginCenter';

export const WASM_CAPABILITY_LABELS: Record<string, string> = {
  'http.v1': '发起白名单内的网络请求',
  'http.timeout.v1': '自定义请求超时',
  'http.account-origin.v1': '按账号配置访问受控域名',
  'websocket.v1': '建立 WebSocket 长连接',
  'chat.stream.v1': '流式对话转发',
  'accounts.cas.v1': '读写该插件的账号凭据',
  'accounts.identity.v1': '读取该插件的账号标识',
  'catalog.v1': '同步与刷新模型目录',
  'catalog.accounts.v1': '按账号拉取可用模型目录',
  'login.forms.v1': '提供登录表单流程',
  'login.interaction.v1': '交互式登录步骤',
  'login.device.v1': '设备码登录流程',
  'login.sms.v1': '短信验证码登录流程',
  'login.managed.v1': '托管浏览器登录',
  'login.callback.v1': '本地回调登录',
  'settings.v1': '读写该插件的设置项',
  'settings.schema.v1': '声明可视化设置表单',
  'sessions.v1': '维护短期会话状态',
  'state.v1': '读写该插件独立状态',
  'resources.v1': '大体积内容分片通道',
  'resources.fetch-public.v1': '读取公开图片或附件资源',
  'images.v1': '图片处理与生图能力',
  'tasks.v1': '签到与活动任务执行',
  'checkin.rolling.v1': '滚动签到记录',
  'protocol.convert.v1': '协议格式转换',
  'clock.v1': '读取系统时间',
  'random.v1': '生成安全随机数',
  'locks.v1': '并发互斥锁',
  'errors.v1': '结构化错误上报',
  'collector.fs.v1': '只读白名单目录中的会话文件',
  'collector.sqlite.v1': '只读查询白名单中的本地数据库',
  'runtime.platform.v1': '读取当前操作系统类型',
};

export const NOTABLE_CAPABILITY_KEYS = new Set<string>([
  'accounts.cas.v1',
  'login.managed.v1',
  'login.callback.v1',
  'login.device.v1',
  'login.sms.v1',
  'http.account-origin.v1',
  'websocket.v1',
  'resources.fetch-public.v1',
  'images.v1',
  'tasks.v1',
  'collector.fs.v1',
  'collector.sqlite.v1',
]);

export function capabilityLabel(capability: string, t: (key: string) => string): string {
  const mapped = WASM_CAPABILITY_LABELS[capability];
  return mapped ? t(mapped) : capability;
}

export interface PermissionDiffViewProps {
  permissions: PermissionSet;
  previous?: PermissionSet | null;
}

export function PermissionDiffView({ permissions, previous }: PermissionDiffViewProps): JSX.Element {
  const { t } = useTranslation();
  const prevRequires = new Set(previous?.requires ?? []);
  const prevOrigins = new Set(previous?.origins ?? []);
  const prevDomains = new Set(previous?.domains ?? []);

  const addedRequires = previous ? permissions.requires.filter((r) => !prevRequires.has(r)) : [];
  const addedOrigins = previous ? permissions.origins.filter((o) => !prevOrigins.has(o)) : [];
  const addedDomains = previous ? permissions.domains.filter((d) => !prevDomains.has(d)) : [];
  const hasDiff = addedRequires.length > 0 || addedOrigins.length > 0 || addedDomains.length > 0;

  const notable = permissions.requires.filter((key) => NOTABLE_CAPABILITY_KEYS.has(key));
  const routine = permissions.requires.filter((key) => !NOTABLE_CAPABILITY_KEYS.has(key));
  const rootEntries = Object.entries(permissions.roots ?? {});

  return (
    <div className="plugins-perm-view" data-testid="permission-diff-view">
      {previous && (
        <p className={hasDiff ? 'plugins-card-reason' : 'form-hint'} style={{ margin: 0 }}>
          {hasDiff
            ? t('较已装版本新增权限：{{reqs}} 项能力 · {{origins}} 个域名', {
              reqs: addedRequires.length,
              origins: addedOrigins.length + addedDomains.length,
            })
            : t('权限无变化')}
        </p>
      )}

      {permissions.origins.length > 0 && (
        <div className="plugins-perm-group">
          <div className="plugins-perm-heading">
            {t('联网域名白名单（{{count}}）', { count: permissions.origins.length })}
          </div>
          <div className="plugins-badges">
            {permissions.origins.map((origin) => {
              const isNew = Boolean(previous && !prevOrigins.has(origin));
              return (
                <Badge key={origin} tone={isNew ? 'warning' : 'neutral'}>
                  {isNew ? `${t('新增')} ` : ''}{origin}
                </Badge>
              );
            })}
          </div>
        </div>
      )}

      {permissions.domains.length > 0 && (
        <div className="plugins-perm-group">
          <div className="plugins-perm-heading">
            {t('适用域名（{{count}}）', { count: permissions.domains.length })}
          </div>
          <div className="plugins-badges">
            {permissions.domains.map((domain) => {
              const isNew = Boolean(previous && !prevDomains.has(domain));
              return (
                <Badge key={domain} tone={isNew ? 'warning' : 'neutral'}>
                  {isNew ? `${t('新增')} ` : ''}{domain}
                </Badge>
              );
            })}
          </div>
        </div>
      )}

      {rootEntries.length > 0 && (
        <div className="plugins-perm-group">
          <div className="plugins-perm-heading">{t('声明根目录')}</div>
          <div className="plugins-badges">
            {rootEntries.map(([rootKey, count]) => (
              <Badge key={rootKey} tone="info">{rootKey} ({count})</Badge>
            ))}
          </div>
        </div>
      )}

      {notable.length > 0 && (
        <div className="plugins-perm-group">
          <div className="plugins-perm-heading">{t('核心敏感能力（{{count}}）', { count: notable.length })}</div>
          <ul className="plugins-perm-list">
            {notable.map((cap) => {
              const isNew = Boolean(previous && !prevRequires.has(cap));
              return (
                <li key={cap} className={isNew ? 'plugins-perm-added' : undefined}>
                  <span className="plugins-perm-label">{capabilityLabel(cap, t)}</span>
                  <code className="plugins-perm-code">{cap}</code>
                  {isNew && <Badge tone="warning">{t('新增')}</Badge>}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {routine.length > 0 && (
        <details className="plugins-perm-details">
          <summary className="plugins-perm-heading">
            {t('常规沙箱基础能力（{{count}}）', { count: routine.length })}
          </summary>
          <ul className="plugins-perm-list">
            {routine.map((cap) => {
              const isNew = Boolean(previous && !prevRequires.has(cap));
              return (
                <li key={cap} className={isNew ? 'plugins-perm-added' : undefined}>
                  <span className="plugins-perm-label">{capabilityLabel(cap, t)}</span>
                  <code className="plugins-perm-code">{cap}</code>
                  {isNew && <Badge tone="warning">{t('新增')}</Badge>}
                </li>
              );
            })}
          </ul>
        </details>
      )}
    </div>
  );
}
