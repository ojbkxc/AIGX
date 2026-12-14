import { describe, expect, it } from 'vitest';
import { emptyProfile, type RoutingGroup, type RoutingProfiles } from '../../types/routing-profile';
import { profileChanges, sameRoutingProfiles } from './profileChanges';

const group = (id: string): RoutingGroup => ({
  id, name: 'Same label', model: 'demo', strategy: null, sticky: null, priority: null, members: [],
});

const fixture = (): RoutingProfiles => ({
  global: emptyProfile(),
  models: { demo: { ...emptyProfile(), sticky: 'session' } },
  groups: [group('first'), group('second')],
});

describe('routing profile impact', () => {
  it('treats reordered object keys and inherited null as unchanged', () => {
    const before = fixture();
    const after = fixture();
    const { strategy: _inherit, ...rest } = after.models.demo;
    after.models.demo = { ...rest } as typeof rest & { strategy: null };
    expect(sameRoutingProfiles(before, after)).toBe(true);
    expect(profileChanges(before, after)).toMatchObject({ rows: [], needsConfirm: false });
  });

  it('keeps a small model override change one-click', () => {
    const after = fixture();
    after.models.demo.sticky = 'auto';
    expect(profileChanges(fixture(), after)).toMatchObject({
      rows: [{ scope: 'model', id: 'demo', fields: ['sticky'] }], needsConfirm: false,
    });
  });

  it('requires confirmation for global and inherited changes, not explicit empty', () => {
    const after = fixture();
    after.global.sticky = 'session';
    after.models.demo.sticky = null;
    after.models.demo.default_group = '';
    const result = profileChanges(fixture(), after);
    expect(result).toMatchObject({ global: true, inheritance: true, needsConfirm: true });
    const explicitEmpty = fixture();
    explicitEmpty.models.demo.default_group = '';
    expect(profileChanges(fixture(), explicitEmpty)).toMatchObject({ inheritance: false, needsConfirm: false });
  });

  it('warns when a model moves to a different default group', () => {
    const before = fixture();
    const after = fixture();
    before.models.demo.default_group = 'first';
    after.models.demo.default_group = 'second';
    expect(profileChanges(before, after)).toMatchObject({ inheritance: true, needsConfirm: true });
  });

  it('requires confirmation for group deletions by actual ID, not duplicate group names', () => {
    const after = fixture();
    after.groups.shift();
    expect(profileChanges(fixture(), after)).toMatchObject({
      rows: [{ scope: 'group', id: 'first', kind: 'removed' }], removedGroups: 1, needsConfirm: true,
    });
  });

  it('does not silently ignore group order when comparing revisions', () => {
    const after = fixture();
    after.groups.reverse();
    expect(sameRoutingProfiles(fixture(), after)).toBe(false);
    expect(profileChanges(fixture(), after)).toMatchObject({ rows: [], groupOrder: true, needsConfirm: true });
  });
});
