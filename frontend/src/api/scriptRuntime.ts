/**
 * Bun 脚本运行环境探测与偏好（`/api/plugins/scripts/runtime`）。
 *
 * 后端真实探测系统 PATH 或已保存自定义路径的 Bun 版本；`supported` 仍为 false
 * （AIGX 未接入脚本 provider 执行宿主），仅 `bun_runtime_configure` 与
 * `runtime_probe` 为 true。解析时保留原始字段，不把未知状态当可用。
 */
import { request } from './client';

export type ScriptRuntimeState = {
  supported: boolean;
  host: string;
  reason: string;
  message: string;
  bunMode: 'system' | 'custom' | 'managed';
  customPath: string;
  detectedSystemPath: string | null;
  path: string | null;
  version: string | null;
  minVersion: string;
  managedInstalled: boolean;
  capabilities: Record<string, boolean>;
};

export type ScriptRuntimeProbe = {
  ok: boolean;
  path: string | null;
  version: string | null;
  message: string;
};

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function parseScriptRuntime(data: Record<string, unknown>): ScriptRuntimeState {
  const capabilities = objectOf(data.capabilities);
  const rawMode = data.bunMode;
  const bunMode: ScriptRuntimeState['bunMode'] =
    rawMode === 'custom' || rawMode === 'managed' ? rawMode : 'system';
  return {
    supported: data.supported === true,
    host: typeof data.host === 'string' ? data.host : 'unknown',
    reason: typeof data.reason === 'string' ? data.reason : '',
    message: typeof data.message === 'string' ? data.message : '',
    bunMode,
    customPath: typeof data.customPath === 'string' ? data.customPath : '',
    detectedSystemPath: strOrNull(data.detectedSystemPath),
    path: strOrNull(data.path),
    version: strOrNull(data.version),
    minVersion: typeof data.minVersion === 'string' ? data.minVersion : '1.2.0',
    managedInstalled: data.managedInstalled === true,
    capabilities: capabilities
      ? Object.fromEntries(
        Object.entries(capabilities).filter(([, value]) => typeof value === 'boolean'),
      ) as Record<string, boolean>
      : {},
  };
}

export async function getScriptRuntime(signal?: AbortSignal): Promise<ScriptRuntimeState> {
  const payload = await request<{ success?: boolean; data?: Record<string, unknown> }>(
    'GET', '/api/plugins/scripts/runtime', null, { signal },
  );
  const data = objectOf(payload?.data);
  if (!data) throw new Error('Invalid script runtime response');
  return parseScriptRuntime(data);
}

export async function testScriptRuntime(
  mode: 'system' | 'custom',
  customPath: string,
  signal?: AbortSignal,
): Promise<ScriptRuntimeProbe> {
  const payload = await request<{ success?: boolean; data?: Record<string, unknown> }>(
    'POST', '/api/plugins/scripts/runtime/test', { mode, customPath }, { signal },
  );
  const data = objectOf(payload?.data);
  if (!data || typeof data.ok !== 'boolean') throw new Error('Invalid script runtime probe response');
  return {
    ok: data.ok,
    path: strOrNull(data.path),
    version: strOrNull(data.version),
    message: typeof data.message === 'string' ? data.message : '',
  };
}

export async function saveScriptRuntime(
  mode: 'system' | 'custom',
  customPath: string,
  signal?: AbortSignal,
): Promise<ScriptRuntimeState> {
  const payload = await request<{ success?: boolean; data?: { runtime?: Record<string, unknown> } }>(
    'POST', '/api/plugins/scripts/runtime', { mode, customPath }, { signal },
  );
  const runtime = objectOf(payload?.data?.runtime);
  if (!runtime) throw new Error('Invalid script runtime save response');
  return parseScriptRuntime(runtime);
}
