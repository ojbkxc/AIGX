import React from 'react';
import { cn } from '../../lib/utils';

export type BadgeTone =
  | 'success'
  | 'warning'
  | 'danger'
  | 'neutral'
  | 'info'
  /** 供应商语义色（Agent2API 靛蓝 / OpenAI 翠绿 / Anthropic 暖橙 / Gemini·Vertex 天蓝） */
  | 'agent2api'
  | 'openai'
  | 'anthropic'
  | 'gemini';

export interface BadgeProps {
  children: React.ReactNode;
  tone?: BadgeTone;
  className?: string;
}

const tones: Record<BadgeTone, string> = {
  success: 'badge badge-success',
  warning: 'badge badge-warning',
  danger: 'badge badge-danger',
  neutral: 'badge badge-neutral',
  info: 'badge badge-info',
  agent2api: 'badge badge-tone-agent2api',
  openai: 'badge badge-tone-openai',
  anthropic: 'badge badge-tone-anthropic',
  gemini: 'badge badge-tone-gemini',
};

/**
 * Badge — 状态徽章封装，tone 对应 App.css 的 badge-* 色板。
 * 除通用语义色外，提供四档供应商语义色（Agent2API/OpenAI/Anthropic/Gemini）。
 */
export default function Badge({ children, tone = 'neutral', className, ...rest }: BadgeProps) {
  return (
    <span className={cn(tones[tone] || tones.neutral, className)} {...rest}>
      {children}
    </span>
  );
}
