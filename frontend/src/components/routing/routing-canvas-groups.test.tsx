import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { RoutingCanvasGroups } from './RoutingCanvas';

it('keeps stable projected keys, shows zero matches when data changes, and can clear locally', () => {
  const group = {
    id: 'a', name: 'Group A', model: '', strategy: null, sticky: null, priority: null,
    members: [
      { provider: 'one', model: 'alpha', included: false },
      { provider: 'two', model: 'beta', included: true },
    ],
  };
  const connected = new Set(['a']);
  const running = new Set(['a']);
  const edit = vi.fn();
  const layout = (groups: typeof group[]) => (
    <RoutingCanvasGroups groups={groups} connectedIds={connected}
      runningIds={running} activeGroupId={null} onOpen={edit} />
  );
  const ui = render(layout([group]));
  const select = screen.getByRole('combobox', { name: '筛选模型' });
  fireEvent.change(select, { target: { value: 'beta' } });
  expect(ui.container.querySelector('[data-route-account="a:0"]')).toBeNull();
  expect(ui.container.querySelector('[data-route-account="a:1"]')).not.toBeNull();
  expect(ui.container.querySelector('[data-route-node="a"]')?.hasAttribute('data-route-running')).toBe(false);
  expect(group.members).toHaveLength(2);
  ui.rerender(layout([{ ...group, members: [group.members[0]] }]));
  expect(screen.getByRole('status').textContent).toContain('没有匹配的模型成员');
  expect(ui.container.querySelector('[data-route-node="a"]')).toBeNull();
  expect(within(select).getByRole('option', { name: 'beta' })).toBeTruthy();
  fireEvent.change(select, { target: { value: '' } });
  expect(ui.container.querySelector('[data-route-account="a:0"]')).not.toBeNull();
  expect(edit).not.toHaveBeenCalled();
});
