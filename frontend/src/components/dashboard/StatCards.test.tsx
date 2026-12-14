import { beforeEach, describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import i18n from 'i18next';
import StatCards from './StatCards';
import { i18nReady } from '../../i18n';

// 全量套件里别的测试文件会把 localStorage 的 i18n_lang 污染成 en（jsdom 共享环境），
// 而本文件有断言中文文案的用例（金额格按视角分名）。钉回 zh 并真正切换语言，
// 否则只写 localStorage 不会让已初始化的 i18n 重新生效（单跑绿、全量红）。
beforeEach(async () => {
  localStorage.setItem('i18n_lang', 'zh');
  await i18nReady;
  await i18n.changeLanguage('zh');
});

const ov = {
  total_requests: 120,
  success_requests: 100,
  input_tokens: 5000,
  output_tokens: 2000,
  total_cost: 30,
  active_days: 10,
  streak: 3,
};

describe('StatCards — 趋势 delta + sparkline（#11）', () => {
  it('缺省（无 prev/series）时不渲染 delta 与 sparkline，与旧版一致', () => {
    const { container } = render(<StatCards overview={ov} />);
    expect(container.textContent).not.toContain('▲');
    expect(container.textContent).not.toContain('▼');
    expect(container.querySelectorAll('svg')).toHaveLength(0);
  });

  it('有 prev 时给出环比 delta（▲/▼ + 百分点）', () => {
    const { container } = render(<StatCards overview={ov} prev={{ ...ov, total_requests: 100, success_requests: 90, input_tokens: 4000, output_tokens: 1000, total_cost: 40 }} />);
    // 请求 120 vs 100 → ▲ 20.0%
    expect(container.textContent).toContain('▲ 20.0%');
    // 成功率 100/120=83.3% vs 90/100=90.0% → ▼ 6.7pp
    expect(container.textContent).toContain('▼ 6.7pp');
    // token 7000 vs 5000 → ▲ 40.0%
    expect(container.textContent).toContain('▲ 40.0%');
    // 成本 30 vs 40 → ▼ 25.0%
    expect(container.textContent).toContain('▼ 25.0%');
  });

  it('有 series 时渲染小 sparkline（面积+折线），走势方向决定配色', () => {
    const rising = render(<StatCards overview={ov} series={[1, 2, 3, 4]} />);
    const svg = rising.container.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute('width')).toBe('88');
    // 上行用 mint，下行用 coral
    expect(svg?.innerHTML).toContain('var(--mint)');
    const falling = render(<StatCards overview={ov} series={[4, 3, 2, 1]} />);
    expect(falling.container.querySelector('svg')?.innerHTML).toContain('var(--coral)');
  });

  it('series 只有 1 个点时不画 sparkline', () => {
    const { container } = render(<StatCards overview={ov} series={[42]} />);
    expect(container.querySelectorAll('svg')).toHaveLength(0);
  });

  it('连续天数卡无 delta（绝对值指标）', () => {
    const { container } = render(<StatCards overview={ov} prev={{ ...ov, streak: 99 }} />);
    expect(container.textContent).not.toContain('▼ 96.0%');
  });

  it('金额格统一为「消费」口径（≠上游成本），普通用户叫「总消费」', () => {
    // 后端只有一个金额量（overview 的 total_cost／额度）：它是按定价从配额扣减的
    // 消费，不是真正的上游成本。旧文案管理员叫「总成本」会误读成「付给上游的钱」，
    // 故统一为「消费」口径；读数同源，只换标签。
    const admin = render(<StatCards overview={ov} />);
    expect(admin.container.textContent).toContain('总消费（配额）');
    expect(admin.container.textContent).not.toContain('总成本');
    const personal = render(<StatCards overview={ov} personal />);
    expect(personal.container.textContent).toContain('总消费');
    expect(personal.container.textContent).not.toContain('总成本');
    // 读数同源：两视图的金额字符串逐字一致（只换标签，不换数）
    const strip = (root: HTMLElement): string[] =>
      [...root.querySelectorAll('.stat-value')].map((v) => v.textContent ?? '');
    expect(strip(personal.container)).toEqual(strip(admin.container));
  });
});
