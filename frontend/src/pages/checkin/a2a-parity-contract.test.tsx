/// <reference types="vite/client" />
import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import zh from '../../i18n/zh.json';
import en from '../../i18n/en.json';
import MakeupTab from './MakeupTab';
import { CHECKIN_TABS } from './types';

/**
 * A2A v3.7.4 签到中心对照守卫（见 docs/a2a-checkin-parity.md）。
 * 参照：desktop-tauri/ui-islands/src/islands/checkin-page.tsx。
 * 规则：AIGX 后端没有的能力不渲染、不造数字；只允许页面级一处降级说明。
 */

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key),
    i18n: { language: 'zh' },
  }),
}));

const sources = import.meta.glob('./*.{ts,tsx}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const read = (name: string): string => sources['./' + name];
const page = read('CheckinCenterPage.tsx');
const center = read('CenterTab.tsx');
const schedule = read('ScheduleTab.tsx');
const makeup = read('MakeupTab.tsx');
const records = read('RecordsTab.tsx');
const all = page + center + schedule + makeup + records;

describe('checkin center 1:1 with A2A', () => {
  it('keeps the four A2A tabs in A2A order', () => {
    expect([...CHECKIN_TABS]).toEqual(['center', 'schedule', 'makeup', 'records']);
    for (const marker of ['签到中心', '定时签到', '定时补签', '签到记录']) expect(page, marker).toContain(marker);
  });

  it('keeps every A2A header / stats / filter control', () => {
    for (const marker of ['刷新', '今日签到', '待核对', '自动执行已暂停', '自动执行已开启', 'ck-metric-link']) {
      expect(page, marker).toContain(marker);
    }
    for (const marker of ['按账号或插件搜索', '按签到状态筛选', '最近一次签到状态', '重置筛选']) {
      expect(center, marker).toContain(marker);
    }
    expect(center).toContain('CheckinBatch');
    expect(schedule).toContain('createPlatformSchedule');
    expect(records).toContain('CheckinRetainedHistory');
  });

  it('never fakes the metric strip: dash when no accounts, real sums otherwise', () => {
    expect(page).toContain("accounts.length > 0 ? value : <span className=\"ck-pending\">—</span>");
    expect(page).toContain('row.history_count');
  });

  it('declares capabilities the backend lacks in ONE page-level note instead of rendering them', () => {
    expect(page).toContain('ck-degrade-note');
    for (const word of ['新手福利', '活动福利', '成长任务', '保活', '旅行']) expect(page, word).toContain(word);
    // 不渲染这些能力的假入口
    for (const forbidden of ['claimBenefit', 'growthTask', 'keepalive', 'travelCheckin']) {
      expect(all, forbidden).not.toContain(forbidden);
    }
  });

  it('makeup tab is honest: reconcile-only, never an auto makeup button', () => {
    render(<MemoryRouter><MakeupTab index={{} as never} scoped={[]} /></MemoryRouter>);
    expect(document.body.textContent).toContain('AIGX 不会自动补签');
    expect(document.body.textContent).toContain('没有需要核对的账号。');
    expect(document.querySelector('button')).toBeNull();
    expect(makeup).toContain('核对（不补签）');
  });

  it('every literal t() key used by the checkin pages exists in zh and en locales', () => {
    const files = Object.keys(sources).map(file => file.slice(2)).filter(file => !/\.test\./.test(file));
    const missing: string[] = [];
    for (const file of files) {
      const source = read(file);
      for (const match of source.matchAll(/\bt\('((?:[^'\\]|\\.)+)'/g)) {
        const key = match[1].replace(/\\'/g, "'");
        if (!(key in (zh as Record<string, string>)) || !(key in (en as Record<string, string>))) missing.push(`${file}: ${key}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
