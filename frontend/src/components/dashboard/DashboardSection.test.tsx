import { describe, expect, it, beforeEach } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import i18n from 'i18next';
import DashboardSection from './DashboardSection';
import { i18nReady } from '../../i18n';

beforeEach(async () => {
  localStorage.setItem('i18n_lang', 'zh');
  await i18nReady;
  await i18n.changeLanguage('zh');
});

function bodyOf(container: HTMLElement): HTMLElement {
  const body = container.querySelector('.dash-section-body') as HTMLElement | null;
  expect(body).not.toBeNull();
  return body as HTMLElement;
}

describe('DashboardSection — 仪表盘分组折叠', () => {
  it('桌面默认展开，点击可收起且不卸载子面板', () => {
    const { container, getByRole } = render(
      <DashboardSection title="用量与趋势"><div data-testid="panel">真实面板内容</div></DashboardSection>,
    );
    const toggle = getByRole('button', { name: /收起/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const body = bodyOf(container);
    expect(body.hidden).toBe(false);
    expect(body.textContent).toContain('真实面板内容');

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('展开');
    expect(body.hidden).toBe(true);
    // 折叠只隐藏 DOM：子面板保持挂载，展开后不会重新拉取或丢状态
    expect(body.textContent).toContain('真实面板内容');

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(body.hidden).toBe(false);
  });

  it('defaultOpen=false（窄屏低频组）初始折叠，展开后显示内容', () => {
    const { container, getByRole } = render(
      <DashboardSection title="排行与热力图" defaultOpen={false}>
        <div>低频图表</div>
      </DashboardSection>,
    );
    const toggle = getByRole('button', { name: /展开/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(bodyOf(container).hidden).toBe(true);

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.textContent).toContain('收起');
    expect(bodyOf(container).hidden).toBe(false);
    expect(bodyOf(container).textContent).toContain('低频图表');
  });

  it('分组标题通过 aria-labelledby 关联，折叠按钮通过 aria-controls 关联内容区', () => {
    const { container, getByRole } = render(
      <DashboardSection title="缓存效率"><div /></DashboardSection>,
    );
    const section = container.querySelector('section.dash-section') as HTMLElement;
    const heading = section.querySelector('h2') as HTMLElement;
    expect(section.getAttribute('aria-labelledby')).toBe(heading.id);
    const toggle = getByRole('button');
    const body = bodyOf(container);
    expect(toggle.getAttribute('aria-controls')).toBe(body.id);
  });
});
