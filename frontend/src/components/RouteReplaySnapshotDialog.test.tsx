/**
 * SnapshotMembers：路由回放成员快照的 blockedReason 渲染（A2A v3.6.6 R5）。
 *
 * 覆盖：
 * - 已知原因（模型管理停用）挂 i18n 键，中文界面显示「未参与本路由：<原因>」；
 * - 未知原因原文兜底（后端将来新增原因时不空白）；
 * - 参与成员不显示原因。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from 'i18next';
import { SnapshotMembers } from './RouteReplaySnapshotDialog';

// 测试用 i18n：key 即中文原文，t 回显 key 并做插值（与项目其他组件测试同口径）
const testI18n = i18n.createInstance();
void testI18n.init({
  lng: 'zh',
  fallbackLng: 'zh',
  resources: { zh: { translation: {} } },
  interpolation: { escapeValue: false },
});

const REASON = '模型已在模型管理中关闭（启用/映射开关），配置保留但不参与转发';

function renderMembers(members: Parameters<typeof SnapshotMembers>[0]['members']) {
  return render(
    <I18nextProvider i18n={testI18n}>
      <SnapshotMembers members={members} />
    </I18nextProvider>
  );
}

afterEach(cleanup);

describe('SnapshotMembers blockedReason', () => {
  it('被模型管理关闭的成员显示未参与原因', () => {
    renderMembers([
      { id: 'p:m1', model: 'm1', provider: 'p', included: false, accountCount: 2, blockedReason: REASON },
    ]);
    expect(screen.getByText(new RegExp(`未参与本路由：${REASON}`))).toBeTruthy();
    expect(screen.getByText(/2 个账号/)).toBeTruthy();
  });

  it('未知原因原文兜底', () => {
    renderMembers([
      { id: 'p:m2', model: 'm2', provider: 'p', included: false, accountCount: 0, blockedReason: '新的规则原因' },
    ]);
    expect(screen.getByText(/未参与本路由：新的规则原因/)).toBeTruthy();
  });

  it('参与成员不显示原因', () => {
    renderMembers([
      { id: 'p:m3', model: 'm3', provider: 'p', included: true, accountCount: 1, blockedReason: REASON },
    ]);
    expect(screen.getByText(/参与本路由/)).toBeTruthy();
    expect(screen.queryByText(/未参与本路由/)).toBeNull();
  });
});
