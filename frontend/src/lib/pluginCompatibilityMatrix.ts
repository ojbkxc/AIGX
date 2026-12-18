/**
 * 插件兼容矩阵的纯逻辑判定。
 *
 * 数据源固定为 `frontend/src/lib/plugin-compatibility.json`（同一份 JSON 也
 * 被 `plugin-compatibility.test.ts` 校验）。这里不做任何「自动补全」：
 * - 只有 lifecycle 步骤显式 `passed` 才能显示「通过」；
 * - `partial` 只是「仅离线证据」，不等于通过；
 * - `untested` 是「未验证」；
 * - 上游 `unsupported` 是「不适用」（必须有上游原包依据）；
 * - 上游 `rejected`、缺少固定原包字节/摘要（`manifest_only`）是「阻塞」；
 * - 合成样本（`synthetic_fixture` / scope=synthetic）永远不能把行提升为「通过」。
 */
import type { TFunction } from 'i18next';

export type EvidenceEntry = {
  kind: string;
  scope?: string;
  commit: string;
  url: string;
  check: string;
};

export type LifecycleStep =
  | 'install' | 'configure' | 'run' | 'upgrade' | 'disable' | 'uninstall' | 'rollback';

export const LIFECYCLE_STEPS: readonly LifecycleStep[] = [
  'install', 'configure', 'run', 'upgrade', 'disable', 'uninstall', 'rollback',
];

export type LifecycleResult = {
  status: string;
  evidence?: string[];
};

export type MatrixArtifact = {
  kind: string;
  status: string;
  url?: string;
  sha256: string | null;
  wasmSha256?: string;
  bytes?: number;
  dependencies?: Array<{ name: string; version: string; sha256: string }>;
  evidence: string[];
};

export type MatrixRow = {
  id: string;
  family: string;
  sample: { name: string; package: string; version: string };
  artifact: MatrixArtifact;
  upstream: { status: string; evidence: string[] };
  inspection: { scope: string; evidence: string[] } | null;
  lifecycle: Record<LifecycleStep, LifecycleResult>;
};

export type CompatibilityMatrix = {
  schemaVersion: number;
  baselines: {
    aigx: { version: string; commit: string };
    agent2api: { version: string; commit: string };
    magpie: { commit: string; communityCommit: string };
  };
  evidence: Record<string, EvidenceEntry>;
  rows: MatrixRow[];
};

export type RowVerdict = 'passed' | 'not_applicable' | 'unverified' | 'blocked';
export type StepVerdict = 'passed' | 'offline_only' | 'not_applicable' | 'unverified' | 'blocked';
export type BlockerCode = 'upstream_rejected' | 'original_artifact_missing' | 'missing_upstream_basis';

export type RowAnalysis = {
  verdict: RowVerdict;
  blocker: BlockerCode | null;
  blockerEvidence: string[];
  steps: Record<LifecycleStep, StepVerdict>;
  partialSteps: LifecycleStep[];
  passedSteps: LifecycleStep[];
  syntheticInspection: boolean;
  inspectionScope: string | null;
};

export const VERDICT_LABEL_KEY: Record<RowVerdict, string> = {
  passed: '通过',
  not_applicable: '不适用',
  unverified: '未验证',
  blocked: '阻塞',
};

export const STEP_VERDICT_LABEL_KEY: Record<StepVerdict, string> = {
  passed: '通过',
  offline_only: '仅离线证据',
  not_applicable: '不适用',
  unverified: '未验证',
  blocked: '阻塞',
};

export const LIFECYCLE_STEP_LABEL_KEY: Record<LifecycleStep, string> = {
  install: '安装',
  configure: '配置',
  run: '运行',
  upgrade: '升级',
  disable: '停用',
  uninstall: '卸载',
  rollback: '回滚',
};

export const FAMILY_LABEL_KEY: Record<string, string> = {
  agent_wasm: 'Agent WASM',
  web_wasm: 'Web WASM',
  quickjs_script: 'QuickJS 脚本',
  quickjs_zip: 'QuickJS 任务 ZIP',
  local_collector: '本机用量采集器',
  magpie_provider: '喜鹊提供商脚本',
  magpie_non_provider: '喜鹊非提供商扩展',
};

export const BLOCKER_LABEL_KEY: Record<BlockerCode, string> = {
  upstream_rejected: '上游 v3.7.2 已拒绝该包（不兼容）',
  original_artifact_missing: '缺少固定原包字节与摘要（原包未验收）',
  missing_upstream_basis: '缺少上游原包依据，不能判定为不适用',
};

export function familyLabel(family: string, t: TFunction): string {
  const key = FAMILY_LABEL_KEY[family];
  return key ? t(key) : family;
}

export function stepVerdict(status: string): StepVerdict {
  switch (status) {
    case 'passed':
      return 'passed';
    case 'partial':
      return 'offline_only';
    case 'unsupported':
      return 'not_applicable';
    case 'blocked':
      return 'blocked';
    default:
      return 'unverified';
  }
}

export function analyzeRow(row: MatrixRow, allEvidence?: Record<string, EvidenceEntry>): RowAnalysis {
  const steps = {} as Record<LifecycleStep, StepVerdict>;
  const partialSteps: LifecycleStep[] = [];
  const passedSteps: LifecycleStep[] = [];
  for (const step of LIFECYCLE_STEPS) {
    const verdict = stepVerdict(row.lifecycle[step]?.status ?? 'untested');
    steps[step] = verdict;
    if (verdict === 'offline_only') partialSteps.push(step);
    if (verdict === 'passed') passedSteps.push(step);
  }
  const syntheticInspection = row.inspection?.scope === 'synthetic_fixture';
  const inspectionScope = row.inspection?.scope ?? null;
  const upstreamUnsupported = row.upstream.status === 'unsupported';
  const upstreamRejected = row.upstream.status === 'rejected';
  const originalArtifactMissing = row.artifact.status === 'manifest_only' || !row.artifact.sha256;

  let verdict: RowVerdict;
  let blocker: BlockerCode | null = null;
  let blockerEvidence: string[] = [];

  if (upstreamUnsupported) {
    // 不适用必须有上游原包依据（证据 id 必须指向固定版本源码/清单）。
    const hasBasis = allEvidence ? hasNotApplicableBasis(row, allEvidence) : row.upstream.evidence.length > 0;
    if (hasBasis) {
      verdict = 'not_applicable';
    } else {
      verdict = 'blocked';
      blocker = 'missing_upstream_basis';
      blockerEvidence = [];
    }
  } else if (upstreamRejected) {
    verdict = 'blocked';
    blocker = 'upstream_rejected';
    blockerEvidence = row.upstream.evidence;
  } else if (originalArtifactMissing) {
    verdict = 'blocked';
    blocker = 'original_artifact_missing';
    blockerEvidence = row.artifact.evidence;
  } else if (passedSteps.length === LIFECYCLE_STEPS.length) {
    verdict = 'passed';
  } else {
    verdict = 'unverified';
  }

  return {
    verdict,
    blocker,
    blockerEvidence,
    steps,
    partialSteps,
    passedSteps,
    syntheticInspection,
    inspectionScope,
  };
}

export type MatrixSummary = {
  total: number;
  passed: number;
  notApplicable: number;
  unverified: number;
  blocked: number;
};

export function summarizeMatrix(rows: MatrixRow[], allEvidence?: Record<string, EvidenceEntry>): MatrixSummary {
  const summary: MatrixSummary = { total: rows.length, passed: 0, notApplicable: 0, unverified: 0, blocked: 0 };
  for (const row of rows) {
    switch (analyzeRow(row, allEvidence).verdict) {
      case 'passed': summary.passed += 1; break;
      case 'not_applicable': summary.notApplicable += 1; break;
      case 'unverified': summary.unverified += 1; break;
      case 'blocked': summary.blocked += 1; break;
    }
  }
  return summary;
}

/** 只有 https 链接可以渲染成可点击证据，其他一律当文本。 */
export function safeEvidenceUrl(url: string): string | null {
  return /^https:\/\/[^\s]+$/.test(url) ? url : null;
}

export function evidenceScopeLabel(entry: EvidenceEntry, t: TFunction): string {
  if (entry.kind === 'source') return t('来源依据');
  if (entry.scope === 'synthetic') return t('合成样本（不作为原包通过依据）');
  if (entry.scope === 'original') return t('原包证据');
  return t('测试证据');
}

export function evidenceRefs(row: MatrixRow): string[] {
  const ids: string[] = [];
  const push = (values: string[] | undefined) => {
    for (const value of values ?? []) if (!ids.includes(value)) ids.push(value);
  };
  push(row.artifact.evidence);
  push(row.upstream.evidence);
  push(row.inspection?.evidence);
  for (const step of LIFECYCLE_STEPS) push(row.lifecycle[step]?.evidence);
  return ids;
}

/** 不适用必须能回溯到上游原包依据；找不到证据的 unsupported 视为阻塞。 */
export function hasNotApplicableBasis(row: MatrixRow, evidence: Record<string, EvidenceEntry>): boolean {
  return row.upstream.status === 'unsupported'
    && row.upstream.evidence.length > 0
    && row.upstream.evidence.every(id => {
      const entry = evidence[id];
      return !!entry && entry.kind === 'source';
    });
}
