/**
 * /chat —— AIGX 的「AI 运维」对话页。
 *
 * ── 页面结构（1:1 对齐 A2A v3.5.1 的 assistant 页）──────────────
 *   .asst-layout
 *     AsstSidebar          左栏：新建对话 / 会话列表（标题+时间）/ 底部动作
 *     .asst-main
 *       AsstTopbar         顶栏：会话标题 / 模型 / 设置
 *       .asst-scroll > .asst-flow(840px)
 *                          消息流：用户右气泡、助手左对齐无气泡、空态
 *       AsstComposer       输入区：附件行 / 文本域 / 底部工具栏胶囊
 *   AsstSettingsDrawer     右上设置抽屉：默认行为 / 系统提示词 / 工具
 *
 * ── 相对改造前的根因 ────────────────────────────────────────
 * 改造前本页把整个对话界面**外包**给 ChatDebugger 的 playground 形态：调试器
 * 既是消息流又是输入区，于是「对话形态」与「调试形态」耦合在一起 —— 调试器
 * 一改就动界面，界面想要的 A2A 结构（左栏历史、840px 消息列、胶囊工具栏、
 * 设置抽屉）一个都落不下来。现在页面自己持有布局与状态，ChatDebugger 退回
 * 它真正的职责：**调试视图**（顶栏「调试」入口，独立视图，SSE 报文与
 * tool_calls 全量可见），作为 AIGX 独有能力保留，不是被删掉。
 *
 * ── 数据面 ─────────────────────────────────────────────────
 *   · 会话列表/消息：`/api/chat/sessions`（按用户隔离，fork/rename 后端有界）；
 *   · 本轮回复：`/api/channels/chat_test`（SSE，与调试器同一条链路）；
 *   · 助手配置：本机 localStorage 首帧缓存 + 服务端 `/api/assistant/config` 权威副本（同步落定后再拉模型列表）。
 */
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useInRouterContext, useSearchParams } from 'react-router-dom';
import ChatModelTrial from './ChatModelTrial';
import { api } from '../api';
import { getToken } from '../api/auth-session';
import { ChatRequestError, ContentPolicyBlockedError } from '../api/stream';
import { copyText } from '../lib/clipboard';
import type { DebugMessage } from '../components/chat/types';
import {
  AsstSidebar,
  AsstTopbar,
  AsstEmpty,
  type AsstSessionItem,
} from '../components/chat/AsstShell';
import AsstMessages from '../components/chat/AsstMessages';
import { applyRegexPresets, REGEX_PRESETS_CHANGED_EVENT, REGEX_PRESETS_KEY, getRegexPresets, invalidateRegexPresetsCache } from '../lib/regex-presets';
import AsstComposer, { type AsstTextFile } from '../components/chat/AsstComposer';
import AsstSettingsDrawer from '../components/chat/AsstSettingsDrawer';
import StreamPhaseIndicator from '../components/chat/StreamPhase';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import { Button, MobileDrawer, SkeletonList } from '../components/ui';
import { useToast } from '../components/Toast';
import ChatSettingsPanel from '../components/ChatSettingsPanel';
import { isAdmin } from '../lib/utils';
import { changeChatModels } from '../components/chat/chat-model-memory';
import { mergeToolCallDelta } from '../lib/toolCallAdapter';
import type { ChatStreamUsage, ToolCallDelta } from '../types';
import {
  MAX_IMAGES,
  MAX_TEXT_FILES,
  MAX_VIDEOS,
  clearAttachments,
  planAttachmentAdd,
  prepareImage,
  readAsDataUrl,
  textFileOutcome,
  userContentWithFiles,
  type AttachmentSkipReason,
  type FileLike,
} from '../components/chat/asst-attach';
import { modelAvailability, modelSupportsImages } from '../components/chat/asst-model';
import { chatReasoningLevels, chatReasoningValue } from '../lib/chat-reasoning';
import { chatModelIssue, insertSuggestion } from '../lib/chat-first-run';
import { loadPersonalPrompts } from '../lib/personal-prompts';
import { deleteMentionsTools } from '../components/chat/asst-message-ops';
import { streamChat, type AssistantConfig } from './chat-state';
import { useScrollFollow } from '../components/chat/use-scroll-follow';
import { useChatHotkeys } from '../components/chat/use-chat-hotkeys';
import {
  DEFAULT_TITLE_PROMPT,
  TITLE_CFG_KEY,
  assistantConfigFromWire,
  cleanTitle,
  importLegacySessions,
  loadAssistantConfigFromServer,
  loadTitledIds,
  pushAssistantConfigToServer,
  readLegacySessions,
  saveTitledIds,
  toPersistedMessage,
  toSessionItem,
  uid,
  type PlaygroundSession,
} from './chat-session';
import {
  ACTIVE_SESSION_KEY,
  REVERSE_CARD_PROMPT,
  buildGroupRuntimeSystemPrompt,
  buildRuntimeSystemPrompt,
  clearSessionBinding,
  injectDepthPrompts,
  loadCharacters,
  matchSpeakingCharacter,
  parseReverseEngineeredCard,
  saveCharacters,
  saveSessionBinding,
  type DreamCharacter,
} from '../lib/dreamland';
import { getActivePersona } from '../lib/personas';
import { fetchSessionDetail, type ActiveCast } from './chat-session-detail';
import { downloadMarkdown, sessionToMarkdown } from './chat-export';
import './chat-tokens.css';
import './Chat.css';

/**
 * 调试视图懒加载：ChatDebugger（1418 行 + ChatBubble 等）只进调试 chunk，
 * 不进 /chat 首屏路径。仅在 `debugOpen` 时渲染并触发下载（PLAN §4 ④）。
 */
const ChatDebugger = lazy(() => import('../components/ChatDebugger'));

/** 空态建议卡片：优先用「提示词管理」里启用的条目（A2A 没有这条链路） */
function loadSuggestionPrompts(): Array<{ title: string; sub: string; content: string }> {
  const seen = new Set<string>();
  return loadPersonalPrompts().filter(({ name }) => {
    const key = name.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 6).map(({ name, tags, content }) => ({
    title: name, sub: tags.slice(0, 3).join(' · '), content,
  }));
}

/** 没有自定义提示词时的四项默认建议（new-api 同款语义） */
const DEFAULT_SUGGESTS: Array<{ title: string; content: string }> = [
  { title: '分析数据', content: '帮我分析一组数据的趋势并给出结论' },
  { title: '总结文本', content: '帮我总结一段长文本的要点' },
  { title: '编写代码', content: '写一个可运行的代码示例并解释关键点' },
  { title: '制定学习计划', content: '我想学习一个新领域，给我一条完整的学习路径' },
];

/** 助手配置（本机）——与 chat-state 的 AssistantConfig 同形，默认值集中在此 */
const CFG_KEY = 'aigx_chat_assistant_cfg';

/** 侧栏折叠状态持久化键（对齐 A2A assistant-page 的 SIDEBAR_COLLAPSED_STORAGE_KEY） */
const HISTORY_COLLAPSED_KEY = 'aigx_chat_history_collapsed';

function defaultConfig(): AssistantConfig {
  return {
    model: '',
    reasoning: null,
    titleModel: '',
    titlePrompt: '',
    mode: 'confirm',
    systemPromptEnabled: true,
    systemPrompt: '',
    tools: {},
    apiKeyId: null,
  };
}

function readConfig(): AssistantConfig {
  try {
    const raw = localStorage.getItem(CFG_KEY);
    if (!raw) return defaultConfig();
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const base = defaultConfig();
    return {
      ...base,
      model: typeof parsed.model === 'string' ? parsed.model : base.model,
      reasoning: typeof parsed.reasoning === 'string' ? parsed.reasoning : null,
      titleModel: typeof parsed.titleModel === 'string' ? parsed.titleModel : base.titleModel,
      titlePrompt: typeof parsed.titlePrompt === 'string' ? parsed.titlePrompt : base.titlePrompt,
      mode: parsed.mode === 'full' ? 'full' : 'confirm',
      systemPromptEnabled: parsed.systemPromptEnabled !== false,
      systemPrompt: typeof parsed.systemPrompt === 'string' ? parsed.systemPrompt : base.systemPrompt,
      tools: parsed.tools && typeof parsed.tools === 'object' ? (parsed.tools as Record<string, boolean>) : {},
      apiKeyId: typeof parsed.apiKeyId === 'string' ? parsed.apiKeyId : null,
    };
  } catch {
    return defaultConfig();
  }
}

/** 附件展开成 OpenAI 的 content blocks（与 ChatDebugger 同一形状）。
 *
 * P2-4：文本附件不再全文直拼 —— 走 `userContentWithFiles`（元信息 + 顶层字段
 * + 前 1200 字符预览 + `attachment:N` 引用，见 `asst-attach.ts`），避免大文件
 * 当轮把整份内容灌进上下文；截断提示让模型知道「完整内容用工具读取」。 */
function blocksForAttachments(
  attachments: Array<{ kind: 'image' | 'video' | 'audio'; url: string }>,
  text: string,
  files: AsstTextFile[],
): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  const merged = userContentWithFiles(text, files);
  if (merged) blocks.push({ type: 'text', text: merged });
  for (const attachment of attachments) {
    if (attachment.kind === 'image') blocks.push({ type: 'image_url', image_url: { url: attachment.url } });
    if (attachment.kind === 'video') blocks.push({ type: 'video_url', video_url: { url: attachment.url } });
    if (attachment.kind === 'audio') blocks.push({ type: 'audio_url', audio_url: { url: attachment.url } });
  }
  return blocks;
}

/**
 * 一条消息 → 上游 wire 条目（助手工具回路用，对齐 A2A `toWireMessages`）。
 *
 * 助手消息带 `tool_calls` 时原样带出（此前映射丢弃了它，工具回路的历史
 * 回灌会被上游判 400）；`toolResults` 与 `toolCalls` 下标平行，逐条补成
 * `role:"tool"` 消息排在助手消息之后 —— 那是 OpenAI 协议里工具结果唯一
 * 正确的位置（tool_call_id 必须能配回对应调用）。
 */
function wireMessageEntries(message: DebugMessage): Array<{ role: string; content: unknown; [key: string]: unknown }> {
  if (message.role === 'user') {
    if (message.attachments?.length || message.files?.length) {
      return [{ role: 'user', content: blocksForAttachments(message.attachments ?? [], message.content, message.files ?? []) }];
    }
    return [{ role: 'user', content: message.content }];
  }
  const entry: { role: string; content: unknown; [key: string]: unknown } = { role: 'assistant', content: message.content };
  if (message.toolCalls?.length) {
    entry.tool_calls = message.toolCalls.map((call) => ({
      id: call.id ?? '',
      type: 'function',
      function: { name: call.name ?? '', arguments: call.arguments },
    }));
  }
  const out = [entry];
  if (message.toolResults?.length) {
    message.toolCalls?.forEach((call, index) => {
      const content = message.toolResults?.[index];
      if (call.id && content !== undefined) {
        out.push({ role: 'tool', tool_call_id: call.id, content });
      }
    });
  }
  return out;
}

/** 界面上的临时提示气泡（流式错误、缺模型等）不算真正的 assistant 回复 */
function isTransient(text: string | undefined): boolean {
  const s = (text ?? '').trim();
  return s === '' || s === '…' || s.startsWith('⚠️') || s.startsWith('⏹');
}

/** 稳定消息 id：优先 crypto.randomUUID（安全上下文），退化为时间戳+随机串 */
function makeId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    /* 非安全上下文等：走下面的兜底 */
  }
  return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

interface ChatProps {
  dreamlandSessionId?: string;
  openDreamlandSession?: (id: string) => void;
}

export default function Chat(props: ChatProps): JSX.Element {
  const routed = useInRouterContext();
  return routed && !props.dreamlandSessionId ? <RoutedChat {...props} /> : <ChatConversation {...props} />;
}

function RoutedChat(props: ChatProps): JSX.Element {
  const [params] = useSearchParams();
  const trials = params.getAll('try_model');
  if (trials.length) {
    const model = trials.length === 1 && trials[0].length <= 256 ? trials[0] : '';
    return <ChatModelTrial key={model} model={model} />;
  }
  return <ChatConversation {...props} />;
}

function ChatConversation({ dreamlandSessionId, openDreamlandSession }: ChatProps): JSX.Element {
  const conversationMounted = useRef(false);
  useEffect(() => {
    conversationMounted.current = true;
    return () => { conversationMounted.current = false; };
  }, []);
  const { t } = useTranslation();
  const addToast = useToast();
  /**
   * toast 的稳定引用。
   *
   * `useToast()` 返回的回调**在实现上是稳定的**（ToastProvider 的 useCallback），
   * 但把它写进 useCallback 的依赖会形成一条「回调 → 依赖 → 回调」的链：
   * 一旦外层重新提供新的函数实例（测试替身、Provider 重挂载），`refreshModels`
   * 就会每次渲染都换引用，挂在它上面的 `useEffect` 随之每帧重跑 →
   * `setModelsLoading(true)` → 再渲染 → 无限循环（实测把页面卡死）。
   * 这里走 ref，把「发提示」从依赖图里摘出去。
   */
  const toastRef = useRef(addToast);
  toastRef.current = addToast;
  const admin = isAdmin();
  const accountToken = getToken();
  const [modelAccount, setModelAccount] = useState<{ token: string; id: string }>();
  useEffect(() => {
    if (!accountToken || dreamlandSessionId) return;
    let active = true;
    void Promise.resolve().then(() => api.getMe()).then(({ data, success }) => {
      if (active && getToken() === accountToken && success === true && data?.id != null && String(data.id).trim()) {
        setModelAccount({ token: accountToken, id: String(data.id) });
      }
    }).catch(() => { /* Account-local conveniences must not block the picker. */ });
    return () => { active = false; };
  }, [accountToken, dreamlandSessionId]);


  /* ── 会话 ── */
  const [sessions, setSessions] = useState<PlaygroundSession[]>([]);
  const [activeId, setActiveId] = useState('');
  const [messages, setMessages] = useState<DebugMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [historyBusy, setHistoryBusy] = useState(false);
  const sessionsRef = useRef<PlaygroundSession[]>([]);
  const activeRef = useRef('');
  const messagesRef = useRef<DebugMessage[]>([]);
  // Exact immutable snapshot from a successful read, creation, or isolated save.
  // Viewing a server-owned history must not send it back as a whole-list write.
  const loadedMessagesRef = useRef<DebugMessage[] | null>(null);
  const historySaveRef = useRef<Promise<boolean> | null>(null);
  const acceptLoadedMessages = useCallback((snapshot: DebugMessage[]) => {
    loadedMessagesRef.current = snapshot;
    messagesRef.current = snapshot;
    setMessages(snapshot);
  }, []);
  const loadedRef = useRef(false);
  // An optimistic turn is not part of saved conversation history before the input policy decision.
  const pendingAdmissionRef = useRef(false);
  const requestBodyLimitRef = useRef<number | null>(null);
  const [sessionCast, setSessionCast] = useState<ActiveCast | null>(null);
  const modelMemoryOwner = !dreamlandSessionId && !(sessionCast?.sessionId === activeId && sessionCast.required)
    && modelAccount?.token === accountToken ? modelAccount?.id : undefined;
  const canRememberModels = useCallback(() => accountToken !== null && getToken() === accountToken, [accountToken]);
  const castRef = useRef<ActiveCast | null>(null);
  const acceptCast = useCallback((cast: ActiveCast): void => {
    castRef.current = cast;
    setSessionCast(cast);
  }, []);
  const [ordinarySessionId, setOrdinarySessionId] = useState('');
  const ordinarySessionRef = useRef('');
  const dreamlandCastMissing = Boolean(
    activeId && sessionCast?.sessionId === activeId && sessionCast.required &&
    !sessionCast.binding && !sessionCast.cards.length && ordinarySessionId !== activeId,
  );
  const [requestFailure, setRequestFailure] = useState<{
    sessionId: string;
    requestId: string | null;
    status: number | null;
    retained: boolean;
    localLimit?: boolean;
  } | null>(null);
  const [blockedSessionId, setBlockedSessionId] = useState<string | null>(null);
  /** 会话详情读取失败（P0-1）：{ id }。非空时 `loadedRef` 保持 false，
   *  debounce / saveActiveNow 全部跳过（**不得**把空消息表写回服务端），
   *  消息列渲染错误态 + 重试。 */
  const [loadError, setLoadError] = useState<{ id: string } | null>(null);
  /** 打开会话的请求代次（P2-25）：慢网络下连续切换会话，只认最后一次的响应。 */
  const openSeqRef = useRef(0);
  const creatingSessionRef = useRef(false);
  const switchRef = useRef<{ id: string; controller: AbortController } | null>(null);
  const [switchingSessionId, setSwitchingSessionId] = useState('');
  const switchingSaveRef = useRef<{ id: string; token: string | null; snapshot: DebugMessage[]; promise: Promise<boolean> } | null>(null);
  const cancelSessionSwitch = useCallback(() => {
    const pending = switchRef.current;
    if (!pending) return;
    switchRef.current = null;
    pending.controller.abort();
    openSeqRef.current += 1;
    setSwitchingSessionId('');
  }, []);
  useEffect(() => () => {
    switchRef.current?.controller.abort();
    switchRef.current = null;
    openSeqRef.current += 1;
  }, []);
  useEffect(() => { cancelSessionSwitch(); }, [accountToken, dreamlandSessionId, cancelSessionSwitch]);
  const saveTimer = useRef<number | null>(null);
  const titledRef = useRef<Set<string>>(new Set(loadTitledIds()));
  const titleTurnRef = useRef<{ sessionId: string; assistantId: string } | null>(null);

  /* ── 对话 ── */
  const [config, setConfig] = useState<AssistantConfig>(readConfig);
  const configRef = useRef<AssistantConfig>(config);
  configRef.current = config;
  /** 服务端配置是否已同步过一次：同步前不把本机默认值推上去（否则会用本机
   *  默认覆盖用户在另一端选好的模型）。同步完成（成功或端点不可用）后置 true。 */
  const configSyncedRef = useRef(false);
  /** 服务端助手配置读取是否已落定（成功或失败均置 true）。未落定前不拉模型列表，
   *  对齐 A2A v3.7.5 `useAssistantConfig().loaded` + `waitingForKey` 门控思想。 */
  const [configLoaded, setConfigLoaded] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [modelsFailed, setModelsFailed] = useState(false);
  const [hasTriedModels, setHasTriedModels] = useState(false);
  const refreshingModels = useRef(false);
  const [draft, setDraft] = useState('');
  const composerRevision = useRef(0);
  const [images, setImages] = useState<string[]>([]);
  const [videos, setVideos] = useState<string[]>([]);
  const [files, setFiles] = useState<AsstTextFile[]>([]);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [streamPhase, setStreamPhase] = useState<'thinking' | 'generating'>('thinking');
  const [lastEventAt, setLastEventAt] = useState(0);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  /** 正在编辑重发的消息下标（P1-2）。null=不在编辑态。
   *  编辑态只回填草稿，**不**截断 messages；真正重发时才按此下标截断，
   *  避免「点编辑即清空整轮 + debounce 把空表落库」。 */
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  /** R4：每条助手消息的思考用时（ms），按稳定 id 记录，避免多消息串味。
   *  startRef 记录首个 reasoning 帧时刻，msRef 记录首帧→末帧时长。 */
  const reasoningStartRef = useRef<Map<string, number>>(new Map());
  const reasoningMsRef = useRef<Map<string, number>>(new Map());
  const controllerRef = useRef<AbortController | null>(null);
  /** 滚动跟随（40px 阈值 + 上滚取消 + 回底按钮），替换旧的 200px 贴底 effect */
  const { scrollRef, contentRef, atBottom, scrollToBottom } = useScrollFollow();
  /** 输入框 ref：`/` 快捷键聚焦用（同时交给 AsstComposer 合并自增高 ref） */
  const composerRef = useRef<HTMLTextAreaElement | null>(null);

  /* ── 界面 ── */
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [historyCollapsed, setHistoryCollapsed] = useState(() => {
    try {
      return localStorage.getItem(HISTORY_COLLAPSED_KEY) === '1';
    } catch {
      return false;
    }
  });
  const toggleHistoryCollapsed = useCallback(() => {
    setHistoryCollapsed((collapsed) => {
      const next = !collapsed;
      try {
        localStorage.setItem(HISTORY_COLLAPSED_KEY, next ? '1' : '0');
      } catch {
        /* 隐私模式：内存内生效即可 */
      }
      return next;
    });
  }, []);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [debugOpen, setDebugOpen] = useState(false);
  const [chatSettingsOpen, setChatSettingsOpen] = useState(false);
  /** 当前会话绑定的角色名册（心动梦境/群聊；只读展示，切会话随 binding 换） */
  const [roster, setRoster] = useState<Array<{ id: string; name: string; avatar: string }>>([]);
  /** 删除消息的确认弹窗（A2A 删除要二次确认，且提示工具结果一并删除） */
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  /**
   * 助手工具回路（对齐 A2A assistant-chat-loop）：后端 `/api/assistant/tools`
   * 的目录与开关。关闭时不注入 tools、不弹确认卡，行为与改造前一致（纯聊天）。
   */
  const [assistantTools, setAssistantTools] = useState<Array<{ name: string; label: string; description?: string; schema?: Record<string, unknown>; risk?: string }>>([]);
  const [assistantToolsEnabled, setAssistantToolsEnabled] = useState(false);
  /** 待确认的工具调用（挂在那条带 tool_calls 的助手消息上；null = 无） */
  const [pendingToolConfirm, setPendingToolConfirm] = useState<{ assistantId: string } | null>(null);
  /** 本轮会话的工具续跑轮次（对齐 A2A MAX_ROUNDS=12；发新用户消息时清零） */
  const toolRoundsRef = useRef(0);
  const [legacyMigrationAvailable, setLegacyMigrationAvailable] = useState(false);
  /** 反推角色卡（批 6）：busy 标记 + 结果预览（card=null 时展示原始输出） */
  const [reverseBusy, setReverseBusy] = useState(false);
  const [reversePreview, setReversePreview] = useState<{
    card: DreamCharacter | null;
    raw: string;
    ownerToken: string;
  } | null>(null);

  const persistConfig = useCallback((next: AssistantConfig, note?: string) => {
    setConfig(next);
    configRef.current = next;
    try {
      localStorage.setItem(CFG_KEY, JSON.stringify(next));
    } catch {
      /* 隐私模式：内存内生效即可 */
    }
    // 服务端为权威副本（跨端同步）；同步过一次之后再推，避免首帧默认值覆盖远端。
    if (configSyncedRef.current) {
      void pushAssistantConfigToServer(next);
    }
    if (note) toastRef.current(note);
  }, []);

  /* ── 首启：从服务端对齐助手配置（端点未就绪则纯本机）──
   * 库里那份是权威：有就覆盖本机缓存；库里为空（首次落库）就把本机那份上行一次，
   * 老用户无感迁移。端点不存在/请求失败时保持本机配置不动（与改造前一致）。 */
  useEffect(() => {
    let cancelled = false;
    void loadAssistantConfigFromServer().then(({ available, config: wire }) => {
      if (cancelled) return;
      if (available && wire) {
        const next = assistantConfigFromWire(wire, configRef.current);
        setConfig(next);
        configRef.current = next;
        try {
          localStorage.setItem(CFG_KEY, JSON.stringify(next));
        } catch {
          /* 写不进缓存也仍按服务端那份渲染 */
        }
      } else if (available) {
        // 端点可用但库里没存过：本机这份上行迁移
        void pushAssistantConfigToServer(configRef.current);
      }
      configSyncedRef.current = true;
      setConfigLoaded(true);
    }).catch(() => {
      // 读取失败同样放行模型列表（与 A2A `loadingFailed` 后不再 waiting 同口径）。
      if (cancelled) return;
      configSyncedRef.current = true;
      setConfigLoaded(true);
    });
    return () => { cancelled = true; };
  }, []);

  const persistSessions = useCallback((next: PlaygroundSession[]) => {
    sessionsRef.current = next;
    setSessions(next);
  }, []);

  /* ── 模型清单（A2A 走 /api/assistant/models；AIGX 走网关模型列表）── */
  /** 逐模型能力位（`/api/models/available` 的 `capabilities`）：判断读图支持用 */
  const [modelCaps, setModelCaps] = useState<Record<string, string[]>>({});
  /** 逐模型声明：只读取当前账户可见的模型列表，不请求管理员元信息。 */
  const [declaredLevels, setDeclaredLevels] = useState<ReadonlyMap<string, string[]>>(() => new Map());
  const refreshModels = useCallback(async () => {
    if (!configLoaded || refreshingModels.current) return;
    refreshingModels.current = true;
    setModelsLoading(true);
    try {
      const res = await api.listModels();
      const raw = Array.isArray(res) ? res : res?.data;
      const rows = Array.isArray(raw) ? (raw as Array<string | { id?: string; capabilities?: unknown; reasoning_levels?: unknown }>) : [];
      const list = rows
        .map((item) => (typeof item === 'string' ? item : item?.id))
        .filter((name): name is string => Boolean(name));
      const caps: Record<string, string[]> = Object.create(null);
      const levelsByModel = new Map<string, string[]>();
      for (const item of rows) {
        if (!item || typeof item === 'string') continue;
        const kinds = Array.isArray(item.capabilities) ? item.capabilities.filter((k): k is string => typeof k === 'string') : [];
        if (item.id) {
          if (kinds.length) caps[item.id] = kinds;
          levelsByModel.set(item.id, chatReasoningLevels(item.id, item.reasoning_levels));
        }
      }
      setModels(list);
      setModelCaps(caps);
      setDeclaredLevels(levelsByModel);
      setModelsFailed(false);
      if (list.length && !configRef.current.model) {
        persistConfig({ ...configRef.current, model: list[0] });
      }
    } catch {
      // Keep the selected model, but do not keep advertising stale effort capabilities.
      setDeclaredLevels(new Map());
      setModelsFailed(true);
    } finally {
      refreshingModels.current = false;
      setHasTriedModels(true);
      setModelsLoading(false);
    }
  }, [configLoaded, persistConfig]);

  // 对齐 A2A v3.7.5：等待 `configLoaded` 后再发起首次模型拉取（`configLoaded` 翻转时
  // `refreshModels` 引用更新一次，本 effect 随之触发；配置落定期间保持 modelsLoading=true）。
  useEffect(() => {
    if (!configLoaded) {
      setModelsLoading(true);
      return;
    }
    void refreshModels();
  }, [configLoaded, refreshModels]);

  /* ── 助手工具回路目录（对齐 A2A /api/assistant/tools）──
   * 开关关闭 / 端点不可用时保持空清单：不注入 tools、不弹确认卡，
   * 聊天页退化为纯聊天（与改造前一致）。 */
  useEffect(() => {
    let cancelled = false;
    // 兼容测试替身未注入该方法（与 loadAssistantConfigFromServer 同策略）：
    // 方法缺失时按「工具开关关闭」处理，不抛错影响既有聊天。
    const fn = (api as { getAssistantTools?: () => Promise<{ data?: { tools?: Array<{ name: string; label: string; description?: string; schema?: Record<string, unknown>; risk?: string }>; toolsEnabled?: boolean } }> }).getAssistantTools;
    if (typeof fn !== 'function') return undefined;
    void fn().then((res) => {
      if (cancelled) return;
      const list = res.data?.tools;
      setAssistantTools(Array.isArray(list) ? list : []);
      setAssistantToolsEnabled(res.data?.toolsEnabled === true);
    }).catch(() => {
      if (!cancelled) {
        setAssistantTools([]);
        setAssistantToolsEnabled(false);
      }
    });
    return () => { cancelled = true; };
  }, []);

  /** 勾选的工具 → OpenAI function-calling schema（顺序 = 后端目录顺序）。 */
  const enabledToolsPayload = useMemo(() => {
    if (!assistantToolsEnabled) return [];
    return assistantTools
      .filter((tool) => config.tools?.[tool.name] === true)
      .map((tool) => ({
        type: 'function' as const,
        function: {
          name: tool.name,
          description: tool.description ?? tool.label,
          parameters: tool.schema ?? { type: 'object', properties: {} },
        },
      }));
  }, [assistantTools, assistantToolsEnabled, config]);

  /* ── 滚动跟随 ──
   * 贴底/取消跟随由 `use-scroll-follow` 的 ResizeObserver + scroll 监听负责
   * （40px 阈值，替换旧的 200px 一次性贴底）。这里只处理「切会话」这一动作：
   * 新会话进来时强制回到跟随态并立即贴底（对齐 demo §5.3 的「切会话重置 follow」）。
   * 依赖 messages 引用会在流式时每帧触发，故用 activeId 作切换信号。 */
  useEffect(() => {
    if (loading) return;
    scrollToBottom();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在切会话/首次加载完成时贴底
  }, [activeId, loading]);

  const saveActiveNow = useCallback((): Promise<boolean> => {
    const id = activeRef.current;
    const snapshot = messagesRef.current;
    const token = getToken();
    if (pendingAdmissionRef.current) return Promise.resolve(false);
    const stillCurrent = () => token === getToken() && activeRef.current === id
      && messagesRef.current === snapshot;
    const run = async (): Promise<boolean> => {
      if (!stillCurrent() || pendingAdmissionRef.current) return false;
      if (!id || !loadedRef.current || snapshot === loadedMessagesRef.current) return true;
      // Serialize whole-history writes; an older response must never win a race.
      loadedMessagesRef.current = null;
      try {
        const response = await api.replaceChatMessages(id, snapshot.map(toPersistedMessage));
        if (response.success !== true || response.data?.count !== snapshot.length
          || !stillCurrent() || !loadedRef.current) return false;
        loadedMessagesRef.current = snapshot;
        return true;
      } catch {
        return false;
      }
    };
    // Start immediately if idle (including the unmount flush). Only overlapping
    // writes need to wait; deferring idle writes can cross account/page boundaries.
    const save = historySaveRef.current ? historySaveRef.current.then(run) : run();
    historySaveRef.current = save;
    void save.then(() => {
      if (historySaveRef.current === save) historySaveRef.current = null;
    });
    return save;
  }, []);

  /* debounce 持久化（活动会话整表替换到后端） */
  useEffect(() => {
    messagesRef.current = messages;
    if (saveTimer.current !== null) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (!loadedRef.current || messages === loadedMessagesRef.current) return;
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = null;
      void saveActiveNow();
    }, 500);
  }, [messages, saveActiveNow]);

  useEffect(() => () => {
    if (saveTimer.current !== null) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
      void saveActiveNow();
    }
  }, [saveActiveNow]);

  /* ── 首启：拉会话列表（空则迁移旧 localStorage），定位活动会话 ── */
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      requestBodyLimitRef.current = null;
      let list: PlaygroundSession[] = [];
      let active = dreamlandSessionId ?? '';
      if (!dreamlandSessionId) {
        try {
          const res = await api.listChatSessions();
          const limit = res.max_request_body_bytes;
          if (!cancelled && typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0) {
            requestBodyLimitRef.current = limit;
          }
          list = (res.data ?? []).map(toSessionItem);
          if (!cancelled) setLegacyMigrationAvailable(res.success === true && res.legacy_import_supported === true && Array.isArray(res.data)
            && readLegacySessions().length > 0);
        } catch {
          list = [];
        }
        try { active = localStorage.getItem(ACTIVE_SESSION_KEY) ?? ''; } catch { /* noop */ }
        if (!list.some((item) => item.id === active)) active = list[0]?.id ?? '';
      }
      if (cancelled) return;
      sessionsRef.current = list;
      if (!active) {
        let freshId = uid();
        try {
          const created = await api.createChatSession({ model: configRef.current.model ?? '' });
          freshId = created.data?.id ?? freshId;
        } catch {
          /* 后端不可用时退化为本地临时会话（不持久化） */
        }
        if (cancelled) return;
        const fresh: PlaygroundSession = { id: freshId, title: '', model: configRef.current.model ?? '', updated_at: Math.floor(Date.now() / 1000) };
        persistSessions([fresh]);
        activeRef.current = freshId;
        setActiveId(freshId);
        setPendingToolConfirm(null);
        acceptLoadedMessages([]);
        // S-01：首启建会话也落活动指针（与 newChat/openSession 同口径）
        try { localStorage.setItem(ACTIVE_SESSION_KEY, freshId); } catch { /* noop */ }
        loadedRef.current = true;
        setLoading(false);
        return;
      }
      const detail = await fetchSessionDetail(active, Boolean(dreamlandSessionId));
      if (cancelled) return;
      activeRef.current = active;
      if (dreamlandSessionId && detail.ok) {
        list = [{
          id: active,
          title: detail.title,
          model: detail.model,
          updated_at: 0,
        }];
      }
      persistSessions(list);
      setActiveId(active);
      if (!detail.ok) {
        // P0-1：读取失败**不进入持久化路径**。保持 loadedRef=false（debounce /
        // saveActiveNow 均跳过），消息列显示错误态 + 重试；绝不 set 空表落库。
        messagesRef.current = [];
        setMessages([]);
        setLoadError({ id: active });
        loadedRef.current = false;
        setLoading(false);
        return;
      }
      setLoadError(null);
      acceptLoadedMessages(detail.msgs);
      if (detail.model && !configRef.current.model) persistConfig({ ...configRef.current, model: detail.model });
      const cast = detail.cast;
      setRoster(cast.binding?.characters ?? []);
      acceptCast(cast);
      loadedRef.current = true;
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [acceptCast, acceptLoadedMessages, dreamlandSessionId, persistConfig, persistSessions]);

  /* ── 标题总结（AIGX 独有：A2A 由后端 title 字段负责）── */
  const summarizeTitle = useCallback(async (id: string): Promise<void> => {
    if (id !== activeRef.current) return;
    const msgs = messagesRef.current;
    const excerpts = msgs
      .filter((m) => m.role === 'user' ? Boolean(m.content.trim()) :
        m.role === 'assistant' && m.toolState !== 'error' &&
        m.toolState !== 'interrupted' && !isTransient(m.content))
      .slice(0, 4)
      .map((m) => ({ role: m.role, text: m.content.slice(0, 2000) }));
    if (!excerpts.some((e) => e.role === 'assistant')) return;
    const cfg = configRef.current;
    try {
      const res = await api.testChannelChat({
        channel_id: '',
        protocol: 'openai',
        ...(cfg.titleModel ? { model: cfg.titleModel } : {}),
        system_prompt: cfg.titlePrompt?.trim() || DEFAULT_TITLE_PROMPT,
        message: JSON.stringify(excerpts),
        max_tokens: 120,
        stream: false,
      });
      const raw = res?.data?.content ?? (res?.stream ?? []).map((c) => c.content ?? '').join('');
      const title = cleanTitle(raw);
      if (!title) return;
      // S-03：带上 source='auto'，后端落库即 title_source=auto（刷新后徽标仍正确，
      // 不再被 rename 端点默认错标成「手工 user」）。
      await api.renameChatSession(id, title, 'auto');
      persistSessions(sessionsRef.current.map((item) => (item.id === id ? { ...item, title, title_source: 'auto' } : item)));
    } catch {
      /* 静默：总结失败保持原标题 */
    }
  }, [persistSessions]);

  const markTitled = useCallback((id: string): void => {
    titledRef.current.add(id);
    saveTitledIds([...titledRef.current]);
  }, []);

  /* ── 从对话反推角色卡（批 6，AIGX 独有；抄 summarizeTitle 的非流式形态）── */
  const reverseEngineerCard = useCallback(async (): Promise<void> => {
    const ownerToken = getToken();
    const sourceToken = castRef.current?.ownerToken;
    if (reverseBusy || !ownerToken || (sourceToken !== undefined && sourceToken !== ownerToken)) return;
    const excerpts = messagesRef.current
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim())
      .slice(0, 8)
      .map((m) => ({ role: m.role, text: m.content.slice(0, 1500) }));
    if (excerpts.length < 2) {
      addToast(t('对话内容太少，先聊几轮再反推'), 'warning');
      return;
    }
    setReverseBusy(true);
    const cfg = configRef.current;
    try {
      const res = await api.testChannelChat({
        channel_id: '',
        protocol: 'openai',
        ...(cfg.titleModel ? { model: cfg.titleModel } : {}),
        system_prompt: REVERSE_CARD_PROMPT,
        message: JSON.stringify(excerpts),
        max_tokens: 800,
        stream: false,
      });
      const raw = res?.data?.content ?? (res?.stream ?? []).map((c) => c.content ?? '').join('');
      // 解析失败不猜：card=null 时预览层展示原始输出，让人工判断
      if (getToken() !== ownerToken) return;
      setReversePreview({ card: parseReverseEngineeredCard(raw ?? ''), raw: raw ?? '', ownerToken });
    } catch {
      if (getToken() === ownerToken) addToast(t('反推失败'), 'error');
    } finally {
      setReverseBusy(false);
    }
  }, [reverseBusy, addToast, t]);

  /** 把反推出的卡存进梦境（本机 + 服务端 fire-and-forget；同 id 覆盖）。 */
  const saveReversedCard = useCallback((card: DreamCharacter, token: string): void => {
    if (getToken() !== token) {
      setReversePreview(null);
      addToast(t('暂时无法确认当前账号，未加载角色或人设。'), 'error');
      return;
    }
    void api.getMe().then(async (account) => {
      const ownerId = account.success === true && account.data?.id != null ? String(account.data.id) : '';
      if (getToken() !== token) return;
      if (!ownerId) throw new Error('Owner not verified');
      const result = await api.upsertDreamlandCharacter(card);
      if (getToken() !== token) return;
      if (result.success === false) throw new Error('Card not saved');
      const byId = new Map(loadCharacters(ownerId).map((item) => [item.id, item]));
      byId.set(card.id, card);
      saveCharacters([...byId.values()], ownerId);
      setReversePreview(null);
      addToast(t('已存入梦境'));
    }).catch(() => { if (getToken() === token) addToast(t('保存失败'), 'error'); });
  }, [addToast, t]);

  /* ── 附件收集（判据全在 `asst-attach.ts`：上限、类型、读取中占额度）── */
  /** 已添加张数/个数的 ref 镜像：连续拖两次时 state 还没刷新，闭包里读到的是旧值 */
  const imagesRef = useRef<string[]>([]);
  imagesRef.current = images;
  const videosRef = useRef<string[]>([]);
  videosRef.current = videos;
  const filesRef = useRef<AsstTextFile[]>([]);
  filesRef.current = files;
  /** 读取中的张数（异步读取也要占额度，否则快速连拖能突破上限） */
  const pendingImagesRef = useRef(0);
  const pendingVideosRef = useRef(0);
  const pendingFilesRef = useRef(0);
  const [attachmentsReading, setAttachmentsReading] = useState(false);
  /** 附件代次：发送/切会话清空后，迟到的读取结果不再落回输入区 */
  const attachGenRef = useRef(0);

  /** 清空输入区附件（发送成功 / 切会话 / 新建对话三处同一判据）。
   *  代次 +1 让**迟到的读取结果作废**：用户在图片还在 canvas 降采样时就点了发送，
   *  那次读取落地时不能把图塞回已经清空的输入区。 */
  const resetAttachments = useCallback((): void => {
    attachGenRef.current += 1;
    pendingImagesRef.current = 0;
    pendingVideosRef.current = 0;
    pendingFilesRef.current = 0;
    setAttachmentsReading(false);
    const empty = clearAttachments();
    setImages(empty.images);
    setVideos(empty.videos);
    setFiles(empty.files);
  }, []);

  /* ── 发送 ──
   * `base`（P1-1/P1-2）：本轮对话所基于的消息快照。缺省用 `messagesRef.current`；
   * 「重新生成 / 编辑重发」会传入**已截断**的列表——不读 ref，因为 `setMessages`
   * 尚未 flush 时 ref 仍是旧值，会把刚截掉的消息又算进 history（上游收到重复 user）。 */
  const send = useCallback(async (
    text: string,
    extraImages: string[],
    extraVideos: string[],
    extraFiles: AsstTextFile[],
    base?: DebugMessage[],
    reusePostedContent = false,
  ): Promise<void> => {
    // P0-1 / P2-24：会话未就绪（首启加载中 / 详情读取失败）时禁止发送 ——
    // 失败态下发送会把「新消息 + 空历史」整表 PUT，同样覆盖服务端历史。
    if (switchRef.current) return;
    if (!loadedRef.current) {
      addToast(t('会话尚未加载完成，请稍后重试'), 'error');
      return;
    }
    const ownedCast = castRef.current?.sessionId === activeRef.current ? castRef.current : null;
    if (ownedCast?.ownerToken !== undefined && ownedCast.ownerToken !== getToken()) {
      addToast(t('暂时无法确认当前账号，未加载角色或人设。'), 'error');
      return;
    }
    const isCastConversation = ownedCast?.required || Boolean(dreamlandSessionId);
    const continueOrdinary = ordinarySessionRef.current === activeRef.current;
    if (isCastConversation && !ownedCast?.binding && !ownedCast?.cards.length && !continueOrdinary) {
      addToast(t('角色资料未加载，未发送消息。'), 'error');
      return;
    }
    // 正则预设·send：发送前改写用户输入（真正发出去/落库的内容）。
    const content = reusePostedContent ? text : applyRegexPresets(text.trim(), 'send');
    if ((!content && !extraImages.length && !extraVideos.length && !extraFiles.length) || busyRef.current) return;
    const model = configRef.current.model;
    if (!model) {
      addToast(t('请先选择模型'), 'error');
      return;
    }
    const attachments = [
      ...extraImages.map((url) => ({ kind: 'image' as const, url })),
      ...extraVideos.map((url) => ({ kind: 'video' as const, url })),
    ];
    const originalMessages = messagesRef.current;
    const priorMessages = base ?? originalMessages;
    const submittedRevision = composerRevision.current;
    /** 上游历史：带图/带附件的消息展开成 content blocks，助手消息带 tool_calls
     *  与 tool 结果原样带出（工具回路历史回灌的协议形状，见 wireMessageEntries） */
    const wireHistory: Array<{ role: string; content: unknown; [key: string]: unknown }> = priorMessages
      .filter((m) => !(m.role === 'assistant' && (m.toolState === 'error' || isTransient(m.content))))
      .flatMap(wireMessageEntries);
    const message = attachments.length || extraFiles.length
      ? blocksForAttachments(attachments, content, extraFiles)
      : content;
    wireHistory.push({ role: 'user', content: message });
    // P1-1 加固：去掉 history 尾部与本轮 user 重复的连续条目（历史构建后、发送前）。
    while (wireHistory.length >= 2) {
      const a = wireHistory[wireHistory.length - 1];
      const b = wireHistory[wireHistory.length - 2];
      if (a.role === 'user' && b.role === 'user' && JSON.stringify(a.content) === JSON.stringify(b.content)) {
        wireHistory.pop();
      } else break;
    }

    const body: Record<string, unknown> = {
      channel_id: '',
      protocol: 'openai',
      chat_surface: dreamlandSessionId ? 'dreamland' : 'web_chat',
      model,
      message,
      history: wireHistory.slice(0, -1),
      stream: true,
    };
    const cfg = configRef.current;
    const binding = continueOrdinary ? null : ownedCast?.binding;
    const cards = continueOrdinary ? [] : ownedCast?.cards ?? [];
    const recent = wireHistory
      .slice(-8)
      .map((m) => (typeof m.content === 'string' ? m.content : ''));
    // A3：当前人设 → {{user}} 用其名（无则「你」），四段正文注入【用户人设】段
    const personaOwner = !continueOrdinary && ownedCast?.ownerToken === getToken() ? ownedCast?.ownerId : undefined;
    const activePersona = personaOwner && (binding || cards.length) ? getActivePersona(personaOwner) : null;
    const macros = { user: activePersona?.name || '你', char: cards[0]?.name ?? '', nickname: cards[0]?.nickname };
    const persona = activePersona
      ? {
          name: activePersona.name,
          identity: activePersona.identity,
          personality: activePersona.personality,
          appearance: activePersona.appearance,
          relationship: activePersona.relationship,
        }
      : undefined;
    let history = wireHistory.slice(0, -1);
    let systemPrompt: string;
    if (cards.length) {
      systemPrompt = cards.length > 1
        ? buildGroupRuntimeSystemPrompt(cards, recent, { macros, persona })
        : buildRuntimeSystemPrompt(cards[0], recent, { macros, persona });
      // depth_prompt IN_CHAT 注入：无 depth_prompt 时原样返回（history 逐字节不变）
      history = injectDepthPrompts(history, cards, { macros });
    } else if (isCastConversation || continueOrdinary) {
      systemPrompt = continueOrdinary ? '' : binding?.systemPrompt.trim() ?? '';
    } else {
      // Ordinary chat must never guess a Dreamland owner from an old browser
      // session key. Only a verified cast above may supply a saved binding.
      systemPrompt = cfg.systemPromptEnabled ? cfg.systemPrompt.trim() : '';
    }
    body.history = history;
    if (systemPrompt) body.system_prompt = systemPrompt;
    // 助手工具回路：注入勾选的工具 schema（对齐 A2A `streamChat` 的 body.tools）。
    // 开关关闭或全部未勾选时不注入，纯聊天链路字节不变。
    if (enabledToolsPayload.length) body.tools = enabledToolsPayload;
    toolRoundsRef.current = 0;
    const reasoning = chatReasoningValue(declaredLevels.get(model), cfg.reasoning);
    if (reasoning) body.reasoning_effort = reasoning;

    // Count the actual UTF-8 JSON including previous turns and base64 attachments.
    // Older servers may not advertise a limit; proxy and config changes can still return 413.
    const bodyLimit = dreamlandSessionId ? null : requestBodyLimitRef.current;
    if (bodyLimit !== null && new Blob([JSON.stringify(body)]).size > bodyLimit) {
      setBlockedSessionId(null);
      setRequestFailure({
        sessionId: activeRef.current, requestId: null, status: 413, retained: true, localLimit: true,
      });
      return;
    }

    const assistantId = makeId();
    const sessionId = activeRef.current;
    const userMessage: DebugMessage = {
      role: 'user',
      content,
      ...(attachments.length ? { attachments } : {}),
      // P2-3：文本附件随消息落库/回显（此前 files 字段恒空，用户气泡无文件条）
      ...(extraFiles.length ? { files: extraFiles } : {}),
      // 稳定 key + 真实时间戳（跨线契约：线 A 的 types.ts 字段，线 A 渲染用 id ?? index）
      id: makeId(),
      createdAt: Date.now(),
    };
    pendingAdmissionRef.current = true;
    setBlockedSessionId(null);
    setRequestFailure(null);
    setMessages((prev) => [
      ...(base ?? prev),
      userMessage,
      { role: 'assistant', content: '…', toolState: 'streaming', model, id: assistantId, createdAt: Date.now() },
    ]);
    // Retain the submitted draft until the server has admitted the input. Regeneration
    // and any newer composer edit are independent and never cleared by this request.
    let draftHandedOff = false;
    const completeDraftHandoff = (): void => {
      if (draftHandedOff) return;
      draftHandedOff = true;
      pendingAdmissionRef.current = false;
      if (!reusePostedContent && activeRef.current === sessionId && composerRevision.current === submittedRevision) {
        setDraft('');
        setEditingIndex(null);
        resetAttachments();
      }
    };
    setBusy(true);
    busyRef.current = true;
    setStreamPhase('thinking');
    setLastEventAt(Date.now());

    const controller = new AbortController();
    controllerRef.current = controller;
    let started = false;
    let hasModelOutput = false;
    /** P2-26：本轮是否收到过错误帧。收尾时若为 true，保持 toolState='error'，
     *  不能被「无条件 done」改成完成（否则失败轮次显示绿色完成、重试入口消失）。 */
    let sawError = false;
    const patchLast = (patch: (last: DebugMessage) => DebugMessage): void => {
      setMessages((prev) => {
        const next = prev.slice();
        const last = next[next.length - 1];
        if (!last || last.role !== 'assistant' || last.id !== assistantId) return prev;
        next[next.length - 1] = patch(last);
        return next;
      });
    };

    let pendingContent = '';
    let pendingReasoning = '';
    let flushRaf: number | null = null;
    const flushPendingText = (): void => {
      if (flushRaf !== null) {
        window.cancelAnimationFrame(flushRaf);
        flushRaf = null;
      }
      if (!pendingContent && !pendingReasoning) return;
      const contentChunk = pendingContent;
      const reasoningChunk = pendingReasoning;
      pendingContent = '';
      pendingReasoning = '';
      patchLast((last) => {
        const next: DebugMessage = { ...last };
        if (reasoningChunk) next.reasoning = (last.reasoning ?? '') + reasoningChunk;
        if (contentChunk) {
          const base = last.content === '…' ? '' : last.content;
          next.content = base + contentChunk;
        }
        return next;
      });
    };
    const scheduleFlush = (): void => {
      if (flushRaf !== null) return;
      flushRaf = window.requestAnimationFrame(() => {
        flushRaf = null;
        flushPendingText();
      });
    };

    try {
      await streamChat(
        body,
        (delta: { content: string; isEnd?: boolean; kind?: string; toolCall?: ToolCallDelta; usage?: ChatStreamUsage }) => {
          completeDraftHandoff();
          setLastEventAt(Date.now());
          if (!started) {
            started = true;
            setStreamPhase('generating');
          }
          if (delta.kind === 'error' && delta.isEnd) {
            // Keep diagnostics outside the answer: they are not text to copy, save as
            // model output, or send back to a provider on the next turn.
            flushPendingText();
            sawError = true;
            return;
          }
          if (sawError) return;
          if (delta.kind === 'tool_call' ? Boolean(delta.toolCall) : delta.kind !== 'usage' && Boolean(delta.content?.trim())) {
            hasModelOutput = true;
          }
          if (delta.kind === 'reasoning') {
            // R4：记录首个 reasoning 帧时刻；末帧时刻在收尾处换算成用时。
            if (!reasoningStartRef.current.has(assistantId)) {
              reasoningStartRef.current.set(assistantId, Date.now());
            }
            pendingReasoning += delta.content;
            scheduleFlush();
            return;
          }
          if (delta.kind === 'tool_call' && delta.toolCall) {
            flushPendingText();
            patchLast((last) => ({
              ...last,
              toolCalls: mergeToolCallDelta(last.toolCalls ?? [], delta.toolCall!),
              toolState: 'streaming',
            }));
            return;
          }
          if (delta.kind === 'usage' && delta.usage) {
            flushPendingText();
            patchLast((last) => ({ ...last, usage: delta.usage }));
            return;
          }
          if (delta.isEnd) {
            flushPendingText();
            patchLast((last) => {
              const base = last.content === '…' ? '' : last.content;
              // 正则预设·receive：流式结束时对**完整累积串**跑一次（逐帧改写会破坏
              // 跨帧正则，故只在 isEnd 应用）。
              return { ...last, content: applyRegexPresets(base, 'receive') };
            });
            return;
          }
          pendingContent += delta.content;
          scheduleFlush();
        },
        controller.signal,
      );
      flushPendingText();
      completeDraftHandoff();
      if (!isCastConversation && hasModelOutput && !sawError && !controller.signal.aborted && modelMemoryOwner && canRememberModels()) {
        changeChatModels(modelMemoryOwner, 'recent', model);
      }
      if (!sawError && !controller.signal.aborted) {
        titleTurnRef.current = { sessionId, assistantId };
      }
      patchLast((last) => {
        let done: DebugMessage;
        if (sawError) {
          // P2-26：错误帧优先于一切收尾判定（含带工具调用的轮次）
          done = { ...last, content: last.content === '…' ? '' : last.content, toolState: 'error' };
        } else if (last.toolCalls?.length) done = { ...last, toolState: 'done' };
        else if (!last.reasoning && (last.content === '…' || !last.content.trim())) {
          done = { ...last, content: '', toolState: 'error' };
        } else {
          done = { ...last, toolState: 'done' };
        }
        // R4：首个 reasoning 帧 → 收尾时刻的时长，按 id 记录，供 reasoningMsOf 读取。
        const startedAt = reasoningStartRef.current.get(assistantId);
        if (startedAt !== undefined) {
          reasoningMsRef.current.set(assistantId, Date.now() - startedAt);
          reasoningStartRef.current.delete(assistantId);
        }
        // 群聊自动归属（批 4）：正文以「角色名：」/【角色名】开头才打标，未命中留空不猜
        if (!done.character) {
          const roster = continueOrdinary ? [] : ownedCast?.binding?.characters ?? [];
          const hit = matchSpeakingCharacter(done.content, roster);
          if (hit) done = { ...done, character: hit };
        }
        return done;
      });
    } catch (err) {
      const typed = err instanceof ChatRequestError ? err : null;
      const blocked = err instanceof ContentPolicyBlockedError;
      const aborted = controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError');
      const explicitRejection = !started && (blocked || Boolean(typed && typed.status >= 400 && typed.status < 500));
      if (!aborted && activeRef.current === sessionId) {
        setRequestFailure({ sessionId, requestId: typed?.requestId ?? null, status: typed?.status ?? null, retained: explicitRejection });
      }
      if (explicitRejection) {
        if (activeRef.current === sessionId) {
          // An explicit rejection did not accept this turn. Keep the live draft.
          if (messagesRef.current[messagesRef.current.length - 1]?.id === assistantId) messagesRef.current = originalMessages;
          setMessages((prev) => prev[prev.length - 1]?.id === assistantId ? originalMessages : prev);
          if (blocked) setBlockedSessionId(sessionId);
        }
        return;
      }
      completeDraftHandoff();
      patchLast((last) => ({
        ...last,
        content: last.content === '…' ? '' : last.content,
        toolState: aborted ? 'interrupted' : 'error',
      }));
    } finally {
      pendingAdmissionRef.current = false;
      controllerRef.current = null;
      setBusy(false);
      busyRef.current = false;
      // R4 收尾补丁：abort/停止/异常路径下收尾块未执行，reasoningStartRef 里
      // 该 id 的起始时刻不会被清理（id 唯一不复用，不影响显示但会残留）。
      // 这里统一结算并删除——若能算出用时也一并记录，供「已停止」态展示。
      const pendingStart = reasoningStartRef.current.get(assistantId);
      if (pendingStart !== undefined) {
        reasoningMsRef.current.set(assistantId, Date.now() - pendingStart);
        reasoningStartRef.current.delete(assistantId);
      }
    }
  }, [addToast, canRememberModels, declaredLevels, dreamlandSessionId, enabledToolsPayload, modelMemoryOwner, resetAttachments, t]);

  const stop = useCallback(() => {
    controllerRef.current?.abort();
  }, []);

  /* ── 助手工具回路（对齐 A2A assistant-chat-loop 的前端编排）─────────────
   * 流结束且末条 assistant 带 toolCalls 时进入：confirm 模式挂确认卡等用户点，
   * full 模式直接执行。执行结果写进 `toolResults`（并回显在工具卡 `result`），
   * 再以 `tool_results` 作为末条消息触发下一轮续跑，最多 12 轮。
   * 已经处理过的 assistant 消息记进 `toolHandledRef`，避免重渲染重复触发。 */
  const toolLoopHandledRef = useRef<Set<string>>(new Set());
  const toolExecutingRef = useRef(false);
  const [toolExecuting, setToolExecuting] = useState(false);
  const enabledToolsPayloadRef = useRef(enabledToolsPayload);
  enabledToolsPayloadRef.current = enabledToolsPayload;

  const patchToolMessage = useCallback((assistantId: string, patch: (m: DebugMessage) => DebugMessage): DebugMessage[] => {
    const next = messagesRef.current.map((m) => (m.id === assistantId ? patch(m) : m));
    messagesRef.current = next;
    setMessages(next);
    return next;
  }, []);

  const runToolContinuation = useCallback(async (assistantMsg: DebugMessage): Promise<void> => {
    const model = configRef.current.model;
    if (!model || controllerRef.current) return;
    const list = messagesRef.current;
    const idx = list.findIndex((m) => m.id === assistantMsg.id);
    if (idx < 0) return;
    const wireBase = list.slice(0, idx + 1)
      .filter((m) => !(m.role === 'assistant' && (m.toolState === 'error' || isTransient(m.content))))
      .flatMap(wireMessageEntries);
    const toolResultsWire = (assistantMsg.toolCalls ?? []).map((call, i) => ({
      role: 'tool',
      tool_call_id: call.id ?? '',
      content: assistantMsg.toolResults?.[i] ?? '',
    }));
    const body: Record<string, unknown> = {
      channel_id: '',
      protocol: 'openai',
      chat_surface: 'web_chat',
      model,
      message: '',
      history: wireBase,
      tool_results: toolResultsWire,
      stream: true,
    };
    const cfg = configRef.current;
    if (cfg.systemPromptEnabled && cfg.systemPrompt.trim()) body.system_prompt = cfg.systemPrompt.trim();
    if (enabledToolsPayloadRef.current.length) body.tools = enabledToolsPayloadRef.current;
    const reasoning = chatReasoningValue(declaredLevels.get(model), cfg.reasoning);
    if (reasoning) body.reasoning_effort = reasoning;

    const nextAssistantId = makeId();
    const nextList: DebugMessage[] = [
      ...list,
      { role: 'assistant', content: '…', toolState: 'streaming', model, id: nextAssistantId, createdAt: Date.now() },
    ];
    messagesRef.current = nextList;
    setMessages(nextList);
    setBusy(true);
    busyRef.current = true;
    setStreamPhase('thinking');
    setLastEventAt(Date.now());
    const controller = new AbortController();
    controllerRef.current = controller;
    let sawError = false;
    const patchLast = (patch: (last: DebugMessage) => DebugMessage): void => {
      const prev = messagesRef.current;
      const last = prev[prev.length - 1];
      if (!last || last.role !== 'assistant' || last.id !== nextAssistantId) return;
      const next = prev.slice();
      next[next.length - 1] = patch(last);
      messagesRef.current = next;
      setMessages(next);
    };
    try {
      await streamChat(
        body,
        (delta: { content: string; isEnd?: boolean; kind?: string; toolCall?: ToolCallDelta; usage?: ChatStreamUsage }) => {
          setLastEventAt(Date.now());
          if (delta.kind === 'error' && delta.isEnd) {
            sawError = true;
            return;
          }
          if (sawError) return;
          if (delta.kind === 'reasoning' || delta.kind === 'tool_call' || delta.kind === 'usage' || delta.content) {
            setStreamPhase('generating');
          }
          if (delta.kind === 'tool_call' && delta.toolCall) {
            patchLast((last) => ({ ...last, toolCalls: mergeToolCallDelta(last.toolCalls ?? [], delta.toolCall!), toolState: 'streaming' }));
            return;
          }
          if (delta.kind === 'usage' && delta.usage) {
            patchLast((last) => ({ ...last, usage: delta.usage }));
            return;
          }
          if (delta.isEnd) return;
          patchLast((last) => ({
            ...last,
            content: (last.content === '…' ? '' : last.content) + (delta.kind === 'reasoning' ? '' : delta.content),
            reasoning: delta.kind === 'reasoning' ? (last.reasoning ?? '') + delta.content : last.reasoning,
          }));
        },
        controller.signal,
      );
      patchLast((last) => ({
        ...last,
        content: last.content === '…' ? '' : last.content,
        toolState: sawError ? 'error' : 'done',
      }));
    } catch {
      patchLast((last) => ({
        ...last,
        content: last.content === '…' ? '' : last.content,
        toolState: controller.signal.aborted ? 'interrupted' : 'error',
      }));
    } finally {
      controllerRef.current = null;
      setBusy(false);
      busyRef.current = false;
    }
  }, [declaredLevels]);

  /** 执行一条 assistant 消息上的工具调用并写回结果（返回更新后的消息）。 */
  const executeToolCalls = useCallback(async (assistantId: string): Promise<DebugMessage | null> => {
    const current = messagesRef.current.find((m) => m.id === assistantId);
    if (!current || !current.toolCalls?.length || toolExecutingRef.current) return null;
    toolExecutingRef.current = true;
    setToolExecuting(true);
    const texts: string[] = [];
    try {
      for (const call of current.toolCalls) {
        const name = call.name ?? '';
        try {
          const res = await api.executeAssistantTool(name, call.arguments || '{}');
          texts.push(res.data?.text ?? '');
        } catch (err) {
          texts.push(`工具执行失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const updatedList = patchToolMessage(assistantId, (m) => ({
        ...m,
        toolResults: texts,
        toolCalls: (m.toolCalls ?? []).map((c, i) => ({ ...c, result: texts[i] })),
      }));
      return updatedList.find((m) => m.id === assistantId) ?? null;
    } finally {
      toolExecutingRef.current = false;
      setToolExecuting(false);
    }
  }, [patchToolMessage]);

  /** 用户在确认卡点「确认执行 / 取消」或 full 模式自动执行后的推进。 */
  const resolveToolConfirm = useCallback(async (run: boolean): Promise<void> => {
    const pending = pendingToolConfirm;
    if (!pending || busyRef.current) return;
    setPendingToolConfirm(null);
    const target = messagesRef.current.find((m) => m.id === pending.assistantId);
    if (!target || !target.toolCalls?.length || target.toolResults?.length) return;
    if (!run) {
      patchToolMessage(pending.assistantId, (m) => ({
        ...m,
        toolResults: (m.toolCalls ?? []).map(() => '用户取消了这次操作，没有做任何改动。'),
        toolCalls: (m.toolCalls ?? []).map((c) => ({ ...c, result: '用户取消了这次操作，没有做任何改动。' })),
      }));
      return;
    }
    const updated = await executeToolCalls(pending.assistantId);
    if (!updated) return;
    toolRoundsRef.current += 1;
    if (toolRoundsRef.current >= 12) {
      addToast(t('这一轮来回已达 12 次上限，我先停下等你指示'), 'warning');
      return;
    }
    await runToolContinuation(updated);
  }, [pendingToolConfirm, patchToolMessage, executeToolCalls, runToolContinuation, addToast, t]);

  /** 流结束后的工具回路入口（只判一次/消息，见 toolLoopHandledRef）。 */
  useEffect(() => {
    if (busy || pendingToolConfirm || loading) return;
    if (!assistantToolsEnabled || dreamlandSessionId || sessionCast?.required) return;
    const last = messages[messages.length - 1];
    if (!last || last.role !== 'assistant' || last.toolState !== 'done') return;
    if (!last.toolCalls?.length || last.toolResults?.length || !last.id) return;
    if (toolLoopHandledRef.current.has(last.id)) return;
    toolLoopHandledRef.current.add(last.id);
    if (config.mode === 'full') {
      void (async () => {
        const updated = await executeToolCalls(last.id!);
        if (!updated) return;
        toolRoundsRef.current += 1;
        if (toolRoundsRef.current >= 12) {
          addToast(t('这一轮来回已达 12 次上限，我先停下等你指示'), 'warning');
          return;
        }
        await runToolContinuation(updated);
      })();
      return;
    }
    setPendingToolConfirm({ assistantId: last.id });
  }, [messages, busy, pendingToolConfirm, loading, assistantToolsEnabled, dreamlandSessionId, sessionCast, config.mode, executeToolCalls, runToolContinuation, addToast, t]);

  useEffect(() => dreamlandSessionId ? stop : undefined, [dreamlandSessionId, stop]);

  /* ── 全局快捷键：Esc 停流 / ⌘·Ctrl+Shift+O 新对话 / `/` 聚焦输入 ──
   * newChat 在下方定义，这里用 ref 承接以保持监听只装一次（见 use-chat-hotkeys）。 */
  const newChatRef = useRef<() => void>(() => undefined);
  useChatHotkeys({
    busy,
    onStop: stop,
    onNewChat: () => { if (!dreamlandSessionId) newChatRef.current(); },
    inputRef: composerRef,
  });

  /* 只在当前会话刚完成一轮回复后总结；读取旧会话不应向模型发送历史。 */
  useEffect(() => {
    if (loading || !loadedRef.current || !activeId || busy) return;
    const turn = titleTurnRef.current;
    if (!turn) return;
    titleTurnRef.current = null;
    if (turn.sessionId !== activeId || messages.length < 2) return;
    const answer = messages[messages.length - 1];
    if (answer?.id !== turn.assistantId || answer.role !== 'assistant' ||
      answer.toolState !== 'done' || isTransient(answer.content)) return;
    const current = sessionsRef.current.find((item) => item.id === activeId);
    if (current && current.title && current.title_source === 'user') return;
    if (titledRef.current.has(activeId)) return;
    markTitled(activeId);
    void summarizeTitle(activeId);
  }, [messages, activeId, loading, busy, markTitled, summarizeTitle]);

  /* ── 会话操作 ── */
  const guardBusy = useCallback((): boolean => {
    if (!busyRef.current) return false;
    addToast(t('正在生成回复，请先停止再操作会话'), 'error');
    return true;
  }, [addToast, t]);

  const openSession = useCallback(async (id: string): Promise<void> => {
    setSidebarOpen(false);
    if (guardBusy() || switchRef.current?.id === id) return;
    cancelSessionSwitch();
    if (id === activeRef.current) return;
    if (saveTimer.current !== null) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }

    const intent = { id, controller: new AbortController() };
    const seq = ++openSeqRef.current;
    const token = getToken();
    switchRef.current = intent;
    setSwitchingSessionId(id);
    try {
      // The target is a read of a different session. Start it while saving the
      // previous history, but never adopt the result before that write settles.
      const fromId = activeRef.current;
      const snapshot = messagesRef.current;
      let saving = switchingSaveRef.current;
      if (!saving || saving.id !== fromId || saving.token !== token || saving.snapshot !== snapshot) {
        const key = { id: fromId, token, snapshot, promise: saveActiveNow() };
        switchingSaveRef.current = key;
        void key.promise.then(() => {
          if (switchingSaveRef.current === key) switchingSaveRef.current = null;
        });
        saving = key;
      }
      const [saved, detail] = await Promise.all([saving.promise, fetchSessionDetail(id, false, intent.controller.signal)]);
      if (seq !== openSeqRef.current || token !== getToken() || guardBusy()) return;
      if (!saved) {
        addToast(t('保存失败，草稿已保留'), 'error');
        return;
      }
      activeRef.current = id;
      setActiveId(id);
      setPendingToolConfirm(null);
      if (detail.ok) {
        acceptLoadedMessages(detail.msgs);
      } else {
        messagesRef.current = [];
        setMessages([]);
      }
      // 切会话清附件 + 退出编辑态：上一段对话贴的图/编辑中的截断点不该跟着进新会话
      setDraft('');
      setEditingIndex(null);
      // R4：切会话时清空思考用时 Map（旧 id 不复用；防止长时间使用后累积）
      reasoningStartRef.current.clear();
      reasoningMsRef.current.clear();
      resetAttachments();
      // 名册随会话切换（binding 是会话级）
      setRoster(detail.cast.binding?.characters ?? []);
      acceptCast(detail.cast);
      if (detail.ok) {
        setLoadError(null);
        loadedRef.current = true;
        if (detail.model) persistConfig({ ...configRef.current, model: detail.model, titleModel: configRef.current.titleModel });
      } else {
        // P0-1：读取失败 → 该会话不可持久化（loadedRef=false），显示错误态 + 重试
        setLoadError({ id });
        loadedRef.current = false;
      }
      try { localStorage.setItem(ACTIVE_SESSION_KEY, id); } catch { /* noop */ }
    } finally {
      if (switchRef.current === intent) {
        switchRef.current = null;
        setSwitchingSessionId('');
      }
    }
  }, [acceptCast, acceptLoadedMessages, addToast, cancelSessionSwitch, guardBusy, persistConfig, resetAttachments, saveActiveNow, t]);

  /** 会话读取失败后的「重试」：重新拉取当前活动会话详情（P0-1 错误态入口）。 */
  const retryLoadSession = useCallback(async (): Promise<void> => {
    const id = activeRef.current;
    if (!id || switchRef.current) return;
    setLoading(true);
    const seq = ++openSeqRef.current;
    const detail = await fetchSessionDetail(id, Boolean(dreamlandSessionId));
    if (seq !== openSeqRef.current) return;
    setLoading(false);
    if (!detail.ok) {
      setLoadError({ id });
      return;
    }
    setLoadError(null);
    loadedRef.current = true;
    acceptLoadedMessages(detail.msgs);
    if (dreamlandSessionId) persistSessions([{ id, title: detail.title, model: detail.model, updated_at: 0 }]);
    const cast = detail.cast;
    setRoster(cast.binding?.characters ?? []);
    acceptCast(cast);
    if (detail.model) persistConfig({ ...configRef.current, model: detail.model });
  }, [acceptCast, acceptLoadedMessages, dreamlandSessionId, persistConfig, persistSessions]);

  const newChat = useCallback(async (keepDraft = false): Promise<void> => {
    setSidebarOpen(false);
    // P2-24：首启加载期间不允许新建（否则首启结果返回会整体覆盖用户操作）
    if (loading || creatingSessionRef.current || guardBusy()) return;
    cancelSessionSwitch();
    creatingSessionRef.current = true;
    const seq = ++openSeqRef.current;
    const previousId = activeRef.current;
    const isCurrent = () => seq === openSeqRef.current && previousId === activeRef.current;
    if (saveTimer.current !== null) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    let freshId: string;
    let model: string;
    try {
      const saved = await saveActiveNow();
      if (!isCurrent() || guardBusy()) return;
      if (!saved) {
        addToast(t('保存失败，草稿已保留'), 'error');
        return;
      }
      model = configRef.current.model ?? '';
      const created = await api.createChatSession({ model });
      if (!isCurrent() || guardBusy()) return;
      if (!created.data?.id) throw new Error('Missing chat session id');
      freshId = created.data.id;
    } catch {
      // 不切到无法保存的本地假会话；原会话、草稿和附件都可以原样继续使用。
      if (isCurrent()) addToast(t('创建会话失败'), 'error');
      return;
    } finally {
      creatingSessionRef.current = false;
    }
    const fresh: PlaygroundSession = {
      id: freshId,
      title: '',
      model,
      updated_at: Math.floor(Date.now() / 1000),
    };
    persistSessions([fresh, ...sessionsRef.current]);
    activeRef.current = freshId;
    setActiveId(freshId);
    setPendingToolConfirm(null);
    acceptLoadedMessages([]);
    if (!keepDraft) {
      setDraft('');
      resetAttachments();
    }
    setEditingIndex(null);
    setRoster([]);
    // 新会话已经在服务端创建，不存在「覆盖历史」风险：
    // 清掉读取错误并恢复持久化路径
    setLoadError(null);
    loadedRef.current = true;
    // S-01：把活动会话指针落到新会话（否则刷新后读回旧 key → 落回旧会话，
    // 新对话「看似丢失」）。与 openSession 的同一行对齐，三入口（新建/Ctrl+K/
    // 删空后新建）都走这里。
    try { localStorage.setItem(ACTIVE_SESSION_KEY, freshId); } catch { /* noop */ }
  }, [acceptLoadedMessages, cancelSessionSwitch, guardBusy, loading, persistSessions, saveActiveNow, resetAttachments, addToast, t]);

  /* 把 newChat 暴露给快捷键 hook（hook 用 ref 承接，避免每次渲染重装监听） */
  newChatRef.current = () => { void newChat(); };

  const doRemoveSession = useCallback(async (id: string): Promise<void> => {
    if (guardBusy()) return;
    setHistoryBusy(true);
    try {
      try {
        await api.deleteChatSession(id);
      } catch (err) {
        // FE-18：只把 404（已不存在）当成功；网络/500 必须保留本地会话并提示，
        // 否则本地已删、服务端仍在，刷新后「删掉的会话又回来了」。
        const status = (err as { status?: number }).status;
        if (status !== 404) {
          addToast(t('删除失败'), 'error');
          return;
        }
      }
      // 会话删掉后清掉它的角色绑定，避免 sessionId 复用时读到旧角色（R1）
      const cast = castRef.current;
      if (cast?.sessionId === id && cast.ownerId && cast.ownerToken === getToken()) clearSessionBinding(id, cast.ownerId);
      const rest = sessionsRef.current.filter((item) => item.id !== id);
      persistSessions(rest);
      if (id === activeRef.current) {
        activeRef.current = '';
        messagesRef.current = [];
        setMessages([]);
        if (rest.length) {
          await openSession(rest[0].id);
        } else {
          await newChat();
        }
      }
    } finally {
      setHistoryBusy(false);
    }
  }, [addToast, guardBusy, newChat, openSession, persistSessions, t]);

  /** 删除会话：**必须二次确认**。旧 SessionDrawer 内建这个确认，换成左栏后
   *  不能因为「自己画行」就把这层保护丢掉（裸删是不可恢复操作）。 */
  const removeSession = useCallback((id: string): void => {
    if (guardBusy()) return;
    const title = sessionsRef.current.find((item) => item.id === id)?.title || t('未命名对话');
    setConfirmState({
      title: t('删除会话'),
      message: `${t('删除后不可恢复，确认删除')}「${title}」？`,
      confirmText: t('删除'),
      danger: true,
      onConfirm: () => { void doRemoveSession(id); },
    });
  }, [doRemoveSession, guardBusy, t]);

  const doClearHistory = useCallback(async (): Promise<void> => {
    if (guardBusy()) return;
    setHistoryBusy(true);
    let allCleared = false;
    try {
      const failed: string[] = [];
      for (const item of sessionsRef.current) {
        try {
          await api.deleteChatSession(item.id);
        } catch (err) {
          // FE-18：只忽略 404；网络/500 的会话保留在本地并汇总提示
          const status = (err as { status?: number }).status;
          if (status !== 404) {
            failed.push(item.id);
            continue;
          }
        }
        const cast = castRef.current;
        if (cast?.sessionId === item.id && cast.ownerId && cast.ownerToken === getToken()) clearSessionBinding(item.id, cast.ownerId);
      }
      if (failed.length > 0) {
        addToast(t('{{n}} 个会话删除失败，已保留在本地', { n: failed.length }), 'error');
        persistSessions(sessionsRef.current.filter((item) => failed.includes(item.id)));
      } else {
        persistSessions([]);
        allCleared = true;
      }
    } finally {
      setHistoryBusy(false);
    }
    if (allCleared) await newChat();
  }, [addToast, guardBusy, newChat, persistSessions, t]);

  /** 清空全部：整库删会话，破坏面比删一条大，同样要确认。 */
  const clearHistory = useCallback((): void => {
    if (guardBusy()) return;
    setConfirmState({
      title: t('清空全部会话'),
      message: t('将删除本机保存的全部历史对话，且无法恢复。确认继续？'),
      confirmText: t('清空'),
      danger: true,
      onConfirm: () => { void doClearHistory(); },
    });
  }, [doClearHistory, guardBusy, t]);

  const renameSession = useCallback(async (id: string, title: string): Promise<void> => {
    try {
      await api.renameChatSession(id, title);
      persistSessions(sessionsRef.current.map((item) => (
        item.id === id ? { ...item, title, title_source: 'user' } : item
      )));
    } catch {
      addToast(t('重命名失败'), 'error');
    }
  }, [addToast, persistSessions, t]);

  const forkSession = useCallback(async (id: string): Promise<void> => {
    if (guardBusy()) return;
    try {
      let seq = -1;
      if (id === activeRef.current) {
        seq = messagesRef.current.length - 1;
        if (!await saveActiveNow() || id !== activeRef.current || guardBusy()) throw new Error();
      } else {
        const detail = await api.getChatSession(id);
        seq = (detail.data?.messages?.length ?? 0) - 1;
      }
      if (seq < 0) {
        addToast(t('空会话无可分叉消息'));
        return;
      }
      const res = await api.forkChatSession(id, seq);
      const session = res.data?.session;
      if (!session?.id) throw new Error(t('分叉失败'));
      const copied = res.data?.copied ?? 0;
      const dropped = res.data?.dropped ?? 0;
      persistSessions([toSessionItem(session), ...sessionsRef.current]);
      addToast(dropped > 0
        ? t('已分叉为新会话：复制 {{copied}} 条，超界截断 {{dropped}} 条', { copied, dropped })
        : t('已分叉为新会话：复制 {{copied}} 条', { copied }));
    } catch {
      addToast(t('分叉失败'), 'error');
    }
  }, [addToast, guardBusy, persistSessions, saveActiveNow, t]);

  /* ── 消息级操作 ── */
  const copyMessage = useCallback((index: number): void => {
    const target = messagesRef.current[index];
    if (!target) return;
    // R9：复制=仅答案正文。思考过程默认折叠，用户未展开时不应外泄到剪贴板
    // （产品口径：要含思考请手动展开后选中复制）。
    // 复制失败不能静默：剪贴板权限被拒 / 非安全上下文时给失败 Toast，
    // 否则用户以为已复制、粘贴出来却是旧内容。
    const clip = navigator.clipboard;
    if (!clip?.writeText) {
      toastRef.current(t('复制失败：当前浏览器不支持剪贴板'), 'error');
      return;
    }
    void clip.writeText(target.content).then(
      () => {
        setCopiedIndex(index);
        window.setTimeout(() => setCopiedIndex((current) => (current === index ? null : current)), 1500);
      },
      () => {
        toastRef.current(t('复制失败，请手动选中复制'), 'error');
      },
    );
  }, [t]);

  const beginEdit = useCallback((index: number): void => {
    const target = messagesRef.current[index];
    if (!target || target.role !== 'user') return;
    // P1-2：进入编辑态**只回填草稿/附件，不截断 messages**。截断推迟到真正重发
    // （sendDraft 按 editingIndex 截），否则「点编辑即清空整轮」且 debounce 会把
    // 空表落库。无取消也不会丢这一轮——原对话一直在屏幕上。
    composerRevision.current += 1;
    setDraft(target.content);
    setEditingIndex(index);
    // P2-1：把原消息的图片/视频/文本附件一并回填，避免「编辑带图消息 → 图静默丢失」
    setImages(target.attachments?.filter((a) => a.kind === 'image').map((a) => a.url) ?? []);
    setVideos(target.attachments?.filter((a) => a.kind === 'video').map((a) => a.url) ?? []);
    setFiles(target.files ?? []);
  }, []);

  const deleteMessage = useCallback((index: number): void => {
    const target = messagesRef.current[index];
    if (!target) return;
    // 删除要二次确认，且带工具调用的消息必须写明「关联工具结果一并删除」
    // （A2A `assistant-message-actions.tsx:42-45` 的同一句话）—— 一条纯文本消息
    // 说「工具结果会删」会让人以为删错了东西，所以两种文案分开。
    setConfirmState({
      title: t('删除消息'),
      message: deleteMentionsTools({ hasToolCalls: Boolean(target.toolCalls?.length) })
        ? t('删除这条消息？模型消息关联的工具结果也会一并删除。')
        : t('删除这条消息？'),
      confirmText: t('删除'),
      danger: true,
      onConfirm: () => {
        // 删除会改变下标，编辑态若指向被删消息附近会错位 → 退出编辑态
        setEditingIndex(null);
        setMessages((prev) => prev.filter((_, i) => i !== index));
      },
    });
  }, [t]);

  const regenerate = useCallback((index: number): void => {
    const list = messagesRef.current;
    if (busyRef.current || index !== list.length - 1 || list[index]?.role !== 'assistant') return;
    let prevUserIndex = -1;
    for (let i = index - 1; i >= 0; i -= 1) {
      if (list[i].role === 'user') { prevUserIndex = i; break; }
    }
    if (prevUserIndex < 0) return;
    const previousUser = list[prevUserIndex];
    // P1-1：截断到**该 user 之前**（连同这条 user 与目标 assistant 一起去掉），
    // 由 send 用同一 base 重新追加唯一一条 user + assistant。旧实现 slice(0,index)
    // 保留了 user，send 又 append 一条 → 用户气泡重复、上游 history 出现连续两条
    // 相同 user。
    const base = list.slice(0, prevUserIndex);
    void send(
      previousUser.content,
      previousUser.attachments?.filter((a) => a.kind === 'image').map((a) => a.url) ?? [],
      previousUser.attachments?.filter((a) => a.kind === 'video').map((a) => a.url) ?? [],
      previousUser.files ?? [],
      base,
      true,
    );
  }, [send]);

  /** 按消息下标分叉当前会话（对齐后端 message_seq = 0-based 含该条） */
  const forkAt = useCallback(async (index: number): Promise<void> => {
    if (guardBusy()) return;
    const source = activeRef.current;
    if (!source) return;
    if (index < 0) {
      addToast(t('空会话无可分叉消息'));
      return;
    }
    try {
      // 先把内存里的最新消息落盘，再让后端按 seq 复制（否则后端只看到旧快照）
      if (saveTimer.current !== null) {
        window.clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      if (!await saveActiveNow() || source !== activeRef.current || guardBusy()) throw new Error();
      const res = await api.forkChatSession(source, index);
      const session = res.data?.session;
      if (!session?.id) throw new Error(t('分叉失败'));
      const copied = res.data?.copied ?? 0;
      const dropped = res.data?.dropped ?? 0;
      if (dreamlandSessionId) {
        const binding = castRef.current?.sessionId === source ? castRef.current.binding : null;
        if (binding?.ownerId && session.user_id === binding.ownerId) saveSessionBinding({ ...binding, sessionId: session.id, updatedAt: Date.now() });
        if (conversationMounted.current) openDreamlandSession?.(session.id);
      } else {
        persistSessions([toSessionItem(session), ...sessionsRef.current]);
      }
      addToast(dropped > 0
        ? t('已分叉为新会话：复制 {{copied}} 条，超界截断 {{dropped}} 条', { copied, dropped })
        : t('已分叉为新会话：复制 {{copied}} 条', { copied }));
    } catch {
      addToast(t('分叉失败'), 'error');
    }
  }, [addToast, dreamlandSessionId, guardBusy, openDreamlandSession, persistSessions, saveActiveNow, t]);

  // 稳定包装：AsstMessages 的 MessageRow 是 memo，内联箭头会每帧换引用，
  // 导致流式/输入时所有历史消息跟着重渲染（markdown 重新解析）。
  const forkMessage = useCallback((index: number): void => {
    void forkAt(index);
  }, [forkAt]);

  const syncReading = useCallback((): void => {
    setAttachmentsReading(pendingImagesRef.current > 0 || pendingVideosRef.current > 0 || pendingFilesRef.current > 0);
  }, []);

  const skipText = useCallback((reason: AttachmentSkipReason, name: string): string => {
    switch (reason) {
      case 'image-too-large':
        return `${t('图片过大（上限 10MB）')}：${name}`;
      case 'too-many-images':
        return t('最多 6 张图片');
      case 'video-too-large':
        return `${t('视频过大（上限 4MB）')}：${name}`;
      case 'too-many-videos':
        return t('一次最多 1 个视频');
      case 'file-too-large':
        return `${t('文本附件过大（上限 512KB）')}：${name}`;
      case 'too-many-files':
        return t('一次最多 3 个文本附件');
      default:
        return t('只支持图片、视频和 JSON / .info 文本文件，已跳过：{{name}}', { name });
    }
  }, [t]);

  const addImages = useCallback((picked: FileList | File[]): void => {
    const incoming = Array.from(picked) as unknown as FileLike[];
    const plan = planAttachmentAdd({
      imageCount: imagesRef.current.length,
      fileCount: filesRef.current.length,
      pendingImages: pendingImagesRef.current,
      pendingFiles: pendingFilesRef.current,
      videoCount: videosRef.current.length,
      pendingVideos: pendingVideosRef.current,
    }, incoming);
    for (const skipped of plan.skipped) {
      addToast(skipText(skipped.reason, skipped.name), skipped.reason === 'too-many-images' ? 'warning' : 'error');
    }
    if (!plan.images.length) return;
    composerRevision.current += 1;
    const accepted = new Set<FileLike>(plan.images);
    const generation = attachGenRef.current;
    pendingImagesRef.current += plan.images.length;
    syncReading();
    for (const file of Array.from(picked)) {
      if (!accepted.has(file as unknown as FileLike)) continue;
      void prepareImage(file)
        .then((url) => {
          if (generation !== attachGenRef.current) return;
          if (!url) return;
          setImages((prev) => (prev.length >= MAX_IMAGES ? prev : [...prev, url]));
        })
        .catch(() => {
          addToast(t('读取图片失败'), 'error');
        })
        .finally(() => {
          pendingImagesRef.current = Math.max(0, pendingImagesRef.current - 1);
          syncReading();
        });
    }
  }, [addToast, skipText, syncReading, t]);

  const addVideos = useCallback((picked: FileList | File[]): void => {
    const incoming = Array.from(picked) as unknown as FileLike[];
    const plan = planAttachmentAdd({
      imageCount: imagesRef.current.length,
      fileCount: filesRef.current.length,
      pendingImages: pendingImagesRef.current,
      pendingFiles: pendingFilesRef.current,
      videoCount: videosRef.current.length,
      pendingVideos: pendingVideosRef.current,
    }, incoming);
    for (const skipped of plan.skipped) {
      addToast(skipText(skipped.reason, skipped.name), skipped.reason === 'too-many-videos' ? 'warning' : 'error');
    }
    if (!plan.videos.length) return;
    composerRevision.current += 1;
    const accepted = new Set<FileLike>(plan.videos);
    const generation = attachGenRef.current;
    pendingVideosRef.current += plan.videos.length;
    syncReading();
    for (const file of Array.from(picked)) {
      if (!accepted.has(file as unknown as FileLike)) continue;
      void readAsDataUrl(file)
        .then((url) => {
          if (generation !== attachGenRef.current) return;
          if (!url) return;
          setVideos((prev) => (prev.length >= MAX_VIDEOS ? prev : [...prev, url]));
        })
        .catch(() => {
          addToast(t('读取视频失败'), 'error');
        })
        .finally(() => {
          pendingVideosRef.current = Math.max(0, pendingVideosRef.current - 1);
          syncReading();
        });
    }
  }, [addToast, skipText, syncReading, t]);

  const addFiles = useCallback((picked: FileList | File[]): void => {
    const incoming = Array.from(picked) as unknown as FileLike[];
    const plan = planAttachmentAdd({
      imageCount: imagesRef.current.length,
      fileCount: filesRef.current.length,
      pendingImages: pendingImagesRef.current,
      pendingFiles: pendingFilesRef.current,
      videoCount: videosRef.current.length,
      pendingVideos: pendingVideosRef.current,
    }, incoming);
    // 分流：图片/视频走各自链路（拖进来一张 png 到「文本文件」入口时不该被当 JSON 拒掉）
    const imagePicked = Array.from(picked).filter((file) => file.type.startsWith('image/'));
    if (imagePicked.length) addImages(imagePicked);
    const videoPicked = Array.from(picked).filter((file) => file.type.startsWith('video/'));
    if (videoPicked.length) addVideos(videoPicked);
    for (const skipped of plan.skipped) {
      if (skipped.reason === 'too-many-images' || skipped.reason === 'image-too-large'
        || skipped.reason === 'too-many-videos' || skipped.reason === 'video-too-large') continue;
      addToast(skipText(skipped.reason, skipped.name), 'error');
    }
    if (!plan.textFiles.length) return;
    composerRevision.current += 1;
    const accepted = new Set<FileLike>(plan.textFiles);
    const generation = attachGenRef.current;
    pendingFilesRef.current += plan.textFiles.length;
    syncReading();
    for (const file of Array.from(picked)) {
      if (!accepted.has(file as unknown as FileLike)) continue;
      void file.text()
        .then((raw: string) => {
          if (generation !== attachGenRef.current) return;
          const outcome = textFileOutcome(file.name, file.size, raw);
          if (outcome.kind === 'empty') {
            addToast(t('「{{name}}」是空文件', { name: file.name }), 'error');
            return;
          }
          if (outcome.kind === 'binary') {
            addToast(t('「{{name}}」看起来是二进制文件，只接收文本', { name: file.name }), 'error');
            return;
          }
          setFiles((prev) => (prev.length >= MAX_TEXT_FILES ? prev : [...prev, outcome.file]));
        })
        .catch(() => {
          addToast(t('读取文件失败'), 'error');
        })
        .finally(() => {
          pendingFilesRef.current = Math.max(0, pendingFilesRef.current - 1);
          syncReading();
        });
    }
  }, [addImages, addToast, addVideos, skipText, syncReading, t]);

  /* ── 派生 ── */
  const sessionItems: AsstSessionItem[] = useMemo(
    () => sessions.map((item) => ({
      id: item.id,
      title: item.title,
      updated_at: item.updated_at,
      model: item.model,
      parent_session_id: item.parent_session_id,
      title_source: item.title_source,
    })),
    [sessions],
  );

  const currentTitle = useMemo(() => {
    const current = sessions.find((item) => item.id === activeId);
    if (current?.title) return current.title;
    const firstUser = messages.find((m) => m.role === 'user' && m.content.trim());
    const text = (firstUser?.content ?? '').trim().replace(/\s+/g, ' ');
    return text ? (text.length > 40 ? `${text.slice(0, 40)}…` : text) : t('新对话');
  }, [activeId, messages, sessions, t]);

  /** 导出会话为 Markdown（批 4）：角色名随 extra.character 保留在导出里。 */
  const exportMarkdown = useCallback((): void => {
    try {
      const title = currentTitle.trim() || t('会话');
      const md = sessionToMarkdown({
        title,
        model: configRef.current.model ?? '',
        messages: messagesRef.current,
      });
      downloadMarkdown(title, md);
      addToast(t('已导出会话 Markdown'));
    } catch {
      addToast(t('导出失败'), 'error');
    }
  }, [addToast, t, currentTitle]);

  const suggestions = useMemo(() => {
    const custom = loadSuggestionPrompts();
    if (custom.length) return custom;
    // P2-38：建议卡文案走 i18n（英文界面不得整屏中文，点击后也不该把中文原样发出）
    return DEFAULT_SUGGESTS.map((item, index) => ({
      title: t(item.title),
      content: t(item.content),
      icon: index,
    }));
  }, [t]);

  const modelIssue = chatModelIssue(modelsLoading && !hasTriedModels, modelsFailed, models.length);

  /* ── 输入区回调（memo 依赖）：稳定引用，流式期间不触发 AsstComposer 重渲染 ── */
  const changeDraft = useCallback((value: string) => {
    composerRevision.current += 1;
    setDraft(value);
  }, []);
  const removeImage = useCallback((index: number) => {
    composerRevision.current += 1;
    setImages((prev) => prev.filter((_, i) => i !== index));
  }, []);
  const removeVideo = useCallback((index: number) => {
    composerRevision.current += 1;
    setVideos((prev) => prev.filter((_, i) => i !== index));
  }, []);
  const removeFile = useCallback((index: number) => {
    composerRevision.current += 1;
    setFiles((prev) => prev.filter((_, i) => i !== index));
  }, []);
  const refreshModelsClick = useCallback(() => { void refreshModels(); }, [refreshModels]);
  const pickModel = useCallback((name: string) => {
    const current = configRef.current;
    persistConfig({ ...current, model: name, reasoning: name === current.model ? current.reasoning : null });
  }, [persistConfig]);
  const pickReasoning = useCallback((level: string | null) => {
    const current = configRef.current;
    persistConfig({ ...current, reasoning: chatReasoningValue(declaredLevels.get(current.model ?? ''), level) });
  }, [declaredLevels, persistConfig]);
  const changeMode = useCallback((mode: 'confirm' | 'full') => {
    persistConfig({ ...configRef.current, mode });
  }, [persistConfig]);
  // P1-2：编辑态下按 editingIndex 截断后再发（真正的截断点），非编辑态走普通发送。
  const sendDraft = useCallback(() => {
    const base = editingIndex !== null ? messagesRef.current.slice(0, editingIndex) : undefined;
    void send(draft, images, videos, files, base);
  }, [send, draft, images, videos, files, editingIndex]);
  const previewSuggestion = useCallback((text: string) => {
    composerRevision.current += 1;
    setDraft((previous) => insertSuggestion(previous, text));
    composerRef.current?.focus();
  }, []);

  /**
   * 正则预设·display：只影响渲染的改写（不改 state / 存储 / 复制内容）。
   *
   * 订阅保存事件：设置页改预设后（含切走再回来）触发重渲染；MessagesRow 是 memo，
   * 只给最后一条追加的 display 副本不改 `message` 引用，历史行命中 memo 不重渲染。
   * 流式中（toolState==='streaming'）跳过，避免逐帧对半截文本跑正则。
   */
  const [regexTick, setRegexTick] = useState(0);
  useEffect(() => {
    const onChanged = (): void => {
      setRegexTick((n) => n + 1);
    };
    const onStorage = (event: StorageEvent): void => {
      // 其他标签页写入无关设置时保留历史消息缓存；clear() 的 key 为 null。
      if (event.key !== null && event.key !== REGEX_PRESETS_KEY) return;
      invalidateRegexPresetsCache();
      onChanged();
    };
    window.addEventListener(REGEX_PRESETS_CHANGED_EVENT, onChanged);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(REGEX_PRESETS_CHANGED_EVENT, onChanged);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  // 流式期间 messages 每帧变化，但历史消息对象引用不变；按对象缓存 display 改写结果，
  // 避免逐字重跑全量正则，也避免新建对象导致历史 MessageRow 的 memo 失效。
  const displayCacheRef = useRef(
    new WeakMap<DebugMessage, { tick: number; content: string; output: DebugMessage }>(),
  );
  const displayMessages = useMemo(() => {
    const hasDisplay = getRegexPresets().some((p) => p.enabled && p.scope === 'display');
    if (!hasDisplay) return messages;
    const cache = displayCacheRef.current;
    return messages.map((m, i) => {
      if (m.role !== 'assistant') return m;
      // 流式中的最后一条跳过：逐帧对半截文本跑正则无意义，收尾后再统一处理。
      if (i === messages.length - 1 && m.toolState === 'streaming') return m;
      const cached = cache.get(m);
      if (cached && cached.tick === regexTick && cached.content === m.content) return cached.output;
      const content = applyRegexPresets(m.content, 'display');
      const output = content === m.content ? m : { ...m, content };
      cache.set(m, { tick: regexTick, content: m.content, output });
      return output;
    });
    // regexTick：预设变更后强制重算 display 改写
  }, [messages, regexTick]);

  /** R4：按稳定 id 取思考用时（ms），稳定引用，供 AsstMessages 透传给 MessageViewer。 */
  const reasoningMsOf = useCallback(
    (message: DebugMessage): number | undefined => (
      message.id ? reasoningMsRef.current.get(message.id) : undefined
    ),
    [],
  );

  /**
   * 模型可用性 / 读图能力 / 思考档位（三处判据都在 `asst-model.ts`）。
   *
   * `modelAvailability` 的「空列表 = 未知」很关键：拉清单失败时 `models` 会是
   * 空数组，若按「不在列表里」判失效，用户会在网络抖一下之后看到「模型不可用」，
   * 而他选的模型其实好好的。
   */
  const availability = useMemo(() => modelAvailability(models, config.model), [models, config.model]);
  // 已有历史的会话也可能遇到模型列表错误。共用空态的恢复入口，不切会话、不碰草稿。
  const modelRecovery = modelIssue ? (
    <div className="asst-start-recovery" role="status">
      <p>{modelIssue === 'failed'
        ? t('模型列表加载失败，重试不会清除你输入的内容。')
        : admin
          ? t('还没有可用模型。请检查供应商连接和模型启用状态。')
          : t('你的账号暂时没有可用模型。价格信息不代表账号已获得使用权限。')}</p>
      <div className="asst-start-recovery-actions">
        <Button variant="outline" size="sm" onClick={refreshModelsClick} disabled={modelsLoading}>
          {t(modelsLoading ? '加载中…' : '重试')}
        </Button>
        {modelIssue === 'empty' && (
          admin ? <Link to="/model-manage">{t('模型管理')}</Link> : <>
            <Link to="/tickets">{t('联系管理员')}</Link>
            {config.model ? <Link to={`/pricing?model=${encodeURIComponent(config.model)}`}>{t('查看当前模型价格')}</Link> : null}
          </>
        )}
      </div>
    </div>
  ) : null;
  const supportsImages = useMemo(
    () => (config.model ? modelSupportsImages({ capabilities: modelCaps[config.model] }) : undefined),
    [config.model, modelCaps],
  );
  const effortLevels = config.model ? declaredLevels.get(config.model) ?? [] : [];
  const currentReasoning = chatReasoningValue(effortLevels, config.reasoning);

  return (
    <div className="asst-layout" data-history-collapsed={historyCollapsed}>
      {!dreamlandSessionId && (
        <AsstSidebar
          sessions={sessionItems}
          activeId={activeId}
          disabled={busy || historyBusy || loading}
          onNew={() => void newChat()}
          onOpen={(id) => void openSession(id)}
          onRemove={removeSession}
          onRename={(id, title) => void renameSession(id, title)}
          onFork={(id) => void forkSession(id)}
          onClear={clearHistory}
          onTitleSettings={() => setSettingsOpen(true)}
          onChatSettings={admin ? () => setChatSettingsOpen(true) : undefined}
        />
      )}

      <div className={`asst-main${sidebarOpen ? ' side-open' : ''}`}>
        <AsstTopbar
          title={currentTitle}
          modelLabel={config.model ?? ''}
          onHistory={dreamlandSessionId ? undefined : () => setSidebarOpen((open) => !open)}
          leading={dreamlandSessionId ? (
            <Link to="/dreamland" className="asst-top-btn asst-dreamland-back">
              {t('返回')} · {t('心动梦境')}
            </Link>
          ) : (
            <button
              type="button"
              className="asst-history-toggle"
              onClick={toggleHistoryCollapsed}
              aria-expanded={!historyCollapsed}
              title={historyCollapsed ? t('展开历史对话') : t('收起历史对话')}
              aria-label={historyCollapsed ? t('展开历史对话') : t('收起历史对话')}
            >
              {historyCollapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
            </button>
          )}
          extraAction={!dreamlandSessionId && (
            <a href="/chat/images" target="_blank" rel="noopener noreferrer" className="asst-top-btn">
              {t('图片生成')}
            </a>
          )}
          onSettings={() => setSettingsOpen(true)}
          onDebugger={admin ? () => setDebugOpen((open) => !open) : undefined}
          debuggerActive={admin && debugOpen}
          onExport={exportMarkdown}
          onReverseCard={reverseBusy ? undefined : reverseEngineerCard}
        />

        {admin && debugOpen ? (
          <div className="asst-debug">
            <div className="asst-debug-note">
              {t('调试视图：SSE 报文、tool_calls、协议与参数都在这里；消息不会写回当前会话。')}
              <button type="button" className="asst-link-btn" onClick={() => setDebugOpen(false)}>
                {t('返回对话')}
              </button>
            </div>
            <div className="asst-debug-body">
              <Suspense fallback={<div className="asst-loading">{t('加载中…')}</div>}>
                <ChatDebugger
                  initialMessages={messages}
                  onBusyChange={(next) => { busyRef.current = next; setBusy(next); }}
                  onForkMessage={forkMessage}
                />
              </Suspense>
            </div>
          </div>
        ) : (
          <>
            {/* 本会话登场角色（心动梦境单角色 / 群聊名册；只读，随 binding 走） */}
            {roster.length > 0 && (
              <div className="asst-roster" aria-label={t('登场角色')}>
                {roster.map((entry) => (
                  <span className="asst-roster-chip" key={`${entry.id}-${entry.name}`}>
                    {entry.avatar.trim() ? (
                      /^(https?:|data:|\/)/.test(entry.avatar.trim()) ? (
                        <img src={entry.avatar.trim()} alt="" />
                      ) : (
                        <em>{entry.avatar.trim()}</em>
                      )
                    ) : null}
                    <b>{entry.name || t('角色')}</b>
                  </span>
                ))}
              </div>
            )}
            {legacyMigrationAvailable && modelAccount && modelAccount.token === accountToken && (
              <Button variant="outline" onClick={() => {
                const { id, token } = modelAccount;
                setConfirmState({
                  title: t('导入本机会话'),
                  message: t('这些旧会话来自当前浏览器，无法识别归属。仅在确认是你自己的会话时，才导入当前账号。'),
                  confirmText: t('导入'),
                  onConfirm: async () => {
                    if (getToken() !== token) return;
                    const added = await importLegacySessions(id, token);
                    if (getToken() !== token) return;
                    const refreshed = await api.listChatSessions();
                    if (getToken() !== token) return;
                    if (refreshed.success === true && Array.isArray(refreshed.data)) {
                      persistSessions(refreshed.data.map(toSessionItem));
                    }
                    const pending = readLegacySessions().length > 0;
                    setLegacyMigrationAvailable(pending);
                    if (added.length > 0) addToast(t('已导入 {{n}} 个会话', { n: added.length }));
                    if (pending) throw new Error(t('部分失败'));
                  },
                });
              }}>{t('导入本机会话')}</Button>
            )}
            <div className="asst-scroll-wrap">
              {switchingSessionId && (
                <div className="asst-history-switch">
                  <span role="status">{t('正在切换会话…')}</span>
                  <button type="button" onClick={cancelSessionSwitch}>{t('取消')}</button>
                </div>
              )}
              <div className="asst-scroll" ref={scrollRef} aria-busy={Boolean(switchingSessionId)}>
                {loading ? (
                  <div className="asst-loading" role="status" aria-busy="true" aria-label={t('加载中…')}>
                    <SkeletonList rows={4} />
                  </div>
                ) : loadError ? (
                  // P0-1：读取失败 → 错误态 + 重试。loadedRef 保持 false，
                  // 不会把空消息表写回服务端。
                  <div className="asst-load-error" role="alert">
                    <p className="asst-load-error-title">{t('会话读取失败，历史未加载')}</p>
                    <p className="asst-load-error-desc">
                      {t('为避免覆盖服务端记录，本次不会自动保存。请检查网络后重试。')}
                    </p>
                    <Button onClick={() => void retryLoadSession()}>{t('重试')}</Button>
                  </div>
                ) : messages.length === 0 ? (
                  <AsstEmpty
                    suggestions={suggestions}
                    onSelectSuggestion={previewSuggestion}
                    warning={modelRecovery ?? undefined}
                  />
                ) : (
                  <div className="asst-flow" ref={contentRef}>
                    <AsstMessages
                      key={activeId}
                      messages={displayMessages}
                      model={config.model ?? ''}
                      busy={busy || toolExecuting}
                      copiedIndex={copiedIndex}
                      onCopy={copyMessage}
                      onBeginEdit={beginEdit}
                      onDelete={deleteMessage}
                      onRegenerate={regenerate}
                      onFork={forkMessage}
                      reasoningMsOf={reasoningMsOf}
                      pendingConfirmId={pendingToolConfirm?.assistantId ?? null}
                      confirmExecuting={toolExecuting}
                      onConfirmTool={resolveToolConfirm}
                    />
                    <StreamPhaseIndicator
                      active={busy}
                      phase={streamPhase}
                      lastEventAt={lastEventAt}
                    />
                  </div>
                )}
              </div>

              {/* 回到底部：用户上翻（不在跟随态）时浮现，点击恢复跟随并贴底 */}
              {messages.length > 0 && !atBottom && (
                <button
                  type="button"
                  className="asst-scroll-bottom"
                  title={t('回到底部')}
                  aria-label={t('回到底部')}
                  onClick={scrollToBottom}
                >
                  <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                    <path fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" d="M6 9l6 6 6-6" />
                  </svg>
                </button>
              )}
            </div>

            {/* P1-1：编辑态必须有可见标识与取消入口 —— 否则「点编辑后改发新消息」
                会按旧截断点静默丢弃其后全部回复。 */}
            {blockedSessionId === activeId && !loadError && (
              <div className="asst-edit-bar" role="alert">
                {t('消息被站点内容规则拦截，未发给模型，也未扣费。如需再次尝试，请编辑后手动发送。')}
              </div>
            )}

            {requestFailure?.sessionId === activeId && !loadError && (requestFailure.requestId || blockedSessionId !== activeId) ? (
              <div className="asst-edit-bar" role="status">
                {blockedSessionId !== activeId ? <span>{requestFailure.status === 413
                  ? t('当前消息和对话历史合计过大。请减少附件，或新开对话。')
                  : requestFailure.status === 429
                  ? t('请求受到限流，请稍后再手动发送。')
                  : requestFailure.retained ? t('请求未被接受，草稿已保留。')
                    : t('未能取得完整回复，请先查看这次请求的状态。')}</span> : null}
                {requestFailure.status === 413 && !dreamlandSessionId ? (
                  <button type="button" className="asst-link-btn" onClick={() => void newChat(true)}>
                    {t('保留草稿并新开对话')}
                  </button>
                ) : null}
                {requestFailure.requestId ? <>
                  <Link to={`/logs?request=${encodeURIComponent(requestFailure.requestId)}`}>{t('查看此请求日志')}</Link>
                  <button type="button" className="asst-link-btn" onClick={() => {
                    const id = requestFailure.requestId;
                    if (id) void copyText(id).then((ok) => toastRef.current(ok ? t('已复制') : t('复制失败'), ok ? 'success' : 'error'));
                  }}>{t('复制请求编号')}</button>
                </> : requestFailure.localLimit ? null : (
                  <span>{t('本次未收到可查询的请求编号。')}</span>
                )}
              </div>
            ) : null}

            {editingIndex !== null && !loadError && (
              <div className="asst-edit-bar" role="status">
                <span>{t('正在编辑消息：发送后将替换该消息及其后的全部回复')}</span>
                <button
                  type="button"
                  className="asst-link-btn"
                  onClick={() => {
                    composerRevision.current += 1;
                    setEditingIndex(null);
                    setDraft('');
                    resetAttachments();
                  }}
                >
                  {t('取消编辑')}
                </button>
              </div>
            )}

            {!loading && !loadError && messages.length > 0 && modelRecovery && (
              <div className="asst-empty-warn asst-history-recovery">{modelRecovery}</div>
            )}

            {dreamlandCastMissing && !loading && !loadError ? (
              <div className="asst-empty-warn asst-history-recovery" role="alert">
                <p>{t('无法确认这个会话的原角色。草稿已保留，不会套用其他角色。')}</p>
                <Button variant="outline" size="sm" onClick={() => void retryLoadSession()}>{t('重新读取角色')}</Button>
                <Button variant="ghost" size="sm" onClick={() => {
                  ordinarySessionRef.current = activeId;
                  setOrdinarySessionId(activeId);
                }}>{t('不带角色继续聊天')}</Button>
              </div>
            ) : null}

            <AsstComposer
              draft={draft}
              onDraftChange={changeDraft}
              onInsertPrompt={previewSuggestion}
              textareaRef={composerRef}
              images={images}
              videos={videos}
              files={files}
              onAddImages={addImages}
              onAddVideos={addVideos}
              onAddFiles={addFiles}
              onRemoveImage={removeImage}
              onRemoveVideo={removeVideo}
              onRemoveFile={removeFile}
              models={models}
              modelMemoryOwner={modelMemoryOwner}
              canRememberModels={canRememberModels}
              model={config.model}
              modelsLoading={modelsLoading}
              onRefreshModels={refreshModelsClick}
              onPickModel={pickModel}
              reasoning={currentReasoning}
              onPickReasoning={pickReasoning}
              mode={config.mode}
              modeDisabled={!assistantToolsEnabled}
              onModeChange={changeMode}
              busy={busy}
              awaiting={false}
              canSend={!switchingSessionId && !dreamlandCastMissing && !busy && !loading && !loadError && !attachmentsReading && Boolean(config.model) && Boolean(draft.trim() || images.length || videos.length || files.length)}
              onSend={sendDraft}
              onStop={stop}
              modelAvailable={availability.available}
              modelSupportsImages={supportsImages}
              effortLevels={effortLevels}
              reading={attachmentsReading}
            />
          </>
        )}
      </div>

      <AsstSettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        config={{ ...config, reasoning: currentReasoning }}
        effortLevels={effortLevels}
        models={models}
        modelsLoading={modelsLoading}
        onRefreshModels={() => void refreshModels()}
        onSave={(next) => persistConfig({
          ...next,
          reasoning: next.model === config.model ? chatReasoningValue(effortLevels, next.reasoning) : null,
        }, t('已保存'))}
        admin={admin}
        onOpenDebugger={admin ? () => { setSettingsOpen(false); setDebugOpen(true); } : undefined}
        titleModel={config.titleModel ?? ''}
        titlePrompt={config.titlePrompt ?? ''}
        onSaveTitleCfg={(next) => {
          persistConfig({ ...configRef.current, titleModel: next.titleModel, titlePrompt: next.titlePrompt });
          try {
            localStorage.setItem(TITLE_CFG_KEY, JSON.stringify({ titleModel: next.titleModel, titlePrompt: next.titlePrompt }));
          } catch { /* 隐私模式 */ }
          addToast(t('标题总结设置已保存'));
        }}
        onSummarizeNow={() => { void summarizeTitle(activeRef.current); addToast(t('已触发标题总结')); }}
      />

      {/* 窄屏左栏：A2A 用 ResponsiveSheet 断点 900，这里沿用 AIGX 的 MobileDrawer */}
      {!dreamlandSessionId && sidebarOpen && (
        <MobileDrawer open={sidebarOpen} onClose={() => setSidebarOpen(false)} width="min(280px, 86vw)" ariaLabel={t('历史对话')}>
          <AsstSidebar
            sessions={sessionItems}
            activeId={activeId}
            disabled={busy || historyBusy || loading}
            onNew={() => void newChat()}
            onOpen={(id) => void openSession(id)}
            onRemove={removeSession}
            onRename={(id, title) => void renameSession(id, title)}
            onFork={(id) => void forkSession(id)}
            onClear={clearHistory}
            onTitleSettings={() => { setSidebarOpen(false); setSettingsOpen(true); }}
            onChatSettings={admin ? () => { setSidebarOpen(false); setChatSettingsOpen(true); } : undefined}
          />
        </MobileDrawer>
      )}

      {/* 删除消息确认（A2A：删除必须二次确认，带工具调用时提示工具结果一并删除） */}
      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />

      {/* 后端「聊天设置」（管理接口，仅管理员）——A2A 没有这一块，属 AIGX 独有 */}
      {admin && chatSettingsOpen && (
        <MobileDrawer
          open={chatSettingsOpen}
          onClose={() => setChatSettingsOpen(false)}
          width="min(92vw, 460px)"
          ariaLabel={t('聊天设置')}
        >
          <div className="asst-drawer-pad">
            <ChatSettingsPanel />
          </div>
        </MobileDrawer>
      )}

      {/* 反推角色卡预览（批 6）：成功→预览+存入梦境；失败→展示原始输出，不造空卡 */}
      {reversePreview && reversePreview.ownerToken === getToken() && (
        <MobileDrawer
          open
          onClose={() => setReversePreview(null)}
          width="min(92vw, 520px)"
          ariaLabel={t('反推角色卡')}
        >
          <div className="asst-reverse-preview">
            {reversePreview.card ? (
              <>
                <h3 className="asst-reverse-preview-title">{reversePreview.card.name}</h3>
                {reversePreview.card.tagline && (
                  <p className="asst-reverse-preview-tagline">{reversePreview.card.tagline}</p>
                )}
                {reversePreview.card.description && (
                  <p className="asst-reverse-preview-desc">{reversePreview.card.description}</p>
                )}
                <p className="asst-reverse-preview-note">
                  {t('解析成功。确认无误后存入「心动梦境」。')}
                </p>
                <div className="asst-reverse-preview-actions">
                  <Button onClick={() => saveReversedCard(reversePreview.card as DreamCharacter, reversePreview.ownerToken)}>
                    {t('存入梦境')}
                  </Button>
                  <Button variant="outline" onClick={() => setReversePreview(null)}>
                    {t('取消')}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <p className="asst-reverse-preview-text">
                  {t('模型输出不是角色卡 JSON（未造空卡），以下是原始输出：')}
                </p>
                <pre className="asst-reverse-preview-raw">
                  {reversePreview.raw}
                </pre>
                <Button variant="outline" onClick={() => setReversePreview(null)}>
                  {t('关闭')}
                </Button>
              </>
            )}
          </div>
        </MobileDrawer>
      )}
    </div>
  );
}
