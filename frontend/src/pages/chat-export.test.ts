import { beforeAll, describe, expect, it, vi } from 'vitest';
import { downloadMarkdown, sessionToMarkdown } from './chat-export';
import type { DebugMessage } from '../components/chat/types';
describe('chat-export: sessionToMarkdown', () => {
  it('会话→Markdown 保留角色名（extra.character.name 作小标题）', () => {
    const messages: DebugMessage[] = [
      { role: 'user', content: '在吗' },
      {
        role: 'assistant',
        content: '还没睡吗',
        character: { id: 'a', name: '温言', avatar: '🌙' },
      },
    ];
    const md = sessionToMarkdown({ title: '深夜电台', model: 'gpt-4o', messages });
    expect(md).toContain('# 深夜电台');
    expect(md).toContain('### 我\n在吗');
    expect(md).toContain('### 温言\n还没睡吗');
  });

  it('混合模型导出优先使用角色名，其次使用单条回复的模型，旧消息回退会话模型', () => {
    const messages: DebugMessage[] = [
      { role: 'assistant', model: 'first', content: '一' },
      { role: 'assistant', model: 'second', content: '二', character: { id: '1', name: '温言', avatar: '' } },
      { role: 'assistant', content: '三' },
    ];
    expect(sessionToMarkdown({ title: 'T', model: 'current', messages }))
      .toBe('# T\n\n### first\n一\n\n### 温言\n二\n\n### current\n三\n');
  });

  it('无 character 时用模型名，模型空时用「助手」', () => {
    const messages: DebugMessage[] = [{ role: 'assistant', content: '普通回复' }];
    const withModel = sessionToMarkdown({ title: 'T', model: 'gpt-4o', messages });
    expect(withModel).toContain('### gpt-4o\n普通回复');
    const noModel = sessionToMarkdown({ title: 'T', model: '', messages });
    expect(noModel).toContain('### 助手\n普通回复');
  });

  it('用户消息标「我」，顺序与 messages 一致；空正文消息跳过', () => {
    const messages: DebugMessage[] = [
      { role: 'user', content: '第一' },
      { role: 'assistant', content: '' },
      { role: 'assistant', content: '第二' },
      { role: 'user', content: '   ' },
    ];
    const md = sessionToMarkdown({ title: 'T', model: '', messages });
    const meIndex = md.indexOf('### 我\n第一');
    const botIndex = md.indexOf('### 助手\n第二');
    expect(meIndex).toBeGreaterThanOrEqual(0);
    expect(botIndex).toBeGreaterThan(meIndex);
    // 空正文的两条不出现（无「### 我」第二条/空助手段）
    expect(md.match(/### 我/g)?.length).toBe(1);
    expect(md.match(/### 助手/g)?.length).toBe(1);
  });

  it('空标题兜底「会话」，导出以换行结尾', () => {
    const md = sessionToMarkdown({ title: '  ', model: '', messages: [{ role: 'user', content: 'x' }] });
    expect(md.startsWith('# 会话')).toBe(true);
    expect(md.endsWith('\n')).toBe(true);
  });
});

describe('chat-export: downloadMarkdown', () => {
  /** jsdom 没有 URL.createObjectURL：装一个桩，断言锚点行为不受影响。 */
  const revokeObjectURL = vi.fn();
  beforeAll(() => {
    URL.createObjectURL = (): string => 'blob:stub';
    URL.revokeObjectURL = revokeObjectURL;
  });

  /** 局部替换 document.createElement('a')，拦截生成的锚点供断言。 */
  function withStubAnchor(run: (anchor: { href: string; download: string; click: () => void }) => void): void {
    const anchor = { href: '', download: '', click: (): void => undefined };
    const origCreate = document.createElement;
    document.createElement = ((tag: string) =>
      tag === 'a' ? (anchor as unknown as HTMLAnchorElement) : origCreate(tag)) as typeof document.createElement;
    try {
      run(anchor);
    } finally {
      document.createElement = origCreate;
    }
  }

  it('触发一次带 .md 文件名的下载点击', () => {
    let clicked = 0;
    withStubAnchor((anchor) => {
      anchor.click = (): void => { clicked += 1; };
      downloadMarkdown('我的会话', '# x');
      expect(anchor.download).toBe('我的会话.md');
    });
    expect(clicked).toBe(1);
  });

  it('文件名已带 .md 时不重复加后缀', () => {
    withStubAnchor((anchor) => {
      downloadMarkdown('会话.md', '# x');
      expect(anchor.download).toBe('会话.md');
    });
  });
});
