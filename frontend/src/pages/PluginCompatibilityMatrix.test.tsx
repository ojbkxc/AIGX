import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PluginCompatibilityMatrix from './PluginCompatibilityMatrix';

// `t` 必须自始至终是同一个函数引用：LivePluginCompatibility 的 useEffect 依赖
// `[reload, t]`，若每次渲染都返回新函数就会 effect -> setState -> 重渲染 -> effect
// 无限循环（单跑本文件即 163s 后 ERR_WORKER_OUT_OF_MEMORY）。
vi.mock('react-i18next', () => {
  const t = (value: string) => value;
  return { useTranslation: () => ({ t }) };
});
afterEach(() => cleanup());

function renderPage(entry = '/plugin-compatibility') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <PluginCompatibilityMatrix />
    </MemoryRouter>,
  );
}

describe('PluginCompatibilityMatrix page', () => {
  it('filters original package evidence and summaries without counting the other ecosystem', () => {
    renderPage('/plugin-compatibility?ecosystem=magpie&from=maintenance');
    expect(screen.getByRole('link', { name: '喜鹊（Magpie）插件' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('link', { name: 'A2A 原生插件' }).getAttribute('href')).toBe('/plugin-compatibility?ecosystem=a2a&from=maintenance');
    expect(screen.getByTestId('compat-summary-total').textContent).toContain('7');
    expect(screen.getByTestId('compat-summary-通过').textContent).toContain('0');
    expect(screen.getByTestId('compat-row-magpie-community-tools')).toBeTruthy();
    expect(screen.queryByTestId('compat-row-workbuddy')).toBeNull();
  });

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

  it('uses the exact package brand without changing compatibility verdicts', () => {
    renderPage();
    const row = screen.getByTestId('compat-row-deepseek-web');
    expect(row.querySelector('summary img')?.getAttribute('src')).toBe('/providers/deepseek.png');
    expect(row.querySelector('summary img')?.getAttribute('alt')).toBe('');
    expect(screen.getByTestId('compat-verdict-deepseek-web').textContent).toBe('未验证');
  });

  it('renders release evidence, source-tree rows and catalog sync bounds without promoting them', () => {
    renderPage();
    const workbuddy = screen.getByTestId('compat-row-workbuddy');
    expect(within(workbuddy).getByTestId('compat-blocker-workbuddy').textContent)
      .toContain('上游 v3.7.2 已拒绝');
    expect(within(workbuddy).getByTestId('compat-evidence-workbuddy-release-asset').textContent)
      .toContain('原包证据');
    expect(within(workbuddy).queryByText('通过')).toBeNull();

    const loomy = screen.getByTestId('compat-row-loomy');
    expect(within(loomy).getByTestId('compat-evidence-loomy-release-asset').textContent)
      .toContain('原包证据');
    expect(within(loomy).queryByText('通过')).toBeNull();
    expect(within(loomy).getByTestId('compat-step-loomy-install').textContent).toContain('未验证');

    const provider = screen.getByTestId('compat-row-magpie-community-provider');
    expect(within(provider).getByText(/原包源码树已核验/)).toBeTruthy();
    expect(within(provider).queryByText('通过')).toBeNull();
    expect(within(provider).getByTestId('compat-step-magpie-community-provider-run').textContent)
      .toContain('未验证');

    const hooks = screen.getByTestId('compat-row-magpie-community-hooks');
    expect(within(hooks).getByText('不适用依据：上游不支持该包形态，见下方来源证据。')).toBeTruthy();
    expect(within(hooks).getByTestId('compat-step-magpie-community-hooks-install').textContent)
      .toContain('不适用');

    expect(screen.getByTestId('compat-catalog-limits').textContent)
      .toContain('最多 1024 个模型、单个模型 ID 最多 512 字节、每账号合计最多 256 KiB');
    expect(screen.getByTestId('compat-catalog-limits').textContent)
      .toContain('not_refreshed / incomplete 保留旧草稿并标记过期');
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
