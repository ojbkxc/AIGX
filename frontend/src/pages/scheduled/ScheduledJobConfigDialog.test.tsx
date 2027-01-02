import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TaskPlugin } from '../../api/taskPlugins';
import ScheduledJobConfigDialog from './ScheduledJobConfigDialog';
import { createDraftFromPlugin } from './scheduledUtils';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
});

function buildPlugin(overrides: Partial<TaskPlugin> = {}): TaskPlugin {
  return {
    id: 'demo-task',
    name: 'Demo Task',
    description: '',
    version: '1.0.0',
    icon: '',
    defaultCron: '0 8 * * *',
    defaultTimezone: 'Asia/Shanghai',
    defaultTimeout: 60,
    domains: ['example.com'],
    declaresNotify: true,
    declaresCaptcha: true,
    fields: [],
    actions: [],
    statusFields: [],
    archiveSha256: 'a'.repeat(64),
    moduleSha256: 'b'.repeat(64),
    runtimeReady: true,
    notifyChannel: 'not_configured',
    captchaChannel: 'not_configured',
    notifyAllowed: false,
    captchaAllowed: false,
    ...overrides,
  };
}

function renderDialog(plugin: TaskPlugin) {
  return render(
    <ScheduledJobConfigDialog
      draft={createDraftFromPlugin(plugin)}
      draftPlugin={plugin}
      enabledPlugins={[plugin]}
      proxySupported={false}
      cronPreview={{ ok: true, text: 'ok' }}
      saving={false}
      actionBusyId=""
      actionOutcome={null}
      onChangeDraft={() => undefined}
      onSelectPlugin={() => undefined}
      onTogglePluginNotify={() => undefined}
      onTriggerAction={() => Promise.resolve()}
      onSave={() => undefined}
      onClose={() => undefined}
    />,
  );
}

describe('ScheduledJobConfigDialog 通知/验证码通道事实文案', () => {
  it('通知与验证码桥未接入时精确指出缺失环节并保持开关禁用', () => {
    renderDialog(buildPlugin());
    const notifySwitch = screen.getByRole('switch', { name: '允许系统通知' }) as HTMLButtonElement;
    expect(notifySwitch.disabled).toBe(true);
    expect(notifySwitch.getAttribute('aria-checked')).toBe('false');
    expect(notifySwitch.title).toContain('通知中心未启用或未配置可用渠道');
    expect(screen.getByText(/AIGX 通知中心未启用或未配置可用渠道/)).toBeTruthy();

    const captchaSwitch = screen.getByRole('switch', { name: '允许人机验证' }) as HTMLButtonElement;
    expect(captchaSwitch.disabled).toBe(true);
    expect(captchaSwitch.title).toContain('管理台未接入人机验证通道');
    expect(screen.getByText('允许人机验证')).toBeTruthy();
  });

  it('通道已配置时不显示未配置提示，通知开关可用', () => {
    renderDialog(buildPlugin({
      notifyChannel: 'telegram',
      notifyAllowed: true,
      captchaChannel: 'desktop_bridge',
      captchaAllowed: true,
    }));
    expect(screen.queryByText(/通知中心未启用或未配置可用渠道/)).toBeNull();
    expect(screen.queryByText(/管理台未接入人机验证通道/)).toBeNull();
    const notifySwitch = screen.getByRole('switch', { name: '允许系统通知' }) as HTMLButtonElement;
    expect(notifySwitch.disabled).toBe(false);
    expect(notifySwitch.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/由已批准脚本声明的 notify 权限启用/)).toBeTruthy();
    expect(screen.getByText(/由已批准脚本声明的 captcha 权限启用/)).toBeTruthy();
    const captchaSwitch = screen.getByRole('switch', { name: '允许人机验证' }) as HTMLButtonElement;
    expect(captchaSwitch.getAttribute('aria-checked')).toBe('true');
  });
});
