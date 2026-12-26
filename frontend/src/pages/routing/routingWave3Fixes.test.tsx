import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoutingMemberCard } from '../../components/routing/routing-member-card';
import type { RoutingMember } from '../../types/routing-profile';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
});

const readSrc = (rel: string): string =>
  readFileSync(resolve(process.cwd(), rel), 'utf8');

describe('Wave 3 routing fixes', () => {
  it('passes groupId (not member key) to drag.start from RoutingMemberCard', () => {
    const start = vi.fn();
    const member: RoutingMember = {
      provider: 'openai',
      model: 'gpt-4o',
      included: true,
    };
    const drag = {
      start,
      state: null,
      cancel: vi.fn(),
    } as unknown as Parameters<typeof RoutingMemberCard>[0]['drag'];

    render(
      <RoutingMemberCard
        groupId="grp-alpha"
        member={member}
        label="OpenAI"
        name="gpt-4o"
        index={0}
        first={true}
        last={false}
        locked={false}
        query=""
        drag={drag}
        onJoin={() => undefined}
        onMove={() => undefined}
      />,
    );

    const handle = screen.getByRole('button', { name: '调整模型顺序' });
    fireEvent.pointerDown(handle, { button: 0, pointerId: 1 });
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0][1]).toBe('member');
    expect(start.mock.calls[0][2]).toBe('grp-alpha');
  });

  it('keeps GroupEditor free of duplicate sticky fields and passes group.id to member cards', () => {
    const src = readSrc('src/components/routing/GroupEditor.tsx');
    const stickyLabels = src.match(/t\('会话粘滞'\)/g) ?? [];
    expect(stickyLabels.length).toBe(2); // 1 <label> + 1 RoutingSelect label prop
    const groupIdPasses = src.match(/groupId=\{group\.id\}/g) ?? [];
    expect(groupIdPasses.length).toBe(2);
  });

  it('contains zero NUL bytes in routing-create-dialog.tsx and uses routeModelKey', () => {
    const raw = readFileSync(resolve(process.cwd(), 'src/components/routing/routing-create-dialog.tsx'));
    expect(raw.includes(0)).toBe(false);
    expect(raw.toString('utf8')).toContain('routeModelKey(choice)');
  });

  it('keeps RoutingConfigView save footer on groups layer, fixes priority title and openParallelPanel', () => {
    const src = readSrc('src/pages/routing/RoutingConfigView.tsx');
    expect(src).not.toContain("layerSel !== 'groups' ? (");
    expect(src).toContain("title={layerSel === 'global' ? t('全局默认') : (modelKey || t('模型覆盖'))}");
    expect(src).toMatch(/const openParallelPanel = \(\): void => \{\s*choosePanel\('parallel'\);\s*\};/);
  });

  it('keeps 0-group rail section entry and renders RouteSticky inside Modal in Routing.tsx', () => {
    const src = readSrc('src/pages/Routing.tsx');
    expect(src).toContain('!railQuery || visibleGroups.length > 0');
    expect(src).toContain("t('新增路由组')");
    expect(src).toContain('open={stickyModalOpen}');
    expect(src).toMatch(/<RouteSticky(\s|\s*\/>)/);
  });
});
