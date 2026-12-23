import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A2A 1:1 账号页对照：AIGX 的账号模块必须覆盖 A2A accounts 页的每个可见区块。
 * 参照实现：D:\tmp\a2a-beta4\desktop-tauri\ui-islands\src\islands\accounts-page.tsx
 */

const repo = join(__dirname, '..', '..', '..', '..');
const page = readFileSync(join(repo, 'frontend/src/pages/accounts/PluginAccountsPage.tsx'), 'utf8');
const table = readFileSync(join(repo, 'frontend/src/pages/accounts/AccountTable.tsx'), 'utf8');
const pageAll = page + table;

describe('accounts page 1:1 with A2A', () => {
  it('renders every A2A toolbar control', () => {
    for (const marker of ['添加账号', '刷新', '查询余额', '搜索账号', '按状态筛选', '按提供商筛选']) {
      expect(pageAll, marker).toContain(marker);
    }
  });

  it('renders every A2A table column', () => {
    for (const col of ['pick', 'order', 'account', 'proxy', 'connections', 'status', 'limits', 'expiry', 'usage', 'actions']) {
      expect(table, col).toContain(`key: '${col}'`);
    }
  });
});
