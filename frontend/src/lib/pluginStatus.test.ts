import { describe, expect, it } from 'vitest';
import type { TFunction } from 'i18next';
import zh from '../i18n/zh.json';
import en from '../i18n/en.json';
import hant from '../i18n/zh-Hant.json';
import hantBaseline from '../../scripts/i18n-zh-Hant.baseline.json';
import {
  ACCOUNT_STATUS_TEXT,
  CATALOG_STATE_TEXT,
  CHECKIN_CAPABILITY_REASON_TEXT,
  CHECKIN_CAPABILITY_STATE_TEXT,
  CHECKIN_OCCURRENCE_TEXT,
  CHECKIN_VERIFICATION_TEXT,
  DISPATCH_REASON_TEXT,
  PUBLICATION_BLOCKER_TEXT,
  RESOURCE_STATE_TEXT,
  ROUTE_REASON_TEXT,
  SYNC_ERROR_TEXT,
  SYNC_STATE_TEXT,
  dispatchReasonLabel,
  installStateLabel,
  nextStepForReason,
  routeReasonLabel,
  syncErrorLabel,
} from './pluginStatus';

const t = ((key: string, options?: Record<string, unknown>) => key.replace(
  /\{\{(\w+)\}\}/g,
  (_match, name: string) => options && name in options ? String(options[name]) : `{{${name}}}`,
)) as unknown as TFunction;

describe('plugin unified status dictionary', () => {
  it('never displays an approved install as enabled and keeps runner state explicit', () => {
    const approved = installStateLabel('approved', false, t);
    expect(approved).toBe('已批准安装 · 未启用');
    expect(approved).not.toBe('已启用');
    expect(approved).toContain('未启用');

    const enabledWithoutRunner = installStateLabel('enabled', false, t);
    expect(enabledWithoutRunner).not.toBe('已启用');
    expect(enabledWithoutRunner).toContain('运行器未就绪');

    expect(installStateLabel('enabled', true, t)).toBe('已启用');
    expect(installStateLabel('disabled', true, t)).toBe('已停用');
    expect(installStateLabel('uninstalled', true, t)).toBe('已卸载');
    expect(installStateLabel('pending_review', false, t)).toBe('未知状态：pending_review');
  });

  it('maps every excluded reason to an actionable page', () => {
    expect(nextStepForReason('credential_expired')).toEqual({
      path: '/channels?tab=provider-accounts', labelKey: '前往插件账号',
    });
    expect(nextStepForReason('login_pending')).toEqual({
      path: '/channels?tab=provider-accounts', labelKey: '前往插件账号',
    });
    expect(nextStepForReason('model_not_approved')).toEqual({
      path: '/channels?tab=plugin-accounts', labelKey: '前往模型审核',
    });
    expect(nextStepForReason('alias_binding_missing')).toEqual({
      path: '/channels?tab=plugin-accounts', labelKey: '前往模型审核',
    });
    expect(nextStepForReason('publication_blocked')).toEqual({
      path: '/channels?tab=plugin-accounts', labelKey: '前往模型审核',
    });
    // Runtime validation and route-channel configuration are not performed on
    // the install management page; link to where the administrator can fix them.
    expect(nextStepForReason('validation_missing')).toEqual({
      path: '/channels?tab=plugin-accounts', labelKey: '前往模型审核',
    });
    expect(nextStepForReason('shared_authority_unavailable')).toEqual({
      path: '/routing?tab=plugins', labelKey: '查看路由网络',
    });
    expect(nextStepForReason('runner_unavailable')).toEqual({
      path: '/plugin-installations', labelKey: '前往安装管理',
    });
    expect(nextStepForReason('eligible')?.path).toBe('/routing?tab=plugins');
    expect(nextStepForReason('unknown-code')).toBeNull();
  });

  it('keeps unsupported capability and unverified reasons clear', () => {
    expect(CHECKIN_CAPABILITY_REASON_TEXT.provider_declares_no_checkin).toBe('插件声明不提供签到。');
    expect(CHECKIN_CAPABILITY_REASON_TEXT.not_provider_checkin_contract).toBe('此插件类型不提供上游签到。');
    expect(routeReasonLabel('review_revoked', t)).toBe('审核已撤回');
    expect(routeReasonLabel('shared_authority_unavailable', t)).toBe('尚未配置可用路由渠道');
    expect(PUBLICATION_BLOCKER_TEXT.shared_authority_unavailable).toBe('尚未配置可用路由渠道');
    expect(routeReasonLabel('weird', t)).toContain('weird');
    expect(dispatchReasonLabel('credential_missing', t)).toBe('缺少服务端凭据，需要重新登录');
  });

  it('maps fixed catalog sync errors and keeps unknown codes verbatim', () => {
    expect(syncErrorLabel('not_refreshed', t)).toBe('上游未刷新模型目录，已保留旧草稿并标记过期');
    expect(syncErrorLabel('incomplete', t)).toBe('上游模型目录读取未完成，已保留旧草稿并标记过期');
    expect(syncErrorLabel('invalid_models', t)).toBe('插件返回的模型目录无效');
    expect(syncErrorLabel('upstream_timeout', t)).toBe('upstream_timeout');
  });

  it('has zh/en/zh-Hant entries for every status string shown directly through t()', () => {
    const keys = new Set<string>([
      ...Object.values(DISPATCH_REASON_TEXT),
      ...Object.values(PUBLICATION_BLOCKER_TEXT),
      ...Object.values(ROUTE_REASON_TEXT),
      ...Object.values(CHECKIN_CAPABILITY_REASON_TEXT),
      ...Object.values(CHECKIN_CAPABILITY_STATE_TEXT),
      ...Object.values(CHECKIN_OCCURRENCE_TEXT),
      ...Object.values(CHECKIN_VERIFICATION_TEXT),
      ...Object.values(CATALOG_STATE_TEXT),
      ...Object.values(SYNC_STATE_TEXT),
      ...Object.values(SYNC_ERROR_TEXT),
      ...Object.values(ACCOUNT_STATUS_TEXT),
      ...Object.values(RESOURCE_STATE_TEXT),
      '已批准安装 · 未启用',
      '已批准启用 · 运行器未就绪（不参与路由）',
      '已启用',
      '已停用',
      '已卸载',
      '尚未确认插件是否支持签到。',
      '未知状态：{{state}}',
      '未知原因：{{reason}}',
      '前往安装管理',
      '前往插件账号',
      '前往模型审核',
      '查看路由网络',
      '返回插件总览',
      '查看兼容矩阵',
      '查看模型管理',
      '插件安装管理',
      '兼容矩阵',
    ]);
    const zhKeys = zh as unknown as Record<string, string>;
    const enKeys = en as unknown as Record<string, string>;
    const hantKeys = hant as unknown as Record<string, string>;
    const legacyHantMissing = new Set(hantBaseline as string[]);
    const missingHant = [...keys].filter(key => !(key in hantKeys) && !legacyHantMissing.has(key));
    expect(missingHant).toEqual([]);
    for (const key of keys) {
      expect(zhKeys[key], `zh missing ${key}`).toBeTypeOf('string');
      expect(enKeys[key], `en missing ${key}`).toBeTypeOf('string');
      expect(enKeys[key].startsWith('[TODO en]'), `en todo ${key}`).toBe(false);
    }
  });
});
