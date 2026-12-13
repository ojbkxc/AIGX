/**
 * 会话导出 Markdown（批 4；此前无任何「导出会话」能力）。
 *
 * 纯函数 + 一个下载触发器，不碰消息流：调用方（Chat.tsx 顶栏入口）把
 * 标题/模型/内存里的 messages 传进来，拿到 Markdown 文本后由用户保存。
 *
 * 归属规则与 AsstMessages 的 who 行同口径：助手消息带 `character`
 *（群聊角色归属）→ 小标题用角色名；否则用模型名/「助手」。用户消息标「我」。
 */
import type { DebugMessage } from '../components/chat/types';

/** 导出输入（标题 / 会话当前模型 / 消息列表）。 */
export interface ExportInput {
  title: string;
  model: string;
  messages: DebugMessage[];
}

/** 助手消息的小标题：角色名（有归属时）或模型名/「助手」。 */
function assistantHeading(message: DebugMessage, model: string): string {
  if (message.character?.name) return message.character.name;
  return message.model || model || '助手';
}

/** 会话 → Markdown。正文原样（reasoning 属调试信息，不入导出）。 */
export function sessionToMarkdown(input: ExportInput): string {
  const title = input.title.trim() || '会话';
  const blocks: string[] = [`# ${title}`];
  for (const message of input.messages) {
    if (message.role === 'user') {
      if (!message.content.trim()) continue;
      blocks.push(`### 我\n${message.content}`);
    } else {
      if (!message.content.trim()) continue;
      blocks.push(`### ${assistantHeading(message, input.model)}\n${message.content}`);
    }
  }
  return `${blocks.join('\n\n')}\n`;
}

/** 触发浏览器下载 .md 文件（Blob；参照 Logs.tsx 的 triggerDownload 形态）。 */
export function downloadMarkdown(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename.endsWith('.md') ? filename : `${filename}.md`;
  a.click();
  URL.revokeObjectURL(url);
}
