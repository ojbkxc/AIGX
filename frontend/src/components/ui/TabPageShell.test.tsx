/**
 * TabPageShell —— Tab 页壳原语单测。
 *
 * 覆盖核心能力：URL ?tab= 同步（含切回默认键删参）、白名单回落、
 * 别名归一改写（含映射到默认键）、保活挂载（隐藏不卸载 / 切回状态保留）、
 * 外部导航补挂载（改 URL 不经 onChange 不空白），以及两个可选开关：
 * syncUrl=false（不写 URL / 别名不回写）、keepAlive=false（切走即卸载）。
 */
import { describe, expect, it } from 'vitest';
import { useState, type ReactNode } from 'react';
import { MemoryRouter, useNavigate, useSearchParams } from 'react-router-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import TabPageShell from './TabPageShell';

type Tab = 'a' | 'b' | 'c';

const ITEMS: { key: Tab; label: string }[] = [
  { key: 'a', label: '面板A' },
  { key: 'b', label: '面板B' },
  { key: 'c', label: '面板C' },
];

/** 带可写输入框的面板：用于验证保活——切走隐藏不卸载、切回状态保留 */
function Panel({ id, label }: { id: Tab; label: string }) {
  const [text, setText] = useState('');
  return (
    <div>
      <span>{label}内容</span>
      <input
        data-testid={`panel-${id}-input`}
        value={text}
        placeholder={`输入${label}`}
        onChange={(e) => setText(e.target.value)}
      />
    </div>
  );
}

const PANELS: Record<Tab, ReactNode> = {
  a: <Panel id="a" label="面板A" />,
  b: <Panel id="b" label="面板B" />,
  c: <Panel id="c" label="面板C" />,
};

/** URL 探针：回显当前查询串，验证 URL 同步 / 别名改写 */
function UrlProbe(): JSX.Element {
  const [params] = useSearchParams();
  return <div data-testid="url">{params.toString()}</div>;
}

/** 外部导航：改 URL 不经过 Tab 栏 onChange */
function ExternalNav(): JSX.Element {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate('/?tab=c', { replace: true })}>
      外部跳转
    </button>
  );
}

function renderShell(
  initial: string,
  aliases?: Record<string, Tab>,
  flags?: { syncUrl?: boolean; keepAlive?: boolean },
) {
  return render(
    <MemoryRouter initialEntries={[initial]}>
      <UrlProbe />
      <ExternalNav />
      <TabPageShell<Tab>
        items={ITEMS}
        defaultKey="a"
        aliases={aliases}
        panels={PANELS}
        syncUrl={flags?.syncUrl}
        keepAlive={flags?.keepAlive}
      />
    </MemoryRouter>,
  );
}

describe('TabPageShell', () => {
  it('默认渲染：无参数时激活默认 Tab，只挂载默认面板', () => {
    renderShell('/');
    expect(screen.getByRole('tab', { name: '面板A' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('panel-a-input')).toBeTruthy();
    expect(screen.queryByTestId('panel-b-input')).toBeNull();
    expect(screen.queryByTestId('panel-c-input')).toBeNull();
  });

  it('URL 同步：点击 Tab 写回 ?tab=；切回默认键删除参数', () => {
    renderShell('/');
    fireEvent.click(screen.getByRole('tab', { name: '面板B' }));
    expect(screen.getByTestId('url').textContent).toBe('tab=b');
    expect(screen.getByTestId('panel-b-input')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: '面板A' }));
    expect(screen.getByTestId('url').textContent).toBe('');
  });

  it('白名单：非法 tab 值回落默认键，非别名值不改写 URL', () => {
    renderShell('/?tab=hacked');
    expect(screen.getByRole('tab', { name: '面板A' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('panel-a-input')).toBeTruthy();
    // 非法值不是别名：URL 原样保留，不触发归一
    expect(screen.getByTestId('url').textContent).toBe('tab=hacked');
  });

  it('别名：旧值归一为当前 key，URL 同步改写为规范值', () => {
    renderShell('/?tab=legacy-c', { 'legacy-c': 'c' });
    expect(screen.getByRole('tab', { name: '面板C' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('panel-c-input')).toBeTruthy();
    expect(screen.getByTestId('url').textContent).toBe('tab=c');
  });

  it('别名映射到默认键：URL 参数被删除', () => {
    renderShell('/?tab=legacy-a', { 'legacy-a': 'a' });
    expect(screen.getByRole('tab', { name: '面板A' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('url').textContent).toBe('');
  });

  it('保活挂载：切走后面板隐藏不卸载，切回状态保留', () => {
    renderShell('/');
    fireEvent.change(screen.getByTestId('panel-a-input'), { target: { value: '保留内容' } });
    fireEvent.click(screen.getByRole('tab', { name: '面板B' }));

    // 切走后面板 A 仍挂载在 DOM（hidden），输入内容不丢
    const inputA = screen.getByTestId('panel-a-input');
    expect(inputA).toBeTruthy();
    expect(inputA.closest('div[hidden]')).not.toBeNull();
    expect((inputA as HTMLInputElement).value).toBe('保留内容');

    fireEvent.click(screen.getByRole('tab', { name: '面板A' }));
    expect((screen.getByTestId('panel-a-input') as HTMLInputElement).value).toBe('保留内容');
  });

  it('外部导航：改 URL 不经 onChange，当前面板仍补挂载（不空白）', () => {
    renderShell('/');
    expect(screen.queryByTestId('panel-c-input')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '外部跳转' }));
    expect(screen.getByRole('tab', { name: '面板C' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('panel-c-input')).toBeTruthy();
  });

  it('syncUrl=false：点击 Tab 只切激活项，不写 URL / searchParams 不变', () => {
    renderShell('/', undefined, { syncUrl: false });
    expect(screen.getByTestId('url').textContent).toBe('');

    fireEvent.click(screen.getByRole('tab', { name: '面板B' }));
    // 激活项切换，但 URL 不含该 tab 参数
    expect(screen.getByRole('tab', { name: '面板B' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('panel-b-input')).toBeTruthy();
    expect(screen.getByTestId('url').textContent).toBe('');

    fireEvent.click(screen.getByRole('tab', { name: '面板C' }));
    expect(screen.getByTestId('url').textContent).toBe('');
  });

  it('syncUrl=false：别名 URL 仅读入激活项，不改写 URL', () => {
    renderShell('/?tab=legacy-c', { 'legacy-c': 'c' }, { syncUrl: false });
    // 别名读入 → 激活 C，但 URL 原样保留（不回写规范值）
    expect(screen.getByRole('tab', { name: '面板C' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('panel-c-input')).toBeTruthy();
    expect(screen.getByTestId('url').textContent).toBe('tab=legacy-c');
  });

  it('keepAlive=false：切走即卸载原面板节点（不保活）', () => {
    renderShell('/', undefined, { keepAlive: false });
    expect(screen.getByTestId('panel-a-input')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: '面板B' }));
    // 原面板 A 已从 DOM 移除（不再保活），B 挂载
    expect(screen.queryByTestId('panel-a-input')).toBeNull();
    expect(screen.getByTestId('panel-b-input')).toBeTruthy();

    // 切回 A：重新挂载，状态不保留（输入框为空）
    fireEvent.click(screen.getByRole('tab', { name: '面板A' }));
    expect((screen.getByTestId('panel-a-input') as HTMLInputElement).value).toBe('');
  });
});
