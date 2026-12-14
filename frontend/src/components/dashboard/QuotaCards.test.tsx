import { describe, expect, it, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import i18n from 'i18next';
import QuotaCards from './QuotaCards';
import { i18nReady } from '../../i18n';
import { setQuotaPerYuan } from '../../lib/quotaRate';

// 全量套件里别的测试文件会把 localStorage 的 i18n_lang 污染成 en（jsdom 共享环境），
// 断言依赖中文文案 → 每个用例前钉回 zh
beforeEach(async () => {
  localStorage.setItem('i18n_lang', 'zh');
  await i18nReady;
  await i18n.changeLanguage('zh');
  setQuotaPerYuan(200);
});

describe('QuotaCards — 三卡合并（#17）', () => {
  it('单卡 + 进度条承载 总/已用/剩余，不再三卡冗余', () => {
    const { container } = render(<QuotaCards monthlyUsed={3000} monthlyLimit={10000} />);
    expect(container.querySelectorAll('.stat-card')).toHaveLength(1);
    const text = container.textContent ?? '';
    expect(text).toContain('15.00'); // 已用（额度 → 元：3000/200）
    expect(text).toContain('50.00'); // 总配额（10000/200）
    expect(text).toContain('35.00'); // 剩余 = 总 − 已用（7000/200）
    expect(text).toContain('30.0%'); // 已消耗
    expect(text).toContain('已消耗');
  });

  it('未设限额时显示未设限额，不画进度条', () => {
    const { container } = render(<QuotaCards monthlyUsed={500} monthlyLimit={null} />);
    const text = container.textContent ?? '';
    expect(text).toContain('未设限额');
    expect(text).not.toContain('已消耗');
    expect(container.querySelector('div[style*="overflow: hidden"]')).toBeNull();
  });

  it('已耗 >80% 进度条走红色档', () => {
    const { container } = render(<QuotaCards monthlyUsed={8500} monthlyLimit={10000} />);
    const bar = container.querySelector('div[style*="overflow: hidden"] div');
    // React 18 序列化颜色带空格
    expect(bar?.getAttribute('style')).toContain('rgb(239, 68, 68)');
  });
});
