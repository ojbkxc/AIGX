/**
 * 供应商表行长名布局回归（2026-12-04 审计）：
 * 名称列（.ch-name/.ch-sub）与模型徽章都有 ellipsis，但 title 原来只有「点击复制…」
 * 提示，截断后看不到完整值。这里直接渲染行组件，钉住：
 * 1. title 首行是完整渠道名 / Base URL / 模型名；
 * 2. 行内关键列（名称 / 模型 / 形态 / 状态 / 操作）仍在，截断不牺牲结构。
 */
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { ChannelRow } from './Channels';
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
    openChat: vi.fn(),
    openRowMenu: vi.fn(),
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

function renderRow(): ReturnType<typeof render> {
  return render(
    <table>
      <tbody>
        <ChannelRow
          ch={CH}
          index={0}
          t={(k: string) => k}
          colVisible={ALL_COLS}
          colAlign={ALL_LEFT}
          isSelected={false}
          isActive={false}
          editingPriority={false}
          editingWeight={false}
          editValue=""
          acctEnabled={null}
          acctTotal={null}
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
