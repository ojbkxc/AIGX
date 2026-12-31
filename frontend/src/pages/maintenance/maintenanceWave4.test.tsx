import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { USAGE_SCHEDULE_DEFAULTS } from '../../api/endpoints/usageSchedule';
import type { MaintenanceDetailView, MaintenanceOverviewView, MaintenanceTaskId, MaintenanceTaskView } from '../../types/a2a';
import MaintenanceDetailDialog from './MaintenanceDetailDialog';
import MaintenancePage from './MaintenancePage';
import MaintenanceSettingsDialog from './MaintenanceSettingsDialog';

const mocks = vi.hoisted(() => ({
  getMaintenanceOverview: vi.fn(),
  getMaintenanceRecord: vi.fn(),
  runMaintenance: vi.fn(),
  retryMaintenance: vi.fn(),
  patchScheduledTask: vi.fn(),
  getUsageSchedule: vi.fn(),
  updateUsageSchedule: vi.fn(),
  toast: vi.fn(),
}));
vi.mock('../../api', () => ({ api: mocks }));
vi.mock('../../components/Toast', () => ({ useToast: () => mocks.toast }));

const t = (key: string, opts?: Record<string, string | number>): string =>
  opts ? Object.entries(opts).reduce((acc, [k, v]) => acc.replace(`{{${k}}}`, String(v)), key) : key;

const overview = (): MaintenanceOverviewView => ({
  tasks: [
    { id: 'modelRefresh', enabled: true, interval: 60, min: 1, max: 1440, running: false },
  ],
  latest: {},
  records: { items: [], total: 0, offset: 0, limit: 10 },
  retentionDays: 30,
  maxRecords: 2000,
});

beforeEach(() => {
  vi.clearAllMocks();
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  mocks.getMaintenanceOverview.mockResolvedValue({ success: true, data: overview() });
  mocks.getUsageSchedule.mockResolvedValue({ ...USAGE_SCHEDULE_DEFAULTS });
  mocks.updateUsageSchedule.mockImplementation(async (patch) => ({ ...USAGE_SCHEDULE_DEFAULTS, ...patch }));
});

afterEach(() => {
  cleanup();
});

describe('Wave 4 maintenance fixes & A2A parity', () => {
  it('renders scopeText (not duplicated providerLabel) and warmup subline in detail table, and calls onAccount from item dialog', () => {
    const onAccount = vi.fn();
    const detail: MaintenanceDetailView = {
      id: 'run-w1',
      taskId: 'accountWarmup' as MaintenanceTaskId,
      source: 'manual',
      startedAt: 1_700_000_000_000,
      status: 'completed',
      refreshed: 1,
      skipped: 0,
      failed: 0,
      total: 1,
      results: [
        {
          id: 'item-1',
          provider: 'claude',
          providerLabel: 'Claude 官方',
          accountId: 'acc-123',
          accountName: '主号',
          status: 'refreshed',
          warmupGroup: 'default',
          warmupModel: 'claude-3-5-haiku',
          changeLabel: '已预热',
        },
      ],
    };

    render(
      <MaintenanceDetailDialog
        t={t}
        detail={detail}
        loading={false}
        error=""
        busy={false}
        onReload={() => undefined}
        onClose={() => undefined}
        onRetry={() => undefined}
        onAccount={onAccount}
      />,
    );

    const rows = screen.getAllByRole('row');
    const cells = within(rows[1]).getAllByRole('cell');
    expect(cells[0].textContent).toBe('Claude 官方');
    expect(cells[1].textContent).toContain('主号');
    expect(cells[1].textContent).not.toContain('Claude 官方');
    expect(cells[1].textContent).toContain('默认配额 · claude-3-5-haiku');

    fireEvent.click(screen.getByRole('button', { name: '查看详情' }));
    fireEvent.click(screen.getByRole('button', { name: '去账号页处理' }));
    expect(onAccount).toHaveBeenCalledWith('acc-123');
  });

  it('does not send interval=0 or NaN when disabling a task with empty/invalid interval', async () => {
    mocks.patchScheduledTask.mockResolvedValue({ success: true });
    const tasks: MaintenanceTaskView[] = [
      { id: 'modelRefresh', enabled: true, interval: 60, min: 1, max: 1440, running: false },
    ];
    const notify = vi.fn();
    const onSaved = vi.fn();
    const onClose = vi.fn();

    render(
      <MaintenanceSettingsDialog
        t={t}
        tasks={tasks}
        onClose={onClose}
        onSaved={onSaved}
        notify={notify}
      />,
    );

    const intervalInput = screen.getByRole('spinbutton');
    fireEvent.change(intervalInput, { target: { value: '' } });
    fireEvent.click(screen.getByRole('switch', { name: '模型目录更新' }));
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));

    await waitFor(() => expect(mocks.patchScheduledTask).toHaveBeenCalledWith('modelRefresh', { enabled: false }));
    expect(mocks.patchScheduledTask.mock.calls[0]?.[1]).not.toHaveProperty('interval');
  });

  it('focuses taskId on wb:maintenance-focus custom event', async () => {
    render(<MaintenancePage t={t} />);
    await screen.findByText('执行记录');
    mocks.getMaintenanceOverview.mockClear();

    window.dispatchEvent(new CustomEvent('wb:maintenance-focus', { detail: { taskId: 'modelRefresh' } }));
    await waitFor(() => {
      expect(mocks.getMaintenanceOverview.mock.calls.some(
        ([params]) => (params as { taskId?: string } | undefined)?.taskId === 'modelRefresh',
      )).toBe(true);
    });
  });

  it('loads the quota policy only on demand when the worker is available', async () => {
    mocks.getMaintenanceOverview.mockResolvedValue({ success: true, data: { ...overview(), usageScheduleAvailable: true } });
    mocks.getUsageSchedule.mockResolvedValue({ ...USAGE_SCHEDULE_DEFAULTS, workerAvailable: true, disabledMode: 'skip' });
    render(<MaintenancePage t={t} />);
    const entry = await screen.findByRole('button', { name: '额度查询调度' });
    expect(mocks.getUsageSchedule).not.toHaveBeenCalled();
    expect(screen.queryByTestId('usage-schedule-unavailable-note')).toBeNull();
    fireEvent.click(entry);
    const dialog = await screen.findByRole('dialog', { name: '额度查询调度' });
    await within(dialog).findByLabelText('同出口空闲最小间隔（分钟）');
    expect(mocks.getUsageSchedule).toHaveBeenCalledTimes(1);
    expect(mocks.updateUsageSchedule).not.toHaveBeenCalled();
  });

  it('does not offer a saveable global usage schedule entry because no sweep consumer exists', async () => {
    render(<MaintenancePage t={t} />);
    await screen.findByText('执行记录');

    // 无「额度查询调度」按钮、无保存弹窗；改为页面常驻的诚实未执行说明，绝不暗示保存后生效。
    expect(screen.queryByRole('button', { name: '额度查询调度' })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    const note = screen.getByTestId('usage-schedule-unavailable-note');
    expect(note.textContent).toContain('额度查询调度当前未执行');
    expect(note.textContent).toContain('本版本未接入全局补查');
    expect(note.textContent).toContain('已停用该配置入口');
    expect(mocks.getUsageSchedule).not.toHaveBeenCalled();
    expect(mocks.updateUsageSchedule).not.toHaveBeenCalled();
  });
});
