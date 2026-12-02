/**
 * 心动梦境页面：收藏 / 导入**落服务端**回归（P1/P2 同源缺陷）。
 *
 * 缺陷形态：onToggleFavorite / importFiles 只写 localStorage，不推服务端。而
 * 每次挂载 `loadCharactersFromServer` 会用服务端覆盖本地 → 刷新后收藏/导入丢失。
 * 这两条断言钉住「点击后 pushCharacterToServer（= api.upsertDreamlandCharacter）
 * 被调用」——只断言这一层，不深入实现。
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';

const apiMock = vi.hoisted(() => ({
  // 仅提供 upsert：listDreamlandCharacters 缺省 → loadCharactersFromServer 走 available:false，保留本地缓存
  upsertDreamlandCharacter: vi.fn(async (_card: { id: string; name: string; favorite: boolean }) => ({})),
  deleteDreamlandCharacter: vi.fn(async (_id: string) => ({})),
  setDefaultDreamlandCharacter: vi.fn(async (_id: string) => ({})),
  createChatSession: vi.fn(async () => ({ data: { id: 'sess' } })),
  replaceChatMessages: vi.fn(async () => ({ data: { count: 0 } })),
}));

vi.mock('../api', () => ({ api: apiMock }));
const toastAdd = (): void => undefined;
vi.mock('../components/Toast', () => ({
  useToast: () => toastAdd,
  ToastProvider: ({ children }: { children: ReactElement }) => children,
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => () => undefined }));

import Dreamland from './Dreamland';
import { DREAMLAND_KEY } from '../lib/dreamland';

function seedOneCard(): void {
  localStorage.setItem(
    DREAMLAND_KEY,
    JSON.stringify([
      {
        id: 'c1',
        name: '温言',
        avatar: '🌙',
        tagline: '',
        description: '',
        personality: '',
        scenario: '',
        firstMessage: '',
        exampleDialogue: '',
        systemPrompt: '',
        tags: [],
        alternateGreetings: [],
        postHistoryInstructions: '',
        creatorNotes: '',
        creator: '',
        characterVersion: '',
        groupOnlyGreetings: [],
        talkativeness: 0.5,
        favorite: false,
        createdAt: 0,
        updatedAt: 0,
      },
    ]),
  );
}

beforeEach(() => {
  localStorage.clear();
  apiMock.upsertDreamlandCharacter.mockClear();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('心动梦境 · 收藏落服务端（P1）', () => {
  it('点星后调用 pushCharacterToServer（upsert），且带 favorite=true', async () => {
    seedOneCard();
    render(<Dreamland />);
    // 星标按钮：未收藏时 aria-label=收藏
    const star = await screen.findByRole('button', { name: '收藏' });
    fireEvent.click(star);
    await waitFor(() => expect(apiMock.upsertDreamlandCharacter).toHaveBeenCalledTimes(1));
    const pushed = apiMock.upsertDreamlandCharacter.mock.calls[0][0];
    expect(pushed.id).toBe('c1');
    expect(pushed.favorite).toBe(true);
  });
});

describe('心动梦境 · 导入落服务端（P2）', () => {
  it('导入 JSON 卡后调用 upsert，且只推本次导入的卡', async () => {
    seedOneCard();
    const { container } = render(<Dreamland />);
    // 等首屏渲染出卡片（星标按钮存在）
    await screen.findByRole('button', { name: '收藏' });

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    const card = { spec: 'chara_card_v2', spec_version: '2.0', data: { name: '新导入', description: 'x' } };
    const json = JSON.stringify(card);
    const file = new File([json], 'card.json', { type: 'application/json' });
    // jsdom 的 File 无 .text()（浏览器有）；parseFile 走 file.text()，这里按实例桩上
    Object.defineProperty(file, 'text', { value: async () => json });
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => expect(apiMock.upsertDreamlandCharacter).toHaveBeenCalledTimes(1));
    const pushed = apiMock.upsertDreamlandCharacter.mock.calls[0][0];
    expect(pushed.name).toBe('新导入');
    // 只推本次导入的 1 张（不把种子卡也推一遍）
    expect(apiMock.upsertDreamlandCharacter).toHaveBeenCalledTimes(1);
  });
});
