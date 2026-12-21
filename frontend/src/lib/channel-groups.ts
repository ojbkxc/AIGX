/**
 * 渠道管理页的「分组」工具：把筛选后的渠道行按供应商分组，
 * 便于一次看出某个上游里哪些渠道是启用的、哪些挂了。
 *
 * 纯函数，不做任何 IO；分组顺序稳定（按组名排序），组内保持原顺序。
 */

export interface GroupableRow {
  id?: string | number;
  name?: string;
  base_url?: string;
  models?: string[] | null;
  status?: string;
}

export interface ChannelGroup<T> {
  /** 分组名（供应商名；无法识别时归入「未标注分组」） */
  key: string;
  rows: T[];
  /** 组内启用数 / 总数 */
  enabled: number;
  total: number;
}

/** 未能识别供应商时使用的分组名（调用方负责翻译）。 */
export const UNGROUPED_LABEL = '__ungrouped__';

/**
 * 从 base_url 里推断供应商：取主机名去掉端口与 www，再做粗粒度品牌归并。
 * 只做展示分组，不影响任何计费或路由判断。
 */
export function providerOf(url: string | null | undefined): string {
  const raw = (url ?? '').trim();
  if (!raw) return '';
  let host = '';
  try {
    host = new URL(raw.includes('://') ? raw : `https://${raw}`).hostname.toLowerCase();
  } catch {
    return '';
  }
  host = host.replace(/^www\./, '');
  if (!host) return '';
  const known: Array<[RegExp, string]> = [
    [/openai|azure/, 'OpenAI'],
    [/anthropic|claude/, 'Anthropic'],
    [/google|gemini|generativelanguage/, 'Google'],
    [/deepseek/, 'DeepSeek'],
    [/moonshot|kimi/, 'Moonshot'],
    [/bigmodel|zhipu|glm/, 'Zhipu'],
    [/dashscope|aliyun|alibaba/, 'Alibaba'],
    [/volces|volcengine|ark\.cn/, 'ByteDance'],
    [/tencent|hunyuan/, 'Tencent'],
    [/baidu|qianfan/, 'Baidu'],
    [/mistral/, 'Mistral'],
    [/cohere/, 'Cohere'],
    [/meta|llama/, 'Meta'],
    [/x\.ai|grok/, 'xAI'],
  ];
  for (const [pattern, name] of known) {
    if (pattern.test(host)) return name;
  }
  return host;
}

/**
 * 按供应商分组。`rows` 顺序即组内顺序；组按「启用率高 / 数量多 / 组名」排序，
 * 让有问题的上游先出现。
 */
export function groupChannels<T extends GroupableRow>(rows: readonly T[]): Array<ChannelGroup<T>> {
  const byKey = new Map<string, ChannelGroup<T>>();
  for (const row of rows) {
    const key = providerOf(row.base_url) || UNGROUPED_LABEL;
    const group = byKey.get(key) ?? { key, rows: [], enabled: 0, total: 0 };
    group.rows.push(row);
    group.total += 1;
    if (row.status === 'enabled') group.enabled += 1;
    byKey.set(key, group);
  }
  return Array.from(byKey.values()).sort((a, b) => {
    const rateA = a.total ? a.enabled / a.total : 0;
    const rateB = b.total ? b.enabled / b.total : 0;
    if (rateA !== rateB) return rateA - rateB;
    if (a.total !== b.total) return b.total - a.total;
    return a.key.localeCompare(b.key);
  });
}
