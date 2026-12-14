import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KeyPoolDrawer } from './KeyPoolDrawer';
import { KeyPoolDrawer as CompatibleDrawer, buildApiKeysPayload as compatiblePayload } from '../../pages/Channels';
import { buildApiKeysPayload } from '../../lib/channelKeys';

afterEach(cleanup);

describe('channel key pool boundaries', () => {
  it('keeps the existing page exports compatible and displays only the masked hint', () => {
    expect(CompatibleDrawer).toBe(KeyPoolDrawer);
    expect(compatiblePayload).toBe(buildApiKeysPayload);
    const { container } = render(<KeyPoolDrawer
      channel={{ id: 'channel', api_keys: [{ id: 'key', key_hint: 'sk-••••1234', status: 'disabled' }] }}
      t={(key) => key}
      confirm={vi.fn()}
      refresh={vi.fn()}
      addToast={vi.fn()}
    />);
    expect(screen.getByText('sk-••••1234')).toBeTruthy();
    expect(container.querySelector('.kd-tag.s-off')?.textContent).toBe('停用');
  });
});
