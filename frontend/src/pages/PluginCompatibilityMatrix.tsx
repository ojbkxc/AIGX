import PluginIcon from '../components/plugins/PluginIcon';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { MagpieCapabilityInventory } from '../components/MagpieCapabilityInventory';
import { LivePluginCompatibility } from '../components/plugins/LivePluginCompatibility';
import { Badge, Card } from '../components/ui';
import matrixJson from '../lib/plugin-compatibility.json';
import {
  BLOCKER_LABEL_KEY,
  LIFECYCLE_STEP_LABEL_KEY,
  LIFECYCLE_STEPS,
  STEP_VERDICT_LABEL_KEY,
  VERDICT_LABEL_KEY,
  analyzeRow,
  evidenceRefs,
  evidenceScopeLabel,
  familyLabel,
  safeEvidenceUrl,
  summarizeMatrix,
  type BlockerCode,
  type CompatibilityMatrix,
  type MatrixRow,
  type RowVerdict,
  type StepVerdict,
} from '../lib/pluginCompatibilityMatrix';
import { PLUGIN_PAGES } from '../lib/pluginStatus';
import './PluginCompatibilityMatrix.css';

const matrix = matrixJson as unknown as CompatibilityMatrix;
const A2A_FAMILIES = new Set(['agent_wasm', 'web_wasm', 'quickjs_script', 'quickjs_zip', 'local_collector']);
const MAGPIE_FAMILIES = new Set(['magpie_provider', 'magpie_non_provider']);

const ROW_TONE: Record<RowVerdict, 'success' | 'neutral' | 'warning' | 'danger'> = {
  passed: 'success',
  not_applicable: 'neutral',
  unverified: 'warning',
  blocked: 'danger',
};

const STEP_TONE: Record<StepVerdict, 'success' | 'info' | 'neutral' | 'warning' | 'danger'> = {
  passed: 'success',
  offline_only: 'info',
  not_applicable: 'neutral',
  unverified: 'warning',
  blocked: 'danger',
};

const UPSTREAM_TEXT: Record<string, string> = {
  format_supported: '上游格式支持',
  rejected: '上游已拒绝',
  unsupported: '上游不支持',
};

function upstreamLabel(status: string, t: (key: string) => string): string {
  const key = UPSTREAM_TEXT[status];
  return key ? t(key) : status;
}

function inspectionScopeLabel(scope: string | null, t: (key: string) => string): string {
  switch (scope) {
    case 'original_archive': return t('原包归档离线预览');
    case 'original_source': return t('原包源码离线预览');
    case 'synthetic_fixture': return t('合成样本静态预览（不能顶替原包）');
    default: return t('未做原包检查');
  }
}

function artifactStatusLabel(status: string, kind: string, t: (key: string) => string): string {
  if (status === 'source_bytes_verified' && kind === 'source_tree') return t('原包源码树已核验');
  switch (status) {
    case 'release_bytes_verified': return t('发布字节已核验');
    case 'source_bytes_verified': return t('原包源码字节已核验');
    case 'manifest_only': return t('仅清单（原包字节/摘要未固定）');
    default: return status;
  }
}

function EvidenceRefs({ ids }: { ids: string[] }): JSX.Element {
  const { t } = useTranslation();
  if (ids.length === 0) return <span className="compat-muted">{t('无证据')}</span>;
  return (
    <ul className="compat-refs">
      {ids.map(id => {
        const entry = matrix.evidence[id];
        if (!entry) return <li key={id}><code>{id}</code> <span className="compat-muted">{t('证据缺失')}</span></li>;
        const href = safeEvidenceUrl(entry.url);
        return (
          <li key={id} data-testid={`compat-evidence-${id}`}>
            <div className="compat-ref-head">
              <code>{id}</code>
              <Badge tone={entry.kind === 'source' ? 'neutral' : entry.scope === 'synthetic' ? 'warning' : 'info'}>
                {evidenceScopeLabel(entry, t)}
              </Badge>
            </div>
            <p className="compat-ref-check">{entry.check}</p>
            <p className="compat-ref-meta">
              <span>{t('固定提交')} <code>{entry.commit.slice(0, 12)}</code></span>
              {href ? (
                <a href={href} target="_blank" rel="noopener noreferrer">{href}</a>
              ) : (
                <code>{entry.url}</code>
              )}
            </p>
          </li>
        );
      })}
    </ul>
  );
}

function RowDetail({ row }: { row: MatrixRow }): JSX.Element {
  const { t } = useTranslation();
  const analysis = analyzeRow(row, matrix.evidence);
  const refs = evidenceRefs(row);
  const artifactHref = row.artifact.url ? safeEvidenceUrl(row.artifact.url) : null;
  return (
    <div className="compat-detail">
      {analysis.blocker && (
        <p role="alert" className="compat-blocker" data-testid={`compat-blocker-${row.id}`}>
          {t(BLOCKER_LABEL_KEY[analysis.blocker as BlockerCode])}
        </p>
      )}
      {analysis.syntheticInspection && (
        <p role="note" className="compat-warning" data-testid={`compat-synthetic-${row.id}`}>
          {t('当前只有合成样本静态预览，不能视为原包通过，也不能顶替原包字节。')}
        </p>
      )}
      {analysis.verdict === 'not_applicable' && (
        <p className="compat-basis">
          {t('不适用依据：上游不支持该包形态，见下方来源证据。')}
        </p>
      )}
      <dl className="compat-meta">
        <div><dt>{t('插件包')}</dt><dd><code>{row.sample.package}</code></dd></div>
        <div><dt>{t('版本')}</dt><dd><code>{row.sample.version}</code></dd></div>
        <div><dt>{t('插件族')}</dt><dd>{familyLabel(row.family, t)}</dd></div>
        <div><dt>{t('原包产物')}</dt><dd>{row.artifact.kind} · {artifactStatusLabel(row.artifact.status, row.artifact.kind, t)}</dd></div>
        <div className="compat-meta-wide">
          <dt>{t('原包 SHA-256')}</dt>
          <dd>
            {row.artifact.sha256
              ? <code className="compat-hash">{row.artifact.sha256}</code>
              : <span>{t('未固定（阻塞）')}</span>}
          </dd>
        </div>
        {row.artifact.wasmSha256 && (
          <div className="compat-meta-wide">
            <dt>{t('WASM 入口 SHA-256')}</dt>
            <dd><code className="compat-hash">{row.artifact.wasmSha256}</code></dd>
          </div>
        )}
        {typeof row.artifact.bytes === 'number' && (
          <div><dt>{t('字节数')}</dt><dd>{row.artifact.bytes}</dd></div>
        )}
        {row.artifact.dependencies && row.artifact.dependencies.length > 0 && (
          <div className="compat-meta-wide">
            <dt>{t('依赖')}</dt>
            <dd>
              <ul className="compat-deps">
                {row.artifact.dependencies.map(dep => (
                  <li key={`${dep.name}@${dep.version}`}>
                    <code>{dep.name}@{dep.version}</code> <code className="compat-hash">{dep.sha256}</code>
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        )}
        {artifactHref && (
          <div className="compat-meta-wide">
            <dt>{t('原包地址')}</dt>
            <dd><a href={artifactHref} target="_blank" rel="noopener noreferrer">{artifactHref}</a></dd>
          </div>
        )}
        <div><dt>{t('上游结论')}</dt><dd>{upstreamLabel(row.upstream.status, t)}</dd></div>
        <div><dt>{t('检查范围')}</dt><dd>{inspectionScopeLabel(analysis.inspectionScope, t)}</dd></div>
      </dl>

      <table className="compat-lifecycle">
        <caption>{t('生命周期验证结果')}</caption>
        <thead>
          <tr>
            <th scope="col">{t('步骤')}</th>
            <th scope="col">{t('结果')}</th>
            <th scope="col">{t('证据')}</th>
          </tr>
        </thead>
        <tbody>
          {LIFECYCLE_STEPS.map(step => {
            const result = row.lifecycle[step];
            const verdict = analysis.steps[step];
            return (
              <tr key={step} data-testid={`compat-step-${row.id}-${step}`}>
                <th scope="row">{t(LIFECYCLE_STEP_LABEL_KEY[step])}</th>
                <td>
                  <Badge tone={STEP_TONE[verdict]}>{t(STEP_VERDICT_LABEL_KEY[verdict])}</Badge>
                  <span className="compat-muted"> ({result.status})</span>
                </td>
                <td>
                  {result.evidence && result.evidence.length > 0
                    ? result.evidence.map(id => (
                      <span key={id} className="compat-ref-id"><code>{id}</code>{' '}</span>
                    ))
                    : <span className="compat-muted">{verdict === 'not_applicable' ? t('不适用') : t('无证据')}</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <details className="compat-evidence-details">
        <summary>{t('证据明细')}（{refs.length}）</summary>
        <EvidenceRefs ids={refs} />
      </details>
    </div>
  );
}

export default function PluginCompatibilityMatrix(): JSX.Element {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const ecosystem = params.get('ecosystem');
  const scope = params.getAll('ecosystem').length === 1 && (ecosystem === 'a2a' || ecosystem === 'magpie') ? ecosystem : 'all';
  const families = scope === 'a2a' ? A2A_FAMILIES : scope === 'magpie' ? MAGPIE_FAMILIES : null;
  const visible = families ? matrix.rows.filter(row => families.has(row.family)) : matrix.rows;
  const summary = summarizeMatrix(visible, matrix.evidence);
  function linkFor(value: 'all' | 'a2a' | 'magpie') {
    const next = new URLSearchParams(params);
    if (value === 'all') next.delete('ecosystem'); else next.set('ecosystem', value);
    return { search: next.toString() };
  }
  return (
    <div className="compat-page" data-testid="plugin-compatibility-page">
      <header className="compat-header">
        <div>
          <h1>{t('插件兼容矩阵')}</h1>
          <p className="compat-subtitle">
            {t('基线：AIGX {{aigx}} · Agent2API v{{a2a}} · Magpie {{magpie}} · 数据源 plugin-compatibility.json', {
              aigx: matrix.baselines.aigx.version,
              a2a: matrix.baselines.agent2api.version,
              magpie: matrix.baselines.magpie.commit.slice(0, 12),
            })}
          </p>
          <p className="compat-subtitle">
            {t('逐原包记录版本、验证结果、证据与阻塞；不拿合成插件顶替原包；缺少原包或权限记为阻塞。')}
          </p>
        </div>
        <nav className="compat-nav" aria-label={t('插件页面导航')}>
          <Link to={PLUGIN_PAGES.overview}>{t('返回插件总览')}</Link>
          <Link to={PLUGIN_PAGES.system}>{t('A2A 插件系统')}</Link>
          <Link to={scope === 'magpie' ? PLUGIN_PAGES.magpie : PLUGIN_PAGES.center}>{t('前往安装管理')}</Link>
        </nav>
      </header>

      <LivePluginCompatibility />

      <nav className="compat-nav" aria-label={t('插件生态筛选')}>
        <Link className="btn btn-outline btn-sm" aria-current={scope === 'all' ? 'page' : undefined} to={linkFor('all')}>{t('全部生态')}</Link>
        <Link className="btn btn-outline btn-sm" aria-current={scope === 'a2a' ? 'page' : undefined} to={linkFor('a2a')}>{t('A2A 原生插件')}</Link>
        <Link className="btn btn-outline btn-sm" aria-current={scope === 'magpie' ? 'page' : undefined} to={linkFor('magpie')}>{t('喜鹊（Magpie）插件')}</Link>
      </nav>
      <Card className="compat-summary-card">
        <h2>{t('结果汇总')}</h2>
        <p className="compat-subtitle">{t('汇总只统计本页收录的原包证据（plugin-compatibility.json 静态快照，非实时运行数据），不代表整个生态的兼容率。')}</p>
        <dl className="compat-summary">
          <div data-testid="compat-summary-total"><dt>{t('原包行数')}</dt><dd>{summary.total}</dd></div>
          <div data-testid="compat-summary-通过"><dt>{t('通过')}</dt><dd>{summary.passed}</dd></div>
          <div data-testid="compat-summary-不适用"><dt>{t('不适用')}</dt><dd>{summary.notApplicable}</dd></div>
          <div data-testid="compat-summary-未验证"><dt>{t('未验证')}</dt><dd>{summary.unverified}</dd></div>
          <div data-testid="compat-summary-阻塞"><dt>{t('阻塞')}</dt><dd>{summary.blocked}</dd></div>
        </dl>
        <details className="compat-rules">
          <summary>{t('结果口径')}</summary>
          <ul>
            <li><Badge tone="success">{t('通过')}</Badge> {t('全部 7 个生命周期步骤均以未改动原包实测通过；当前没有行满足。')}</li>
            <li><Badge tone="neutral">{t('不适用')}</Badge> {t('上游明确不支持该形态，且有不支持依据的原包来源证据。')}</li>
            <li><Badge tone="warning">{t('未验证')}</Badge> {t('尚未逐项实测；partial 只显示为「仅离线证据」，不代表通过。')}</li>
            <li><Badge tone="danger">{t('阻塞')}</Badge> {t('上游已拒绝该包，或缺少固定的原包字节与摘要；无法在本机验证。')}</li>
            <li>{t('合成样本只用于离线自检，永远不作为原包通过依据。')}</li>
          </ul>
        </details>
        <p className="compat-subtitle" data-testid="compat-catalog-limits">
          {t('模型目录同步口径：草稿最多 1024 个模型、单个模型 ID 最多 512 字节、每账号合计最多 256 KiB、最多 1024 个别名、修订上限 4096；同步失败固定码 not_refreshed / incomplete 保留旧草稿并标记过期，不视为最新。')}
        </p>
      </Card>

      {scope === 'magpie' && <MagpieCapabilityInventory />}
      <ul className="compat-rows">
        {visible.map(row => {
          const analysis = analyzeRow(row, matrix.evidence);
          return (
            <li key={row.id}>
              <details className="compat-row" data-testid={`compat-row-${row.id}`}>
                <summary>
                  <span className="compat-row-title">
                    <PluginIcon pluginId={row.sample.package} label={row.sample.name}
                      family={row.family.startsWith('quickjs_') ? 'scheduled_task' : row.family} size={22} />
                    <strong>{row.sample.name}</strong>
                    <code>{row.sample.package}</code>
                    <span className="compat-version">{row.sample.version}</span>
                  </span>
                  <span className="compat-row-badges">
                    <Badge tone="neutral">{familyLabel(row.family, t)}</Badge>
                    <span data-testid={`compat-verdict-${row.id}`}>
                      <Badge tone={ROW_TONE[analysis.verdict]}>
                        {t(VERDICT_LABEL_KEY[analysis.verdict])}
                      </Badge>
                    </span>
                    {analysis.partialSteps.length > 0 && (
                      <span data-testid={`compat-offline-${row.id}`}>
                        <Badge tone="info">{t('仅离线证据')}</Badge>
                      </span>
                    )}
                    {analysis.syntheticInspection && (
                      <Badge tone="warning">{t('仅合成样本')}</Badge>
                    )}
                  </span>
                  {analysis.blocker && (
                    <span className="compat-row-blocker">{t(BLOCKER_LABEL_KEY[analysis.blocker])}</span>
                  )}
                </summary>
                <RowDetail row={row} />
              </details>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
