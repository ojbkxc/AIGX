/**
 * 供应商表行长名布局回归（2026-12-04 审计）：
 * 名称列（.ch-name/.ch-sub）与模型徽章都有 ellipsis，但 title 原来只有「点击复制…」
 * 提示，截断后看不到完整值。这里直接渲染行组件，钉住：
 * 1. title 首行是完整渠道名 / Base URL / 模型名；
 * 2. 行内关键列（名称 / 模型 / 形态 / 状态 / 操作）仍在，截断不牺牲结构。
 */
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { ChannelRow, buildApiKeysPayload, emptyKeyRow, legacyKeyRow, LEGACY_KEY_ID, mapChannelItem, isNoKeyChannel } from './Channels';
import type { ChannelKeyForm } from './Channels';
import '../i18n';

const LONG_NAME = '主力-OpenAI-兼容渠道-very-long-provider-name-2026';
const LONG_URL = 'https://gateway.example.com/v1/very/long/base/url/segment';
const LONG_MODEL = 'sn-sensenova-6-8-flash-lite-very-long-name';

const ALL_COLS = {
  id: true,
  name: true,
  kind: true,
  accounts: true,
  type: true,
  status: true,
  models: true,
  priority: true,
  weight: true,
  balance: true,
  response: true,
  testtime: true,
} as ComponentProps<typeof ChannelRow>['colVisible'];

const ALL_LEFT = Object.fromEntries(
  Object.keys(ALL_COLS).map((k) => [k, 'left']),
) as ComponentProps<typeof ChannelRow>['colAlign'];

const CALLBACKS = {
  current: {
    copyText: vi.fn(),
    toggleOne: vi.fn(),
    handleInlineUpdate: vi.fn().mockResolvedValue(undefined),
    handleUpdateBalance: vi.fn().mockResolvedValue(undefined),
    handleTest: vi.fn().mockResolvedValue(undefined),
    handleToggle: vi.fn(),
    handleDelete: vi.fn(),
    handleResetCircuit: vi.fn(),
    openChat: vi.fn(),
    openRowMenu: vi.fn(),
    openKeyDrawer: vi.fn(),
    openModelScope: vi.fn(),
    goManageAccounts: vi.fn(),
    describeBalanceRefresh: () => ({ state: 'off' as const, title: '' }),
    setActiveIndex: vi.fn(),
    setEditingField: vi.fn(),
    setEditValue: vi.fn(),
  },
} as ComponentProps<typeof ChannelRow>['callbacks'];

const CH = {
  id: 'c1',
  name: LONG_NAME,
  channel_type: 'openai_compatible',
  base_url: LONG_URL,
  priority: 1,
  weight: 1,
  status: 'enabled',
  models: [LONG_MODEL, 'glm-4'],
  model_mapping: {},
  cost_pricing: {},
};

type RowChannel = ComponentProps<typeof ChannelRow>['ch'];

function renderRow(ch: RowChannel = CH): ReturnType<typeof render> {
  return render(
    <table>
      <tbody>
        <ChannelRow
          ch={ch}
          index={0}
          t={(k: string) => k}
          colVisible={ALL_COLS}
          colAlign={ALL_LEFT}
          isSelected={false}
          isActive={false}
          editingPriority={false}
          editingWeight={false}
          editValue=""
          balanceUpdating={false}
          testing={false}
          callbacks={CALLBACKS}
          registerRow={() => () => {}}
        />
      </tbody>
    </table>,
  );
}

describe('ChannelRow — 长名布局', () => {
  it('渠道名 / Base URL / 模型徽章的 title 首行是完整值', () => {
    const { container } = renderRow();

    const name = container.querySelector('.ch-name') as HTMLElement;
    expect(name.textContent).toBe(LONG_NAME);
    expect((name.getAttribute('title') ?? '').split('\n')[0]).toBe(LONG_NAME);

    const sub = container.querySelector('.ch-sub') as HTMLElement;
    expect(sub.textContent).toBe(LONG_URL);
    expect((sub.getAttribute('title') ?? '').split('\n')[0]).toBe(LONG_URL);

    const badges = [...container.querySelectorAll('.ch-model-badge')] as HTMLElement[];
    const longBadge = badges.find((b) => b.textContent === LONG_MODEL);
    expect(longBadge).toBeTruthy();
    expect((longBadge?.getAttribute('title') ?? '').split('\n')[0]).toBe(LONG_MODEL);
  });

  it('关键列仍在：名称 / 模型 / 形态 / 状态 / 操作', () => {
    const { container } = renderRow();
    for (const sel of ['td.col-name', 'td.col-models', 'td.col-kind', 'td.col-status', 'td.col-actions']) {
      expect(container.querySelector(sel)).toBeTruthy();
    }
  });
});

describe('ChannelRow — 多 Key 形态列', () => {
  it('key_count > 0 时显示「API Key ×N」', () => {
    const { container } = renderRow({
      ...CH,
      key_count: 3,
      api_keys: [
        { id: 'k1', key_hint: 'sk-aaa...1111' },
        { id: 'k2', key_hint: 'sk-bbb...2222' },
        { id: 'k3', key_hint: 'sk-ccc...3333' },
      ],
    });
    expect((container.querySelector('.ch-kind-badge') as HTMLElement).textContent).toBe('API Key ×3');
  });

  it('没有 Key 时保持原「API Key」显示', () => {
    const { container } = renderRow({ ...CH, key_count: 0, api_keys: [] });
    expect((container.querySelector('.ch-kind-badge') as HTMLElement).textContent).toBe('API Key');
  });

  it('账号池型仍显示「账号池」', () => {
    const { container } = renderRow({ ...CH, channel_type: 'account', key_count: 2 });
    expect((container.querySelector('.ch-kind-badge') as HTMLElement).textContent).toBe('账号池');
  });
});

describe('ChannelRow — Key 健康状态计数', () => {
  const now = Math.floor(Date.now() / 1000);
  const masked = 'fake-masked-hint-123';
  const key = (
    id: string,
    status: string | undefined,
    cooldown_until: number | null | undefined,
  ) => ({ id, key_hint: masked, status, cooldown_until });

  it('计数使用完整脱敏快照，不只看最前面八把 Key', () => {
    const keys = Array.from({ length: 2160 }, (_, index) => (
      index >= 2158 ? key(String(index), 'disabled', now + 3600)
        : index >= 2155 ? key(String(index), 'enabled', now + 3600)
          : key(String(index), 'enabled', index === 0 ? now - 1 : null)
    ));
    const { getByRole, container } = renderRow({ ...CH, api_keys: keys, key_count: keys.length });
    const health = getByRole('group', { name: 'Key 健康状态' });
    expect(health.textContent).toContain('可用 2155');
    expect(health.textContent).toContain('冷却 3');
    expect(health.textContent).toContain('已停用 2');
    expect(health.textContent).not.toContain('未知');
    expect(container.innerHTML).not.toContain(masked);
    expect(health.querySelector('button')).toBeNull();
    const open = CALLBACKS.current.openKeyDrawer;
    vi.mocked(open).mockClear();
    fireEvent.click(getByRole('button', { name: 'API Key ×2160' }));
    expect(open).toHaveBeenCalledOnce();
  });

  it('部分返回时分别展示覆盖范围、已知计数、未知总量', () => {
    const keys = Array.from({ length: 8 }, (_, index) => key(String(index), 'enabled', null));
    const { getByRole } = renderRow({ ...CH, api_keys: keys, key_count: 2160 });
    const health = getByRole('group', { name: 'Key 健康状态' });
    expect(health.textContent).toContain('仅返回部分状态 8/2160');
    expect(health.textContent).toContain('可用 8');
    expect(health.textContent).toContain('未知 2152');
  });

  it('只返回总数时不暗示全部停用或零把可用', () => {
    const { getByRole } = renderRow({ ...CH, key_count: 2160 });
    const health = getByRole('group', { name: 'Key 健康状态' });
    expect(health.textContent).toContain('仅返回部分状态 0/2160');
    expect(health.textContent).toContain('未知 2160');
    expect(health.textContent).not.toContain('可用');
  });

  it('缺失 Key 字段或池总数时不把它们当成可用和完整快照', () => {
    const { getByRole, queryByRole } = renderRow({
      ...CH,
      api_keys: [key('unknown-status', undefined, null), key('unknown-cooldown', 'enabled', undefined)],
    });
    const health = getByRole('group', { name: 'Key 健康状态' });
    expect(health.textContent).toContain('Key 总数未知');
    expect(health.textContent).toContain('可用 0');
    expect(health.textContent).toContain('未知 2');
    expect(queryByRole('button', { name: /API Key ×/ })).toBeNull();
  });
});

describe('编辑回填 — 多 Key 渠道不可判成无密钥（2026-12-11 线上回归）', () => {
  const googleKeys = [
    { id: 'k1', key_hint: 'AQ.Ab8RN...-SBQ', status: 'enabled', note: '黄' },
    { id: 'k2', key_hint: 'AQ.Ab8RN...hr1Q', status: 'enabled', note: 'm165' },
    { id: 'k3', key_hint: 'AIzaSyBS...sQl0', status: 'enabled', note: 'oj' },
    { id: 'k4', key_hint: 'AQ.Ab8RN...lV4A', status: 'enabled', note: 'ebm' },
    { id: 'k5', key_hint: 'AQ.Ab8RN...YO6Q', status: 'enabled', note: '张天浩' },
    { id: 'k6', key_hint: 'AQ.Ab8RN...7fwg', status: 'enabled', note: '峰' },
  ];

  it('列表映射保留 api_keys / key_count，多 Key 渠道不被判为无密钥', () => {
    const mapped = mapChannelItem({
      id: 'g1',
      name: 'Google AI Studio',
      channel_type: 'gemini',
      api_key: '',
      api_keys: googleKeys,
      key_count: googleKeys.length,
    });
    expect(mapped.api_keys).toHaveLength(6);
    expect(mapped.key_count).toBe(6);
    expect(isNoKeyChannel(mapped)).toBe(false);
  });

  it('仅 key_count 或仅 legacy 单 Key 也不判无密钥；全空才判', () => {
    expect(isNoKeyChannel({ api_key: '', key_count: 3 })).toBe(false);
    expect(isNoKeyChannel({ api_key: 'sk-****abcd' })).toBe(false);
    expect(isNoKeyChannel({ api_key: '', api_keys: [], key_count: 0 })).toBe(true);
  });
});

describe('buildApiKeysPayload — 旧版单 Key 合成行 / 备注', () => {
  it('旧版单 Key 合成行：存在即提交 sentinel（留空 key = 保持，note 带入）', () => {
    const rows = [legacyKeyRow('sk-****abcd')];
    expect(rows[0].id).toBe(LEGACY_KEY_ID);
    expect(rows[0].legacy).toBe(true);
    expect(rows[0].hint).toBe('sk-****abcd');
    expect(buildApiKeysPayload(rows, { multiKey: true, noKey: false })).toEqual([
      { id: LEGACY_KEY_ID, enabled: true, note: '' },
    ]);
  });

  it('旧版单 Key 填了新明文 → 按替换提交 key 与备注', () => {
    const rows = [legacyKeyRow('sk-****abcd')];
    rows[0].key = 'sk-new-123';
    rows[0].note = '主账号';
    expect(buildApiKeysPayload(rows, { multiKey: true, noKey: false })).toEqual([
      { id: LEGACY_KEY_ID, enabled: true, note: '主账号', key: 'sk-new-123' },
    ]);
  });

  it('删除旧版单 Key 行 → 不提交该行（空列表 = 清空旧 Key）', () => {
    const rows = [legacyKeyRow('sk-****abcd')];
    rows[0].deleted = true;
    expect(buildApiKeysPayload(rows, { multiKey: true, noKey: false })).toEqual([]);
  });

  it('备注进 payload（已有行空串 = 清除）', () => {
    const row: ChannelKeyForm = {
      id: 'k1', key: '', enabled: true, deleted: false, note: '', origEnabled: true, origNote: 'old',
    };
    expect(buildApiKeysPayload([row], { multiKey: true, noKey: false })).toEqual([
      { id: 'k1', enabled: true, note: '' },
    ]);
  });

  it('未改动 → 不提交；noKey → 空列表；非多 Key 类型 → 不提交', () => {
    const row: ChannelKeyForm = {
      id: 'k1', key: '', enabled: true, deleted: false, note: 'n', origEnabled: true, origNote: 'n',
    };
    expect(buildApiKeysPayload([row], { multiKey: true, noKey: false })).toBeUndefined();
    expect(buildApiKeysPayload([row], { multiKey: true, noKey: true })).toEqual([]);
    expect(buildApiKeysPayload([row], { multiKey: false, noKey: false })).toBeUndefined();
  });

  it('新行 key 与备注一起提交', () => {
    const row = { ...emptyKeyRow(), key: 'sk-abc', note: '备用' };
    expect(buildApiKeysPayload([row], { multiKey: true, noKey: false })).toEqual([
      { key: 'sk-abc', enabled: true, note: '备用' },
    ]);
  });
});
