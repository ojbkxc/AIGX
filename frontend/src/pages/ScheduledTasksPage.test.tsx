import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('./PluginTasks', () => ({
  default: () => <div data-testid="plugin-tasks-stub">jobs-workspace</div>,
}));
vi.mock('./plugins/panes/ScheduledPane', () => ({
  default: () => <div data-testid="scheduled-pane-stub">scheduled-pane</div>,
}));

import ScheduledTasksPage from './ScheduledTasksPage';

afterEach(cleanup);

function LocationProbe(): JSX.Element {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

const renderPage = (initialEntry = '/scheduled-tasks') => render(
  <MemoryRouter initialEntries={[initialEntry]}>
    <ScheduledTasksPage />
    <LocationProbe />
  </MemoryRouter>,
);

describe('ScheduledTasksPage', () => {
  it('defaults to the jobs tab and shows the real workspace', () => {
    renderPage();
    expect(screen.getByRole('tab', { name: '任务实例' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('plugin-tasks-stub')).toBeTruthy();
    expect(screen.queryByTestId('scheduled-pane-stub')).toBeNull();
  });

  it('switches to the plugins tab and syncs ?tab=plugins', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: '定时任务插件' }));
    await waitFor(() => expect(screen.getByTestId('scheduled-pane-stub')).toBeTruthy());
    expect(screen.getByTestId('location').textContent).toBe('/scheduled-tasks?tab=plugins');
    expect(screen.getByRole('tabpanel').getAttribute('id')).toBe('scheduled-panel-plugins');
  });

  it('opens directly on the plugins tab via query and falls back on unknown tab', () => {
    renderPage('/scheduled-tasks?tab=plugins');
    expect(screen.getByTestId('scheduled-pane-stub')).toBeTruthy();

    cleanup();
    renderPage('/scheduled-tasks?tab=unknown');
    expect(screen.getByTestId('plugin-tasks-stub')).toBeTruthy();
  });
});
