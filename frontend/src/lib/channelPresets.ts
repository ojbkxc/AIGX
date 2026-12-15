/**
 * 渠道级「供应商预置」目录（对齐 Agent2API `preset-providers.js`，精简版）。
 *
 * 预置只是**新建渠道表单的预填模板**：选中一家时把名称 / 协议 / Base URL /
 * quirks 填进表单（都可改），提交仍走 `POST /api/channels`，
 * 落库后就是一条普通渠道。
 *
 * 2026-12 瘦身：账号池 / 插件宿主 / 上游签到整体下线后，预置卡片收敛为
 * 5 大标准预设 —— Agent2API（OpenAI 兼容，标准直连）/ OpenAI / Anthropic /
 * Google Gemini / Vertex AI。其它上游用「自定义供应商（跳过预置）」自填。
 *
 * ── quirks 的取值（与后端 `channel::ChannelQuirks` 逐字一致）──
 *   urlSuffix          原样追加到出站 URL 的查询串
 *   headers            合并到默认头上的静态额外头
 *   anthropicToolType  "custom" = 发 anthropic 上游时给工具补 type
 *   clientEmulation    "opencode" = 按 OpenCode 官方 CLI 形状补齐出站请求
 *
 * ── balanceScheme 的取值（与后端 `channel::balance::SCHEMES` 逐字一致）──
 * sub2api / new_api / deepseek / opencode / sensenova / zhipu / zhipu_zai
 * 预置不再携带余额方案；余额查询仍在渠道表单的「余额方案」下拉里单独选。
 */

import type { ChannelImageSizeDeclaration } from './channel-image-sizes';

export type ChannelProtocol = 'openai_compatible' | 'anthropic' | 'zai' | 'gemini' | 'vertex';

export interface ChannelQuirks {
  url_suffix?: string;
  image_generation_sizes?: ChannelImageSizeDeclaration[];
  headers?: Record<string, string>;
  anthropic_tool_type?: string;
  client_emulation?: string;
  /** Vertex AI 项目 ID（空 = 取服务账号 JSON 的 project_id） */
  vertex_project?: string;
  /** Vertex AI 区域（空 = global） */
  vertex_location?: string;
}

export interface PresetProvider {
  /** 卡片稳定标记，也是图标文件名（`/providers/<icon>`） */
  key: string;
  name: string;
  /** 图标文件名；缺省用首字母徽章 */
  icon?: string;
  protocol: ChannelProtocol;
  baseUrl: string;
  /** Base URL 栏下的备注（纯展示） */
  hint?: string;
  quirks?: ChannelQuirks;
  balanceScheme?: string;
  /** 该家需要补的额外余额凭证输入框（见 balanceScheme 的说明） */
  balanceFields?: Array<{ key: string; label: string; placeholder: string; header: string }>;
  /** 「该上游无需鉴权」的默认勾选态 */
  noAuth?: boolean;
}

const ANTHROPIC_BETA_HEADERS = {
  'Anthropic-Beta': 'claude-code-20250219,interleaved-thinking-2025-05-14',
};

export const PRESET_PROVIDERS: PresetProvider[] = [
  {
    key: 'agent2api', name: 'Agent2API（OpenAI 兼容）',
    protocol: 'openai_compatible', baseUrl: '',
    hint: '标准直连：填你自己的网关站点地址（OpenAI 兼容协议，按 {base}/chat/completions 转发）',
  },
  {
    key: 'openai', name: 'OpenAI', icon: 'openai.png',
    protocol: 'openai_compatible', baseUrl: 'https://api.openai.com/v1',
  },
  {
    key: 'anthropic', name: 'Anthropic', icon: 'anthropic.png',
    protocol: 'anthropic', baseUrl: 'https://api.anthropic.com',
    quirks: { headers: { ...ANTHROPIC_BETA_HEADERS } },
  },
  {
    key: 'google-gemini', name: 'Google Gemini',
    protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    hint: 'Google AI Studio 原生协议（x-goog-api-key 鉴权；Base URL 含 /v1beta）',
  },
  {
    key: 'google-vertex', name: 'Google Vertex AI',
    protocol: 'vertex', baseUrl: '',
    hint: '粘贴 Google Cloud 服务账号 JSON，地址按区域（global / us-central1 等）自动推导',
  },
];

/** 按 key 取一家（找不到给 null） */
function presetOf(key: string): PresetProvider | null {
  return PRESET_PROVIDERS.find((p) => p.key === key) || null;
}

/** 图标 URL：收录过的家出 `/providers/<file>`，没有返回 null（首字母徽章兜底） */
export function presetIconOf(key: string): string | null {
  const preset = presetOf(key);
  return preset?.icon ? `/providers/${preset.icon}` : null;
}

/** 余额方案展示名（渠道表单「余额方案」下拉；与后端 SCHEMES 一致） */
export const BALANCE_SCHEME_LABELS: Record<string, string> = {
  sub2api: 'Sub2API（/v1/usage）',
  new_api: 'NewAPI（/api/user/self）',
  deepseek: 'DeepSeek（/user/balance）',
  opencode: 'OpenCode Go（/v1/usage）',
  sensenova: '商汤日日新（控制台账号密码）',
  zhipu: '智谱（bigmodel.cn 控制台令牌）',
  zhipu_zai: '智谱国际（z.ai API Key 签名）',
};
