import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PluginCompatibilityMatrix from './PluginCompatibilityMatrix';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (value: string) => value }) }));
afterEach(() => cleanup());

function renderPage() {
  return render(
    <MemoryRouter>
      <PluginCompatibilityMatrix />
    </MemoryRouter>,
  );
}

describe('PluginCompatibilityMatrix page', () => {
  it('shows all original packages with four-state verdicts, blockers and evidence', () => {
    renderPage();
    expect(screen.getByTestId('compat-summary-total').textContent).toContain('17');
    expect(screen.getByTestId('compat-summary-通过').textContent).toContain('0');
    expect(screen.getByTestId('compat-summary-不适用').textContent).toContain('5');
    expect(screen.getByTestId('compat-summary-未验证').textContent).toContain('6');
    expect(screen.getByTestId('compat-summary-阻塞').textContent).toContain('6');

    expect(screen.getByTestId('compat-verdict-atomcode').textContent).toBe('未验证');
    expect(screen.getByTestId('compat-offline-atomcode').textContent).toBe('仅离线证据');
    expect(screen.getByTestId('compat-verdict-codearts').textContent).toBe('阻塞');
    expect(screen.getByTestId('compat-verdict-magpie-session-title').textContent).toBe('不适用');
    expect(screen.getByTestId('compat-verdict-claude-code').textContent).toBe('阻塞');
    expect(screen.getByTestId('compat-verdict-deepseek-web').textContent).toBe('未验证');
    expect(screen.getByTestId('compat-verdict-ai-status-watch-js').textContent).toBe('未验证');
    expect(screen.getByTestId('compat-verdict-ai-status-watch-zip').textContent).toBe('阻塞');
    expect(screen.getByTestId('compat-verdict-magpie-litellm').textContent).toBe('未验证');
    expect(screen.getByTestId('compat-verdict-workbuddy').textContent).toBe('阻塞');
    expect(screen.getByTestId('compat-verdict-workbuddy-intl').textContent).toBe('阻塞');
    expect(screen.getByTestId('compat-verdict-raccoon').textContent).toBe('阻塞');
    expect(screen.getByTestId('compat-verdict-loomy').textContent).toBe('未验证');
    expect(screen.getByTestId('compat-verdict-magpie-community-provider').textContent).toBe('未验证');
    expect(screen.getByTestId('compat-verdict-magpie-community-hooks').textContent).toBe('不适用');
    expect(screen.getByTestId('compat-verdict-magpie-community-tools').textContent).toBe('不适用');
    expect(screen.getByTestId('compat-verdict-magpie-community-agents').textContent).toBe('不适用');
    expect(screen.getByTestId('compat-verdict-magpie-community-pages').textContent).toBe('不适用');
  });

  it('labels synthetic previews and missing original bytes as blockers, never as passed', () => {
    renderPage();
    const claude = screen.getByTestId('compat-row-claude-code');
    expect(within(claude).getByTestId('compat-blocker-claude-code').textContent)
      .toContain('缺少固定原包字节与摘要');
    expect(within(claude).getByTestId('compat-synthetic-claude-code').textContent)
      .toContain('合成样本');
    expect(within(claude).getByTestId('compat-evidence-claude-code-synthetic-static-ci').textContent)
      .toContain('合成样本');
    expect(within(claude).queryByText('通过')).toBeNull();
    expect(within(claude).getByTestId('compat-step-claude-code-install').textContent).toContain('未验证');

    const codearts = screen.getByTestId('compat-row-codearts');
    expect(within(codearts).getByTestId('compat-blocker-codearts').textContent)
      .toContain('上游 v3.7.2 已拒绝');
    expect(within(codearts).getByTestId('compat-step-codearts-run').textContent).toContain('仅离线证据');
    expect(within(codearts).queryByText('通过')).toBeNull();
  });

  it('renders evidence links only as https and exposes source basis for unsupported packages', () => {
    renderPage();
    const sessionTitle = screen.getByTestId('compat-row-magpie-session-title');
    expect(within(sessionTitle).getByText('不适用依据：上游不支持该包形态，见下方来源证据。')).toBeTruthy();
    expect(within(sessionTitle).getByTestId('compat-step-magpie-session-title-install').textContent)
      .toContain('不适用');
    const links = screen.getAllByRole('link');
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link.getAttribute('href') ?? '').toMatch(/^(\/|https:\/\/)/);
    }
    expect(links.some(link => (link.getAttribute('href') ?? '').startsWith('https://github.com/ojbkxc/AIGX/actions/runs/')))
      .toBe(true);
  });
});
