/**
 * 任务脚本模板与单文件序列化/解析（对齐 A2A `task-plugins-types.ts` 的
 * `templateLoginCheckin` / `templateWebWatch` / `serializeTaskPluginFile` /
 * `parseTaskPluginFileLocal`）。
 *
 * 纯函数、无副作用：种子模板只在编辑器打开时本地生成，不安装、不审批、
 * 不创建任务；`serializeTaskPluginFile` 只输出界面声明与脚本体，不含任务
 * 参数、密钥或运行结果。
 */
import type { TaskPlugin, TaskPluginField } from '../../api/taskPlugins';

/** `/api/task-plugins/parse` result plus a renderable seed plugin for the editor. */
export type ParsedScriptResult = {
  plugin: TaskPlugin;
  rawScript: string;
};

export const TASK_SINGLE_FILE_HEADER = '@agent2api-task-plugin';

type TemplateSeed = Pick<
  TaskPlugin,
  | 'id'
  | 'name'
  | 'description'
  | 'version'
  | 'icon'
  | 'defaultCron'
  | 'defaultTimezone'
  | 'defaultTimeout'
  | 'domains'
  | 'declaresNotify'
  | 'declaresCaptcha'
  | 'fields'
  | 'actions'
  | 'statusFields'
> & { scriptBody: string };

function fallbackPlugin(seed: TemplateSeed): TaskPlugin {
  return fallbackWithBody(seed, {
    id: seed.id,
    name: seed.name,
    description: seed.description,
    version: seed.version,
    icon: seed.icon,
    defaultCron: seed.defaultCron,
    defaultTimezone: seed.defaultTimezone,
    defaultTimeout: seed.defaultTimeout,
    domains: seed.domains,
    declaresNotify: seed.declaresNotify,
    declaresCaptcha: seed.declaresCaptcha,
    fields: seed.fields,
    actions: seed.actions,
    statusFields: seed.statusFields,
    archiveSha256: '',
    moduleSha256: '',
    runtimeReady: false,
    notifyChannel: 'not_configured',
    captchaChannel: 'not_configured',
    source: 'template',
  });
}

function seedId(prefix: string): string {
  return `${prefix}-${Date.now().toString().slice(-4)}`;
}

/** 脚本体不放进 `TaskPlugin` 载荷（不跨 API 边界），只随编辑器草稿挂在模块内。 */
const scriptBodyByPlugin = new WeakMap<TaskPlugin, string>();

function withScriptBody(plugin: TaskPlugin, body: string): TaskPlugin {
  scriptBodyByPlugin.set(plugin, body);
  return plugin;
}

/** 读回种子模板 / `serializeTaskPluginFile` / 本地解析携带的脚本体。 */
export function taskScriptBody(plugin: TaskPlugin): string {
  return scriptBodyByPlugin.get(plugin) ?? '';
}

function fallbackWithBody(seed: TemplateSeed, plugin: TaskPlugin): TaskPlugin {
  return withScriptBody(plugin, seed.scriptBody);
}

/** 账密登录 + 每日签到种子模板（与 A2A `templateLoginCheckin` 同口径）。 */
export function templateLoginCheckin(): TaskPlugin {
  return fallbackPlugin({
    id: seedId('login-checkin'),
    name: '账密登录与定时签到',
    description: '先通过表单输入账号密码点击登录保存凭证，随后按计划每日自动执行签到并在失败时发通知。',
    version: '0.1.0',
    icon: '',
    defaultCron: '0 9 * * *',
    defaultTimezone: 'Asia/Shanghai',
    defaultTimeout: 30,
    domains: ['httpbin.org'],
    declaresNotify: true,
    declaresCaptcha: false,
    fields: [
      { key: 'account', label: '账号 / 邮箱', type: 'text', placeholder: '输入登录账号', description: '', required: true, secret: false, group: 'basic', defaultValue: null, min: null, max: null, unit: '', options: [], when: null },
      { key: 'password', label: '登录密码', type: 'password', placeholder: '加密保存，不随插件导出', description: '', required: true, secret: true, group: 'basic', defaultValue: null, min: null, max: null, unit: '', options: [], when: null },
      { key: 'notifyOnSuccess', label: '签到成功后发送通知', type: 'switch', placeholder: '', description: '', required: false, secret: false, group: 'advanced', defaultValue: false, min: null, max: null, unit: '', options: [], when: null },
    ],
    actions: [
      { id: 'login', label: '登录并保存凭证', variant: 'default', placement: 'footer', attachToField: null, confirm: null, cooldownSeconds: null },
      { id: 'check', label: '检测当前状态', variant: 'outline', placement: 'footer', attachToField: null, confirm: null, cooldownSeconds: null },
      { id: 'logout', label: '清除登录态', variant: 'destructive', placement: 'footer', attachToField: null, confirm: '确认清除当前任务保存的加密凭证？', cooldownSeconds: null },
    ],
    statusFields: [
      { key: 'authState', label: '登录状态' },
      { key: 'lastCheckin', label: '最近签到' },
    ],
    scriptBody: [
      '// 按钮点击入口：处理登录、检测状态、退出登录',
      "export async function onAction(action, ctx) {",
      "  if (action === 'login') {",
      '    if (!ctx.form.account || !ctx.form.password) {',
      "      throw new Error('请先填写账号和密码');",
      '    }',
      "    const res = await ctx.http.postJson('https://httpbin.org/post', {",
      '      account: ctx.form.account,',
      '      digest: ctx.crypto.sha256(ctx.form.password),',
      '    });',
      "    const token = ctx.crypto.sha256(ctx.form.account + ':' + Date.now()).slice(0, 24);",
      "    await ctx.storage.set('token', token);",
      "    ctx.log('登录接口响应成功，来源 IP：' + (res.origin || '未知'));",
      '    return {',
      "      message: '登录成功，凭证已加密保存',",
      "      level: 'success',",
      "      status: { authState: '已登录', lastCheckin: '尚未签到' },",
      '    };',
      '  }',
      "  if (action === 'check') {",
      "    const token = await ctx.storage.get('token');",
      '    return {',
      "      message: token ? '当前存在有效凭证' : '尚未登录，请先点击登录',",
      "      level: token ? 'success' : 'warning',",
      "      status: { authState: token ? '已登录' : '未登录' },",
      '    };',
      '  }',
      "  if (action === 'logout') {",
      "    await ctx.storage.delete('token');",
      '    return {',
      "      message: '已清除登录凭证',",
      "      level: 'info',",
      "      status: { authState: '未登录' },",
      '    };',
      '  }',
      '}',
      '',
      '// 定时任务主入口：读取加密凭证执行每日签到',
      'export async function onSchedule(ctx) {',
      "  const token = await ctx.storage.get('token');",
      '  if (!token) {',
      "    await ctx.notify.send('签到提醒', '凭证缺失，请前往重新登录');",
      "    throw new Error('尚未登录，请先配置账号密码并点击登录');",
      '  }',
      "  const res = await ctx.http.get('https://httpbin.org/get', {",
      "    headers: { Authorization: 'Bearer ' + token },",
      '  });',
      "  ctx.log('定时签到完成，HTTP ' + res.status);",
      '  if (ctx.form.notifyOnSuccess) {',
      "    await ctx.notify.send('定时签到成功', '账号 ' + (ctx.form.account || '') + ' 今日已完成签到');",
      '  }',
      '  return {',
      "    message: '今日签到完成',",
      "    status: { authState: '已登录', lastCheckin: new Date().toLocaleTimeString() },",
      '  };',
      '}',
    ].join('\n'),
  });
}

/** 网页变动监控通知种子模板（与 A2A `templateWebWatch` 同口径）。 */
export function templateWebWatch(): TaskPlugin {
  return fallbackPlugin({
    id: seedId('web-watch'),
    name: '网页变动监控通知',
    description: '定时拉取目标页面内容，匹配关键词或内容变化后自动推送系统通知。',
    version: '0.1.0',
    icon: '',
    defaultCron: '*/30 * * * *',
    defaultTimezone: 'Asia/Shanghai',
    defaultTimeout: 30,
    domains: ['httpbin.org'],
    declaresNotify: true,
    declaresCaptcha: false,
    fields: [
      { key: 'url', label: '目标地址', type: 'text', placeholder: 'https://httpbin.org/json', description: '', required: true, secret: false, group: 'basic', defaultValue: 'https://httpbin.org/json', min: null, max: null, unit: '', options: [], when: null },
      { key: 'keyword', label: '关注关键词', type: 'text', placeholder: '输入要检测的文字', description: '', required: true, secret: false, group: 'basic', defaultValue: 'slideshow', min: null, max: null, unit: '', options: [], when: null },
      { key: 'onlyOnChange', label: '仅在状态变化时推送', type: 'switch', placeholder: '', description: '', required: false, secret: false, group: 'basic', defaultValue: true, min: null, max: null, unit: '', options: [], when: null },
    ],
    actions: [
      { id: 'test_fetch', label: '立即抓取测试', variant: 'default', placement: 'footer', attachToField: null, confirm: null, cooldownSeconds: null },
      { id: 'test_notify', label: '发送测试通知', variant: 'outline', placement: 'footer', attachToField: null, confirm: null, cooldownSeconds: null },
    ],
    statusFields: [
      { key: 'matchState', label: '检测结果' },
    ],
    scriptBody: [
      'export async function onAction(action, ctx) {',
      "  if (action === 'test_notify') {",
      "    const res = await ctx.notify.send('监控通道测试', '监控地址：' + ctx.form.url);",
      "    return { message: res.sent ? '测试通知已发送' : '未发送通知：' + (res.reason || '请检查系统通知配置') };",
      '  }',
      '  return onSchedule(ctx);',
      '}',
      '',
      'export async function onSchedule(ctx) {',
      '  const text = await ctx.http.getText(ctx.form.url);',
      '  const hit = text.includes(ctx.form.keyword);',
      "  const prev = await ctx.storage.get('lastHit');",
      "  ctx.log('抓取长度 ' + text.length + ' 字符，命中关键词：' + (hit ? '是' : '否'));",
      "  if (hit && (!ctx.form.onlyOnChange || prev !== 'yes')) {",
      "    await ctx.notify.send('网页变动提醒', '页面命中关键词：' + ctx.form.keyword);",
      '  }',
      "  await ctx.storage.set('lastHit', hit ? 'yes' : 'no');",
      '  return {',
      "    message: hit ? '已命中关键词' : '暂未命中关键词',",
      "    status: { matchState: hit ? '已命中' : '未命中' },",
      '  };',
      '}',
    ].join('\n'),
  });
}

function compactField(field: TaskPluginField): Record<string, unknown> {
  const out: Record<string, unknown> = { key: field.key, label: field.label, type: field.type };
  if (field.placeholder) out.placeholder = field.placeholder;
  if (field.description) out.description = field.description;
  if (field.required) out.required = true;
  if (field.secret) out.secret = true;
  if (field.group && field.group !== 'basic') out.group = field.group;
  if (field.defaultValue !== undefined && field.defaultValue !== null) out.defaultValue = field.defaultValue;
  if (field.min !== null && field.min !== undefined) out.min = field.min;
  if (field.max !== null && field.max !== undefined) out.max = field.max;
  if (field.unit) out.unit = field.unit;
  if (Array.isArray(field.options) && field.options.length > 0) out.options = field.options;
  if (field.when) out.when = field.when;
  return out;
}

/** 单文件 `.js`：JSON 声明块 + 脚本体（唯一导出格式，供导出/分享/导入）。 */
export function serializeTaskPluginFile(plugin: TaskPlugin): string {
  const header = {
    id: plugin.id,
    name: plugin.name,
    version: plugin.version,
    description: plugin.description,
    icon: plugin.icon,
    defaultCron: plugin.defaultCron,
    defaultTimezone: plugin.defaultTimezone,
    defaultTimeout: plugin.defaultTimeout,
    permissions: {
      domains: plugin.domains,
      notify: plugin.declaresNotify,
      captcha: Boolean(plugin.declaresCaptcha),
    },
    fields: plugin.fields.map(compactField),
    actions: plugin.actions,
    statusFields: plugin.statusFields,
  };
  return `/* ${TASK_SINGLE_FILE_HEADER}\n${JSON.stringify(header, null, 2)}\n*/\n\n${taskScriptBody(plugin)}`;
}

/** 编辑器本地回退解析：后端 `/parse` 不可用时只做头部 JSON 的容错读取。 */
export function parseTaskPluginFileLocal(
  raw: string,
  fallback: TaskPlugin,
): { plugin: TaskPlugin; error?: string } {
  // 头部声明块以「含 @agent2api-task-plugin 的 /* 开头、后接 *\/ 独占一行的结束行」为界；
  // JSON 字符串里本身可能含 `*\/`（例如注释文案），所以只在行首匹配结束标记。
  const start = raw.indexOf('/*');
  if (start < 0) {
    return {
      plugin: withScriptBody({ ...fallback }, raw),
      error: '未找到 /* @agent2api-task-plugin ... */ 头部声明块',
    };
  }
  const opener = raw.slice(start + 2).replace(/^\s*/, '');
  if (!opener.startsWith('@agent2api-task-plugin')) {
    return {
      plugin: withScriptBody({ ...fallback }, raw),
      error: '未找到 /* @agent2api-task-plugin ... */ 头部声明块',
    };
  }
  const rest = opener.slice('@agent2api-task-plugin'.length);
  const closeMatch = rest.match(/\n\s*\*\//);
  if (!closeMatch || closeMatch.index === undefined) {
    return {
      plugin: withScriptBody({ ...fallback }, raw),
      error: '未找到 /* @agent2api-task-plugin ... */ 头部声明块',
    };
  }
  try {
    const meta = JSON.parse(rest.slice(0, closeMatch.index).trim()) as Record<string, unknown>;
    const closeTag = start + 2 + (opener.length - rest.length) + closeMatch.index + closeMatch[0].length;
    const body = raw.slice(closeTag).replace(/^\s*\n/, '');
    const perms = (meta.permissions && typeof meta.permissions === 'object'
      ? meta.permissions
      : {}) as Record<string, unknown>;
    const next = pluginFromHeader(meta, perms, body, fallback);
    return { plugin: next };
  } catch (cause) {
    return {
      plugin: fallback,
      error: cause instanceof Error ? cause.message : '头部 JSON 解析失败',
    };
  }
}

function pluginFromHeader(
  meta: Record<string, unknown>,
  perms: Record<string, unknown>,
  body: string,
  fallback: TaskPlugin,
): TaskPlugin {
  const str = (value: unknown, fb: string): string =>
    typeof value === 'string' && value.trim() ? value.trim() : fb;
  const next: TaskPlugin = {
    ...fallback,
    id: str(meta.id, fallback.id).toLowerCase(),
    name: str(meta.name, fallback.name),
    version: str(meta.version, fallback.version),
    description: typeof meta.description === 'string' ? meta.description : fallback.description,
    icon: typeof meta.icon === 'string' ? meta.icon : fallback.icon,
    defaultCron: typeof meta.defaultCron === 'string' ? meta.defaultCron : fallback.defaultCron,
    defaultTimezone: typeof meta.defaultTimezone === 'string' ? meta.defaultTimezone : fallback.defaultTimezone,
    defaultTimeout: typeof meta.defaultTimeout === 'number' ? meta.defaultTimeout : fallback.defaultTimeout,
    domains: Array.isArray(perms.domains)
      ? perms.domains.filter((item): item is string => typeof item === 'string')
      : fallback.domains,
    declaresNotify: typeof perms.notify === 'boolean' ? perms.notify : fallback.declaresNotify,
    declaresCaptcha: typeof perms.captcha === 'boolean' ? perms.captcha : fallback.declaresCaptcha,
    fields: Array.isArray(meta.fields) ? (meta.fields as TaskPluginField[]) : fallback.fields,
    actions: Array.isArray(meta.actions) ? (meta.actions as TaskPlugin['actions']) : fallback.actions,
    statusFields: Array.isArray(meta.statusFields)
      ? (meta.statusFields as TaskPlugin['statusFields'])
      : fallback.statusFields,
  };
  return withScriptBody(next, body);
}

export const TASK_FIELD_TYPE_LABELS: Array<{ value: TaskPluginField['type']; label: string }> = [
  { value: 'text', label: '单行文本' },
  { value: 'password', label: '密码 / 密钥（加密）' },
  { value: 'textarea', label: '多行文本' },
  { value: 'number', label: '数字' },
  { value: 'switch', label: '开关' },
  { value: 'select', label: '下拉单选' },
  { value: 'segmented', label: '分段切换' },
  { value: 'multiselect', label: '多选下拉' },
];
