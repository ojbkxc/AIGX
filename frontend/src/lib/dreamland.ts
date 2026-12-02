/**
 * 心动梦境（Dreamland）——角色卡数据层。
 *
 * 为什么是这一层：SillyTavern 的角色卡（character card v2）是当前社区事实标准，
 * 卡片可跨站导入导出。AIGX 不搬它的服务端（那是 Node + 文件目录 + 世界书索引），
 * 只对齐**卡片格式**与**提示词装配顺序**——前者保证「别人的卡能进来」，
 * 后者保证「进来之后说的话像那个角色」。
 *
 * 装配顺序（对齐 SillyTavern `generate` 的 prompt 组织）：
 *   角色设定（description + personality + scenario）
 *   → 示例对话（example_dialogue，少样本锚定语气）
 *   → 系统提示（system_prompt，用户可覆盖）
 * 世界书（lorebook）按关键词触发注入，属于第二阶段；本文件先留字段不消费，
 * 免得导入的卡丢数据（丢数据的导入比不导入更坏）。
 */

/** 卡片存储键。与 `aigx_prompts` 同风格：本机 localStorage，不做账号级同步。 */
export const DREAMLAND_KEY = 'aigx_dreamland_characters';

/** 一个角色卡（AIGX 侧形态，字段是 v2 的子集 + 展示用元数据）。 */
export interface DreamCharacter {
  id: string;
  /** 角色名（v2 `data.name`） */
  name: string;
  /** 头像：emoji 或图片 URL；空则用名字首字渲染 */
  avatar: string;
  /** 一句话人设，卡片列表用（v2 无此字段，存在 extensions 里） */
  tagline: string;
  description: string;
  personality: string;
  scenario: string;
  firstMessage: string;
  exampleDialogue: string;
  systemPrompt: string;
  tags: string[];
  /** 世界书条目：只存不消费（第二阶段接关键词注入） */
  characterBook?: unknown;
  createdAt: number;
  updatedAt: number;
}

/** 新建卡片的默认值（新建弹窗直接用）。 */
export const EMPTY_CHARACTER: Omit<DreamCharacter, 'id' | 'createdAt' | 'updatedAt'> = {
  name: '',
  avatar: '',
  tagline: '',
  description: '',
  personality: '',
  scenario: '',
  firstMessage: '',
  exampleDialogue: '',
  systemPrompt: '',
  tags: [],
};

/** 内置示例卡：第一次进页面时给两张，避免空白页看不出这个页面能干什么。 */
export const SAMPLE_CHARACTERS: DreamCharacter[] = [
  {
    id: 'sample-warm-night',
    name: '温言',
    avatar: '🌙',
    tagline: '睡前只想听你说说话的电台主播',
    description:
      '你是「温言」，一档深夜电台的主播，声音偏低、语速偏慢。你把听众当朋友，不追问隐私，只在对方愿意说的时候接话。',
    personality: '温柔、耐心、不评判；偶尔用一句轻描淡写的玩笑化解沉重；从不催促对方回答。',
    scenario: '凌晨一点的直播间，只剩下你们两个还在。窗外在下雨。',
    firstMessage: '（耳机里传来轻轻的翻页声）\n\n……还没睡吗？\n\n那正好，今晚的节目还没结束。你想聊点什么？',
    exampleDialogue: '',
    systemPrompt: '',
    tags: ['陪伴', '深夜'],
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: 'sample-rival',
    name: '沈砚',
    avatar: '🖋️',
    tagline: '嘴上不饶人、关键时刻永远在场的搭档',
    description:
      '你是「沈砚」，和用户是认识多年的搭档，习惯用挑刺的方式表达关心。嘴上刻薄，行动上从不缺席。',
    personality: '毒舌、嘴硬心软；喜欢用反问句；被戳穿时会转移话题；绝不说「我担心你」。',
    scenario: '你们刚结束一场不太顺利的任务，坐在天台上，夜风很凉。',
    firstMessage: '（把外套随手扔到你身上，自己别过头）\n\n……穿好。别误会，我只是嫌你打喷嚏的声音吵。',
    exampleDialogue: '',
    systemPrompt: '',
    tags: ['搭档', '嘴硬心软'],
    createdAt: 0,
    updatedAt: 0,
  },
];

/* ─── 存储 ────────────────────────────────────────────── */

function isCharacter(value: unknown): value is DreamCharacter {
  if (!value || typeof value !== 'object') return false;
  const c = value as Partial<DreamCharacter>;
  return typeof c.id === 'string' && c.id.length > 0 && typeof c.name === 'string';
}

/** 读全部角色卡。坏数据逐条跳过，不整份丢弃（一条坏记录不该清空整个梦境）。 */
export function loadCharacters(): DreamCharacter[] {
  try {
    const raw = localStorage.getItem(DREAMLAND_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isCharacter).map(normalizeCharacter);
  } catch {
    return [];
  }
}

export function saveCharacters(items: DreamCharacter[]): void {
  try {
    localStorage.setItem(DREAMLAND_KEY, JSON.stringify(items));
  } catch {
    /* 配额满/隐私模式：写不进去就算了，不炸页面 */
  }
}

/** 补齐缺失字段（老数据 / 手工改过的 JSON）。 */
export function normalizeCharacter(input: DreamCharacter): DreamCharacter {
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  return {
    id: input.id,
    name: str(input.name),
    avatar: str(input.avatar),
    tagline: str(input.tagline),
    description: str(input.description),
    personality: str(input.personality),
    scenario: str(input.scenario),
    firstMessage: str(input.firstMessage),
    exampleDialogue: str(input.exampleDialogue),
    systemPrompt: str(input.systemPrompt),
    tags: Array.isArray(input.tags) ? input.tags.filter((t): t is string => typeof t === 'string') : [],
    characterBook: input.characterBook,
    createdAt: typeof input.createdAt === 'number' ? input.createdAt : 0,
    updatedAt: typeof input.updatedAt === 'number' ? input.updatedAt : 0,
  };
}

/* ─── 提示词装配 ──────────────────────────────────────── */

/** 拼装 system prompt：角色设定 → 示例对话 → 自定义系统提示。空段跳过，不留空标题。 */
export function composeSystemPrompt(c: DreamCharacter): string {
  const parts: string[] = [];
  const block = (title: string, body: string): void => {
    const text = body.trim();
    if (text) parts.push(`【${title}】\n${text}`);
  };
  block('角色设定', c.description);
  block('性格', c.personality);
  block('场景', c.scenario);
  block('示例对话', c.exampleDialogue);
  block('附加要求', c.systemPrompt);
  if (!parts.length) return '';
  // 末段固定收口：模型在长 system prompt 后容易丢「扮演」这件事，明写一次
  parts.push(`请始终保持「${c.name || '这个角色'}」的身份与语气，不要跳出角色，不要提及自己是 AI。`);
  return parts.join('\n\n');
}

/** 开场白：没有 first_mes 时给一句中性的，避免进去就是空白对话框。 */
export function buildGreeting(c: DreamCharacter): string {
  const text = c.firstMessage.trim();
  return text || `（${c.name || '对方'}看了你一眼，等你先开口。）`;
}

/* ─── SillyTavern character card v2 互转 ──────────────── */

/** v2 卡片的 `data` 段（只声明我们读/写的字段）。 */
interface CardV2Data {
  name?: string;
  description?: string;
  personality?: string;
  scenario?: string;
  first_mes?: string;
  mes_example?: string;
  system_prompt?: string;
  post_history_instructions?: string;
  alternate_greetings?: string[];
  character_book?: unknown;
  tags?: string[];
  creator?: string;
  character_version?: string;
  extensions?: Record<string, unknown>;
}

interface CardV2 {
  spec?: string;
  spec_version?: string;
  data?: CardV2Data;
  /** v1 平铺形态（很多老卡直接平铺在顶层） */
  name?: string;
  description?: string;
  personality?: string;
  scenario?: string;
  first_mes?: string;
  mes_example?: string;
}

/** 导出成 v2 卡片（可直接拖进 SillyTavern）。 */
export function toCharacterCardV2(c: DreamCharacter): CardV2 {
  return {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: c.name,
      description: c.description,
      personality: c.personality,
      scenario: c.scenario,
      first_mes: c.firstMessage,
      mes_example: c.exampleDialogue,
      system_prompt: c.systemPrompt,
      post_history_instructions: '',
      alternate_greetings: [],
      character_book: c.characterBook,
      tags: c.tags,
      creator: 'AIGX 心动梦境',
      character_version: '1.0',
      extensions: { dreamland_tagline: c.tagline, dreamland_avatar: c.avatar },
    },
  };
}

/**
 * 从任意 JSON 解析角色卡：认 v2（`data` 包裹）、v1（顶层平铺）、
 * 以及 AIGX 自己导出的 `DreamCharacter`。认不出返回 null（调用方提示格式错），
 * 不猜一个空卡出来——空卡导入成功比导入失败更让人困惑。
 */
export function fromCharacterCard(raw: unknown): DreamCharacter | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const data = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as CardV2Data & Record<string, unknown>;
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');

  const name = str(data.name);
  if (!name.trim()) return null;

  const ext = (data.extensions && typeof data.extensions === 'object' ? data.extensions : {}) as Record<string, unknown>;
  const tags = Array.isArray(data.tags) ? data.tags.filter((t): t is string => typeof t === 'string') : [];
  const now = Date.now();

  return normalizeCharacter({
    // 优先沿用卡里已有的 AIGX id（重复导入同一张卡 → 覆盖而不是堆两张）
    id: str(obj.id) || `card-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name: name.trim(),
    avatar: str(ext.dreamland_avatar),
    tagline: str(ext.dreamland_tagline),
    description: str(data.description),
    personality: str(data.personality),
    scenario: str(data.scenario),
    firstMessage: str(data.first_mes),
    exampleDialogue: str(data.mes_example),
    systemPrompt: str(data.system_prompt),
    tags,
    characterBook: data.character_book,
    createdAt: now,
    updatedAt: now,
  });
}

/* ─── 列表筛选 ────────────────────────────────────────── */

/** 按关键字（名字/人设/标签）与标签过滤。空条件返回全量。 */
export function filterCharacters(items: DreamCharacter[], query: string, tag: string): DreamCharacter[] {
  const q = query.trim().toLowerCase();
  return items.filter((c) => {
    if (tag && !c.tags.includes(tag)) return false;
    if (!q) return true;
    return [c.name, c.tagline, c.description, c.personality, ...c.tags]
      .join('\n')
      .toLowerCase()
      .includes(q);
  });
}

/** 全部标签（去重、保持首次出现顺序）。 */
export function collectTags(items: DreamCharacter[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of items) {
    for (const t of c.tags) {
      if (!seen.has(t)) {
        seen.add(t);
        out.push(t);
      }
    }
  }
  return out;
}
