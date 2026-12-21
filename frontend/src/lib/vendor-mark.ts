/**
 * 模型厂商的品牌标记（模型价格页与模型卡片共用）。
 *
 * 没有引入图标库：按厂商取一个稳定的品牌色，配厂商/模型首字母作为标记，
 * 让同一厂商的行在列表里一眼可分组，且不增加首屏体积。
 */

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
