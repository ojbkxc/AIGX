/**
 * 单项插件批量更新编排（对齐 A2A v3.7.5 `prepareAndConfirmThirdPartyUpdate` 语义，走 AIGX 真实升级链）。
 *
 * AIGX 不伪造 third-party token 端点，更新统一走目录源真实链：
 * - 已批准候选（`already_approved`）→ 直接 `upgrade` 激活并同步运行器；
 * - 未批准候选 → `verifyPluginRelease` 校验 → 可安装性门禁 → `approvePluginInstall` → `upgrade`。
 *
 * 与 A2A v3.7.5 一致的安全护栏：**权限扩大（权限摘要变化）绝不自动确认**，
 * 抛出 `PluginUpdatePermissionChangeError`，由队列标失败提示用户单独确认。
 * 未签名包仅在用户已明确确认批量更新的前提下按 preview 真实签名态携带 `acknowledge_unsigned`。
 */
import {
  approvePluginInstall,
  permissionChangeRequired,
  pluginInstallAction,
  pluginPreviewInstallable,
  verifyPluginRelease,
  type PluginInstall,
  type PluginSource,
} from '../../api/pluginCenter';

export class PluginUpdatePermissionChangeError extends Error {
  constructor() {
    super('新版本权限有变化，请单独确认更新');
    this.name = 'PluginUpdatePermissionChangeError';
  }
}

/**
 * 升级/批准请求已发出但回执未能确认结果（例如回执版本没变）。
 * 这类结果既不能算成功也不能当作失败重试：必须刷新后核对真实状态。
 */
export class PluginUpdateUnconfirmedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PluginUpdateUnconfirmedError';
  }
}

export async function updateOnePluginInstall(
  install: PluginInstall,
  sources: PluginSource[],
  signal: AbortSignal,
  expected: Pick<PluginInstall, 'revision' | 'update'> = install,
): Promise<PluginInstall> {
  if (!install.updatable || !install.update) {
    throw new Error('当前状态不可自动更新（请先检查更新刷新目录快照）');
  }
  const candidate = install.update;
  const { candidate_version: version, source_id: sourceId } = candidate;

  // 用户确认的是当时的安装记录和包，重新读取仅用于核对，不能替换升级目标。
  const selected = expected.update;
  if (install.state !== 'enabled' || install.active_version !== candidate.current_version
      || install.revision !== expected.revision || !selected
      || selected.current_version !== candidate.current_version || selected.candidate_version !== version
      || selected.source_id !== sourceId || selected.already_approved !== candidate.already_approved
      || selected.archive_sha256 !== candidate.archive_sha256 || selected.archive_bytes !== candidate.archive_bytes) {
    throw new Error('安装状态或候选包已变化，请刷新后重新确认更新');
  }

  const upgrade = async (revision: number) => {
    const result = await pluginInstallAction(install.plugin_id, 'upgrade', { expected_revision: revision, version }, signal);
    if (result.state !== 'enabled' || result.active_version !== version || result.revision <= revision) {
      throw new PluginUpdateUnconfirmedError('升级结果未确认，请刷新后核对已启用版本');
    }
    return result;
  };
  if (candidate.already_approved) return upgrade(install.revision);

  const source = sources.find((item) => item.id === sourceId && item.snapshot != null);
  if (!source || !source.snapshot) {
    throw new Error('更新来源快照缺失，请先刷新插件源目录');
  }

  const preview = await verifyPluginRelease(
    source.id,
    {
      plugin_id: install.plugin_id,
      version,
      expected_source_revision: source.revision,
      expected_snapshot_revision: source.snapshot.revision,
    },
    signal,
  );

  if (!pluginPreviewInstallable(preview) || !preview.permissions_digest) {
    throw new Error('候选包校验未通过，不能自动批准升级');
  }

  if (preview.archive_sha256 !== candidate.archive_sha256 || preview.archive_bytes !== candidate.archive_bytes) {
    throw new Error('校验包与已确认的候选包不一致，请刷新后重新确认更新');
  }

  if (permissionChangeRequired(install, preview.permissions_digest)) {
    throw new PluginUpdatePermissionChangeError();
  }

  const approved = await approvePluginInstall(
    install.plugin_id,
    {
      source_id: sourceId,
      version,
      expected_install_revision: install.revision,
      expected_preview_revision: preview.preview_revision,
      acknowledge_unsigned: preview.signature_state === 'unsigned',
      confirm_permission_change: false,
    },
    signal,
  );

  if (approved.revision <= install.revision) {
    throw new PluginUpdateUnconfirmedError('批准结果未确认，请刷新后核对安装记录');
  }
  if (approved.active_version === version && approved.state === 'enabled') return approved;
  return upgrade(approved.revision);
}
