/**
 * 自定义 API 提供商预置模板。
 *
 * 来源：A2A `preset-providers.js`（剔除赞助/推广位与私网特判模板后的公开上游条目），
 * 并与 AIGX `src/lib/channelPresets.ts` 的协议取值（openai_compatible / anthropic / gemini / zai）对齐。
 * 选中模板只预填表单（名称 / 协议 / Base URL / 常用模型 / 请求头 / 免鉴权），提交仍走 AIGX 真实渠道创建接口。
 */

import type { CustomProviderDraft } from './builtinSubmit';

export type CustomApiTemplate = {
  key: string;
  name: string;
  baseUrl: string;
  channelType: CustomProviderDraft['channelType'];
  /** 推荐模型名（用于快速填入模型名列表）。 */
  models: string;
  noAuth?: boolean;
  headers?: Record<string, string>;
  urlSuffix?: string;
  clientEmulation?: string;
  anthropicToolType?: string;
  hint?: string;
};

const ANTHROPIC_HEADERS = {
  'Anthropic-Beta': 'claude-code-20250219,interleaved-thinking-2025-05-14',
};

export const CUSTOM_API_TEMPLATES: CustomApiTemplate[] = [
  {
    key: 'openai', name: 'OpenAI', channelType: 'openai_compatible',
    baseUrl: 'https://api.openai.com/v1',
    models: 'gpt-4o, gpt-4o-mini',
    hint: 'OpenAI 官方兼容端点',
  },
  {
    key: 'anthropic', name: 'Anthropic', channelType: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    models: 'claude-sonnet-4-5, claude-3-7-sonnet-latest',
    headers: ANTHROPIC_HEADERS,
  },
  {
    key: 'deepseek', name: 'DeepSeek', channelType: 'openai_compatible',
    baseUrl: 'https://api.deepseek.com',
    models: 'deepseek-chat, deepseek-reasoner',
    hint: 'DeepSeek 官方 OpenAI 兼容端点',
  },
  {
    key: 'openrouter', name: 'OpenRouter', channelType: 'openai_compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    models: 'openai/gpt-4o, anthropic/claude-sonnet-4-5',
    headers: { 'HTTP-Referer': 'https://endpoint-proxy.local', 'X-Title': 'Endpoint Proxy' },
    hint: '模型名用「厂商/模型」全称',
  },
  {
    key: 'gemini', name: 'Google Gemini', channelType: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    models: 'gemini-2.0-flash, gemini-1.5-pro',
  },
  {
    key: 'glm-cn', name: '智谱 GLM 中国', channelType: 'openai_compatible',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    models: 'glm-4-plus, glm-4-air',
  },
  {
    key: 'glm-intl', name: 'GLM Coding（国际）', channelType: 'anthropic',
    baseUrl: 'https://api.z.ai/api/anthropic',
    models: 'glm-4.6, glm-4.5',
    headers: ANTHROPIC_HEADERS,
    urlSuffix: '?beta=true',
  },
  {
    key: 'siliconflow', name: 'SiliconFlow', channelType: 'openai_compatible',
    baseUrl: 'https://api.siliconflow.com/v1',
    models: 'deepseek-ai/DeepSeek-V3, Qwen/Qwen2.5-72B-Instruct',
  },
  {
    key: 'volcengine-ark', name: '火山方舟', channelType: 'openai_compatible',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    models: 'doubao-pro-32k',
  },
  {
    key: 'alicode', name: '阿里云百炼（DashScope 兼容）', channelType: 'openai_compatible',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: 'qwen-max, qwen-plus, qwen-turbo',
  },
  {
    key: 'minimax', name: 'Minimax Coding', channelType: 'anthropic',
    baseUrl: 'https://api.minimax.io/anthropic',
    models: 'MiniMax-M2, abab6.5s-chat',
    headers: ANTHROPIC_HEADERS,
  },
  {
    key: 'opencode-zen', name: 'OpenCode Zen', channelType: 'openai_compatible',
    baseUrl: 'https://opencode.ai/inference/v1',
    models: 'grok-code, qwen3-coder',
    noAuth: true,
    clientEmulation: 'opencode',
    hint: '免费模型可勾选「无需鉴权」',
  },
];

/** 常用模型模板按钮（一键填入模型名列表）。 */
export const QUICK_MODEL_TEMPLATES: Array<{ label: string; models: string }> = [
  { label: 'gpt-4o / gpt-4o-mini', models: 'gpt-4o, gpt-4o-mini' },
  { label: 'claude-sonnet', models: 'claude-sonnet-4-5, claude-3-7-sonnet-latest' },
  { label: 'deepseek', models: 'deepseek-chat, deepseek-reasoner' },
];
