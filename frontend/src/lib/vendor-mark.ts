import { PROVIDER_ICON_FILES } from './providerIcons';

// 仅用于展示。模型系列优先于厂商，不能反向推断渠道、路由或计费归属。
const FAMILY_ICONS = new Map<string, string>([
  ['gemini', 'gemini-color'], ['gemma', 'gemma'], ['deepseek', 'deepseek'],
  ['gpt', 'openai'], ['chatgpt', 'openai'], ['o1', 'openai'], ['o3', 'openai'], ['o4', 'openai'],
  ['claude', 'claude'], ['grok', 'grok'], ['qwen', 'qwen'], ['qwq', 'qwen'],
  ['glm', 'zhipu'], ['chatglm', 'zhipu'], ['kimi', 'kimi'], ['minimax', 'minimax'],
  ['mistral', 'mistral'], ['mixtral', 'mistral'], ['llama', 'meta'], ['doubao', 'doubao'],
  ['ernie', 'baidu'], ['hunyuan', 'hunyuan'],
]);
// 匹配分隔符后的系列和紧跟版本号的写法（如 qwen3）。不要把 mygpt、geminix 当成模型系列。
const FAMILY_NAME = new RegExp(`(?:^|[^a-z0-9])(${[...FAMILY_ICONS.keys()].join('|')})(?![a-z])`);
// Gemini 和 Mistral 与账号页共享同一份彩色图标。
const MODEL_ICONS = new Set([
  'openai', 'deepseek', 'gemma', 'claude', 'grok', 'qwen', 'zhipu',
  'kimi', 'minimax', 'meta', 'doubao', 'baidu', 'hunyuan',
]);

/** 只返回随前端发布的本地图标，不从接口拼接任意资源路径。 */
export function pricingIcon(modelName: string, vendor?: string | null): string | undefined {
  const model = modelName.slice(modelName.lastIndexOf('/') + 1).toLowerCase();
  const family = FAMILY_NAME.exec(model)?.[1];
  const id = vendor?.trim().toLowerCase() ?? '';
  const icon = FAMILY_ICONS.get(family ?? id) ?? id;
  if (MODEL_ICONS.has(icon)) return `/model-icons/${icon}.svg`;
  if (Object.prototype.hasOwnProperty.call(PROVIDER_ICON_FILES, icon)) {
    return `/providers/${PROVIDER_ICON_FILES[icon]}`;
  }
  return undefined;
}

/** 已知厂商的品牌色（背景色 + 前景色，两者对比度均 ≥ 4.5:1）。 */
const VENDOR_BRANDS: Record<string, { bg: string; fg: string }> = {
  openai: { bg: '#0f6b57', fg: '#ffffff' },
  anthropic: { bg: '#b4552f', fg: '#ffffff' },
  google: { bg: '#1a5fb4', fg: '#ffffff' },
  gemini: { bg: '#1a5fb4', fg: '#ffffff' },
  deepseek: { bg: '#2a4dd0', fg: '#ffffff' },
  meta: { bg: '#134f9c', fg: '#ffffff' },
  mistral: { bg: '#c2410c', fg: '#ffffff' },
  qwen: { bg: '#5b21b6', fg: '#ffffff' },
  alibaba: { bg: '#5b21b6', fg: '#ffffff' },
  moonshot: { bg: '#0f766e', fg: '#ffffff' },
  zhipu: { bg: '#7c2d12', fg: '#ffffff' },
  baidu: { bg: '#1d4ed8', fg: '#ffffff' },
  bytedance: { bg: '#3f3f46', fg: '#ffffff' },
  doubao: { bg: '#3f3f46', fg: '#ffffff' },
  tencent: { bg: '#0b5fbe', fg: '#ffffff' },
  xai: { bg: '#111111', fg: '#ffffff' },
  cohere: { bg: '#166534', fg: '#ffffff' },
  azure: { bg: '#0369a1', fg: '#ffffff' },
  aws: { bg: '#7c2d12', fg: '#ffffff' },
  bedrock: { bg: '#7c2d12', fg: '#ffffff' },
};

/** 未知厂商的兜底色（中性灰，不与任何已知品牌混淆）。 */
const FALLBACK_BRAND = { bg: '#52525b', fg: '#ffffff' };

export interface VendorMark {
  /** 标记里显示的字母（1 个，大写） */
  letter: string;
  bg: string;
  fg: string;
  /** 可读的厂商键（用于 title / 无障碍名） */
  key: string;
}

/** 取厂商的品牌标记；vendor 缺失时退到模型名首字母。 */
export function vendorMark(vendor: string | null | undefined, modelName = ''): VendorMark {
  const raw = (vendor ?? '').trim();
  const key = (raw || modelName).trim().toLowerCase();
  const brand = VENDOR_BRANDS[key] ?? FALLBACK_BRAND;
  const letterSource = (raw || modelName).trim();
  const letter = (Array.from(letterSource)[0] ?? '?').toUpperCase();
  return { letter, bg: brand.bg, fg: brand.fg, key: raw || '' };
}
