import { describe, expect, it } from 'vitest';
import { readPublicationBlockers } from './PluginAccountPreEnrollments';

describe('plugin catalog publication blockers', () => {
  it('renders the recognized reasons once without echoing arbitrary data', () => {
    expect(readPublicationBlockers([
      'runner_unavailable', 'toString', '<unknown>', 'runner_unavailable',
      'validation_missing', 'shared_authority_unavailable', null,
    ])).toEqual(['runner_unavailable', 'validation_missing', 'shared_authority_unavailable']);
  });

  it('accepts older responses with no reasons without implying readiness', () => {
    expect(readPublicationBlockers(undefined)).toEqual([]);
    expect(readPublicationBlockers('runner_unavailable')).toEqual([]);
  });
});
