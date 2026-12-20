// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MagpieCapabilityInventory } from './MagpieCapabilityInventory';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(cleanup);

it('shows the five upstream capabilities without claiming AIGX support or offering execution', () => {
  const { container } = render(<MagpieCapabilityInventory />);
  expect(screen.getAllByText('AIGX 尚未验证')).toHaveLength(5);
  expect(screen.getAllByRole('link')).toHaveLength(5);
  for (const link of screen.getAllByRole('link')) {
    expect(link.getAttribute('href')).toMatch(/^https:\/\/github\.com\/yetone\/magpie\/blob\/31ab9f6762cef473cd32fcd26acc41c91a40665f\/docs\/subsystems\//);
  }
  expect(container.querySelector('iframe, script, form, button')).toBeNull();
});

it('distinguishes supported, unsupported and unknown evidence without rendering arbitrary input', () => {
  render(<MagpieCapabilityInventory compatibility={{ tools: 'verified', pages: 'unsupported' }} />);
  expect(screen.getByText('兼容已验证')).toBeTruthy();
  expect(screen.getByText('不支持')).toBeTruthy();
  expect(screen.getAllByText('AIGX 尚未验证')).toHaveLength(3);
});
