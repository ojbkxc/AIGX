import { describe, expect, it } from 'vitest';
import magpiePins from '../api/magpieSamplePins.json';
import matrix from './plugin-compatibility.json';

const sha256 = /^[a-f0-9]{64}$/;
const commit = /^[a-f0-9]{40}$/;
const steps = ['install', 'configure', 'run', 'upgrade', 'disable', 'uninstall', 'rollback'];
const evidence = new Map<string, { kind: string; commit: string; url: string; check: string; scope?: string }>(
  Object.entries(matrix.evidence),
);

function refs(ids: string[]) {
  expect(ids.length).toBeGreaterThan(0);
  return ids.map(id => {
    const entry = evidence.get(id);
    if (!entry) throw new Error(`Missing compatibility evidence: ${id}`);
    return entry;
  });
}

describe('fixed plugin compatibility evidence', () => {
  it('covers each plugin family with a unique fixed sample and seven lifecycle steps', () => {
    expect(matrix.schemaVersion).toBe(1);
    expect(matrix.baselines.agent2api).toEqual({
      version: '3.7.2',
      commit: 'd11b649bac0042cc5afbe8e0b36de5fedfd6f8db',
    });
    expect(new Set(matrix.rows.map(row => row.id)).size).toBe(matrix.rows.length);
    expect([...new Set(matrix.rows.map(row => row.family))]).toEqual([
      'agent_wasm', 'web_wasm', 'quickjs_script', 'quickjs_zip', 'local_collector',
      'magpie_provider', 'magpie_non_provider',
    ]);
    for (const row of matrix.rows) {
      expect(row.sample.version).toMatch(/^\d+\.\d+\.\d+(?:-[\w.]+)?$/);
      expect(Object.keys(row.lifecycle)).toEqual(steps);
      expect(refs(row.upstream.evidence).every(item => item.kind === 'source')).toBe(true);
    }
  });

  it('links source evidence to immutable revisions and test evidence to specific CI jobs', () => {
    for (const entry of evidence.values()) {
      expect(entry.commit).toMatch(commit);
      expect(entry.check.length).toBeGreaterThan(0);
      if (entry.kind === 'source') {
        expect(entry.url).toContain(`/blob/${entry.commit}/`);
      } else if (entry.kind === 'release') {
        expect(entry.scope).toBe('original');
        expect(entry.commit).toBe('694d5d95e2ad721dc0980bf114997d507e5997fa');
        expect(entry.url).toMatch(
          /^https:\/\/github\.com\/ProvidersPlugin\/Agent2Providers\/releases\/download\/v3\.5\.0-beta\.2\/agent2api-wasm-[a-z-]+-0\.1\.0-beta\.[12]-wasm32-unknown-unknown\.zip$/,
        );
      } else {
        expect(entry.kind).toBe('ci');
        expect(entry.url).toMatch(/^https:\/\/github\.com\/ojbkxc\/AIGX\/actions\/runs\/\d+\/job\/\d+$/);
        expect(['original', 'synthetic']).toContain(entry.scope);
      }
    }
  });

  it('binds digest claims to exact bytes and keeps source manifests distinct from archive verification', () => {
    for (const { artifact, inspection } of matrix.rows) {
      const artifactEvidence = refs(artifact.evidence);
      switch (artifact.status) {
        case 'release_bytes_verified':
          expect(artifact.sha256).toMatch(sha256);
          expect(artifact.url).toMatch(/^https:\/\//);
          expect(artifactEvidence.every(item => (item.kind === 'ci' || item.kind === 'release') && item.scope === 'original')).toBe(true);
          if (artifact.kind === 'release_zip') expect(artifact.wasmSha256).toMatch(sha256);
          break;
        case 'source_bytes_verified':
          expect(['source_script', 'source_tree']).toContain(artifact.kind);
          expect(artifact.sha256).toMatch(sha256);
          expect(artifact.bytes).toBeGreaterThan(0);
          expect(artifactEvidence.every(item => item.kind === 'source')).toBe(true);
          break;
        default:
          expect(artifact.status).toBe('manifest_only');
          expect(artifact.sha256).toBeNull();
          expect(artifactEvidence.every(item => item.kind === 'source')).toBe(true);
      }
      if (inspection) {
        const inspectionEvidence = refs(inspection.evidence);
        expect(inspectionEvidence.every(item => item.kind === 'ci')).toBe(true);
        if (inspection.scope === 'original_source') expect(artifact.kind).toBe('source_script');
        expect(['original_archive', 'original_source', 'synthetic_fixture']).toContain(inspection.scope);
        const scope = inspection.scope === 'synthetic_fixture' ? 'synthetic' : 'original';
        expect(inspectionEvidence.every(item => item.scope === scope)).toBe(true);
      }
    }
    const litellm = matrix.rows.find(row => row.id === 'magpie-litellm');
    expect(litellm?.sample.version).toBe(magpiePins.provider.version);
    expect(litellm?.artifact.sha256).toBe(magpiePins.provider.sha256);
    expect(litellm?.artifact.dependencies).toEqual([{
      name: magpiePins.zod.name,
      version: magpiePins.zod.version,
      sha256: magpiePins.zod.sha256,
    }]);
  });

  it('does not promote AtomCode offline receiver evidence to installation or lifecycle parity', () => {
    const atomcode = matrix.rows.find(row => row.id === 'atomcode');
    expect(atomcode?.lifecycle.run.status).toBe('partial');
    expect(atomcode?.lifecycle.run.evidence).toContain('atomcode-offline-operator-ci');
    expect(atomcode?.lifecycle.run.evidence).toContain('atomcode-sealed-receiver-ci');
    expect(atomcode?.lifecycle.install).toEqual({ status: 'untested' });
    expect(atomcode?.lifecycle.rollback).toEqual({ status: 'untested' });
  });

  it('keeps archive, synthetic, and partial tests distinct from lifecycle acceptance', () => {
    for (const row of matrix.rows) {
      for (const [step, result] of Object.entries(row.lifecycle)) {
        switch (result.status) {
          case 'partial':
            expect(['configure', 'run']).toContain(step);
            expect(refs(result.evidence ?? []).every(item => item.kind === 'ci' && item.scope === 'original')).toBe(true);
            break;
          case 'unsupported':
            expect(row.upstream.status).toBe('unsupported');
            expect(refs(result.evidence ?? []).every(item => item.kind === 'source')).toBe(true);
            break;
          default:
            expect(result.status).toBe('untested');
            expect(result.evidence).toBeUndefined();
        }
      }
    }
    const codearts = matrix.rows.find(row => row.id === 'codearts');
    expect(codearts?.upstream.status).toBe('rejected');
    expect(codearts?.artifact.status).toBe('release_bytes_verified');
    expect(codearts?.lifecycle.install.status).toBe('untested');
    for (const id of ['workbuddy', 'workbuddy-intl', 'raccoon']) {
      const row = matrix.rows.find(item => item.id === id);
      expect(row?.upstream.status).toBe('rejected');
      expect(row?.artifact.status).toBe('release_bytes_verified');
      expect(row?.lifecycle.install.status).toBe('untested');
    }
    const loomy = matrix.rows.find(row => row.id === 'loomy');
    expect(loomy?.upstream.status).toBe('format_supported');
    expect(loomy?.artifact.status).toBe('release_bytes_verified');
    expect(loomy?.lifecycle.install.status).toBe('untested');
    const magpieProvider = matrix.rows.find(row => row.id === 'magpie-community-provider');
    expect(magpieProvider?.artifact.status).toBe('source_bytes_verified');
    expect(magpieProvider?.artifact.kind).toBe('source_tree');
    expect(magpieProvider?.upstream.status).toBe('format_supported');
    for (const id of ['magpie-community-hooks', 'magpie-community-tools', 'magpie-community-agents', 'magpie-community-pages']) {
      const row = matrix.rows.find(item => item.id === id);
      expect(row?.upstream.status).toBe('unsupported');
      expect(row?.artifact.status).toBe('source_bytes_verified');
      expect(row?.lifecycle.install.status).toBe('unsupported');
    }
    const collector = matrix.rows.find(row => row.id === 'claude-code');
    expect(collector?.artifact.status).toBe('manifest_only');
    expect(collector?.inspection?.scope).toBe('synthetic_fixture');
    expect(collector?.lifecycle.run.status).toBe('untested');
    const taskRows = matrix.rows.filter(row => row.sample.package === 'agent2api-task-ai-status-watch');
    expect(taskRows.map(row => row.artifact.status)).toEqual(['source_bytes_verified', 'manifest_only']);
    expect(taskRows.map(row => row.inspection?.scope ?? null)).toEqual(['original_source', null]);
    expect(taskRows.every(row => row.lifecycle.run.status === 'untested')).toBe(true);
    expect(taskRows.every(row => row.lifecycle.install.status === 'untested')).toBe(true);
  });
});
