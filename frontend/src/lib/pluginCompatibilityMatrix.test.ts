import { describe, expect, it } from 'vitest';
import matrixJson from './plugin-compatibility.json';
import {
  LIFECYCLE_STEPS,
  analyzeRow,
  evidenceRefs,
  hasNotApplicableBasis,
  safeEvidenceUrl,
  summarizeMatrix,
  type CompatibilityMatrix,
} from './pluginCompatibilityMatrix';

const matrix = matrixJson as unknown as CompatibilityMatrix;
const byId = (id: string) => {
  const row = matrix.rows.find(item => item.id === id);
  if (!row) throw new Error(`missing row ${id}`);
  return row;
};

describe('plugin compatibility matrix classification', () => {
  it('never marks any current original package as passed', () => {
    const summary = summarizeMatrix(matrix.rows, matrix.evidence);
    expect(summary).toEqual({ total: 17, passed: 0, notApplicable: 5, unverified: 6, blocked: 6 });
    for (const row of matrix.rows) {
      expect(analyzeRow(row, matrix.evidence).verdict).not.toBe('passed');
      for (const step of LIFECYCLE_STEPS) {
        expect(analyzeRow(row, matrix.evidence).steps[step]).not.toBe('passed');
      }
    }
  });

  it('keeps partial offline evidence distinct from passed lifecycle steps', () => {
    const atomcode = analyzeRow(byId('atomcode'), matrix.evidence);
    expect(atomcode.verdict).toBe('unverified');
    expect(atomcode.partialSteps).toEqual(['configure', 'run']);
    expect(atomcode.steps.install).toBe('unverified');
    expect(atomcode.steps.rollback).toBe('unverified');

    const litellm = analyzeRow(byId('magpie-litellm'), matrix.evidence);
    expect(litellm.verdict).toBe('unverified');
    expect(litellm.partialSteps).toEqual(['configure', 'run']);
  });

  it('classifies the new Agent2Providers and Magpie community rows without promotion', () => {
    for (const id of ['workbuddy', 'workbuddy-intl', 'raccoon']) {
      const analysis = analyzeRow(byId(id), matrix.evidence);
      expect(analysis.verdict).toBe('blocked');
      expect(analysis.blocker).toBe('upstream_rejected');
      expect(analysis.passedSteps).toEqual([]);
    }
    const loomy = analyzeRow(byId('loomy'), matrix.evidence);
    expect(loomy.verdict).toBe('unverified');
    expect(loomy.passedSteps).toEqual([]);
    const provider = analyzeRow(byId('magpie-community-provider'), matrix.evidence);
    expect(provider.verdict).toBe('unverified');
    expect(provider.passedSteps).toEqual([]);
    for (const id of ['magpie-community-hooks', 'magpie-community-tools', 'magpie-community-agents', 'magpie-community-pages']) {
      const row = byId(id);
      const analysis = analyzeRow(row, matrix.evidence);
      expect(analysis.verdict).toBe('not_applicable');
      expect(hasNotApplicableBasis(row, matrix.evidence)).toBe(true);
      for (const step of LIFECYCLE_STEPS) expect(analysis.steps[step]).toBe('not_applicable');
    }
  });

  it('marks rejected upstream packages and missing original bytes as blocked with evidence', () => {
    const codearts = analyzeRow(byId('codearts'), matrix.evidence);
    expect(codearts.verdict).toBe('blocked');
    expect(codearts.blocker).toBe('upstream_rejected');
    expect(codearts.blockerEvidence.length).toBeGreaterThan(0);

    const taskZip = analyzeRow(byId('ai-status-watch-zip'), matrix.evidence);
    expect(taskZip.verdict).toBe('blocked');
    expect(taskZip.blocker).toBe('original_artifact_missing');

    const collector = analyzeRow(byId('claude-code'), matrix.evidence);
    expect(collector.verdict).toBe('blocked');
    expect(collector.blocker).toBe('original_artifact_missing');
    expect(collector.syntheticInspection).toBe(true);
  });

  it('requires original-package source evidence for not-applicable and records the basis', () => {
    const sessionTitle = byId('magpie-session-title');
    expect(analyzeRow(sessionTitle, matrix.evidence).verdict).toBe('not_applicable');
    expect(hasNotApplicableBasis(sessionTitle, matrix.evidence)).toBe(true);
    for (const step of LIFECYCLE_STEPS) {
      expect(analyzeRow(sessionTitle, matrix.evidence).steps[step]).toBe('not_applicable');
    }
    expect(sessionTitle.upstream.evidence.every(id => matrix.evidence[id].kind === 'source')).toBe(true);

    const withoutBasis = { ...sessionTitle, upstream: { status: 'unsupported', evidence: [] } };
    const verdict = analyzeRow(withoutBasis, matrix.evidence);
    expect(verdict.verdict).toBe('blocked');
    expect(verdict.blocker).toBe('missing_upstream_basis');
  });

  it('does not let synthetic evidence substitute for original packages', () => {
    for (const row of matrix.rows) {
      const analysis = analyzeRow(row, matrix.evidence);
      if (row.inspection?.scope === 'synthetic_fixture') {
        expect(analysis.syntheticInspection).toBe(true);
        expect(analysis.verdict).not.toBe('passed');
      }
      const refs = evidenceRefs(row);
      for (const id of refs) {
        expect(matrix.evidence[id], `row ${row.id} references missing evidence ${id}`).toBeDefined();
      }
    }
    const claude = byId('claude-code');
    expect(claude.inspection?.evidence.every(id => matrix.evidence[id].scope === 'synthetic')).toBe(true);
  });

  it('only treats https urls as clickable evidence links', () => {
    expect(safeEvidenceUrl('https://github.com/ojbkxc/AIGX')).toBe('https://github.com/ojbkxc/AIGX');
    expect(safeEvidenceUrl('javascript:alert(1)')).toBeNull();
    expect(safeEvidenceUrl('http://example.test')).toBeNull();
  });
});
