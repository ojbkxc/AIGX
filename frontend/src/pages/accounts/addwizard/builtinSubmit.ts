/**
 * 内置表单字段校验与提交编排。
 *
 * AIGX 后端真实契约（读 `provider_accounts.rs` 核实）：
 * - `POST /api/plugins/provider-accounts`（`createProviderAccount`）只接受
 *   `{ provider, source_lock, tenant_id?, pre_enroll_account_id?, expected_pre_enroll_revision? }`；
 *   必须绑定一个已安装插件的 provider id，备注名 / UA / 代理不在创建字段里。
 * - 备注名通过 `PATCH /:id`（`updateAccountLabel`）单独持久化（后端 update 仅支持 label/group）。
 * - `POST /:id/import`（`importCredential`）：`source: 'manual'` 必须带 `method_index` + `inputs: Record<string,string>`；
 *   `source: 'desktop'` 不带 methodIndex/inputs。服务端不接收文件二进制上传（`provider_option_flags` 里
 *   `credential_file_import: false`、`proxy: false`、`user_agent: false`），所以「文件导入」在前端解析成字段后走 manual import。
 * - `POST /:id/login`（`startLogin`）：`method_index` + `inputs` + 可选 `mode`，返回 `challenge` 或 `authorized`。
 */

import type { Account, LoginDiagnostic, LoginMethodInfo, PreEnrollment, Session } from '../types';
import type { PluginSourceMatch } from '../../../api/pluginPreview';
import { MAX_NAME_LENGTH, type BuiltinAddMethod, type BuiltinField } from './builtinFormConfigs';

/** 代理草稿（与 configTypes.AccountProxyConfig 结构兼容）。 */
export type WizardProxyDraft = {
  mode: 'direct' | 'custom';
  url?: string;
};

/** 通用底部附加选项（备注名 / UA / 代理 / 浏览器模式）。 */
export type WizardExtrasValue = {
  name: string;
  userAgent: string;
  proxy: WizardProxyDraft;
  /** 浏览器打开方式偏好：'plugin'（内嵌/默认）或 'external'（系统浏览器）。Web 端实际只支持新标签页。 */
  browserMode: string;
};

export type BuiltinSubmitPayload = {
  kind: 'builtin';
  /** 内置配置表里的 canonical provider id（如 codearts）。 */
  configProvider: string;
  /** 实际绑定的已安装插件 provider id（如 agent2api-wasm-codearts 或 codearts）。 */
  provider: string;
  methodId: BuiltinAddMethod['id'];
  declaredMethod?: Pick<LoginMethodInfo, 'method_index' | 'kind' | 'label'>;
  /** 手工/文件字段（已展开 jsonExpand、填入备注名 name）。 */
  fields: Record<string, string>;
  /** 文件导入方式解析出的原始字段（如有）。 */
  fileFields?: Record<string, string>;
  fileName?: string;
  authFileContent?: string;
  authFileB64?: string;
  bundlePassword?: string;
  binary?: boolean;
  edition?: 'cn' | 'intl';
  name: string;
  userAgent: string;
  proxy: WizardProxyDraft;
  browserMode: string;
  lock?: PluginSourceMatch;
  preEnrollment?: PreEnrollment;
  tenant?: string;
};

export type CustomProviderDraft = {
  /** 渠道/提供商名称（POST /api/channels 的 name）。 */
  name: string;
  /** 备注名（与 name 分开填时优先作为展示名；后端渠道只有单一 name，二者合并说明见报告）。 */
  label?: string;
  baseUrl: string;
  apiKey: string;
  /** 模型名列表。 */
  models: string;
  channelType: 'openai_compatible' | 'anthropic' | 'gemini' | 'zai';
  protocol?: string;
  noAuth: boolean;
  userAgent: string;
  proxy: WizardProxyDraft;
  templateKey?: string;
  headers?: Record<string, string>;
  extraBody?: Record<string, unknown>;
  extraBodyMode?: 'default' | 'override';
  imagesEditStyle?: 'multipart' | 'json';
};

/** 校验错误码 → 中文 i18n 键（参数在渲染处组装，避免拼接字符串进 t() 无法被词典命中）。 */
export const FIELD_ERROR_KEYS = {
  required: '请填写 {{label}}',
  maxLength: '{{label}} 长度超过上限（{{max}} 字符）',
  jsonObject: '{{label}} 必须是 JSON 对象',
  jsonEmpty: '{{label}} 的 JSON 对象不能为空',
  jsonInvalid: '{{label}} 不是有效的 JSON，请检查语法',
  anyOf: '以下凭证至少填写一项：{{keys}}',
} as const;

export type FieldErrorCode = keyof typeof FIELD_ERROR_KEYS;

/** 表单字段值校验：返回 `{ [fieldKey]: 错误码 }`（空对象 = 通过）；字段 label 由调用方组装。 */
export function validateBuiltinValues(
  fields: readonly BuiltinField[],
  values: Record<string, string>,
  manualAnyOf?: readonly string[],
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const f of fields) {
    const raw = values[f.key] ?? '';
    const value = raw.trim();
    if (!value) {
      if (f.required && !f.optional) errors[f.key] = 'required';
      continue;
    }
    if (f.maxLength && raw.length > f.maxLength) {
      errors[f.key] = 'maxLength';
      continue;
    }
    if (f.jsonExpand) {
      try {
        const parsed: unknown = JSON.parse(value);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          errors[f.key] = 'jsonObject';
        } else {
          const obj = parsed as Record<string, unknown>;
          const inner = obj.codearts_provider_credential;
          const target = inner && typeof inner === 'object' && !Array.isArray(inner)
            ? inner as Record<string, unknown> : obj;
          if (Object.keys(target).length === 0) errors[f.key] = 'jsonEmpty';
        }
      } catch {
        errors[f.key] = 'jsonInvalid';
      }
    }
  }
  if (manualAnyOf && manualAnyOf.length > 0) {
    const anyFilled = manualAnyOf.some(key => (values[key] ?? '').trim().length > 0);
    if (!anyFilled) errors.__anyOf__ = 'anyOf';
  }
  return errors;
}

/** 把表单值展开成扁平字符串键值对（jsonExpand 字段展开为顶层键；嵌套对象 JSON 字符串化）。 */
export function buildExpandedFields(
  fields: readonly BuiltinField[],
  values: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fields) {
    const value = (values[f.key] ?? '').trim();
    if (!value) continue;
    if (f.jsonExpand) {
      try {
        const parsed: unknown = JSON.parse(value);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const obj = parsed as Record<string, unknown>;
          const inner = obj.codearts_provider_credential;
          const sources: Array<Record<string, unknown>> =
            inner && typeof inner === 'object' && !Array.isArray(inner)
              ? [obj, inner as Record<string, unknown>] : [obj];
          for (const src of sources) {
            for (const [k, v] of Object.entries(src)) {
              if (k === 'codearts_provider_credential' || v === null || v === undefined) continue;
              if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = String(v);
              else out[k] = JSON.stringify(v);
            }
          }
          continue;
        }
      } catch {
        // 校验阶段已拦截；这里保底不抛未捕获异常
        continue;
      }
    }
    out[f.key] = value;
  }
  return out;
}

export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

export function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** 校验代理 URL（direct 不需要 URL；custom 必须是 http/https/socks5 URL）。 */
export function validateProxyDraft(proxy: WizardProxyDraft): string | undefined {
  if (proxy.mode !== 'custom') return undefined;
  const url = (proxy.url ?? '').trim();
  if (!url) return '请填写自定义代理地址';
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(parsed.protocol)) {
      return '代理地址协议需为 http / https / socks5';
    }
    return undefined;
  } catch {
    return '代理地址格式不正确（示例：http://127.0.0.1:7890）';
  }
}

/** 提交编排依赖（由组件用 `api.ts` 的真实函数注入；测试可传窄 fake）。 */
export type BuiltinSubmitDeps = {
  createAccount: (input: {
    provider: string; lock: PluginSourceMatch; preEnrollment?: PreEnrollment; tenant: string;
  }) => Promise<Account>;
  updateLabel: (account: Account, label: string) => Promise<Account>;
  /** 持久化 UA 与代理（默认调 api.ts 的 updateAccountConfig；测试可传窄 fake）。 */
  updateConfig?: (account: Account, patch: { userAgent?: string | null; proxy?: import('../configTypes').AccountProxyConfig }) => Promise<Account>;
  discoverMethods: (accountId: string, locale?: string) => Promise<unknown[]>;
  importCredential: (
    account: Account,
    source: {
      source: 'manual' | 'desktop' | 'file' | 'file_base64' | 'guest';
      methodIndex?: number;
      inputs?: Record<string, string>;
      authFileContent?: string;
      authFileB64?: string;
      authFileName?: string;
      bundlePassword?: string;
      guest?: boolean;
    },
  ) => Promise<Account>;
  startLogin: (
    account: Account,
    options: { methodIndex?: number; inputs?: Record<string, string>; mode?: string; locale?: string },
  ) => Promise<{ outcome: 'challenge' | 'authorized'; session?: Session; account?: Account }>;
  isLoginMethod: (value: unknown) => value is LoginMethodInfo;
  locale?: string;
};

export type BuiltinSubmitOutcome = {
  account: Account;
  /** imported/authorized = 凭据已提交或授权完成；challenge = 需继续完成登录挑战；created_needs_login = 已建号待手动授权。 */
  status: 'imported' | 'authorized' | 'challenge' | 'created_needs_login';
  session?: Session;
  /** 需要如实告知用户的附加说明（例如 UA/代理未持久化、字段名不匹配已转手动授权等）。 */
  notes: string[];
  diagnostic?: LoginDiagnostic;
};

export function isBuiltinMethodMatchedMethod(
  method: LoginMethodInfo,
  target: BuiltinAddMethod,
): boolean {
  if (method.unavailable_reason) return false;
  if (target.loginKind === 'manual-import' || target.loginKind === 'file-import') return method.kind === 'api';
  if (target.loginKind === 'desktop') return method.kind === 'desktop';
  if (target.loginKind === 'sms') return method.kind === 'sms';
  if (target.loginKind === 'web' || target.loginKind === 'oauth') return method.kind === 'oauth';
  // guest：优先 api/oauth
  return method.kind === 'api' || method.kind === 'oauth';
}

export async function executeBuiltinSubmission(
  deps: BuiltinSubmitDeps,
  payload: BuiltinSubmitPayload,
  target: BuiltinAddMethod,
): Promise<BuiltinSubmitOutcome> {
  if (!payload.lock) throw new Error('缺少已安装插件的原包来源，无法创建账号');
  const account = await deps.createAccount({
    provider: payload.provider,
    lock: payload.lock,
    ...(payload.preEnrollment ? { preEnrollment: payload.preEnrollment } : {}),
    tenant: payload.tenant ?? '',
  });

  const notes: string[] = [];
  let current = account;
  const name = payload.name.trim().slice(0, MAX_NAME_LENGTH);
  if (name) {
    try {
      current = await deps.updateLabel(current, name);
    } catch {
      notes.push('账号已创建，但备注名保存失败，可在账号设置里重新填写。');
    }
  }

  // 账号级 UA 与代理已通过 PATCH /:id 支持持久化：保存后把返回的 Account 作为后续登录的基线。
  const uaValue = payload.userAgent.trim();
  const proxyValue = payload.proxy.mode === 'direct'
    ? null
    : { mode: payload.proxy.mode, ...(payload.proxy.url ? { url: payload.proxy.url } : {}) } as import('../configTypes').AccountProxyConfig;
  if (uaValue || proxyValue) {
    try {
      const patch: { userAgent?: string | null; proxy?: import('../configTypes').AccountProxyConfig } = {};
      if (uaValue) patch.userAgent = uaValue;
      if (proxyValue) patch.proxy = proxyValue;
      if (deps.updateConfig) {
        current = await deps.updateConfig(current, patch);
      } else {
        const { updateAccountConfig } = await import('../api');
        current = await updateAccountConfig(new AbortController().signal, current, patch);
      }
    } catch {
      notes.push('账号已创建，但自定义 User-Agent 或代理保存失败，可在账号设置里重新配置。');
    }
  }

  // 保留文件回填后的用户编辑值（手动修改优先于原始解析值）
  const rawFields: Record<string, string> = payload.methodId === 'file' && payload.fileFields
    ? { ...payload.fileFields, ...payload.fields }
    : payload.fields;

  // 访客模式：优先走端到端 guest import，失败后回退到插件声明的登录方式
  if (target.loginKind === 'guest') {
    try {
      const imported = await deps.importCredential(current, {
        source: 'guest',
        guest: true,
        ...(payload.edition ? { inputs: { edition: payload.edition } } : {}),
      });
      return { account: imported, status: 'imported', notes };
    } catch (err) {
      notes.push('访客凭证直接换发未完成，将尝试按插件声明发起登录。');
      const status = (err as { status?: number })?.status;
      if (status === 404 || status === 405) {
        // continue to discoverMethods fallback
      }
    }
  }

  // desktop 导入：不需要 prompts，直接调 importCredential({ source: 'desktop' })
  if (target.loginKind === 'desktop') {
    try {
      const imported = await deps.importCredential(current, { source: 'desktop' });
      return { account: imported, status: 'imported', notes };
    } catch (err) {
      notes.push('插件桌面端凭据导入未完成，请在授权面板中继续。');
      return {
        account: current,
        status: 'created_needs_login',
        notes,
        diagnostic: { stage: 'desktop_import', summary: err instanceof Error ? err.message : undefined },
      };
    }
  }

  // 二进制凭证文件（如 KukuAI SQLite Cookies）或加密包（.zsb）：直传服务端文件导入端点
  if (target.loginKind === 'file-import' && (payload.authFileB64 || (payload.authFileContent && payload.bundlePassword))) {
    try {
      const imported = await deps.importCredential(current, {
        source: payload.authFileB64 ? 'file_base64' : 'file',
        ...(payload.authFileB64 ? { authFileB64: payload.authFileB64 } : {}),
        ...(payload.authFileContent ? { authFileContent: payload.authFileContent } : {}),
        ...(payload.fileName ? { authFileName: payload.fileName } : {}),
        ...(payload.bundlePassword ? { bundlePassword: payload.bundlePassword } : {}),
        inputs: rawFields,
      });
      return { account: imported, status: 'imported', notes };
    } catch (err) {
      notes.push('凭证文件导入失败，请核对文件格式、口令或插件状态。');
      return {
        account: current,
        status: 'created_needs_login',
        notes,
        diagnostic: { stage: 'file_import', summary: err instanceof Error ? err.message : undefined },
      };
    }
  }

  let rawMethods: unknown[] | null = null;
  let discoverErr: unknown;
  try {
    rawMethods = await deps.discoverMethods(current.id, deps.locale);
  } catch (err) {
    discoverErr = err;
  }
  const methods = rawMethods ? rawMethods.filter(deps.isLoginMethod).filter(m => !m.unavailable_reason) : [];
  const matched = methods.filter(m => isBuiltinMethodMatchedMethod(m, target));
  const requested = payload.declaredMethod;
  const candidates = requested ? matched.filter(m => m.method_index === requested.method_index &&
    m.kind === requested.kind && m.label === requested.label) : matched;
  // An index alone can be reused after discovery changes. Never send credentials
  // to an ambiguous method, or fall back to legacy login after an explicit choice.
  const chosen = candidates.length === 1 ? candidates[0] : undefined;
  if (!chosen && (requested || matched.length > 1)) {
    notes.push('请在下方授权面板选择插件声明的登录方式。');
    return { account: current, status: 'created_needs_login', notes };
  }
  if (!chosen) {
    // Legacy WASM plugins (e.g. WorkBuddy) may not implement admin.action("auth.methods").
    // Fall back directly to login.start (without methodIndex) or file import (without methodIndex).
    const legacy = (discoverErr as { code?: unknown } | null)?.code === 'unsupported';
    if (legacy && (target.loginKind === 'web' || target.loginKind === 'oauth')) {
      const inputs: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawFields)) if (v !== '') inputs[k] = v;
      if (name) inputs.name = name;
      if (payload.edition) inputs.edition = payload.edition;
      try {
        const result = await deps.startLogin(current, {
          inputs,
          ...(payload.browserMode ? { mode: payload.browserMode } : {}),
          ...(deps.locale ? { locale: deps.locale } : {}),
        });
        if (result.outcome === 'authorized') {
          return { account: result.account ?? current, status: 'authorized', notes };
        }
        return { account: result.account ?? current, status: 'challenge', session: result.session, notes };
      } catch (err) {
        notes.push('已创建账号并发起登录，但启动未完成，请在下方授权面板重试登录。');
        return {
          account: current,
          status: 'created_needs_login',
          notes,
          diagnostic: { stage: 'start_login', summary: err instanceof Error ? err.message : undefined },
        };
      }
    }
    if (legacy && target.loginKind === 'file-import' && payload.authFileContent) {
      try {
        const imported = await deps.importCredential(current, {
          source: 'file',
          authFileContent: payload.authFileContent,
          ...(payload.fileName ? { authFileName: payload.fileName } : {}),
          ...(payload.bundlePassword ? { bundlePassword: payload.bundlePassword } : {}),
          inputs: rawFields,
        });
        return { account: imported, status: 'imported', notes };
      } catch (err) {
        notes.push('凭证文件导入失败，请核对文件格式、口令或插件状态。');
        return {
          account: current,
          status: 'created_needs_login',
          notes,
          diagnostic: { stage: 'file_import', summary: err instanceof Error ? err.message : undefined },
        };
      }
    }
    if (discoverErr !== undefined) {
      notes.push('账号已创建，但暂时无法读取该插件声明的登录方式，请在下方授权面板重试。');
      return {
        account: current,
        status: 'created_needs_login',
        notes,
        diagnostic: { stage: 'discover_methods', summary: discoverErr instanceof Error ? discoverErr.message : undefined },
      };
    }
    notes.push('该插件当前未声明匹配的内置登录方式，请在下方授权面板选择插件声明的方式继续。');
    return { account: current, status: 'created_needs_login', notes };
  }

  if (target.loginKind === 'manual-import' || target.loginKind === 'file-import') {
    const prompts = chosen.prompts ?? [];
    let inputs: Record<string, string>;
    if (prompts.length > 0) {
      const keys = new Set(prompts.map(p => p.key));
      inputs = Object.fromEntries(Object.entries(rawFields).filter(([k]) => keys.has(k)));
      const missingRequired = prompts.filter(p => !p.optional && !inputs[p.key]);
      if (Object.keys(inputs).length === 0 || missingRequired.length > 0) {
        notes.push('内置表单字段与插件声明的必填输入不完全一致，请在下方按插件声明补充后导入。');
        return { account: current, status: 'created_needs_login', notes };
      }
    } else {
      inputs = rawFields;
    }
    try {
      const imported = await deps.importCredential(current, {
        source: 'manual', methodIndex: chosen.method_index, inputs,
      });
      return { account: imported, status: 'imported', notes };
    } catch (err) {
      notes.push('凭据导入被插件拒绝，请在下方授权面板核对插件声明的字段后重试。');
      return {
        account: current,
        status: 'created_needs_login',
        notes,
        diagnostic: { stage: 'manual_import', summary: err instanceof Error ? err.message : undefined },
      };
    }
  }

  // 网页 / OAuth / 短信 / 访客登录
  const inputs: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawFields)) if (v !== '') inputs[k] = v;
  if (name) inputs.name = name;
  if (payload.edition) inputs.edition = payload.edition;
  try {
    const result = await deps.startLogin(current, {
      methodIndex: chosen.method_index,
      inputs,
      ...(payload.browserMode ? { mode: payload.browserMode } : {}),
      ...(deps.locale ? { locale: deps.locale } : {}),
    });
    if (result.outcome === 'authorized') {
      return { account: result.account ?? current, status: 'authorized', notes };
    }
    return { account: result.account ?? current, status: 'challenge', session: result.session, notes };
  } catch (err) {
    notes.push('已创建账号并发起登录，但启动未完成，请在下方授权面板重试登录。');
    return {
      account: current,
      status: 'created_needs_login',
      notes,
      diagnostic: { stage: 'start_login', summary: err instanceof Error ? err.message : undefined },
    };
  }
}
