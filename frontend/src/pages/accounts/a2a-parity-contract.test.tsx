/// <reference types="vite/client" />
import { describe, it, expect, vi } from 'vitest';
import { render, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import AccountTable, { ACCOUNT_TABLE_COLUMNS, type RowActionHandlers } from './AccountTable';
import type { Account } from './types';
import page from './PluginAccountsPage.tsx?raw';
import table from './AccountTable.tsx?raw';
import columnsSource from './AccountColumns.ts?raw';

/**
 * A2A 1:1 账号页对照：AIGX 的账号模块必须覆盖 A2A accounts 页的每个可见区块。
 * 参照实现：D:\tmp\a2a-beta4\desktop-tauri\ui-islands\src\islands\accounts-page.tsx
 *
 * 除了源码标记，这里还**渲染真实表格**断言列与占位语义：AIGX 后端还没有的
 * 代理 / 连接数 / 限流三列必须渲染并显示「—」+ title 说明原因，不许显示假 0。
 */

const pageAll = page + table;

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key),
  }),
}));
vi.mock('../../components/plugins/PluginDetailLink', () => ({ default: () => null }));

const sha = 'a'.repeat(64);
const lock = {
  id: 'agent2api-wasm-codearts', version: '0.1.0', target: 'wasm32-unknown-unknown',
  catalog_sha256: sha, archive_sha256: sha, archive_bytes: 1024,
};
const account = (over: Partial<Account>): Account => ({
  id: over.id!, tenant_id: 'default', channel_id: 'codearts-cn', provider: 'CodeArts',
  source_lock: lock,
  revision: 2, generation: 1, status: 'active',
  credential: { present: true, version: 2, updated_at_ms: 1_700_000_000_000, expires_at_ms: null },
  dispatch: {
    eligible: true, reason: 'eligible', tenant_id: 'default', account_id: over.id!,
    channel_id: 'codearts-cn', provider: 'CodeArts', generation: 1,
  },
  login_session: null, created_at_ms: 1, updated_at_ms: 2,
  ...over,
});

const handlers = (): RowActionHandlers => ({
  onLogin: vi.fn(), onRenew: vi.fn(), onRevoke: vi.fn(), onDelete: vi.fn(), onCancelLogin: vi.fn(),
  onToggleStatus: vi.fn(), onSettings: vi.fn(), onTogglePick: vi.fn(),
  onMove: vi.fn(), onToggleGroup: vi.fn(), onRequery: vi.fn(),
});

const counts = { all: 1, active: 1, pending_login: 0, disabled: 0, revoked: 0 };

describe('accounts page 1:1 with A2A', () => {
  it('renders every A2A toolbar control', () => {
    for (const marker of ['添加账号', '刷新', '查询余额', '搜索账号', '按状态筛选', '按提供商筛选']) {
      expect(pageAll, marker).toContain(marker);
    }
  });

  it('renders every A2A table column in A2A order', () => {
    // A2A accounts-columns.ts 的 11 列语义（catalog 是 AIGX 自有列，插在有效期之后；dailyburn 照 A2A 默认隐藏）
    const a2aOrder = ['pick', 'order', 'account', 'proxy', 'connections', 'status', 'limits', 'expiry', 'usage', 'dailyburn', 'actions'];
    const keys = ACCOUNT_TABLE_COLUMNS.map(column => column.key);
    for (const col of a2aOrder) expect(keys, col).toContain(col);
    expect(keys.filter(key => a2aOrder.includes(key))).toEqual(a2aOrder);
    for (const col of a2aOrder) expect(columnsSource, col).toContain(`key: '${col}'`);
  });

  it('renders columns with no reading yet as an explained dash instead of a fake 0, and real controls for proxy/limits', () => {
    const row = account({ id: 'a1' });
    render(
      <MemoryRouter>
        <AccountTable
          rows={[{ provider: 'CodeArts', accounts: [row] }]}
          counts={counts}
          pending={false}
          locale="zh"
          handlers={handlers()}
          loginPanelFor={() => null}
          unsupported={new Set()}
          selected={new Set()}
          collapsed={new Set()}
        />
      </MemoryRouter>,
    );
    for (const key of ['connections', 'usage']) {
      const header = document.querySelector(`thead th[data-col="${key}"]`) as HTMLElement | null;
      expect(header, key).toBeTruthy();
      const cell = document.querySelector(`tbody td.cell-${key}`) as HTMLElement | null;
      expect(cell, key).toBeTruthy();
      const dash = within(cell!).getByText('—');
      // 占位必须带原因说明，且绝不显示 0
      expect(dash.getAttribute('title'), key).toBeTruthy();
      expect(cell!.textContent, key).not.toMatch(/(^|\D)0(\D|$)/);
    }
    // 代理与限流列已接入真实交互控件（代理下拉 / 限流明细按钮），未配置时也不显示假 0
    for (const key of ['proxy', 'limits']) {
      const cell = document.querySelector(`tbody td.cell-${key}`) as HTMLElement | null;
      expect(cell, key).toBeTruthy();
      expect(cell!.querySelector('button, select'), key).toBeTruthy();
      expect(cell!.textContent, key).not.toMatch(/(^|\D)0(\D|$)/);
    }
  });

  it('shows the real reading in the usage column when the query returned one', () => {
    render(
      <MemoryRouter>
        <AccountTable
          rows={[{ provider: 'CodeArts', accounts: [account({ id: 'a1' })] }]}
          counts={counts}
          pending={false}
          locale="zh"
          handlers={handlers()}
          loginPanelFor={() => null}
          unsupported={new Set()}
          selected={new Set()}
          collapsed={new Set()}
          usageQueried
          usageRows={[{ account_id: 'a1', provider: 'CodeArts', supported: true, usage: { balance: 42, unit: 'USD' } }]}
        />
      </MemoryRouter>,
    );
    const cell = document.querySelector('tbody td.cell-usage') as HTMLElement;
    expect(cell.textContent).toContain('42');
  });

  it('ignores a reading belonging to another account', () => {
    render(
      <MemoryRouter>
        <AccountTable
          rows={[{ provider: 'CodeArts', accounts: [account({ id: 'a1' })] }]}
          counts={counts}
          pending={false}
          locale="zh"
          handlers={handlers()}
          loginPanelFor={() => null}
          unsupported={new Set()}
          selected={new Set()}
          collapsed={new Set()}
          usageQueried
          usageRows={[{ account_id: 'other', provider: 'CodeArts', supported: true, usage: { balance: 42, unit: 'USD' } }]}
        />
      </MemoryRouter>,
    );
    const cell = document.querySelector('tbody td.cell-usage') as HTMLElement;
    // 本账号没有自己的读数：仍显示「—」，绝不把 other 账号的 42 显示出来
    expect(cell.querySelector('.pa-muted')?.textContent).toBe('—');
    expect(cell.textContent).not.toContain('42');
  });
});
