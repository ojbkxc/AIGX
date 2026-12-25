import { isLoginMethod, type LoginMethodInfo } from './types';
import { methodInputs } from './methodInputs';

/**
 * 「添加账号」第二步的**插件登录声明字段**（对照 A2A `add-account-configs.ts` 的
 * 字段种类取舍）。
 *
 * A2A 第二步按每家内置 `FieldSpec[]` 硬编码渲染（BDUSS/STOKEN、JWT、Cookie、refresh
 * token、UA、代理、短信……）。AIGX 没有内置表单：账号一律绑定已安装插件，字段由插件
 * 在 `login-methods` 里声明（`prompts[]`：text / select、secret、optional、default、
 * when 条件显隐）。这里把那份声明抽出来，用与 `LoginPanel` 完全相同的解析器
 * （`visiblePrompts` / `methodInputs`）解读，保证「向导里预览到的字段」和「真正授权时
 * 会提交的字段」是同一份口径，不会各写一份。
 *
 * A2A 的 UA / 代理 / 短信等字段 AIGX 数据模型里没有对应位置，不渲染——由
 * `unsupportedFeaturesOf` 在向导里如实说明。
 */

export type DeclaredField = {
  /** 提交时的字段名（= 插件声明的 prompt key）。 */
  key: string;
  label: string;
  placeholder: string;
  secret: boolean;
  required: boolean;
  /** 只有下拉时有值；其它为文本输入。 */
  options?: { value: string; label: string }[];
  /** 依赖的其它字段（`when` 条件），用于说明「此项仅在 … 时出现」。 */
  dependsOn?: string;
  defaultValue?: string;
};

export type DeclaredMethod = {
  kind: LoginMethodInfo['kind'];
  label: string;
  availability: 'available' | 'unavailable';
  reason?: string;
  instructions?: string;
  /** 只用「无 when 条件」的字段做静态预览；条件字段单独标出来。 */
  fields: DeclaredField[];
  /** 默认值就能填满、无需用户输入（向导据此不承诺「填完即可用」）。 */
  needsInput: boolean;
};

const UNSAFE = new Set(['__proto__', 'prototype', 'constructor']);

/** 只接受后端 `login-methods` 里形状合法的声明；坏形状跳过而不是猜。 */
export function declaredMethods(raw: unknown[]): LoginMethodInfo[] {
  return raw.filter((item): item is LoginMethodInfo => isLoginMethod(item))
    .filter(item => !UNSAFE.has(String(item.kind)) && typeof item.label === 'string');
}

/** 把一个登录方式的声明转成「向导里要渲染的字段」。 */
export function declaredMethodOf(method: LoginMethodInfo): DeclaredMethod {
  const prompts = method.prompts ?? [];
  const byKey = new Map(prompts.map(prompt => [prompt.key, prompt]));
  // 预览列出每个可选分支，实际登录表单仍仅提交当前可见字段。

  const fields: DeclaredField[] = [];
  for (const prompt of prompts) {
    if (UNSAFE.has(prompt.key)) continue;
    const control = prompt.when ? byKey.get(prompt.when.key) : undefined;
    const option = control?.options?.find(o => o.value === prompt.when?.value);
    if (prompt.when && (!control || control.secret || !option || control.when)) continue;
    const opLabel = prompt.when?.op === 'neq' ? ' ≠ ' : ' = ';
    fields.push({
      key: prompt.key,
      label: prompt.label,
      placeholder: prompt.placeholder,
      secret: prompt.secret,
      required: !prompt.optional,
      ...(prompt.options?.length ? { options: prompt.options } : {}),
      ...(control ? { dependsOn: control.label + (option ? opLabel + option.label : '') } : {}),
      ...(prompt.default !== undefined && !prompt.secret ? { defaultValue: prompt.default } : {}),
    });
  }
  // 空输入下 `methodInputs` 是否为 null = 用户至少还得填一项必填。
  const needsInput = methodInputs(method, {}) === null;
  return {
    kind: method.kind,
    label: method.label,
    availability: method.unavailable_reason ? 'unavailable' : 'available',
    ...(method.unavailable_reason ? { reason: method.unavailable_reason } : {}),
    ...(method.instructions ? { instructions: method.instructions } : {}),
    fields,
    needsInput,
  };
}

export function declaredMethodList(raw: unknown[]): DeclaredMethod[] {
  return declaredMethods(raw).map(declaredMethodOf);
}

/** 当前仍由运行环境或协议边界决定的能力说明（如 Web 网关无桌面内嵌窗口）。 */
export const UNSUPPORTED_FIELDS = [
  '桌面内嵌授权窗口（Web 端将在新标签页打开）',
] as const;
