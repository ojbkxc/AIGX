/**
 * 本地包与远程包真安装 + 实时兼容性客户端。
 *
 * 与 `pluginPreview.ts`（仅离线检查/回执，`authorization: not_granted`）不同：
 * - 预览会在后端暂存内容寻址归档并跑插件中心校验链；
 * - 批准携带 revision CAS、未签名确认与权限变更确认，真实写入安装账本并同步运行器。
 */
import { authHeaders, handleUnauthorized } from './auth-session';
import type { PermissionSet, PluginPreview as CenterPluginPreview } from './pluginCenter';

export type LocalPackagePreviewResult = {
  preview: CenterPluginPreview;
  expected_preview_revision: number;
  expected_install_revision: number;
  previous_permissions: PermissionSet | null;
  permission_change: boolean;
  permission_change_from: string | null;
  archive_url?: string;
};

export type LocalInstallResult = {
  install_approved: boolean;
  enabled: boolean;
  runner_attached: boolean;
  runtime_authorized: boolean;
  install: {
    plugin_id: string;
    active_version: string | null;
    state: string;
    revision: number;
  };
};

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

async function parseEnvelope<T>(response: Response, validate: (data: Record<string, unknown>) => T): Promise<T> {
  if (response.status === 401) handleUnauthorized();
  const raw = await response.json().catch(() => ({}));
  const body = objectOf(raw) ?? {};
  if (!response.ok || body.success !== true) {
    const message = typeof body.error === 'string' && body.error ? body.error : `HTTP ${response.status}`;
    const code = typeof body.code === 'string' ? body.code : undefined;
    throw Object.assign(new Error(message), { status: response.status, code });
  }
  const data = objectOf(body.data);
  if (!data) throw Object.assign(new Error('Invalid plugin response envelope'), { status: response.status });
  return validate(data);
}

function parsePreviewResult(data: Record<string, unknown>): LocalPackagePreviewResult {
  const preview = objectOf(data.preview);
  if (!preview
    || typeof preview.plugin_id !== 'string'
    || typeof preview.version !== 'string'
    || typeof preview.preview_revision !== 'number' || preview.preview_revision < 1
    || typeof data.expected_preview_revision !== 'number'
    || typeof data.expected_install_revision !== 'number'
    || typeof data.permission_change !== 'boolean') {
    throw new Error('Invalid local package preview response');
  }
  return {
    preview: preview as unknown as CenterPluginPreview,
    expected_preview_revision: data.expected_preview_revision,
    expected_install_revision: data.expected_install_revision,
    previous_permissions: objectOf(data.previous_permissions) ? data.previous_permissions as unknown as PermissionSet : null,
    permission_change: data.permission_change,
    permission_change_from: typeof data.permission_change_from === 'string' ? data.permission_change_from : null,
    archive_url: typeof data.archive_url === 'string' ? data.archive_url : undefined,
  };
}

export async function previewLocalZip(
  file: File,
  expectedSha256: string,
  signal: AbortSignal,
): Promise<LocalPackagePreviewResult> {
  const pin = expectedSha256.trim();
  const response = await fetch('/api/plugins/local-packages/preview', {
    method: 'POST',
    body: file,
    signal,
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers: {
      ...authHeaders(),
      'Content-Type': 'application/zip',
      ...(pin ? { 'X-Plugin-Sha256': pin } : {}),
    },
  });
  return parseEnvelope(response, parsePreviewResult);
}

export async function previewRemotePackage(
  url: string,
  sha256: string,
  signal: AbortSignal,
): Promise<LocalPackagePreviewResult> {
  const pin = sha256.trim();
  const response = await fetch('/api/plugins/local-packages/preview-url', {
    method: 'POST',
    body: JSON.stringify({ url: url.trim(), ...(pin ? { sha256: pin } : {}) }),
    signal,
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
  });
  return parseEnvelope(response, parsePreviewResult);
}

export type LocalApproveInput = {
  pluginId: string;
  version: string;
  expectedPreviewRevision: number;
  expectedInstallRevision: number;
  acknowledgeUnsigned: boolean;
  confirmPermissionChange: boolean;
  enable: boolean;
};

export async function approveLocalPackage(
  input: LocalApproveInput,
  signal?: AbortSignal,
): Promise<LocalInstallResult> {
  const response = await fetch('/api/plugins/local-packages/approve', {
    method: 'POST',
    body: JSON.stringify(input),
    signal,
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
  });
  return parseEnvelope(response, (data) => {
    const install = objectOf(data.install);
    if (data.install_approved !== true || !install || typeof install.plugin_id !== 'string'
      || typeof install.revision !== 'number' || typeof install.state !== 'string'
      || typeof data.enabled !== 'boolean' || typeof data.runner_attached !== 'boolean'
      || typeof data.runtime_authorized !== 'boolean') {
      throw new Error('Invalid local package install response');
    }
    return {
      install_approved: true,
      enabled: data.enabled,
      runner_attached: data.runner_attached,
      runtime_authorized: data.runtime_authorized,
      install: {
        plugin_id: install.plugin_id,
        active_version: typeof install.active_version === 'string' ? install.active_version : null,
        state: install.state,
        revision: install.revision,
      },
    };
  });
}

export type LiveCompatibilityItem = {
  plugin_id: string;
  state: string;
  active_version: string | null;
  package_compatible: boolean;
  runtime_ready: boolean;
  runner_attached: boolean;
  runtime_authorized: boolean;
  issues: string[];
};

export type LiveCompatibilityReport = {
  total: number;
  packageCompatible: number;
  packageIncompatible: number;
  runtimeReady: number;
  items: LiveCompatibilityItem[];
};

export async function getLivePluginCompatibility(signal?: AbortSignal): Promise<LiveCompatibilityReport> {
  const response = await fetch('/api/plugins/compatibility', {
    method: 'GET',
    signal,
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers: { ...authHeaders() },
  });
  return parseEnvelope(response, (data) => {
    if (typeof data.total !== 'number' || !Array.isArray(data.items)) {
      throw new Error('Invalid live compatibility response');
    }
    const items: LiveCompatibilityItem[] = [];
    for (const raw of data.items) {
      const row = objectOf(raw);
      if (!row || typeof row.plugin_id !== 'string' || typeof row.package_compatible !== 'boolean'
        || typeof row.runtime_ready !== 'boolean' || !Array.isArray(row.issues)) continue;
      items.push({
        plugin_id: row.plugin_id,
        state: typeof row.state === 'string' ? row.state : 'unknown',
        active_version: typeof row.active_version === 'string' ? row.active_version : null,
        package_compatible: row.package_compatible,
        runtime_ready: row.runtime_ready,
        runner_attached: row.runner_attached === true,
        runtime_authorized: row.runtime_authorized === true,
        issues: row.issues.filter((v): v is string => typeof v === 'string').slice(0, 16),
      });
    }
    return {
      total: data.total,
      packageCompatible: typeof data.package_compatible === 'number' ? data.package_compatible : 0,
      packageIncompatible: typeof data.package_incompatible === 'number' ? data.package_incompatible : 0,
      runtimeReady: typeof data.runtime_ready === 'number' ? data.runtime_ready : 0,
      items,
    };
  });
}
