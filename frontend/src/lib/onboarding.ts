/**
 * 新用户首次使用引导的状态模型（纯函数，无 UI 依赖）。
 *
 * 持久化只存进度与用户自己的选择（场景 / 模型），**不存任何密钥明文**。
 * 完成与否由真实数据判断：有可用密钥、有已上架模型、有过真实请求。
 */
import { getJSON, setJSON } from './storage';
import { ONBOARDING } from './storage-keys';
import type { TokenItem } from '../types';

export const ONBOARDING_SCENES = ['chat', 'coding', 'content', 'image'] as const;
export type OnboardingScene = (typeof ONBOARDING_SCENES)[number];

/** 打开引导的自定义事件（「重新查看」入口派发，向导组件监听）。 */
export const OPEN_ONBOARDING_EVENT = 'aigx:onboarding:open';

/** 步骤序号：0 欢迎 → 1 选模型 → 2 创建密钥 → 3 开始使用 */
export const ONBOARDING_STEPS = 4;

export type OnboardingStatus = 'active' | 'skipped' | 'done';

export interface OnboardingState {
  version: 1;
  status: OnboardingStatus;
  /** 上次停留的步骤（0..3），用于「稍后继续」 */
  step: number;
  scene: OnboardingScene | '';
  model: string;
  updatedAt: number;
}

export function defaultOnboardingState(): OnboardingState {
  return { version: 1, status: 'active', step: 0, scene: '', model: '', updatedAt: 0 };
}

function clampStep(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  const n = Math.trunc(value);
  return n < 0 ? 0 : n >= ONBOARDING_STEPS ? ONBOARDING_STEPS - 1 : n;
}

/** 读进度；坏形态回落到默认值（不会把坏数据当完成）。 */
export function readOnboardingState(): OnboardingState {
  const raw = getJSON<unknown>(ONBOARDING.STATE, null);
  if (typeof raw !== 'object' || raw === null) return defaultOnboardingState();
  const row = raw as Record<string, unknown>;
  if (row.version !== 1) return defaultOnboardingState();
  const status: OnboardingStatus =
    row.status === 'skipped' || row.status === 'done' ? row.status : 'active';
  const scene = typeof row.scene === 'string' && (ONBOARDING_SCENES as readonly string[]).includes(row.scene)
    ? (row.scene as OnboardingScene)
    : '';
  const model = typeof row.model === 'string' ? row.model.slice(0, 200) : '';
  const updatedAt = typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0;
  return { version: 1, status, step: clampStep(row.step), scene, model, updatedAt };
}

export function writeOnboardingState(patch: Partial<Omit<OnboardingState, 'version'>>): OnboardingState {
  const current = readOnboardingState();
  const next: OnboardingState = {
    version: 1,
    status: patch.status ?? current.status,
    step: patch.step === undefined ? current.step : clampStep(patch.step),
    scene: patch.scene ?? current.scene,
    model: patch.model ?? current.model,
    updatedAt: Date.now(),
  };
  setJSON(ONBOARDING.STATE, next);
  return next;
}

/** 仅当用户还没做过任何选择时自动弹出；跳过 / 完成过的不再自动打扰。 */
export function shouldAutoOpen(state: OnboardingState): boolean {
  return state.status === 'active';
}

/**
 * 一把「现在就能用」的密钥：启用中、未过期、未超额度、未被用量限额判定超限。
 * 字段口径与 CustomerKeyCopy.ownCopyTargets 对齐（少一层 owner 校验，由调用方保证归属）。
 */
export function isUsableToken(row: TokenItem, now = Math.floor(Date.now() / 1000)): boolean {
  if (!row || row.status !== 'active' || (row as { is_active?: unknown }).is_active === false) return false;
  const expires = row.expires_at;
  if (expires != null && (typeof expires !== 'number' || !Number.isFinite(expires) || expires <= now)) return false;
  const cap = row.quota_limit;
  if (cap != null && (typeof cap !== 'number' || !Number.isFinite(cap) ||
    typeof row.used_quota !== 'number' || row.used_quota >= cap)) return false;
  if (row.usage?.exceeded === true) return false;
  return true;
}

export interface OnboardingFacts {
  /** 当前用户可见且已定价的模型数量 */
  modelCount: number;
  hasUsableKey: boolean;
  /** 是否已有真实调用记录 */
  hasRequests: boolean;
}

export function deriveCompletion(facts: OnboardingFacts): {
  model: boolean;
  key: boolean;
  firstCall: boolean;
  /** 三项都满足：老用户无需再引导 */
  complete: boolean;
} {
  const model = facts.modelCount > 0;
  const key = facts.hasUsableKey;
  const firstCall = facts.hasRequests;
  return { model, key, firstCall, complete: model && key && firstCall };
}
