import { createElement } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { MaintenanceItemView, MaintenanceTaskView } from '../../types/a2a';
import { maintenanceMessage, versionSummary, type T } from './format';
import { StatusFilter } from './shared';
import MaintenanceSummary from './MaintenanceSummary';

afterEach(() => cleanup());

const t: T = (key, opts) =>
  opts ? Object.entries(opts).reduce((acc, [k, v]) => acc.replace(`{{${k}}}`, String(v)), key) : key;

const item = (patch: Partial<MaintenanceItemView>): MaintenanceItemView => ({
  id: '0',
  provider: 'p',
  providerLabel: 'P',
  status: 'skipped',
  ...patch,
});

describe('format.versionSummary（插件检查版本列）', () => {
  it('有当前 + 最新且不同 → current → latest', () => {
    expect(versionSummary(item({ currentVersion: '1.0.0', latestVersion: '2.0.0', changeLabel: '可更新 2.0.0' }), 'installedScriptCheck'))
      .toBe('1.0.0 → 2.0.0');
  });
  it('只有当前版本 → 当前版本', () => {
    expect(versionSummary(item({ currentVersion: '1.0.0', changeLabel: '已是最新' }), 'pluginCatalogCheck')).toBe('1.0.0');
  });
  it('可更新但缺版本字段 → 回退 changeLabel 里的版本', () => {
    expect(versionSummary(item({ changeLabel: '可更新 3.1.0' }), 'installedScriptCheck')).toBe('3.1.0');
  });
  it('无任何版本信息 → 空串（表格回退到账号/来源）', () => {
    expect(versionSummary(item({ changeLabel: '未接入' }), 'installedScriptCheck')).toBe('');
  });
});

describe('format.maintenanceMessage（后端固定文案本地化）', () => {
  it('已知文案返回本地化（即 key 自身），未知文案原样保留', () => {
    expect(maintenanceMessage(t, '该次维护尚未结束')).toBe('该次维护尚未结束');
    expect(maintenanceMessage(t, 'unknown backend error')).toBe('unknown backend error');
  });
});

describe('shared 零件', () => {
  it('StatusFilter 渲染四段并带计数', () => {
    render(createElement(StatusFilter, {
      t,
      value: 'all',
      counts: { all: 4, failed: 1, refreshed: 2, skipped: 1 },
      onChange: () => undefined,
    }));
    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(4);
    expect(tabs[0].textContent).toContain('4');
  });

  it('MaintenanceSummary 启用且带 scheduleSummary 时优先显示后端摘要', () => {
    const tasks: MaintenanceTaskView[] = [{
      id: 'modelRefresh', enabled: true, interval: 60, min: 1, max: 1440, running: false,
      scheduleSummary: '每日 09:00', nextRunAt: Date.now() + 60_000,
    }];
    render(createElement(MaintenanceSummary, {
      t, tasks, latest: {}, busy: '', selectedTaskId: '', onSelectTask: () => undefined,
      onRun: () => undefined, onShowLatest: () => undefined,
    }));
    expect(screen.getAllByText(/每日 09:00/).length).toBeGreaterThan(0);
    // 有摘要时不再重复「每 {{n}} 分钟」
    expect(screen.queryByText(/每 60 分钟/)).toBeNull();
  });
});
