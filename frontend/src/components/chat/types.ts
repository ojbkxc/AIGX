import type { ChatStreamUsage, ToolCallState } from '../../types';
import type { AssistantTextFile } from './asst-attach';

export interface DebugMessage {
  role: 'user' | 'assistant';
  content: string;
  /**
   * 稳定 React key（改版跨线契约，线 A 定、线 B 在 Chat.tsx 创建消息时赋值）。
   *
   * 用数组下标做 key 时，编辑/删除会让整列 key 漂移，`memo` 全失效——流式期间
   * 每条历史消息都会被重新渲染。创建时赋 `crypto.randomUUID()`，渲染层用
   * `message.id ?? index` 兜底（旧会话/未接线路径仍可跑）。
   */
  id?: string;
  /** 本轮发送时选择的模型。仅用于展示和导出，不写入上游历史。 */
  model?: string;
  /**
   * 真实创建时间戳（ms，线 B 在 Chat.tsx 创建消息时 `Date.now()`；落库走 `extra`）。
   *
   * 旧实现用渲染时刻 `Date.now()` 当时间标签，重排/编辑后时间会失真。缺失时
   * 渲染层回退渲染时刻（不阻塞编译）。
   */
  createdAt?: number;
  /** DeepSeek 式深度思考（SSE 的 reasoning_content，与正文分离） */
  reasoning?: string;
  /** 用户消息可选的多模态附件（URL 或 base64 data URI） */
  attachments?: Array<{ kind: 'image' | 'video' | 'audio'; url: string }>;
  /**
   * 用户消息可选的**文本附件**（JSON / .info，对齐 A2A 的 `UiMessage.files`）。
   *
   * 与 `attachments` 分开两个字段而不是并进一个 `kind: 'file'`：
   * `ChatBubble` 按 `kind` 直接渲染 `<img>/<video>/<audio>`，多一个 `file` 分支
   * 会渲染出一个空 div；而文本附件的展示是「文件名 + 体积」的小块，形态不同。
   *
   * ⚠️ 接线现状：读写链路（`ChatDebugger` 的分拣 / 粘贴 / 渲染、`Chat.tsx` 的
   * `extra.files` 落库）不在本次改动范围，字段先落结构，见交付清单。
   */
  files?: AssistantTextFile[];
  /** 本次回复聚合到的工具调用（#63；流式分片已按 index 拼接） */
  toolCalls?: ToolCallState[];
  /**
   * 与 `toolCalls` 平行的工具结果（下标一一对应）。确认卡确认后逐条执行，
   * 结果写入这里，既回灌上游（`role:"tool"`）也随会话落库回显（A2A
   * `assistant-replay.ts` 的 tool 结果还原）。
   */
  toolResults?: string[];
  /** 本次回复的用量收尾（#63；usage 终帧，旧上游可能缺省） */
  usage?: ChatStreamUsage;
  /** 本次回复的整体状态。有 toolCalls 时驱动卡片着色；无 toolCalls 时
   *  `interrupted` 会让气泡自身渲染「已停止生成」标记（#37）。
   *  标记走状态而非拼进 `content`：正文要保持纯净（回传历史 / 复制 / 朗读）。 */
  toolState?: 'streaming' | 'done' | 'interrupted' | 'error';
  /** 这条助手消息由哪个角色说出（群聊归属）。UI 元数据，**不发上游**；
   *  经 `extra.character` 持久化（chat-session.ts 写入/读取双侧转换）。 */
  character?: { id: string; name: string; avatar: string };
}
