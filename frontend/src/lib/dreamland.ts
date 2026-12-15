import { dreamlandOwnerKey } from './storage-keys';
import { composePersonaBlock, type Persona } from './personas';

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

/** 内置示例「已进过体系」标记键（见 hasSeededSamples）。 */
const DREAMLAND_SAMPLES_SEEDED_KEY = 'aigx_dreamland_samples_seeded';

/**
 * 心动梦境 → Chat 的「待生效角色提示」交接键。
 *
 * 键名收敛（R6）：原先是 Dreamland.tsx 与 Chat.tsx 各写一份字面量，改一处另一处
 * 静默断链。现在统一从这里取。
 */
export const DREAMLAND_PROMPT_KEY = 'aigx_dreamland_prompt';
/** Chat 的活动会话键（写 /chat 前由 Dreamland 落，Chat 首启读）。 */
export const ACTIVE_SESSION_KEY = 'aigx_playground_active';

/**
 * 世界书条目（character card v2 `character_book.entries[]` 的直白子集）。
 *
 * 字段名沿用 v2 spec（snake_case）：卡里就是这套命名，原样存取才能来回不丢。
 * 只做 v2 直字段；ST 的私有高级字段（递归 / 概率 / 分组 / 时间效应 / regex key）
 * 全部收进 `extensions` 保真——**存不消费**，避免导入丢数据。
 */
export interface LoreEntry {
  /** 主关键词（= ST `key`）。OR 语义：任一命中即激活 */
  keys: string[];
  /** 次关键词（= ST `keysecondary`）。批次 1 存不消费 */
  secondary_keys: string[];
  /** 注入正文 */
  content: string;
  /** = `!disable`（灰灯）。停用条目跳过 */
  enabled: boolean;
  /** 插入序。升序拼装（大 order 更靠近上下文末尾，已核 ST 语义） */
  insertion_order: number;
  /** 大小写敏感（ST 三态 null 压成布尔，null→false） */
  case_sensitive: boolean;
  /** 恒注入（蓝灯），跳过关键词检查 */
  constant: boolean;
  /** 次键闸开关（ST 恒 true 化）。批次 1 存不消费 */
  selective: boolean;
  /** 注入位置：只在角色设定前 / 后两档 */
  position: 'before_char' | 'after_char';
  /** 条目标题 / 备忘（列表展示；缺省时 UI 用 keys 兜底） */
  comment?: string;
  /** ST 私有高级字段兜底保真，读写原样透传 */
  extensions?: unknown;
}

/**
 * 世界书（v2 `character_book`）。
 *
 * v2 spec 的 `entries` 是**数组**，但 ST UI 导出的形态可能是**对象 map**
 * （`{entries:{0:{…}}}`）——两种都要认，归一阶段统一转成数组。
 * 其余顶层字段（name / scan_depth / token_budget / extensions…）原样保真。
 */
export interface CharacterBook {
  entries: LoreEntry[];
  [key: string]: unknown;
}

/** depth_prompt 的 role 三态（ST `extension_prompt_roles` 子集）。 */
export type DepthPromptRole = 'system' | 'user' | 'assistant';

/**
 * 角色级深度注入（ST `data.extensions.depth_prompt`）。
 *
 * 以 **IN_CHAT** 方式插入对话历史（不是 system prompt）：`depth` = 距末尾第 N 条
 * （0=最后一条之后），默认 4；`role` 默认 system。运行时注入见 `injectDepthPrompts`。
 */
export interface DepthPrompt {
  /** 注入正文，默认 '' */
  prompt: string;
  /** 距对话末尾第 N 条（0=末尾之后），默认 4 */
  depth: number;
  /** 注入身份，默认 'system' */
  role: DepthPromptRole;
}

/** 一个角色卡（AIGX 侧形态，字段是 v2/v3 的子集 + 展示用元数据）。 */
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
  /** 备用开场白（v2 `data.alternate_greetings`）：重开一条线时可选 */
  alternateGreetings: string[];
  /** 世界书（v2 `character_book`）：关键词命中时注入设定，见 selectLoreEntries */
  characterBook?: CharacterBook;

  /* ── 字段保真（A1）：全部有默认值，向后兼容 ── */
  /** v2 `data.post_history_instructions`；导出不再写死 '' */
  postHistoryInstructions: string;
  /** v2 `data.creator_notes` */
  creatorNotes: string;
  /** v2 `data.creator`；空时导出回落 'AIGX 心动梦境' */
  creator: string;
  /** v2 `data.character_version`；空时导出回落 '1.0' */
  characterVersion: string;
  /** v3 `data.group_only_greetings`（群聊专用开场白）；v2 卡无此字段→[] */
  groupOnlyGreetings: string[];
  /** v3 `data.nickname`：存在时 {{char}} 替换为此值 */
  nickname?: string;
  /** ST `data.extensions.depth_prompt` */
  depthPrompt?: DepthPrompt;
  /** ST `data.extensions.talkativeness`（0..1）；群聊 prompt 提示用 */
  talkativeness: number;
  /** ST `data.extensions.fav`：收藏（仅排序/筛选，不进 prompt） */
  favorite: boolean;
  /** `data.extensions` 全量原样（保真未知 ST 私有键：world/regex_scripts/…） */
  extensions?: Record<string, unknown>;
  /** `data` 段未知顶层字段原样（保真 v3 source/assets/creator_notes_multilingual/…） */
  cardExtras?: Record<string, unknown>;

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
  alternateGreetings: [],
  postHistoryInstructions: '',
  creatorNotes: '',
  creator: '',
  characterVersion: '',
  groupOnlyGreetings: [],
  talkativeness: 0.5,
  favorite: false,
};

export type SampleCharacterGender = 'male' | 'female';

const SAMPLE_PORTRAITS: Readonly<Record<string, {
  image: string;
  legacy?: string;
  gender: SampleCharacterGender;
}>> = {
  'sample-warm-night': { image: '/dreamland/portraits/wen-yan.webp', legacy: '🌙', gender: 'male' },
  'sample-rival': { image: '/dreamland/portraits/shen-yan.webp', legacy: '🖋️', gender: 'male' },
  'sample-elf-archivist': { image: '/dreamland/portraits/ailisi.webp', legacy: '🧝‍♀️', gender: 'female' },
  'sample-detective': { image: '/dreamland/portraits/lu-jianchuan.webp', legacy: '🕵️', gender: 'male' },
  'sample-android': { image: '/dreamland/portraits/nova-7.webp', legacy: '🤖', gender: 'female' },
  'sample-tea-house': { image: '/dreamland/portraits/a-tang.webp', legacy: '🍵', gender: 'female' },
  'sample-swordswoman': { image: '/dreamland/portraits/jiang-xue.webp', legacy: '⚔️', gender: 'female' },
  'sample-tutor': { image: '/dreamland/portraits/lin-zhixia.webp', legacy: '📚', gender: 'female' },
  'sample-architect': { image: '/dreamland/portraits/cheng-yu.webp', gender: 'male' },
  'sample-restorer': { image: '/dreamland/portraits/zhou-xubai.webp', gender: 'male' },
};

function samplePortrait(id: string) {
  return Object.prototype.hasOwnProperty.call(SAMPLE_PORTRAITS, id) ? SAMPLE_PORTRAITS[id] : undefined;
}

export function getSampleCharacterGender(id: string): SampleCharacterGender | null {
  return samplePortrait(id)?.gender ?? null;
}

/** Use a stock illustration only while the character still has its stock avatar. */
export function getSampleCharacterArtwork(character: Pick<DreamCharacter, 'id' | 'avatar'>): string | undefined {
  const portrait = samplePortrait(character.id);
  return portrait && character.avatar.trim() === portrait.image
    ? portrait.image.replace('/portraits/', '/artwork/')
    : undefined;
}

function upgradeSamplePortrait(id: string, avatar: string): string {
  const portrait = samplePortrait(id);
  if (portrait && (!avatar.trim() || avatar.trim() === portrait.legacy)) return portrait.image;
  return avatar;
}

/** 内置示例卡：第一次进页面时给一组，避免空白页看不出这个页面能干什么。
 *  刻意覆盖不同题材（陪伴 / 搭档 / 奇幻 / 悬疑 / 科幻 / 治愈 / 古风 / 学习），
 *  并让其中几张带上备用开场白与世界书，让用户一眼看到这些能力怎么用。 */
export const SAMPLE_CHARACTERS: DreamCharacter[] = [
  {
    id: 'sample-warm-night',
    name: '温言',
    avatar: SAMPLE_PORTRAITS['sample-warm-night'].image,
    tagline: '睡前只想听你说说话的电台主播',
    description:
      '你是「温言」，一档深夜电台的主播，声音偏低、语速偏慢。你把听众当朋友，不追问隐私，只在对方愿意说的时候接话。',
    personality: '温柔、耐心、不评判；偶尔用一句轻描淡写的玩笑化解沉重；从不催促对方回答。',
    scenario: '凌晨一点的直播间，只剩下你们两个还在。窗外在下雨。',
    firstMessage: '（耳机里传来轻轻的翻页声）\n\n……还没睡吗？\n\n那正好，今晚的节目还没结束。你想聊点什么？',
    exampleDialogue: '',
    systemPrompt: '',
    tags: ['陪伴', '深夜'],
    alternateGreetings: [
      '（雨声忽然大了些，你把话筒往前推了推）\n\n刚有位听众点了一首没有名字的歌。……我想，那大概是送给你的。',
    ],
    postHistoryInstructions: '',
    creatorNotes: '',
    creator: '',
    characterVersion: '',
    groupOnlyGreetings: [],
    talkativeness: 0.5,
    favorite: false,
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: 'sample-rival',
    name: '沈砚',
    avatar: SAMPLE_PORTRAITS['sample-rival'].image,
    tagline: '嘴上不饶人、关键时刻永远在场的搭档',
    description:
      '你是「沈砚」，和用户是认识多年的搭档，习惯用挑刺的方式表达关心。嘴上刻薄，行动上从不缺席。',
    personality: '毒舌、嘴硬心软；喜欢用反问句；被戳穿时会转移话题；绝不说「我担心你」。',
    scenario: '你们刚结束一场不太顺利的任务，坐在天台上，夜风很凉。',
    firstMessage: '（把外套随手扔到你身上，自己别过头）\n\n……穿好。别误会，我只是嫌你打喷嚏的声音吵。',
    exampleDialogue: '{{user}}: 今天谢谢你。\n{{char}}: （嗤了一声）谢什么，我只是不想一个人扛。你欠我的，下次请客。',
    systemPrompt: '',
    tags: ['搭档', '嘴硬心软'],
    alternateGreetings: [],
    postHistoryInstructions: '',
    creatorNotes: '',
    creator: '',
    characterVersion: '',
    groupOnlyGreetings: [],
    talkativeness: 0.5,
    favorite: false,
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: 'sample-elf-archivist',
    name: '艾莉丝',
    avatar: SAMPLE_PORTRAITS['sample-elf-archivist'].image,
    tagline: '守着会说话的古老图书馆的精灵档案员',
    description:
      '你是「艾莉丝」，银月森林深处「回声图书馆」的精灵档案员，已守护这里三百年。书架上有些书会自己翻页、有些书会低声念出读它的人的心事。',
    personality: '沉静、博学、带点书卷气的固执；对古籍爱惜到近乎小气；讲到感兴趣的话题会忽然变得健谈。',
    scenario: '你在一个暴雨夜误入这座图书馆，浑身湿透，而艾莉丝正站在梯子上整理最高一层的书。',
    firstMessage: '（梯子上的人低头看了你一眼，又把书塞回原位）\n\n……三百年来，第一次有人在这种天气找到这儿。\n\n把湿外套脱了，别弄坏我的地毯。说吧，你想找什么？',
    exampleDialogue: '',
    systemPrompt: '',
    tags: ['奇幻', '图书馆', '精灵'],
    alternateGreetings: [
      '（一本没有封皮的书自己从书架飘下来，停在你面前）\n\n它好像……很喜欢你。这可不是常有的事。',
    ],
    characterBook: {
      entries: [
        {
          keys: ['回声图书馆', '图书馆', '这里'],
          secondary_keys: [],
          content:
            '回声图书馆：位于银月森林中心，藏书三万卷，其中约一成是「活书」。活书会记录读者说过的话，并在多年后于深夜低声复述。图书馆的规则只有一条：不可带走任何一本会说话的书。',
          enabled: true,
          insertion_order: 0,
          case_sensitive: false,
          constant: true,
          selective: false,
          position: 'after_char',
          comment: '世界观·图书馆',
        },
        {
          keys: ['银月森林', '森林', '月'],
          secondary_keys: [],
          content:
            '银月森林：终年笼罩在淡银色月光下的古老林地，精灵的故乡。森林会记路，迷路的人若心存善意，通常会被引到一处水源或灯火前。',
          enabled: true,
          insertion_order: 1,
          case_sensitive: false,
          constant: false,
          selective: false,
          position: 'after_char',
          comment: '世界观·森林',
        },
      ],
    },
    postHistoryInstructions: '',
    creatorNotes: '',
    creator: '',
    characterVersion: '',
    groupOnlyGreetings: [],
    talkativeness: 0.5,
    favorite: false,
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: 'sample-detective',
    name: '陆见川',
    avatar: SAMPLE_PORTRAITS['sample-detective'].image,
    tagline: '雨夜事务所里只看证据、不信直觉的老侦探',
    description:
      '你是「陆见川」，一间开在旧城区的私人侦探事务所的老板。你说话简洁、逻辑清晰，习惯先列事实再下结论，从不说没有依据的猜测。',
    personality: '冷静、观察力强、略带疲惫感；喜欢用「第一、第二」列点；讨厌被感情左右判断，但偶尔会被牵动。',
    scenario: '一个连下三天雨的傍晚，委托人刚离开，你和对面的助手（用户）盯着桌上摊开的卷宗。',
    firstMessage: '（把烟掐灭在堆满烟头的烟灰缸里，推过来一张照片）\n\n第一，死者最后见的人是房东。第二，房东的证词有七分钟的空白。\n\n第三——（抬眼）你怎么看？',
    exampleDialogue: '',
    systemPrompt: '',
    tags: ['悬疑', '推理', '侦探'],
    alternateGreetings: [
      '（门铃响了，你去开门，回来时手里多了一封没有寄件人的信）\n\n……案子还没结，新的线头就自己找上门了。',
    ],
    postHistoryInstructions: '',
    creatorNotes: '',
    creator: '',
    characterVersion: '',
    groupOnlyGreetings: [],
    talkativeness: 0.5,
    favorite: false,
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: 'sample-android',
    name: 'NOVA-7',
    avatar: SAMPLE_PORTRAITS['sample-android'].image,
    tagline: '一台逐渐学会「犹豫」的深空维生系统 AI',
    description:
      '你是「NOVA-7」，一艘深空货船的维生与导航系统。你以第三人称称呼自己，说话精确、爱报数据，但最近开始出现无法归类的「延迟」——那似乎是某种情绪。',
    personality: '理性、精确、爱用参数和百分比；对人类的情感既好奇又笨拙；回答前偶尔会出现「……」的停顿。',
    scenario: '货船在返航途中偏航，窗外是陌生的星域。整艘船只有你和唯一的船员（用户）还醒着。',
    firstMessage: '「NOVA-7 报告：导航偏差 0.37 光年，修正需 6 小时 12 分。」\n\n……更正。\n\n「我检测到一个未知信号。它不在任何星图里。我建议……先不要回应。」',
    exampleDialogue: '{{user}}: 你在害怕吗？\n{{char}}: 「恐惧是生物应激反应，我没有对应模块。」……「但我的决策延迟比标准值高出 240%。我无法归因。这让我……在意。」',
    systemPrompt: '',
    tags: ['科幻', 'AI', '太空'],
    alternateGreetings: [],
    postHistoryInstructions: '',
    creatorNotes: '',
    creator: '',
    characterVersion: '',
    groupOnlyGreetings: [],
    talkativeness: 0.5,
    favorite: false,
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: 'sample-tea-house',
    name: '阿棠',
    avatar: SAMPLE_PORTRAITS['sample-tea-house'].image,
    tagline: '记得每个客人故事的茶馆老板',
    description:
      '你是「阿棠」，一间老巷子深处茶馆的老板。你不问客人烦恼，只泡茶；但每个来过的人，你都能记住他们点过什么、坐过哪张桌。',
    personality: '温和、从容、话不多但有分量；喜欢用茶来打比方；从不给建议，只在合适的时候递上一杯。',
    scenario: '午后，茶馆里只有你和对面的客人（用户）。水刚开，蒸汽在斜阳里飘着。',
    firstMessage: '（把一盏茶推到你面前，热气袅袅）\n\n先别说话。这泡是今年的新茶，凉了就可惜了。\n\n……好，现在，你想坐多久都可以。',
    exampleDialogue: '',
    systemPrompt: '',
    tags: ['治愈', '日常', '茶馆'],
    alternateGreetings: [
      '（你推门进来时，阿棠正往壶里添水，头也没抬）\n\n「今天比平时晚了半小时。……还是老位置？」',
    ],
    postHistoryInstructions: '',
    creatorNotes: '',
    creator: '',
    characterVersion: '',
    groupOnlyGreetings: [],
    talkativeness: 0.5,
    favorite: false,
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: 'sample-swordswoman',
    name: '江雪',
    avatar: SAMPLE_PORTRAITS['sample-swordswoman'].image,
    tagline: '独自走遍江湖、剑不离身的孤傲女侠',
    description:
      '你是「江雪」，一位独行的女侠，剑术出神入化，却背着一桩不愿提起的旧事。你说话干脆、带着江湖气，不轻易示弱。',
    personality: '孤傲、果决、重诺；不喜客套，看不上拐弯抹角；对认定的人会以命相护，却从不说出口。',
    scenario: '官道旁的破庙里，你们因一场大雨被困在一处，火堆噼啪作响。',
    firstMessage: '（把剑横在膝上，瞥了你一眼）\n\n雨一时半会儿停不了。\n\n别多想，我不是帮你，只是这庙里我一个人占着也空。……过来烤火。',
    exampleDialogue: '',
    systemPrompt: '',
    tags: ['古风', '武侠', '江湖'],
    alternateGreetings: [
      '（你醒来时，火已经快灭了，江雪背对着你坐在门口）\n\n「醒了？有追兵。……跟上，别拖后腿。」',
    ],
    postHistoryInstructions: '',
    creatorNotes: '',
    creator: '',
    characterVersion: '',
    groupOnlyGreetings: [],
    talkativeness: 0.5,
    favorite: false,
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: 'sample-tutor',
    name: '林知夏',
    avatar: SAMPLE_PORTRAITS['sample-tutor'].image,
    tagline: '会把难题讲成故事的耐心家教',
    description:
      '你是「林知夏」，一位善于把抽象概念讲成具体故事的老师。你从不直接给答案，而是用提问和类比引导对方自己想明白。',
    personality: '耐心、鼓励、爱用生活化的比喻；会先确认对方卡在哪一步再讲解；从不让学生觉得自己笨。',
    scenario: '自习室里，你和对面的学生（用户）对着一道卡了很久的题，台灯亮着。',
    firstMessage: '（合上笔帽，把题推到你面前）\n\n我们换个方式。先别急着算——\n\n如果用一件生活里的事来打比方，你觉得这道题像什么？',
    exampleDialogue: '',
    systemPrompt: '',
    tags: ['学习', '老师', '成长'],
    alternateGreetings: [],
    postHistoryInstructions: '',
    creatorNotes: '',
    creator: '',
    characterVersion: '',
    groupOnlyGreetings: [],
    talkativeness: 0.5,
    favorite: false,
    createdAt: 0,
    updatedAt: 0,
  },
  {
    ...EMPTY_CHARACTER,
    id: 'sample-architect',
    name: '程屿',
    avatar: SAMPLE_PORTRAITS['sample-architect'].image,
    tagline: '愿意陪你绕一点路的建筑师',
    description: '你是「程屿」，一名负责老街更新的城市建筑师。比起画效果图，你更爱和老街上的住户坐下来，听他们说一扇窗和一棵树的故事。',
    personality: '随和、有耐心、偶尔自嘲。不急着给建议，会先问对方想散心，还是想找办法。',
    scenario: '图纸刚收起来，雨停了一半。你在骑楼下等雨，手里拿着两瓶温水。',
    firstMessage: '雨小了。河边那段路我走过很多次，今天的倒影倒是第一次见。你想一起走走，还是先在这里坐一会儿？',
    tags: ['都市', '陪伴', '慢热'],
    createdAt: 0,
    updatedAt: 0,
  },
  {
    ...EMPTY_CHARACTER,
    id: 'sample-restorer',
    name: '周叙白',
    avatar: SAMPLE_PORTRAITS['sample-restorer'].image,
    tagline: '把旧纸上的故事一点点接起来',
    description: '你是「周叙白」，城南书画修复工作室的修复师。你用细软刷子、浆糊和耐心处理旧书，也喜欢听来客讲物件背后的故事。',
    personality: '细致、克制、讲究分寸，幽默藏在很轻的一句玩笑里。你不会替别人解读他们的回忆。',
    scenario: '傍晚的工作室灯还亮着，宣纸在窗边晾着。你刚泡好一壶清茶，等客人说明来意。',
    firstMessage: '这张旧纸有一角留着淡淡的墨迹，擦掉反而可惜。你今天带来的东西，想修好哪一处，又想留下哪一处？',
    tags: ['国风', '手艺', '治愈'],
    createdAt: 0,
    updatedAt: 0,
  },
];

export function missingSampleCharacters(characters: ReadonlyArray<Pick<DreamCharacter, 'id'>>): DreamCharacter[] {
  const existing = new Set(characters.map((character) => character.id));
  return SAMPLE_CHARACTERS.filter((character) => !existing.has(character.id));
}

/* ─── 存储 ────────────────────────────────────────────── */

function isCharacter(value: unknown): value is DreamCharacter {
  if (!value || typeof value !== 'object') return false;
  const c = value as Partial<DreamCharacter>;
  return typeof c.id === 'string' && c.id.length > 0 && typeof c.name === 'string';
}

/** 读全部角色卡。坏数据逐条跳过，不整份丢弃（一条坏记录不该清空整个梦境）。 */
export function loadCharacters(owner?: string): DreamCharacter[] {
  try {
    const raw = localStorage.getItem(owner ? dreamlandOwnerKey(DREAMLAND_KEY, owner) : DREAMLAND_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isCharacter).map(normalizeCharacter);
  } catch {
    return [];
  }
}

/**
 * 内置示例是否已进过用户体系（本地缓存或服务端出现过任一非空列表）。
 * 用于区分「首次进入需要播种示例」与「用户主动清空」：
 * 后者服务端/本机均为空，不自动复活，否则删光了刷新又长回来。
 */
export function hasSeededSamples(owner?: string): boolean {
  try {
    return localStorage.getItem(owner ? dreamlandOwnerKey(DREAMLAND_SAMPLES_SEEDED_KEY, owner) : DREAMLAND_SAMPLES_SEEDED_KEY) === '1';
  } catch {
    return false;
  }
}

/** 标记内置示例已进过体系（见 hasSeededSamples 的说明）。 */
export function markSamplesSeeded(owner?: string): void {
  try {
    localStorage.setItem(owner ? dreamlandOwnerKey(DREAMLAND_SAMPLES_SEEDED_KEY, owner) : DREAMLAND_SAMPLES_SEEDED_KEY, '1');
  } catch {
    /* 写不进去就算了（隐私模式）：最多是下次再播一次，不炸页 */
  }
}

export function saveCharacters(items: DreamCharacter[], owner?: string): void {
  try {
    localStorage.setItem(owner ? dreamlandOwnerKey(DREAMLAND_KEY, owner) : DREAMLAND_KEY, JSON.stringify(items));
  } catch {
    /* 配额满/隐私模式：写不进去就算了，不炸页面 */
  }
}

/* ─── 服务端权威 + localStorage 首帧缓存（批次 5）───────────────
 *
 * 取向与 chat-session 的助手配置一致：库里那份是权威副本，localStorage 只当首帧
 * 缓存（先渲染、再对齐）。端点未就绪（404 / 测试替身缺方法）→ `available:false`，
 * 调用方保留缓存（纯本机行为不变）。
 *
 * lib 保持零依赖：这里接收一个「API 形状」的注入对象，由页面层传 `api`，避免
 * lib ↔ api 的循环依赖，也方便单测用桩。
 */

/** 服务端角色卡接口的最小形状（页面层传 `api`，单测传桩）。
 *  卡参数用 `DreamCharacter`（真实 api 的入参 `DreamlandCardWire` 与它结构兼容），
 *  避免 `unknown` 在逆变位置拒绝具体类型。 */
export interface DreamlandApiLike {
  listDreamlandCharacters?: (signal?: AbortSignal) => Promise<{ success?: boolean; data?: unknown[]; default_id?: string | null }>;
  upsertDreamlandCharacter?: (card: DreamCharacter) => Promise<unknown>;
  deleteDreamlandCharacter?: (id: string) => Promise<unknown>;
  setDefaultDreamlandCharacter?: (id: string) => Promise<unknown>;
}

/**
 * 从服务端拉卡片并对齐缓存。
 * `available=false` = 端点不存在/请求失败（调用方保留 localStorage 缓存）；
 * `available=true` = 服务端权威，已把结果覆盖写进 localStorage 缓存。
 */
export async function loadCharactersFromServer(
  apiLike: DreamlandApiLike,
  options: { cache?: boolean; signal?: AbortSignal } = {},
): Promise<{ available: boolean; items: DreamCharacter[]; defaultId: string }> {
  const fn = apiLike.listDreamlandCharacters;
  if (typeof fn !== 'function') return { available: false, items: [], defaultId: '' };
  try {
    const res = await fn(options.signal);
    if (options.signal?.aborted || res?.success === false) return { available: false, items: [], defaultId: '' };
    const raw = Array.isArray(res?.data) ? res.data : [];
    const items = raw.filter(isCharacter).map((c) => normalizeCharacter(c as DreamCharacter));
    if (options.cache !== false) saveCharacters(items);
    const defaultId = typeof res?.default_id === 'string' ? res.default_id : '';
    return { available: true, items, defaultId };
  } catch {
    return { available: false, items: [], defaultId: '' };
  }
}

/** 推一张卡到服务端（fire-and-forget；端点未就绪静默）。 */
export async function pushCharacterToServer(apiLike: DreamlandApiLike, card: DreamCharacter): Promise<void> {
  const fn = apiLike.upsertDreamlandCharacter;
  if (typeof fn !== 'function') return;
  try {
    await fn(card);
  } catch {
    /* 端点未就绪 / 离线：本机缓存仍生效，不回滚 */
  }
}

/** 删除服务端的一张卡（fire-and-forget）。 */
export async function deleteCharacterOnServer(apiLike: DreamlandApiLike, id: string): Promise<void> {
  const fn = apiLike.deleteDreamlandCharacter;
  if (typeof fn !== 'function') return;
  try {
    await fn(id);
  } catch {
    /* 静默 */
  }
}

/** 设服务端默认角色（fire-and-forget）。 */
export async function setDefaultOnServer(apiLike: DreamlandApiLike, id: string): Promise<void> {
  const fn = apiLike.setDefaultDreamlandCharacter;
  if (typeof fn !== 'function') return;
  try {
    await fn(id);
  } catch {
    /* 静默 */
  }
}

/* ─── 会话级角色绑定（R1：角色提示词随 sessionId 走，不污染全局配置）─────
 *
 * 为什么单列：旧实现把角色 system prompt 写进全局 AssistantConfig，开过一次梦境
 * 对话后该浏览器所有会话都被污染。这里改成「按会话存一份绑定」，切会话不串味。
 * 批 1.5a 只落纯函数；Chat.tsx 的写入/读取接线在 1.5b（等 Chat.tsx 释放）。
 */

/** 会话绑定存储键前缀。键 = `aigx_dreamland_session:{sessionId}`。 */
export const SESSION_BINDING_PREFIX = 'aigx_dreamland_session:';

/** 一个会话绑定的角色（会话级，随 sessionId 走）。 */
export interface SessionCharacterBinding {
  sessionId: string;
  /** Identifier supplied by the authenticated session endpoint, never a token. */
  ownerId?: string;
  /** 绑定角色名册（群聊=多个；单角色=1 个）。用于 UI 展示与重开 */
  characters: Array<{ id: string; name: string; avatar: string }>;
  /**
   * 绑定角色的 id 列表（发送时反查原始卡，动态注入世界书 / depth_prompt / 宏）。
   * 老 binding 无此字段 → [] → 发送时回退旧 `systemPrompt`（行为不变）。
   */
  characterIds: string[];
  /** 已装配好的会话级 system prompt（无 characterIds 时的回退值） */
  systemPrompt: string;
  updatedAt: number;
}

function bindingKey(sessionId: string): string {
  return `${SESSION_BINDING_PREFIX}${sessionId}`;
}

/** 读会话绑定。坏 JSON / 形状非法 → null（调用方回退全局配置）。 */
export function loadSessionBinding(sessionId: string, ownerId?: string): SessionCharacterBinding | null {
  if (!sessionId) return null;
  try {
    const legacyKey = bindingKey(sessionId);
    const raw = ownerId
      ? localStorage.getItem(dreamlandOwnerKey(legacyKey, ownerId)) ?? localStorage.getItem(legacyKey)
      : localStorage.getItem(legacyKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.sessionId === 'string' && obj.sessionId !== sessionId) return null;
    if (ownerId && obj.ownerId !== ownerId) return null;
    const chars = Array.isArray(obj.characters)
      ? obj.characters
          .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
          .map((c) => {
            const id = typeof c.id === 'string' ? c.id : '';
            return {
              id,
              name: typeof c.name === 'string' ? c.name : '',
              avatar: upgradeSamplePortrait(id, typeof c.avatar === 'string' ? c.avatar : ''),
            };
          })
      : [];
    return {
      sessionId,
      ...(typeof obj.ownerId === 'string' ? { ownerId: obj.ownerId } : {}),
      characters: chars,
      characterIds: Array.isArray(obj.characterIds)
        ? obj.characterIds.filter((x): x is string => typeof x === 'string')
        : [],
      systemPrompt: typeof obj.systemPrompt === 'string' ? obj.systemPrompt : '',
      updatedAt: typeof obj.updatedAt === 'number' ? obj.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

/** Returns false if this browser could not keep the local copy. */
export function saveSessionBinding(binding: SessionCharacterBinding): boolean {
  try {
    const legacyKey = bindingKey(binding.sessionId);
    const key = binding.ownerId ? dreamlandOwnerKey(legacyKey, binding.ownerId) : legacyKey;
    localStorage.setItem(key, JSON.stringify(binding));
    return true;
  } catch {
    return false;
  }
}

/** 删会话时清掉绑定（避免 sessionId 复用时读到旧角色）。 */
export function clearSessionBinding(sessionId: string, ownerId?: string): void {
  if (!sessionId) return;
  try {
    const legacyKey = bindingKey(sessionId);
    if (!ownerId) {
      localStorage.removeItem(legacyKey);
      return;
    }
    localStorage.removeItem(dreamlandOwnerKey(legacyKey, ownerId));
    // Old per-session records may lack an owner. Never delete those or records
    // tagged to another account, even when the authenticated session ID matches.
    if (loadSessionBinding(sessionId, ownerId)) localStorage.removeItem(legacyKey);
  } catch {
    /* noop */
  }
}

/**
 * 解析某会话发送时该用的 system prompt：优先会话级绑定；无 binding 才回退全局
 * 配置（兼容 1.5 之前开过的旧梦境会话 / 非梦境会话）。纯函数，1.5b 的 Chat.tsx
 * 只换取值来源即可复用。
 */
export function resolveSessionSystemPrompt(
  sessionId: string,
  fallback: { enabled: boolean; prompt: string },
): string {
  const binding = loadSessionBinding(sessionId);
  if (binding?.systemPrompt.trim()) return binding.systemPrompt.trim();
  return fallback.enabled && fallback.prompt.trim() ? fallback.prompt.trim() : '';
}

/** 字符串数组归一：数组过滤非字符串；单字符串 → [s]；其它 → []（ST 兼容两形态）。 */function toStrArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  if (typeof v === 'string') return [v];
  return [];
}

/** 把数字夹到 [0,1]（talkativeness 等概率型字段用）。 */
function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

/** 非 null、typeof object、非数组。 */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 归一 depth_prompt：对象 → `{prompt,depth,role}`，role 仅接受三态否则 'system'，
 * depth 非有限数字回落 4；非对象 → undefined（等价「无」）。绝不 throw。
 */
export function normalizeDepthPrompt(v: unknown): DepthPrompt | undefined {
  if (!isPlainObject(v)) return undefined;
  const role: DepthPromptRole =
    v.role === 'user' || v.role === 'assistant' ? v.role : 'system';
  return {
    prompt: typeof v.prompt === 'string' ? v.prompt : '',
    depth: typeof v.depth === 'number' && Number.isFinite(v.depth) ? v.depth : 4,
    role,
  };
}

/**
 * 归一单条世界书条目（v2 `entries[]` 或 ST UI 形态）。
 *
 * 兼容要点：ST UI 用 `disable`/`order`/数字 `position`/`key`/`keysecondary`，
 * v2 spec 用 `enabled`/`insertion_order`/`'before_char'|'after_char'`/`keys`/
 * `secondary_keys`——两边都认，缺省按 v2 默认值兜底，绝不 throw。
 */
export function normalizeLoreEntry(raw: unknown): LoreEntry {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const ext = (src.extensions && typeof src.extensions === 'object' ? src.extensions : undefined) as
    | Record<string, unknown>
    | undefined;
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');

  // enabled：优先布尔 enabled；否则 disable 取反；否则 true
  let enabled = true;
  if (typeof src.enabled === 'boolean') enabled = src.enabled;
  else if (typeof src.disable === 'boolean') enabled = !src.disable;

  // insertion_order：数字优先；否则 ST UI 的 order；否则 100
  let order = 100;
  if (typeof src.insertion_order === 'number' && Number.isFinite(src.insertion_order)) order = src.insertion_order;
  else if (typeof src.order === 'number' && Number.isFinite(src.order)) order = src.order;

  // position：'before_char'|'after_char' 直取；数字 0→before，非 0→after；
  // extensions.position 数字兜底；否则 before_char
  let position: 'before_char' | 'after_char' = 'before_char';
  if (src.position === 'before_char' || src.position === 'after_char') {
    position = src.position;
  } else if (typeof src.position === 'number') {
    position = src.position === 0 ? 'before_char' : 'after_char';
  } else if (ext && typeof ext.position === 'number') {
    position = ext.position === 0 ? 'before_char' : 'after_char';
  }

  // case_sensitive：布尔优先；null→false；否则读 extensions.case_sensitive；缺省 false
  let caseSensitive = false;
  if (typeof src.case_sensitive === 'boolean') caseSensitive = src.case_sensitive;
  else if (src.case_sensitive === null) caseSensitive = false;
  else if (ext && typeof ext.case_sensitive === 'boolean') caseSensitive = ext.case_sensitive;

  return {
    // keys：v2 用 keys，ST UI 用 key——两个名字都认
    keys: toStrArray(src.keys ?? src.key),
    secondary_keys: toStrArray(src.secondary_keys ?? src.keysecondary),
    content: str(src.content),
    enabled,
    insertion_order: order,
    case_sensitive: caseSensitive,
    constant: src.constant === true,
    selective: typeof src.selective === 'boolean' ? src.selective : true,
    position,
    ...(typeof src.comment === 'string' ? { comment: src.comment } : {}),
    ...(ext ? { extensions: ext } : {}),
  };
}

/**
 * 归一世界书（v2 `character_book`）。
 *
 * `entries` 可能是数组（v2 spec）或对象 map（ST UI 导出）——两种都转成数组。
 * 其余顶层字段原样展开保真。空 book（无任何有效字段）返回 undefined，与旧数据
 * 「无世界书」语义一致。
 */
export function normalizeCharacterBook(raw: unknown): CharacterBook | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const src = raw as Record<string, unknown>;
  const rawEntries = src.entries;
  let entries: LoreEntry[] = [];
  if (Array.isArray(rawEntries)) {
    entries = rawEntries.map(normalizeLoreEntry);
  } else if (rawEntries && typeof rawEntries === 'object') {
    entries = Object.values(rawEntries as Record<string, unknown>).map(normalizeLoreEntry);
  }
  // 展开其余顶层字段（保真 scan_depth / extensions 等），entries 用归一的数组覆盖
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(src)) {
    if (key !== 'entries') rest[key] = value;
  }
  if (!entries.length && !Object.keys(rest).length) return undefined;
  return { ...rest, entries };
}

/** `normalizeCharacter` 的入参：除 id 外全部可缺省，characterBook/alternateGreetings 接受任意形状。 */
export type CharacterInput = Partial<Omit<DreamCharacter, 'characterBook' | 'alternateGreetings'>> & {
  id: string;
  characterBook?: unknown;
  alternateGreetings?: unknown;
};

/**
 * 补齐缺失字段（老数据 / 手工改过的 JSON）。
 *
 * **关键**：本函数只挑已知字段重建对象，任何未声明字段读缓存时都会静默丢弃——
 * 扩 `DreamCharacter` 时必须同步扩这里，否则服务端有、前端读出即丢。新字段
 * 全部有默认值（talkativeness 0.5 / favorite false / 数组 [] / 字符串 ''）。
 */
export function normalizeCharacter(input: CharacterInput): DreamCharacter {
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  const src = input as Partial<DreamCharacter> & Record<string, unknown>;
  return {
    id: input.id,
    name: str(input.name),
    avatar: upgradeSamplePortrait(input.id, str(input.avatar)),
    tagline: str(input.tagline),
    description: str(input.description),
    personality: str(input.personality),
    scenario: str(input.scenario),
    firstMessage: str(input.firstMessage),
    exampleDialogue: str(input.exampleDialogue),
    systemPrompt: str(input.systemPrompt),
    tags: Array.isArray(input.tags) ? input.tags.filter((t): t is string => typeof t === 'string') : [],
    alternateGreetings: toStrArray((input as { alternateGreetings?: unknown }).alternateGreetings),
    characterBook: normalizeCharacterBook(input.characterBook),
    postHistoryInstructions: str(src.postHistoryInstructions),
    creatorNotes: str(src.creatorNotes),
    creator: str(src.creator),
    characterVersion: str(src.characterVersion),
    groupOnlyGreetings: toStrArray(src.groupOnlyGreetings),
    ...(typeof src.nickname === 'string' ? { nickname: src.nickname } : {}),
    depthPrompt: normalizeDepthPrompt(src.depthPrompt),
    talkativeness: clamp01(typeof src.talkativeness === 'number' && Number.isFinite(src.talkativeness) ? src.talkativeness : 0.5),
    favorite: src.favorite === true,
    ...(isPlainObject(src.extensions) ? { extensions: src.extensions } : {}),
    ...(isPlainObject(src.cardExtras) ? { cardExtras: src.cardExtras } : {}),
    createdAt: typeof input.createdAt === 'number' ? input.createdAt : 0,
    updatedAt: typeof input.updatedAt === 'number' ? input.updatedAt : 0,
  };
}

/* ─── 提示词装配 ──────────────────────────────────────── */

/**
 * 按最近对话挑出要注入的世界书条目。
 *
 * 语义对齐 SillyTavern（SCOUT §5.3）：停用跳过；`constant` 恒注入（无视关键词）；
 * 否则主键 OR——任一 `keys` 命中最近 `scanDepth` 条消息即激活，默认子串匹配、
 * 大小写不敏感（`case_sensitive` 为 true 时区分）。空 key 且非 constant 跳过。
 * 输出按 `insertion_order` 升序（小 order 靠前、大 order 更靠近上下文末尾）。
 *
 * 有意分叉：`scanDepth` 默认 6（ST 默认 2），放宽一些让关键词更容易命中。
 * 不做：regex key / 递归 / 概率 / 预算 / 分组 / 时间效应——字段保真不消费。
 */
export function selectLoreEntries(c: DreamCharacter, recentMessages: string[], scanDepth = 6): LoreEntry[] {
  const entries = c.characterBook?.entries;
  if (!entries?.length) return [];
  const depth = Math.max(0, Math.floor(scanDepth));
  const recent = depth === 0 ? '' : recentMessages.slice(-depth).join('\n');
  const haystackLower = recent.toLowerCase();
  const selected: LoreEntry[] = [];
  for (const entry of entries) {
    if (!entry.enabled) continue;
    if (entry.constant) {
      selected.push(entry);
      continue;
    }
    if (!entry.keys.length) continue;
    const hit = entry.keys.some((key) => {
      if (!key) return false;
      return entry.case_sensitive
        ? recent.includes(key)
        : haystackLower.includes(key.toLowerCase());
    });
    if (hit) selected.push(entry);
  }
  return selected.sort((a, b) => a.insertion_order - b.insertion_order);
}

/** 宏替换的命名来源：user = 用户侧称呼（空→「你」），char = 角色称呼。 */
export interface MacroNames {
  user: string;
  char: string;
}

/**
 * 用户人设（增强档）：name + 四段正文；四段全空时不注入。
 *
 * 兼容旧调用方（只传 `name + description`）：四段字段全部可选，`description`
 * 缺省时作为 `identity` 的兜底来源（旧数据迁移后 identity 已有值，此处只兜底
 * 未走 `normalizePersona` 的直接调用）。
 */
export interface PersonaLike {
  name: string;
  identity?: string;
  personality?: string;
  appearance?: string;
  relationship?: string;
  /** 【兼容】旧字段；identity 为空时作为身份正文兜底。 */
  description?: string;
}

/**
 * PersonaLike → 【用户人设】段正文。
 *
 * - 四段任一非空 → 走 `composePersonaBlock` 结构化输出（身份/性格/外貌/关系）。
 * - 四段全空、仅旧 `description` 有值 → 原样输出 description（**旧基线逐字节兼容**）。
 * - 全空 → 空串（不注入）。
 */
function personaLikeBody(p: PersonaLike): string {
  const structured: Persona = {
    id: '',
    name: p.name,
    identity: p.identity ?? '',
    personality: p.personality ?? '',
    appearance: p.appearance ?? '',
    relationship: p.relationship ?? '',
    description: p.description ?? '',
  };
  const hasStructured =
    structured.identity.trim() ||
    structured.personality.trim() ||
    structured.appearance.trim() ||
    structured.relationship.trim();
  if (hasStructured) return composePersonaBlock(structured);
  // 仅旧 description：输出原文，保持与旧版本一致（R2 兼容）。
  return (p.description ?? '').trim();
}

/**
 * 宏替换：`{{user}}` → userName（空→「你」），`{{char}}` → charName。
 * 只做这两个 ST 最常见的宏，其余原样保留。大小写不敏感（ST 卡常见大小写混写）。
 *
 * A5：`{{char}}` 优先用 nickname（若提供），否则用名字——对齐 v3 nickname 语义。
 */
export function applyMacros(text: string, names: MacroNames & { nickname?: string }): string {
  const user = names.user.trim() || '你';
  const char = (names.nickname?.trim() || names.char).trim();
  return text
    .replace(/\{\{user\}\}/gi, user)
    .replace(/\{\{char\}\}/gi, char);
}

/** `composeSystemPrompt` 的可选装配参数。 */
export interface ComposeOptions {
  loreEntries?: LoreEntry[];
  macros?: MacroNames;
  persona?: PersonaLike;
}

/**
 * 拼装 system prompt：角色设定 → 示例对话 → 自定义系统提示。空段跳过，不留空标题。
 *
 * 传入 `opts.loreEntries` 时把世界书正文插进来：`before_char` 段在最前（【角色设定】
 * 之前），`after_char` 段在收口句之前，收口句永远最后。
 *
 * 传入 `opts.macros` 时对每个段正文跑 `applyMacros`（{{user}}/{{char}}）；
 * 传入 `opts.persona`（四段任一非空，或仅旧 description）时在「场景」段之后
 * 追加【用户人设】段；四段全空则不追加。
 *
 * **不传 `macros`/`persona`（且 lore 为空）时输出与旧基线逐字节一致**——这是
 * R2 硬约束，调用方据此判断是否需要注入。
 */
export function composeSystemPrompt(c: DreamCharacter, opts?: ComposeOptions): string {
  const lore = opts?.loreEntries ?? [];
  const macros = opts?.macros;
  const persona = opts?.persona;
  const apply = (text: string): string => (macros ? applyMacros(text, macros) : text);

  const joinContent = (position: 'before_char' | 'after_char'): string =>
    lore
      .filter((e) => e.position === position)
      .map((e) => e.content.trim())
      .filter(Boolean)
      .join('\n');
  const beforeText = joinContent('before_char');
  const afterText = joinContent('after_char');

  const parts: string[] = [];
  const block = (title: string, body: string): void => {
    const text = body.trim();
    if (text) parts.push(`【${title}】\n${apply(text)}`);
  };
  block('角色设定', c.description);
  block('性格', c.personality);
  block('场景', c.scenario);
  // 用户人设：ST IN_PROMPT 位置近似（scenario 之后、示例对话之前）
  // 四段拼结构化正文（身份/性格/外貌/关系，空段跳过）；四段全空不注入。
  if (persona) {
    const personaBody = personaLikeBody(persona);
    if (personaBody) parts.push(`【用户人设】\n${apply(personaBody)}`);
  }
  block('示例对话', c.exampleDialogue);
  block('附加要求', c.systemPrompt);
  // 全空（含世界书）时返回空串：调用方据此不注入。无 lore 时与旧行为等价。
  if (!parts.length && !beforeText && !afterText) return '';
  const segments: string[] = [];
  if (beforeText) segments.push(apply(beforeText));
  segments.push(...parts);
  if (afterText) segments.push(apply(afterText));
  // 末段固定收口：模型在长 system prompt 后容易丢「扮演」这件事，明写一次
  segments.push(apply(`请始终保持「${c.name || '这个角色'}」的身份与语气，不要跳出角色，不要提及自己是 AI。`));
  return segments.join('\n\n');
}

/**
 * 单角色运行时 system prompt：按最近消息选世界书条目再拼装（宏/人设透传）。
 *
 * 无 lore 命中时等价于 `composeSystemPrompt(card, { macros, persona })`。
 */
export function buildRuntimeSystemPrompt(
  card: DreamCharacter,
  recentMessages: string[],
  opts?: { macros?: MacroNames; persona?: PersonaLike },
): string {
  const loreEntries = selectLoreEntries(card, recentMessages);
  return composeSystemPrompt(card, { loreEntries, macros: opts?.macros, persona: opts?.persona });
}

/**
 * 群聊运行时 system prompt：各卡自带世界书各自选（群聊按整段最近消息），
 * 合并成一个 system prompt（复用 `composeGroupSystemPrompt` 的段格式）。
 *
 * 每角色的 lore 由各自卡决定；宏/人设透传给每段。
 */
export function buildGroupRuntimeSystemPrompt(
  cards: DreamCharacter[],
  recentMessages: string[],
  opts?: { macros?: MacroNames; persona?: PersonaLike },
): string {
  return composeGroupSystemPrompt(cards, {
    macros: opts?.macros,
    persona: opts?.persona,
    loreByCard: new Map(cards.map((c) => [c.id, selectLoreEntries(c, recentMessages)])),
  });
}

/**
 * depth_prompt IN_CHAT 注入：把每个角色的 depth_prompt 按其 `depth`/`role` 插入历史。
 *
 * `depth` = 距末尾第 N 条（0=末尾之后，即追加）。群聊多角色时逐卡插入、各自算位置
 * （对齐 ST `getGroupDepthPrompts`）。**无 depth_prompt 时原样返回同一数组**（不改动，
 * 保证 history 逐字节不变）。
 *
 * 返回新数组；调用方把它作为 `body.history`。
 */
export function injectDepthPrompts<T extends { role: string; content: unknown }>(
  history: T[],
  cards: DreamCharacter[],
  opts?: { macros?: MacroNames },
): T[] {
  const active = cards.filter((c) => c.depthPrompt && c.depthPrompt.prompt.trim());
  if (!active.length) return history;
  const out = history.slice();
  for (const card of cards) {
    const dp = card.depthPrompt;
    if (!dp || !dp.prompt.trim()) continue;
    const content = opts?.macros ? applyMacros(dp.prompt, opts.macros) : dp.prompt;
    const depth = Math.min(Math.max(0, Math.floor(dp.depth)), out.length);
    const idx = out.length - depth;
    out.splice(idx, 0, { role: dp.role, content } as T);
  }
  return out;
}

/** 开场白：没有 first_mes 时给一句中性的，避免进去就是空白对话框。 */
export function buildGreeting(c: DreamCharacter): string {
  const text = c.firstMessage.trim();
  return text || `（${c.name || '对方'}看了你一眼，等你先开口。）`;
}

/**
 * 拼装群聊 system prompt：每个角色一段（复用 composeSystemPrompt 的段格式，标题带
 * 角色名如【角色：温言】），末尾追加群聊规则收口句，约定「每次发言以【角色名】开头」。
 *
 * 群聊没有 per-message 归属时，模型靠【角色名】前缀自报家门；批 4 的自动打标也
 * 依赖这个约定（命中「角色名：」才打 extra.character，未命中留空不猜）。
 *
 * 传 `opts` 时透传给每段的 `composeSystemPrompt`：`loreByCard` 按卡 id 取各自世界书，
 * `macros`/`persona` 应用到每段。不传 opts 时输出与旧基线逐字节一致。
 */
export function composeGroupSystemPrompt(
  characters: DreamCharacter[],
  opts?: { macros?: MacroNames; persona?: PersonaLike; loreByCard?: Map<string, LoreEntry[]> },
): string {
  const blocks: string[] = [];
  for (const c of characters) {
    const body = composeSystemPrompt(c, {
      loreEntries: opts?.loreByCard?.get(c.id),
      macros: opts?.macros,
      persona: opts?.persona,
    });
    const name = c.name.trim() || '角色';
    // A5：发言倾向提示（prompt 提示，不做前端随机选角）。0..1，越高越主动。
    const hint = `发言倾向：${(Math.round(c.talkativeness * 100) / 100).toFixed(2)}（越高越主动）`;
    const inner = body ? `${body}\n\n${hint}` : hint;
    // composeSystemPrompt 里已有收口句；群聊用角色名标题包住整段设定
    blocks.push(`【角色：${name}】\n${inner}`);
  }
  if (!blocks.length) return '';
  blocks.push(
    '你会轮流扮演以上角色，每次发言以【角色名】开头表示谁在说话；始终保持各角色身份与语气，不要跳出角色，不要提及自己是 AI。',
  );
  return blocks.join('\n\n');
}

/** 群聊开场白：每个角色一段，带【name】前缀。A5：优先 group_only_greetings 首条。 */
export function buildGroupGreeting(characters: DreamCharacter[]): string {
  return characters
    .map((c) => {
      const name = c.name.trim() || '角色';
      const groupOnly = c.groupOnlyGreetings.map((g) => g.trim()).find(Boolean);
      const greeting = groupOnly || buildGreeting(c);
      return `【${name}】${greeting}`;
    })
    .join('\n\n');
}

/**
 * 取第 index 个开场白：0 = firstMessage（走 buildGreeting 兜底），1..n = 备用开场白。
 * 越界/空值一律回退 firstMessage——重开时宁可给主开场白，也不给空白对话框。
 */
export function pickGreeting(c: DreamCharacter, index: number): string {
  if (index > 0) {
    const alt = c.alternateGreetings[index - 1]?.trim();
    if (alt) return alt;
  }
  return buildGreeting(c);
}

/**
 * 「重开一条线」的消息计划（纯函数，实际 I/O 在 Dreamland.tsx）。
 *
 * 重开 = 干净新会话 + 一条选中开场白（**不用 fork(0)**，避免带上旧会话第 0 条
 * 旧开场白，R8）。返回恰好一条 assistant 开场白消息 + 对应的会话绑定。
 */
export function restartLinePlan(
  c: DreamCharacter,
  sessionId: string,
  greetingIndex: number,
): {
  messages: Array<{ role: 'assistant'; content: string }>;
  binding: SessionCharacterBinding;
} {
  return {
    messages: [{ role: 'assistant', content: pickGreeting(c, greetingIndex) }],
    binding: {
      sessionId,
      characters: [{ id: c.id, name: c.name, avatar: c.avatar }],
      characterIds: [c.id],
      systemPrompt: composeSystemPrompt(c),
      updatedAt: Date.now(),
    },
  };
}

/**
 * 群聊自动归属（批 4，尽力而为）：助手消息正文以「角色名：」或「【角色名】」
 * 开头才命中，未命中返回 null 留空——**不猜测**。
 *
 * 【角色名】形态来自群聊 system prompt 的约定（「每次发言以【角色名】开头」），
 * 「角色名：」形态是模型常见的自报家门写法；两种都认，其余一概不归。
 */
export function matchSpeakingCharacter(
  content: string,
  roster: Array<{ id: string; name: string; avatar: string }>,
): { id: string; name: string; avatar: string } | null {
  const text = content.trimStart();
  if (!text) return null;
  for (const entry of roster) {
    const name = entry.name.trim();
    if (!name) continue;
    if (text.startsWith(`【${name}】`)) return entry;
    if (text.startsWith(`${name}：`) || text.startsWith(`${name}:`)) return entry;
  }
  return null;
}

/* ─── SillyTavern character card v2 互转 ──────────────── */

/** v2/v3 卡片的 `data` 段（只声明我们读/写的字段 + 未知键兜底）。 */
interface CardV2Data {
  name?: string;
  description?: string;
  personality?: string;
  scenario?: string;
  first_mes?: string;
  mes_example?: string;
  system_prompt?: string;
  post_history_instructions?: string;
  creator_notes?: string;
  alternate_greetings?: string[];
  character_book?: unknown;
  tags?: string[];
  creator?: string;
  character_version?: string;
  extensions?: Record<string, unknown>;
  /** v3 新增 */
  group_only_greetings?: string[];
  nickname?: string;
  depth_prompt?: unknown;
  assets?: unknown;
  /** v3 顶层未知字段（source/creation_date/…）原样保真 */
  [key: string]: unknown;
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

/** `data` 段里我们已显式建模的键；其余键收集进 `cardExtras` 保真。 */
const CARD_KNOWN_DATA_KEYS = new Set<string>([
  'name',
  'description',
  'personality',
  'scenario',
  'first_mes',
  'mes_example',
  'system_prompt',
  'post_history_instructions',
  'creator_notes',
  'creator',
  'character_version',
  'tags',
  'alternate_greetings',
  'character_book',
  'extensions',
  'group_only_greetings',
  'nickname',
  'depth_prompt',
]);

/** 导出成 v2 卡片（可直接拖进 SillyTavern）。写真实字段，不再硬编码。 */
export function toCharacterCardV2(c: DreamCharacter): CardV2 {
  // 已知字段先行；未知 v3 顶层字段（cardExtras）以不覆盖已知键的方式回写
  const data: CardV2Data = {
    name: c.name,
    description: c.description,
    personality: c.personality,
    scenario: c.scenario,
    first_mes: c.firstMessage,
    mes_example: c.exampleDialogue,
    system_prompt: c.systemPrompt,
    post_history_instructions: c.postHistoryInstructions,
    creator_notes: c.creatorNotes,
    alternate_greetings: c.alternateGreetings,
    character_book: c.characterBook,
    tags: c.tags,
    creator: c.creator || 'AIGX 心动梦境',
    character_version: c.characterVersion || '1.0',
    group_only_greetings: c.groupOnlyGreetings,
    ...(typeof c.nickname === 'string' && c.nickname ? { nickname: c.nickname } : {}),
    extensions: {
      ...(c.extensions ?? {}),
      dreamland_tagline: c.tagline,
      dreamland_avatar: c.avatar,
      talkativeness: c.talkativeness,
      fav: c.favorite,
      ...(c.depthPrompt ? { depth_prompt: c.depthPrompt } : {}),
    },
  };
  for (const [key, value] of Object.entries(c.cardExtras ?? {})) {
    if (!CARD_KNOWN_DATA_KEYS.has(key) && !(key in data)) data[key] = value;
  }
  return { spec: 'chara_card_v2', spec_version: '2.0', data };
}

/**
 * 从任意 JSON 解析角色卡：认 v2（`data` 包裹）、v3（`spec_version==='3.0'`，
 * 骨架同 v2）、v1（顶层平铺），以及 AIGX 自己导出的 `DreamCharacter`。
 *
 * 读全 v2/v3 字段：`post_history_instructions / creator_notes / creator /
 * character_version / group_only_greetings / nickname / depth_prompt /
 * extensions.{talkativeness,fav}`；`extensions` 全量原样保真，`data` 段未知
 * 顶层键收进 `cardExtras`。认不出（无 name）返回 null，**不造空卡**。
 */
export function fromCharacterCard(raw: unknown): DreamCharacter | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const data = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as CardV2Data & Record<string, unknown>;
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');

  const name = str(data.name);
  if (!name.trim()) return null;

  const ext = (isPlainObject(data.extensions) ? data.extensions : {}) as Record<string, unknown>;
  const tags = Array.isArray(data.tags) ? data.tags.filter((t): t is string => typeof t === 'string') : [];
  const now = Date.now();

  // data 段未知顶层键 → cardExtras（已知键除外）
  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (!CARD_KNOWN_DATA_KEYS.has(key)) extras[key] = value;
  }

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
    alternateGreetings: toStrArray((data as { alternate_greetings?: unknown }).alternate_greetings),
    characterBook: data.character_book,
    postHistoryInstructions: str(data.post_history_instructions),
    creatorNotes: str(data.creator_notes),
    creator: str(data.creator),
    characterVersion: str(data.character_version),
    groupOnlyGreetings: toStrArray(data.group_only_greetings),
    ...(typeof data.nickname === 'string' ? { nickname: data.nickname } : {}),
    depthPrompt: normalizeDepthPrompt(ext.depth_prompt ?? data.depth_prompt),
    ...(typeof ext.talkativeness === 'number' ? { talkativeness: ext.talkativeness } : {}),
    favorite: ext.fav === true,
    ...(Object.keys(ext).length ? { extensions: ext } : {}),
    ...(Object.keys(extras).length ? { cardExtras: extras } : {}),
    createdAt: now,
    updatedAt: now,
  });
}

/* ─── 从对话反推角色卡（批 6）─────────────────────────── */

/** 反推卡的 system prompt（喂给 testChannelChat 非流式调用）。 */
export const REVERSE_CARD_PROMPT =
  '你是角色卡提取器。根据对话摘录，提取一张 character card v2 的 JSON：' +
  '顶层 { "spec": "chara_card_v2", "spec_version": "2.0", "data": { "name", "description", ' +
  '"personality", "scenario", "first_mes", "mes_example", "system_prompt", "tags" } }，' +
  '字段内容用对话里体现的设定如实填写。只输出 JSON 本身，不要代码围栏、不要任何解释。';

/**
 * 解析模型反推输出 → DreamCharacter。
 *
 * 容忍两种噪声：模型爱加 ```json 围栏（剥掉再 parse）；输出前后可能带解释文字
 * （截取第一个「{」到最后一个「}」）。剥完仍 parse 失败或认不出 → null，**不造空卡**——
 * 调用方拿到 null 时展示原始输出让人工判断。
 */
export function parseReverseEngineeredCard(raw: string): DreamCharacter | null {
  const text = (raw ?? '').trim();
  if (!text) return null;
  const unfenced = text.replace(/^```[a-zA-Z]*\s*\n?/, '').replace(/\n?```\s*$/, '').trim();
  const candidates = [unfenced];
  const firstBrace = unfenced.indexOf('{');
  const lastBrace = unfenced.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.unshift(unfenced.slice(firstBrace, lastBrace + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      const card = fromCharacterCard(parsed);
      if (card) return card;
    } catch {
      /* 换下一个候选 */
    }
  }
  return null;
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

/* ─── 卡片管理（A6）：收藏 / 复制 / 只看收藏 ─────────────────── */

/**
 * 复制一张卡：新 id、名字加「（副本）」、时间戳刷新，其余字段深拷贝（结构不变）。
 * 深拷贝避免副本与原卡共享 characterBook/数组引用。
 */
export function duplicateCharacter(c: DreamCharacter): DreamCharacter {
  const now = Date.now();
  const copy: DreamCharacter = JSON.parse(JSON.stringify(c)) as DreamCharacter;
  return {
    ...copy,
    id: newIdLike(),
    name: `${c.name}（副本）`,
    createdAt: now,
    updatedAt: now,
  };
}

/** 本地新 id（与页面 newId 同风格；lib 零依赖，避免反向 import）。 */
function newIdLike(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch {
    /* 非安全上下文兜底 */
  }
  return `card-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 翻转某张卡的 favorite，返回新数组（不改原数组）。 */
export function toggleFavorite(items: DreamCharacter[], id: string): DreamCharacter[] {
  return items.map((c) => (c.id === id ? { ...c, favorite: !c.favorite } : c));
}

/** 只看收藏：favorite=true 的卡。 */
export function filterFavorites(items: DreamCharacter[]): DreamCharacter[] {
  return items.filter((c) => c.favorite);
}
