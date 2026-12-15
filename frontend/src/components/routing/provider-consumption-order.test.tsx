import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ProviderConsumptionOrder from './ProviderConsumptionOrder';
import { profileChanges } from './profileChanges';
import type { RoutingProfiles } from '../../types/routing-profile';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (value: string, options?: { provider: string }) => value.replace('{{provider}}', options?.provider ?? ''),
  }),
}));

describe('provider balance ordering', () => {
  it('preserves other families and clears the local rule without submitting', () => {
    const onChange = vi.fn();
    const view = render(<ProviderConsumptionOrder value={{ openai_compatible: 'high', zai: 'low' }}
      profilesEnabled={false} onChange={onChange} />);
    expect(view.getByText('多规则档案关闭，已保存的余额规则暂不生效。')).toBeTruthy();
    fireEvent.change(view.getByLabelText('OpenAI 兼容 渠道余额排序'), { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith({ zai: 'low' });
    view.rerender(<ProviderConsumptionOrder value={{ zai: 'low' }} profilesEnabled onChange={onChange} />);
    fireEvent.change(view.getByLabelText('z.ai 渠道余额排序'), { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });

  it('requires review even when only the global balance rule changes', () => {
    const base: RoutingProfiles = {
      global: { scope: null, strategy: null, sticky: null, priority: null, needs: null, default_group: null },
      models: {}, groups: [],
    };
    const next: RoutingProfiles = { ...base, provider_balance_order: { zai: 'high' } };
    const result = profileChanges(base, next);
    expect(result.needsConfirm).toBe(true);
    expect(result.rows).toMatchObject([{ scope: 'balance', fields: ['provider_balance_order'] }]);
  });
});
