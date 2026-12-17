/**
 * 心动梦境页面：收藏 / 导入**落服务端**回归（P1/P2 同源缺陷）。
 *
 * 缺陷形态：onToggleFavorite / importFiles 只写 localStorage，不推服务端。而
 * 每次挂载 `loadCharactersFromServer` 会用服务端覆盖本地 → 刷新后收藏/导入丢失。
 * 这两条断言钉住「点击后 pushCharacterToServer（= api.upsertDreamlandCharacter）
 * 被调用」——只断言这一层，不深入实现。
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router-dom';

const apiMock = vi.hoisted(() => ({
  getMe: vi.fn(async () => ({ success: true, data: { id: 'test-owner' } })),
  // 仅提供 upsert：listDreamlandCharacters 缺省 → loadCharactersFromServer 走 available:false，保留本地缓存
  upsertDreamlandCharacter: vi.fn(async (_card: { id: string; name: string; favorite: boolean }) => ({ success: true })),
  deleteDreamlandCharacter: vi.fn(async (_id: string) => ({})),
  setDefaultDreamlandCharacter: vi.fn(async (_id: string) => ({})),
  // 默认模拟「端点未就绪」（reject → available:false）；需要服务端行为的用例在用例内覆写
  listDreamlandCharacters: vi.fn(
    async (): Promise<{ success?: boolean; data?: unknown[]; default_id?: string | null }> => {
      throw new Error('endpoint not ready');
    },
  ),
  listChatSessions: vi.fn(async (): Promise<{ success: boolean; data: unknown[] }> => ({ success: true, data: [] })),
  createChatSession: vi.fn(async (): Promise<{ success?: boolean; data: { id: string; user_id?: string } }> =>
    ({ data: { id: 'sess', user_id: 'test-owner' } })),
  replaceChatMessages: vi.fn(async () => ({ data: { count: 0 } })),
}));

vi.mock('../api', () => ({ api: apiMock }));
const toastAdd = (): void => undefined;
vi.mock('../components/Toast', () => ({
  useToast: () => toastAdd,
  ToastProvider: ({ children }: { children: ReactElement }) => children,
}));
vi.mock('react-router-dom', async (original) => ({
  ...await original<typeof import('react-router-dom')>(),
  useNavigate: () => () => undefined,
}));

// Keep interpolated accessible names realistic without involving locale I/O.
vi.mock('react-i18next', () => {
  const t = (key: string, args?: Record<string, unknown>): string =>
    key.replace(/\{\{(\w+)\}\}/g, (original, name: string) =>
      args?.[name] == null ? original : String(args[name]),
    );
  return { useTranslation: () => ({ t }) };
});

import Dreamland, { dreamlandAvatarHue } from './Dreamland';
import { dreamlandOwnerKey } from '../lib/storage-keys';
import { PERSONAS_KEY, ACTIVE_PERSONA_KEY } from '../lib/personas';
import { DREAMLAND_KEY as LEGACY_DREAMLAND_KEY, SAMPLE_CHARACTERS, getSampleCharacterGender, markSamplesSeeded } from '../lib/dreamland';

const DREAMLAND_KEY = dreamlandOwnerKey(LEGACY_DREAMLAND_KEY, 'test-owner');

function seedOneCard(overrides: Record<string, unknown> = {}): void {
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
        ...overrides,
      },
    ]),
  );
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('token', 'fixture-token-a');
  apiMock.getMe.mockResolvedValue({ success: true, data: { id: 'test-owner' } });
  apiMock.upsertDreamlandCharacter.mockClear();
  // 每个用例默认从「端点未就绪」开始；需要服务端行为的用例自行覆写实现
  apiMock.listDreamlandCharacters.mockReset();
  apiMock.listDreamlandCharacters.mockRejectedValue(new Error('endpoint not ready'));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function renderVerified(ui: ReactElement) {
  const view = render(ui);
  await screen.findByRole('button', { name: '最近对话' });
  return view;
}

describe('心动梦境 · 大厅入口', () => {
  it('opens management explicitly and keeps the character CTA primary', async () => {
    seedOneCard();
    const { container } = await renderVerified(<Dreamland />);
    await screen.findByRole('button', { name: '开始对话' });
    const manage = container.querySelector<HTMLElement>('summary')!;
    expect(manage.textContent?.trim()).toBe('角色管理');
    const disclosure = manage.closest('details')!;
    expect(disclosure.open).toBe(false);
    fireEvent.click(manage);
    expect(disclosure.open).toBe(true);
    expect(within(disclosure).getByRole('button', { name: '新建角色' })).toBeTruthy();
    expect(within(disclosure).getByRole('button', { name: '导入角色卡' })).toBeTruthy();
    fireEvent.keyDown(manage, { key: 'Escape' });
    expect(manage.parentElement?.hasAttribute('open')).toBe(false);
    expect(document.activeElement).toBe(manage);
    expect(apiMock.listChatSessions).not.toHaveBeenCalled();
  });

  it('requests only conversation summaries on demand and links only Dreamland sessions', async () => {
    seedOneCard();
    apiMock.listChatSessions.mockResolvedValueOnce({
      success: true,
      data: [
        { id: 'ordinary', title: '普通对话' },
        { id: 'dream / one', title: '熟悉的故事', dreamland_character_ids: ['c1'] },
      ],
    });
    await renderVerified(<MemoryRouter><Dreamland /></MemoryRouter>);
    expect(apiMock.listChatSessions).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '最近对话' }));
    const dialog = await screen.findByRole('dialog', { name: '最近对话' });
    const conversation = await within(dialog).findByRole('link', { name: '熟悉的故事' });
    expect(conversation.getAttribute('href')).toBe('/dreamland/conversation/dream%20%2F%20one');
    expect(within(dialog).queryByText('普通对话')).toBeNull();
    expect(apiMock.listChatSessions).toHaveBeenCalledOnce();
    expect(apiMock.createChatSession).not.toHaveBeenCalled();
  });

  it('distinguishes a history load failure from an empty list and retries explicitly', async () => {
    seedOneCard();
    apiMock.listChatSessions.mockRejectedValueOnce(new Error('unavailable'));
    await renderVerified(<MemoryRouter><Dreamland /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: '最近对话' }));
    expect((await screen.findByRole('alert')).textContent).toContain('暂时无法读取梦境对话。');
    expect(screen.queryByText('还没有梦境对话。选一位角色开始。')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('还没有梦境对话。选一位角色开始。')).toBeTruthy();
    expect(apiMock.listChatSessions).toHaveBeenCalledTimes(2);
  });

  it('adds examples from the actual empty library without deleting anything', async () => {
    markSamplesSeeded('test-owner');
    apiMock.listDreamlandCharacters.mockResolvedValueOnce({ success: true, data: [] });
    await renderVerified(<Dreamland />);
    expect(await screen.findByText('还没有角色')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '添加示例角色' }));
    expect(await screen.findByRole('button', { name: '预览角色：温言' })).toBeTruthy();
    expect(apiMock.deleteDreamlandCharacter).not.toHaveBeenCalled();
    expect(apiMock.upsertDreamlandCharacter).toHaveBeenCalledTimes(SAMPLE_CHARACTERS.length);
  });

  it('clears all filters and restores search focus instead of offering creation on no matches', async () => {
    seedOneCard();
    await renderVerified(<Dreamland />);
    await screen.findByRole('button', { name: '开始对话' });
    const search = screen.getByRole<HTMLInputElement>('textbox', { name: '搜索角色' });
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    fireEvent.click(screen.getByRole('button', { name: '男角色' }));
    fireEvent.change(search, { target: { value: '不匹配' } });
    expect(screen.getByText('没有匹配的角色')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '添加示例角色' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(document.activeElement).toBe(search);
    expect(search.value).toBe('');
    expect(screen.getByRole('button', { name: '开始对话' })).toBeTruthy();
  });
});

describe('心动梦境 · 可收起的筛选', () => {
  it('收起后仍保留已选筛选，展开可继续调整，不猜测自定义角色性别', async () => {
    localStorage.setItem(DREAMLAND_KEY, JSON.stringify([
      { id: 'sample-warm-night', name: '温言' },
      { id: 'sample-tea-house', name: '阿棠' },
      { id: 'my-character', name: '自定义角色' },
    ]));
    await renderVerified(<Dreamland />);
    await screen.findByRole('heading', { name: '温言' });

    const toggle = screen.getByRole('button', { name: '筛选' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('button', { name: '男角色' })).toBeNull();
    expect(screen.getByRole('textbox', { name: '搜索角色' })).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '男角色' }));
    expect(screen.getByRole('heading', { name: '温言' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '阿棠' })).toBeNull();
    expect(screen.queryByRole('heading', { name: '自定义角色' })).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('1');
    expect(screen.getByRole('heading', { name: '温言' })).toBeTruthy();

    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: '男角色' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '女角色' }));
    expect(screen.getByRole('heading', { name: '阿棠' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '温言' })).toBeNull();
  });
});

describe('心动梦境 · 收藏落服务端（P1）', () => {
  it('点星后调用 pushCharacterToServer（upsert），且带 favorite=true', async () => {
    seedOneCard();
    await renderVerified(<Dreamland />);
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
  it('晚到的旧账号导入不写本地或上传到切换后的账号', async () => {
    seedOneCard();
    const { container } = await renderVerified(<Dreamland />);
    await screen.findByRole('heading', { name: '温言' });
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File([], 'pending.json', { type: 'application/json' });
    let finish!: (value: string) => void;
    const read = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    Object.defineProperty(file, 'text', { value: read });
    fireEvent.change(input, { target: { files: [file] } });
    expect(read).toHaveBeenCalledOnce();

    // Resolve before the cross-tab storage event arrives: mutation callbacks
    // must also verify the session themselves, not just rely on remount.
    localStorage.setItem('token', 'fixture-token-b');
    await act(async () => {
      finish(JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', data: {
        name: '只属于账号 A 的导入', description: 'fixture',
      } }));
    });
    expect(apiMock.upsertDreamlandCharacter).not.toHaveBeenCalled();
    expect(localStorage.getItem(DREAMLAND_KEY)).not.toContain('只属于账号 A 的导入');
    expect(screen.queryByText('只属于账号 A 的导入')).toBeNull();
  });

  it('导入失败只保留待重试项，确认后按原 ID 写入缓存', async () => {
    seedOneCard();
    apiMock.upsertDreamlandCharacter.mockResolvedValueOnce({ success: false });
    const { container } = await renderVerified(<Dreamland />);
    const json = JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', data: { name: '待重试的角色', description: 'fixture' } });
    const file = new File([json], 'retry.json', { type: 'application/json' });
    Object.defineProperty(file, 'text', { value: async () => json });
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });

    const retry = await screen.findByRole('button', { name: /部分失败.*重试/ });
    expect(localStorage.getItem(DREAMLAND_KEY)).not.toContain('待重试的角色');
    fireEvent.click(retry);
    await waitFor(() => expect(localStorage.getItem(DREAMLAND_KEY)).toContain('待重试的角色'));
    expect(apiMock.upsertDreamlandCharacter.mock.calls).toHaveLength(2);
    expect(apiMock.upsertDreamlandCharacter.mock.calls[1][0].id).toBe(apiMock.upsertDreamlandCharacter.mock.calls[0][0].id);
  });

  it('导入 JSON 卡后调用 upsert，且只推本次导入的卡', async () => {
    seedOneCard();
    const { container } = await renderVerified(<Dreamland />);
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

describe('心动梦境 · 服务端空列表不得抹掉内置示例（线上空白页回归）', () => {
  it('服务端可用但为空 + 本机首次进入 → 渲染内置示例并推服务端', async () => {
    apiMock.listDreamlandCharacters.mockResolvedValue({ success: true, data: [], default_id: null });
    await renderVerified(<Dreamland />);

    expect(await screen.findByText('温言')).toBeTruthy();
    expect(SAMPLE_CHARACTERS).toHaveLength(10);
    await waitFor(() => expect(apiMock.upsertDreamlandCharacter).toHaveBeenCalledTimes(10));
    const pushed = apiMock.upsertDreamlandCharacter.mock.calls.map(([card]) => card.id);
    expect(pushed.sort()).toEqual(SAMPLE_CHARACTERS.map(({ id }) => id).sort());

    const genders = pushed.map(getSampleCharacterGender);
    expect(genders.filter((gender) => gender === 'male')).toHaveLength(5);
    expect(genders.filter((gender) => gender === 'female')).toHaveLength(5);
    for (const { name } of SAMPLE_CHARACTERS) {
      const portrait = screen.getByRole('button', { name: `预览角色：${name}` });
      expect(portrait.querySelector('img')?.getAttribute('src')).toMatch(/^\/dreamland\/artwork\/.*-preview\.webp$/);
    }
  });

  it('服务端空 + 已播种过（用户主动删光）→ 空态，不复活示例、不推服务端', async () => {
    markSamplesSeeded('test-owner');
    apiMock.listDreamlandCharacters.mockResolvedValue({ success: true, data: [], default_id: null });
    await renderVerified(<Dreamland />);

    expect(await screen.findByText('还没有角色')).toBeTruthy();
    expect(screen.queryByText('温言')).toBeNull();
    await waitFor(() => expect(apiMock.listDreamlandCharacters).toHaveBeenCalled());
    expect(apiMock.upsertDreamlandCharacter).not.toHaveBeenCalled();
  });

  it('服务端非空 → 以服务端为准（不额外播种示例）', async () => {
    apiMock.listDreamlandCharacters.mockResolvedValue({
      success: true,
      data: [{ id: 'srv-1', name: '服务端角色', avatar: '🙂', tags: [] }],
      default_id: null,
    });
    await renderVerified(<Dreamland />);

    expect(await screen.findByText('服务端角色')).toBeTruthy();
    expect(screen.queryByText('温言')).toBeNull();
    expect(apiMock.upsertDreamlandCharacter).not.toHaveBeenCalled();
  });
});

/* ────────────────────────────────────────────────────────────────
 * 视觉结构断言（CARD-DESIGN.md 落地）：
 * 头像占位 / 信息区整块可点 / 动作区主按钮+图标行 / 标签折叠 / 收藏角标。
 * jsdom 不算样式，这里钉的是 DOM 结构与 aria 语义不被后续改版破坏。
 * ──────────────────────────────────────────────────────────────── */

describe('心动梦境 · 头像占位（名字哈希渐变）', () => {
  it('dreamlandAvatarHue：同名同色、范围 0–359、空名回落 210、同字异序错开', async () => {
    // P3-3：原来这里是 dreamlandAvatarHue('温言') 自比较（恒真）。钉住 FNV-1a
    // 的黄金值才能真正防住「算法被改掉」——同名同色由纯函数性质保证。
    expect(dreamlandAvatarHue('温言')).toBe(356);
    expect(dreamlandAvatarHue(' 温言 ')).toBe(356); // trim 后同名同色
    for (const name of ['温言', '言温', 'Marek', 'らん', '🙂']) {
      const h = dreamlandAvatarHue(name);
      expect(Number.isInteger(h)).toBe(true);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThan(360);
    }
    expect(dreamlandAvatarHue('')).toBe(210);
    expect(dreamlandAvatarHue('   ')).toBe(210);
    // FNV-1a：同字异序不撞色
    expect(dreamlandAvatarHue('温言')).not.toBe(dreamlandAvatarHue('言温'));
  });

  it('自定义角色无图时保留 emoji 和名字对应的 --dl-hue', async () => {
    seedOneCard();
    const { container } = await renderVerified(<Dreamland />);

    const avatar = container.querySelector<HTMLElement>('.dreamland-artwork');
    expect(avatar).toBeTruthy();
    expect(avatar?.querySelector('img')).toBeNull();
    expect(avatar?.querySelector('.dreamland-artwork-placeholder')?.textContent).toBe('🌙');
    const hue = Number(avatar?.style.getPropertyValue('--dl-hue'));
    expect(hue).toBe(dreamlandAvatarHue('温言'));
  });

  it('图片头像（URL/data URI/站内路径）按原地址渲染，不显示占位', async () => {
    for (const avatar of ['https://example.com/a.png', 'data:image/png;base64,xxx', '/static/a.png']) {
      seedOneCard({ avatar });
      const { container, unmount } = await renderVerified(<Dreamland />);

      const el = container.querySelector('.dreamland-artwork');
      expect(el).toBeTruthy();
      expect(el?.querySelector('.dreamland-artwork-placeholder')).toBeNull();
      expect(el?.querySelector('img')?.getAttribute('src')).toBe(avatar);
      unmount();
    }
  });

  it('空头像占位显示名字首字，拉丁字母转大写', async () => {
    seedOneCard({ avatar: '', name: 'marek' });
    const { container } = await renderVerified(<Dreamland />);

    expect(container.querySelector('.dreamland-artwork-placeholder')?.textContent).toBe('M');
  });
});

describe('心动梦境 · 角色卡预览', () => {
  it('按内置 ID 迁移旧 emoji/空头像，但保留内置角色的自定义图片', async () => {
    localStorage.setItem(DREAMLAND_KEY, JSON.stringify([
      { id: 'sample-warm-night', name: '温言', avatar: '🌙' },
      { id: 'sample-tutor', name: '林知夏', avatar: '' },
      { id: 'sample-rival', name: '沈砚', avatar: '/custom/portrait.png' },
    ]));
    await renderVerified(<Dreamland />);

    for (const [name, source] of [
      ['温言', '/dreamland/artwork/wen-yan-preview.webp'],
      ['林知夏', '/dreamland/artwork/lin-zhixia-preview.webp'],
      ['沈砚', '/custom/portrait.png'],
    ]) {
      const portrait = screen.getByRole('button', { name: `预览角色：${name}` });
      expect(portrait.querySelector('img')?.getAttribute('src')).toBe(source);
    }
  });

  it('桌面仅首排男左女右，其余卡片保留原序', async () => {
    localStorage.setItem(DREAMLAND_KEY, JSON.stringify([
      { id: 'custom-first', name: '自定义甲' },
      ...[...SAMPLE_CHARACTERS].reverse(),
      { id: 'custom-second', name: '自定义乙' },
    ]));
    const { container } = await renderVerified(<Dreamland />);

    const readNames = () =>
      Array.from(container.querySelectorAll('.dreamland-grid article h3')).map((node) => node.textContent);
    expect(container.querySelectorAll('.dreamland-grid')).toHaveLength(1);
    expect(readNames()).toEqual([
      '温言', '沈砚', '林知夏', '艾莉丝',
      '自定义甲', '周叙白', '程屿', '江雪',
      '阿棠', 'NOVA-7', '陆见川', '自定义乙',
    ]);

    fireEvent.change(screen.getByRole('textbox', { name: '搜索角色' }), { target: { value: '沈砚' } });
    expect(readNames()).toEqual(['沈砚']);
  });

  it('列表小图失败改用头像；只在打开预览后请求高清图', async () => {
    localStorage.setItem(DREAMLAND_KEY, JSON.stringify([{ id: 'sample-warm-night', name: '温言', avatar: '🌙' }]));
    await renderVerified(<Dreamland />);
    const card = await screen.findByRole('button', { name: '预览角色：温言' });
    const image = card.querySelector('img')!;
    expect(image.getAttribute('src')).toBe('/dreamland/artwork/wen-yan-preview.webp');
    expect(image.getAttribute('srcset')).toBeNull();
    fireEvent.error(image);
    expect(card.querySelector('img')?.getAttribute('src')).toBe('/dreamland/portraits/wen-yan.webp');

    fireEvent.click(card);
    const preview = await screen.findByRole('dialog', { name: '温言' });
    expect(preview.querySelector('img')?.getAttribute('src')).toBe('/dreamland/artwork/wen-yan.webp');
  });

  it('点击头像先预览；在弹窗确认开始对话后才创建会话', async () => {
    seedOneCard({ firstMessage: '初次见面。' });
    await renderVerified(<Dreamland />);

    const open = await screen.findByRole('button', { name: '预览角色：温言' });
    expect(open.getAttribute('aria-haspopup')).toBe('dialog');
    fireEvent.click(open);
    const preview = await screen.findByRole('dialog', { name: '温言' });
    expect(within(preview).getByText('初次见面。')).toBeTruthy();
    expect(apiMock.createChatSession).not.toHaveBeenCalled();
    fireEvent.click(within(preview).getByRole('button', { name: '开始对话' }));
    await waitFor(() => expect(apiMock.createChatSession).toHaveBeenCalledTimes(1));
    const created = apiMock.createChatSession.mock.calls[0] as unknown as [{ title?: string }];
    expect(created[0]?.title).toBe('温言');
  });
});

describe('心动梦境 · 组队建会话保留勾选', () => {
  const pickName = /^群聊角色：/;
  async function renderGroupSelection() {
    localStorage.setItem(DREAMLAND_KEY, JSON.stringify([
      { id: 'group-a', name: '甲' },
      { id: 'group-b', name: '乙' },
      { id: 'group-c', name: '丙' },
    ]));
    await renderVerified(<Dreamland />);
    const [a, b, c] = screen.getAllByRole('button', { name: pickName });
    fireEvent.click(a);
    fireEvent.click(b);
    return { a, b, c, start: screen.getByRole('button', { name: '组队开聊' }) as HTMLButtonElement };
  }

  it('单角色开场白仍在保存时不会重复创建其他对话，失败后恢复入口', async () => {
    let rejectGreeting!: (reason: Error) => void;
    apiMock.replaceChatMessages.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectGreeting = reject; }));
    const { start } = await renderGroupSelection();
    const [first, second] = screen.getAllByRole<HTMLButtonElement>('button', { name: '开始对话' });
    fireEvent.click(first);
    await waitFor(() => expect(apiMock.replaceChatMessages).toHaveBeenCalledOnce());
    expect(first.disabled).toBe(true);
    expect(second.disabled).toBe(true);
    expect(start.disabled).toBe(true);
    fireEvent.click(second);
    fireEvent.click(start);
    expect(apiMock.createChatSession).toHaveBeenCalledOnce();
    rejectGreeting(new Error('greeting unavailable'));
    await waitFor(() => expect(second.disabled).toBe(false));
  });

  it('建会话请求失败或没有会话 ID 时，保留勾选供用户重试', async () => {
    apiMock.createChatSession.mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce({ data: { id: '' } })
      .mockResolvedValueOnce({ success: false, data: { id: 'rejected-id' } });
    const { a, b, start } = await renderGroupSelection();
    fireEvent.click(start);
    expect(screen.getByText('已选 2 位角色')).toBeTruthy();
    await waitFor(() => expect(start.disabled).toBe(false));
    fireEvent.click(start);
    await waitFor(() => expect(start.disabled).toBe(false));
    fireEvent.click(start);
    await waitFor(() => expect(start.disabled).toBe(false));

    expect(a.getAttribute('aria-pressed')).toBe('true');
    expect(b.getAttribute('aria-pressed')).toBe('true');
    expect(apiMock.createChatSession).toHaveBeenCalledTimes(3);
    expect(apiMock.replaceChatMessages).not.toHaveBeenCalled();
  });

  it('拒绝缺少或不匹配服务端 user_id 的会话，不写入开场白或本地绑定', async () => {
    const legacyKey = 'aigx_dreamland_session:refused';
    const legacy = JSON.stringify({ sessionId: 'refused', systemPrompt: 'unowned' });
    localStorage.setItem(legacyKey, legacy);
    apiMock.createChatSession.mockResolvedValueOnce({ data: { id: 'refused' } })
      .mockResolvedValueOnce({ data: { id: 'refused', user_id: 'other-owner' } });
    const { start } = await renderGroupSelection();
    fireEvent.click(start);
    await waitFor(() => expect(start.disabled).toBe(false));
    fireEvent.click(start);
    await waitFor(() => expect(start.disabled).toBe(false));
    expect(apiMock.createChatSession).toHaveBeenCalledTimes(2);
    expect(apiMock.replaceChatMessages).not.toHaveBeenCalled();
    expect(localStorage.getItem(legacyKey)).toBe(legacy);
    expect(localStorage.getItem(dreamlandOwnerKey(legacyKey, 'test-owner'))).toBeNull();
    expect(screen.getByText('已选 2 位角色')).toBeTruthy();
  });

  it('收到新会话 ID 后清空未改动的勾选，即使开场白未成功保存', async () => {
    apiMock.replaceChatMessages.mockRejectedValueOnce(new Error('greeting unavailable'));
    const { a, b, start } = await renderGroupSelection();
    fireEvent.click(start);
    expect(screen.getByText('已选 2 位角色')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('已选 2 位角色')).toBeNull());
    expect(a.getAttribute('aria-pressed')).toBe('false');
    expect(b.getAttribute('aria-pressed')).toBe('false');
  });

  it('旧请求成功也不会清空请求期间更新的勾选', async () => {
    let complete!: (result: { data: { id: string; user_id: string } }) => void;
    apiMock.createChatSession.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    const { a, b, c, start } = await renderGroupSelection();
    fireEvent.click(start);
    fireEvent.click(a);
    fireEvent.click(c);
    complete({ data: { id: 'created-group', user_id: 'test-owner' } });
    await waitFor(() => expect(start.disabled).toBe(false));

    expect(a.getAttribute('aria-pressed')).toBe('false');
    expect(b.getAttribute('aria-pressed')).toBe('true');
    expect(c.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('已选 2 位角色')).toBeTruthy();
  });
});

it('从提示词库仅追加到场景草稿，未点保存不会写角色或系统提示', async () => {
  seedOneCard();
  localStorage.setItem('aigx_prompts', JSON.stringify([{ name: '森林模板', content: '你们来到森林。', enabled: true }]));
  await renderVerified(<Dreamland />);
  fireEvent.click(await screen.findByRole('button', { name: '更多操作' }));
  fireEvent.click(screen.getByRole('button', { name: '编辑' }));
  const scene = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '场景' });
  fireEvent.change(scene, { target: { value: '之前在山上。' } });
  fireEvent.click(screen.getByText('从提示词库选场景模板'));
  fireEvent.click(screen.getByRole('button', { name: '森林模板' }));
  expect(scene.value).toBe('之前在山上。');
  fireEvent.click(screen.getByRole('button', { name: '追加到场景' }));
  expect(scene.value).toBe('之前在山上。\n\n你们来到森林。');
  expect(apiMock.upsertDreamlandCharacter).not.toHaveBeenCalled();
  expect(localStorage.getItem(DREAMLAND_KEY)).not.toContain('你们来到森林。');
});

describe('心动梦境 · 动作区收纳', () => {
  it('默认只露出主操作，展开能访问原有动作，Esc 恢复焦点', async () => {
    seedOneCard();
    const { container } = await renderVerified(<Dreamland />);
    const more = await screen.findByRole('button', { name: '更多操作' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('button', { name: '编辑' })).toBeNull();
    expect(screen.getByRole('button', { name: '开始对话' }).className).toContain('btn-primary');
    expect(screen.getByRole('button', { name: '群聊角色：温言' })).toBeTruthy();

    fireEvent.click(more);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    for (const label of [
      '重开一条线：新会话 + 选一条开场白',
      '编辑',
      '导出 JSON 角色卡',
      '导出 PNG 角色卡',
      '复制角色',
      '设为默认角色',
      '删除',
    ]) {
      expect(screen.getByRole('button', { name: label })).toBeTruthy();
    }
    expect(container.querySelector('.dreamland-card-menu .is-danger')?.textContent).toContain('删除');
    const edit = screen.getByRole('button', { name: '编辑' });
    edit.focus();
    fireEvent.keyDown(edit, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: '编辑' })).toBeNull();
    expect(document.activeElement).toBe(more);
  });
});

describe('心动梦境 · 标签折叠与收藏角标', () => {
  it('标签最多显示 3 个，其余折叠为 +N', async () => {
    seedOneCard({ tags: ['a', 'b', 'c', 'd', 'e'] });
    const { container } = await renderVerified(<Dreamland />);

    const badges = container.querySelectorAll('.dreamland-card-tags .badge');
    expect(badges.length).toBe(3);
    expect(container.querySelector('.dreamland-card-tags')?.textContent).toContain('+2');
  });

  it('点星收藏 → 卡片挂 is-fav、星标挂 is-on；再点取消', async () => {
    seedOneCard();
    const { container } = await renderVerified(<Dreamland />);

    const card = container.querySelector('article.dreamland-card') as HTMLElement;
    expect(card.classList.contains('is-fav')).toBe(false);

    fireEvent.click(await screen.findByRole('button', { name: '收藏' }));
    await waitFor(() => {
      expect(card.classList.contains('is-fav')).toBe(true);
      expect(container.querySelector('.dreamland-star')?.classList.contains('is-on')).toBe(true);
    });

    fireEvent.click(screen.getByRole('button', { name: '取消收藏' }));
    await waitFor(() => {
      expect(card.classList.contains('is-fav')).toBe(false);
      expect(container.querySelector('.dreamland-star')?.classList.contains('is-on')).toBe(false);
    });
  });

  it('默认角色卡片带默认徽标', async () => {
    apiMock.listDreamlandCharacters.mockResolvedValue({
      success: true,
      data: [
        {
          id: 'srv-1',
          name: '服务端角色',
          avatar: '🙂',
          tags: [],
        },
      ],
      default_id: 'srv-1',
    });
    const { container } = await renderVerified(<Dreamland />);

    await screen.findByText('服务端角色');
    expect(container.querySelector('.dreamland-default-badge')?.textContent).toBe('默认');
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    expect(screen.getByRole('button', { name: '编辑' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '设为默认角色' })).toBeNull();
  });
});

describe('Dreamland ownership on a shared browser', () => {
  it('never flashes or claims legacy or another account’s cards and personas even when refresh fails', async () => {
    const ownerA = 'test-owner';
    const ownerB = 'other-owner';
    const legacy = JSON.stringify([{ id: 'legacy', name: 'Legacy private role' }]);
    localStorage.setItem(LEGACY_DREAMLAND_KEY, legacy);
    localStorage.setItem(PERSONAS_KEY, JSON.stringify([{ id: 'p-legacy', name: 'Legacy private persona' }]));
    localStorage.setItem(ACTIVE_PERSONA_KEY, 'p-legacy');
    seedOneCard({ name: 'Account A private character' });
    localStorage.setItem(dreamlandOwnerKey(PERSONAS_KEY, ownerA), JSON.stringify([{ id: 'p-a', name: 'Account A private persona' }]));
    localStorage.setItem(dreamlandOwnerKey(ACTIVE_PERSONA_KEY, ownerA), 'p-a');
    localStorage.setItem(dreamlandOwnerKey(LEGACY_DREAMLAND_KEY, ownerB), JSON.stringify([{ id: 'b-card', name: 'Account B private character' }]));
    localStorage.setItem(dreamlandOwnerKey(PERSONAS_KEY, ownerB), JSON.stringify([{ id: 'p-b', name: 'Account B private persona' }]));
    localStorage.setItem(dreamlandOwnerKey(ACTIVE_PERSONA_KEY, ownerB), 'p-b');

    const { container } = render(<Dreamland />);
    expect(container.textContent).not.toContain('private character');
    await screen.findByRole('heading', { name: 'Account A private character' });
    fireEvent.click(container.querySelector('summary')!);
    fireEvent.click(screen.getByText('我的人设'));
    await screen.findByText('Account A private persona');
    expect(container.textContent).not.toContain('Legacy private');

    let verifyB!: (result: { success: boolean; data: { id: string } }) => void;
    apiMock.getMe.mockReturnValueOnce(new Promise((resolve) => { verifyB = resolve; }));
    localStorage.setItem('token', 'fixture-token-b');
    fireEvent(window, new StorageEvent('storage', { key: 'token', oldValue: 'fixture-token-a', newValue: 'fixture-token-b' }));
    expect(container.textContent).not.toContain('private character');
    expect(container.textContent).not.toContain('private persona');
    verifyB({ success: true, data: { id: ownerB } });
    await screen.findByRole('heading', { name: 'Account B private character' });
    fireEvent.click(container.querySelector('summary')!);
    fireEvent.click(screen.getByText('我的人设'));
    await screen.findByText('Account B private persona');
    expect(container.textContent).not.toContain('Account A');
    expect(container.textContent).not.toContain('Legacy private');
    expect(localStorage.getItem(LEGACY_DREAMLAND_KEY)).toBe(legacy);
    expect(localStorage.getItem(ACTIVE_PERSONA_KEY)).toBe('p-legacy');
    expect(apiMock.upsertDreamlandCharacter).not.toHaveBeenCalled();
  });
});
