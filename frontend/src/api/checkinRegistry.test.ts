import { describe, expect, it } from 'vitest';
import { checkinSnapshotName, readRegistryCheckins, type RegistryCheckinAccount } from './checkinRegistry';

const id = '00000000-0000-4000-8000-000000000001';
const row: RegistryCheckinAccount = { provider_account_id:id,tenant_id:'mine',provider:'qoder',plugin_id:'fixture',
  generation:1,revision:3,status:'active',binding_state:'unlinked',checkin_account_id:null,label:null };
const receipt = {account_id:id,tenant_id:'mine',provider:'qoder',generation:1,revision:3,email:'saved@example.test'};

describe('admin check-in directory identities', () => {
  it('joins plan and directory snapshots only at the identical registry state', () => {
    const [saved] = readRegistryCheckins([row],[receipt]);
    expect(checkinSnapshotName(row,saved)).toBe('saved@example.test');
    for (const change of [{tenant_id:'other'},{plugin_id:'other'},{provider:'other'},{revision:4},{generation:2},{status:'disabled' as const}]) {
      expect(checkinSnapshotName({...row,...change},saved)).toBe(id);
    }
  });
  it('does not use embedded, ambiguous, revoked, or stale profile fields', () => {
    for (const [record, receipts] of [
      [{...row,display_profile:{email:'injected@example.test'}},undefined],
      [row,[receipt,receipt]], [{...row,status:'revoked'},[receipt]], [row,[{...receipt,revision:4}]],
    ] as const) expect(readRegistryCheckins([record],receipts)[0].display_profile).toBeUndefined();
  });
});
