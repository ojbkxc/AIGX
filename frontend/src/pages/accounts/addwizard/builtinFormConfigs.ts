/**
 * 内置 provider 添加表单配置表 —— 逐家对齐 A2A `add-account-configs.ts`
 * （含 `add-doubaowork-config.ts` / `add-provider-deepseek.ts` / `add-provider-monkeycode.ts` /
 * `add-provider-tabbit.ts` 拆出的配置，以及 `add-workbuddy-provider.tsx` 的 WorkBuddy 专用块）。
 *
 * 纯数据层：不依赖 JSX / 桥接 window。标签与说明文案保留 A2A 中文键（运行期走 t() 翻译）。
 */

export type FieldInputType = 'text' | 'password' | 'textarea' | 'select';

export type BuiltinFieldOption = { value: string; label: string };

export type BuiltinField = {
  /** 对应 A2A FieldSpec.key / 后端凭证字段名。 */
  name: string;
  /** 对应 A2A FieldSpec.key（保留同名字段方便对照）。 */
  key: string;
  label: string;
  secret?: boolean;
  /** required = !optional（A2A 缺省 optional 为假即必填； LobsterAI 等 fields 为空时不渲染手填字段）。 */
  required: boolean;
  optional?: boolean;
  type: FieldInputType;
  placeholder?: string;
  rows?: number;
  options?: BuiltinFieldOption[];
  defaultValue?: string;
  hint?: string;
  maxLength?: number;
  /** A2A jsonExpand：该字段是一整段 JSON，解析后把顶层键展开进凭证输入。 */
  jsonExpand?: boolean;
};

export type BuiltinMethodId = 'guest' | 'oauth' | 'sms' | 'web' | 'manual' | 'file' | 'desktop';

export type BuiltinAddMethod = {
  id: BuiltinMethodId;
  label: string;
  /** 手动表单按钮文案 / 网页登录按钮文案等。 */
  button?: string;
  hint?: string;
  /** manual / file 表单字段（name 备注名由通用底部区统一渲染，不在此重复）。 */
  fields?: BuiltinField[];
  /** A2A fileImport.accept（空串表示不过滤扩展名，如 KukuAI 的 SQLite Cookies）。 */
  accept?: string;
  /** A2A fileImport.binary：二进制文件（前端 JSON 无法直接解析，会如实报错提示）。 */
  binary?: boolean;
  /** 登录方式类别：manual-import（手动粘贴凭证）/ file-import（文件解析后按 manual 导入）/ web / oauth / sms / guest / desktop。 */
  loginKind: 'manual-import' | 'file-import' | 'web' | 'oauth' | 'sms' | 'guest' | 'desktop';
  /** 网页/ OAuth 打开方式选项（embedded / external）。 */
  modes?: Array<{ value: string; label: string }>;
  /** 不可用方式（如 qwenwork-intl 回调受限），展示但禁用点击。 */
  disabled?: boolean;
};

export type BuiltinProviderConfig = {
  provider: string;
  label: string;
  /** 归属第 1 步分段（Agent / Web），用于内置目录展示。 */
  family: 'agent' | 'web';
  addButton?: string;
  manualTitle?: string;
  manualNote?: string;
  webLogin?: { button: string; hint?: string; modes?: Array<{ value: string; label: string }>; note?: string; disabled?: boolean };
  smsLogin?: { note?: string };
  oauthLogin?: { title?: string; note?: string; modes?: Array<{ value: string; label: string }> };
  guestLogin?: { note?: string; button?: string };
  fileImport?: { accept: string; note: string; binary?: boolean };
  /** 这些字段至少填一个（如 ZCode 的 accessToken / jwt，Tabbit 的 cookie / token）。 */
  manualAnyOf?: string[];
  desktop?: boolean;
  desktopNote?: string;
  fields: BuiltinField[];
  methods: BuiltinAddMethod[];
};

/** 备注名上限（A2A MAX_NAME_LENGTH = 后端 truncate_chars(name, 100)）。 */
export const MAX_NAME_LENGTH = 100;
/** 普通标识字段长度上限（A2A MAX_IDENTITY_LENGTH）；长凭证（JWT / Cookie / JSON）放宽到 65536 防误截断。 */
export const MAX_IDENTITY_LENGTH = 256;
export const MAX_SECRET_LENGTH = 65536;

const EMBEDDED_EXTERNAL = [
  { value: 'embedded', label: '内嵌窗口（推荐）' },
  { value: 'external', label: '系统浏览器' },
];

const JSON_FILE = {
  accept: '.json,application/json',
  note: '选择包含该提供商凭证的 JSON 文件，或本软件导出的单账号 JSON 文件。导入后凭证保存在网关，可独立使用。',
};

const LONG_TOKEN_KEYS = new Set([
  'token', 'accessToken', 'refreshToken', 'cookie', 'session', 'pat', 'jwt', 'credentialJson', 'apiKey',
]);

function field(spec: {
  key: string;
  label: string;
  optional?: boolean;
  rows?: number;
  placeholder: string;
  secret?: boolean;
  jsonExpand?: boolean;
  type?: FieldInputType;
  options?: BuiltinFieldOption[];
  defaultValue?: string;
  maxLength?: number;
  hint?: string;
}): BuiltinField {
  const required = !spec.optional;
  const isLong = LONG_TOKEN_KEYS.has(spec.key) || spec.jsonExpand === true;
  const type: FieldInputType = spec.type ?? (spec.options ? 'select' : (spec.rows ? 'textarea' : (spec.secret ? 'password' : 'text')));
  return {
    name: spec.key,
    key: spec.key,
    label: spec.label,
    required,
    optional: !required,
    secret: spec.secret ?? (isLong || spec.key.toLowerCase().includes('secret') || spec.key === 'pat'),
    type,
    placeholder: spec.placeholder,
    ...(spec.rows ? { rows: spec.rows } : {}),
    ...(spec.options ? { options: spec.options } : {}),
    ...(spec.defaultValue !== undefined ? { defaultValue: spec.defaultValue } : {}),
    ...(spec.hint ? { hint: spec.hint } : {}),
    maxLength: spec.maxLength ?? (spec.key === 'name' ? MAX_NAME_LENGTH : isLong ? MAX_SECRET_LENGTH : MAX_IDENTITY_LENGTH),
    ...(spec.jsonExpand ? { jsonExpand: true } : {}),
  };
}

/** 去掉表单字段里的 name：备注名统一由 AddWizardExtras 提供，避免一个表单两个备注框。 */
function manualFields(fields: BuiltinField[]): BuiltinField[] {
  return fields.filter(item => item.key !== 'name');
}

type RawProviderSpec = Omit<BuiltinProviderConfig, 'fields' | 'methods'> & {
  fields: BuiltinField[];
};

function buildMethods(config: RawProviderSpec): BuiltinAddMethod[] {
  const methods: BuiltinAddMethod[] = [];
  if (config.guestLogin) {
    methods.push({
      id: 'guest', label: '访客模式（免登录）', loginKind: 'guest',
      button: config.guestLogin.button || '添加访客账号', hint: config.guestLogin.note, fields: [],
    });
  }
  if (config.oauthLogin) {
    methods.push({
      id: 'oauth', label: config.oauthLogin.title || '网页登录（Zai / Google）', loginKind: 'oauth',
      button: config.oauthLogin.title || '网页登录', hint: config.oauthLogin.note, fields: [],
      modes: config.oauthLogin.modes,
    });
  }
  if (config.smsLogin) {
    methods.push({
      id: 'sms', label: '手机验证码登录', loginKind: 'sms',
      button: '开始手机验证码登录', hint: config.smsLogin.note, fields: [],
    });
  }
  if (config.webLogin) {
    methods.push({
      id: 'web', label: '网页登录', loginKind: 'web',
      button: config.webLogin.button, hint: config.webLogin.note || config.webLogin.hint, fields: [],
      modes: config.webLogin.modes,
      ...(config.webLogin.disabled ? { disabled: true } : {}),
    });
  }
  // LobsterAI 等 fields 为空的 provider：A2A 不提供手填段（后端会拒绝粘贴凭证）。
  // QwenWork 等仅含备注名 name 的配置去掉 name 后同样不应生成空的「填写凭证」页签。
  const cleanedFields = manualFields(config.fields);
  if (cleanedFields.length > 0) {
    methods.push({
      id: 'manual', label: '填写凭证', loginKind: 'manual-import',
      button: config.addButton || '添加账号',
      hint: config.manualNote || config.manualTitle, fields: cleanedFields,
    });
  }
  if (config.fileImport) {
    methods.push({
      id: 'file', label: '导入凭证文件', loginKind: 'file-import',
      button: '导入凭证文件', hint: config.fileImport.note, fields: cleanedFields,
      accept: config.fileImport.accept, binary: config.fileImport.binary === true,
    });
  }
  if (config.desktop !== false) {
    methods.push({
      id: 'desktop', label: '导入桌面端登录态', loginKind: 'desktop',
      button: '导入桌面端登录态',
      hint: '直接读取并导入本机已登录桌面客户端的凭证（需插件支持桌面端导入）。',
      fields: [],
    });
  }
  return methods;
}

function makeConfig(spec: RawProviderSpec): BuiltinProviderConfig {
  const methods = buildMethods(spec);
  return {
    ...spec,
    fields: manualFields(spec.fields),
    ...(spec.manualAnyOf ? { manualAnyOf: spec.manualAnyOf } : {}),
    methods,
  };
}

const RACCOON = makeConfig({
  provider: 'raccoon', label: '小浣熊', family: 'agent',
  addButton: '添加小浣熊账号', manualTitle: '粘贴 token / refreshToken',
  manualNote: 'refreshToken 可选，填了到期可自动续期；两者都能从小浣熊客户端登录态文件里取到。',
  webLogin: { button: '打开网页登录', hint: '将在新标签页中打开授权页；完成后自动加入账号列表。', note: '在打开的官方登录页里完成登录，成功后自动加入账号列表。' },
  fileImport: { ...JSON_FILE, note: '选择小浣熊客户端的登录态文件 auth.json（~/.box-agent/config/auth.json）。导入后凭证直接落在网关、可独立使用。' },
  fields: [
    field({ key: 'token', label: 'token', rows: 3, placeholder: '粘贴 access_token（一长串 JWT）' }),
    field({ key: 'refreshToken', label: 'refreshToken', rows: 2, optional: true, placeholder: '可选' }),
    field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空则用凭证里的账号名' }),
  ],
});

const CATPAW = makeConfig({
  provider: 'catpaw', label: 'CatPaw', family: 'agent',
  manualNote: 'token 是登录态 Cookie；CatPaw 没有刷新机制，过期后需在客户端重新登录。',
  webLogin: { button: '打开 CatPaw 网页登录', modes: EMBEDDED_EXTERNAL, note: '用 CatPaw 账号完成登录（美团 passport），成功后自动加入账号列表。' },
  fileImport: { ...JSON_FILE, note: '选择 CatPaw 客户端的登录态文件 auth.json（~/.meituan-catpaw/auth.json）。导入后凭证直接落在网关。' },
  fields: [
    field({ key: 'token', label: 'token', rows: 3, placeholder: 'CatPaw 的 X-Passport-Token（登录态 Cookie）' }),
    field({ key: 'uid', label: 'uid', placeholder: '必填，CatPaw 账号标识' }),
    field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空则用登录名或 uid' }),
  ],
});

const AUTOCLAW = makeConfig({
  provider: 'autoclaw', label: 'AutoClaw 国内版', family: 'agent',
  manualNote: 'token 支持 enc: 前缀（Windows 上自动解密）。未填 refreshToken 无法自动续期。',
  smsLogin: { note: '用绑定的手机号登录：点「获取验证码」后填入即可。这是国内版官方唯一的登录方式。' },
  fileImport: JSON_FILE,
  fields: [
    field({ key: 'token', label: 'token', rows: 3, placeholder: '明文 JWT 或 auth.json 里的 enc: 加密值（自动解密）' }),
    field({ key: 'refreshToken', label: 'refreshToken', rows: 2, optional: true, placeholder: '没有则无法自动续期' }),
    field({ key: 'deviceId', label: 'deviceId', optional: true, placeholder: '可选，续期时带上' }),
    field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空则用 userId' }),
  ],
});

const AUTOCLAW_INTL = makeConfig({
  provider: 'autoclaw-intl', label: 'AutoClaw 国际版', family: 'agent',
  manualNote: '国际版与国内版账号体系独立，请填国际版的凭证。未填 refreshToken 无法自动续期。',
  oauthLogin: {
    title: '网页登录（Zai / Google）', note: '点按钮后先过一次滑块验证（官方风控），随后打开登录页，登录完成即自动添加账号。',
    modes: EMBEDDED_EXTERNAL,
  },
  fileImport: JSON_FILE,
  fields: [
    field({ key: 'token', label: 'token', rows: 3, placeholder: '明文 JWT（国际版账号的 access token）' }),
    field({ key: 'refreshToken', label: 'refreshToken', rows: 2, optional: true, placeholder: '没有则无法自动续期' }),
    field({ key: 'deviceId', label: 'deviceId', optional: true, placeholder: '可选，续期时带上' }),
    field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空则用 userId' }),
  ],
});

function qoderConfig(provider: string, label: string, site: string): BuiltinProviderConfig {
  return makeConfig({
    provider, label, family: 'agent',
    desktop: false,
    manualTitle: '使用个人访问令牌（PAT）',
    manualNote: `在 ${site} 的账号设置 → Integrations 生成 PAT（别填 Google / GitHub 的令牌）。当前版本：${label}，两个地区的账号与凭证不通用。`,
    webLogin: {
      button: '打开 Qoder 网页登录', modes: EMBEDDED_EXTERNAL,
      note: `打开官方授权页完成设备码授权，登录站点：${site}（${label}）。`,
    },
    fields: [
      field({ key: 'pat', label: 'Qoder PAT', rows: 3, placeholder: '粘贴 Qoder 个人访问令牌（pt-…）' }),
      field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空使用账号昵称或邮箱' }),
    ],
  });
}

function qwenworkConfig(provider: string, label: string, site: string, loginable: boolean): BuiltinProviderConfig {
  return makeConfig({
    provider, label, family: 'agent',
    desktop: false,
    webLogin: {
      button: loginable ? '打开千问办公网页登录' : '暂时无法登录', modes: EMBEDDED_EXTERNAL,
      disabled: !loginable,
      note: loginable
        ? `在打开的页面里登录（${site}）的账号，登录完成后会自动加入列表（当前版本：${label}）。两版的账号与凭证不通用。`
        : `当前版本暂时无法登录（${label}）：上游只接受它自己的官方回调地址，授权码回不到本机。`,
    },
    fields: [field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空使用账号名或邮箱' })],
  });
}

function clineConfig(provider: string, label: string, poolNote: string): BuiltinProviderConfig {
  return makeConfig({
    provider, label, family: 'agent',
    manualTitle: '填写凭证',
    manualNote: `refreshToken 可选，填了可自动续期；两者都能从客户端登录态文件取到。同一个 Cline 账号两个池都能用，这里归入 ${label}。`,
    webLogin: {
      button: '打开 Cline 授权页', modes: EMBEDDED_EXTERNAL,
      note: `打开授权页完成确认，账号自动加入 ${label}${poolNote}`,
    },
    fileImport: { ...JSON_FILE, note: `选择 Cline 客户端的登录态文件 providers.json（~/.cline/data/settings/providers.json）。这一条归入 ${label}。` },
    fields: [
      field({ key: 'accessToken', label: 'accessToken', rows: 3, placeholder: '粘贴 workos:… 开头的令牌（不带前缀也会自动补上）' }),
      field({ key: 'refreshToken', label: 'refreshToken', rows: 2, optional: true, placeholder: '可选，没有则无法自动续期' }),
      field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空使用账号姓名、邮箱或令牌指纹' }),
    ],
  });
}

function accioConfig(provider: string, label: string, site: string, siteNote: string): BuiltinProviderConfig {
  return makeConfig({
    provider, label, family: 'agent',
    manualTitle: '填写凭证',
    manualNote: `accessToken 是 Accio 的登录凭证（一长串不透明 token，不是 JWT）；refreshToken 可选，填了之后到期能自动续期。当前版本：${label}。${siteNote}`,
    webLogin: {
      button: '打开 Accio 登录页', modes: EMBEDDED_EXTERNAL,
      note: `打开 Accio 官方登录页（${site}）并用你的 Accio 账号登录：同机自动完成，远程面板按提示粘贴回调地址即可。`,
    },
    fields: [
      field({ key: 'accessToken', label: 'accessToken', rows: 3, placeholder: '粘贴 Accio 的 accessToken' }),
      field({ key: 'refreshToken', label: 'refreshToken', rows: 2, optional: true, placeholder: '可选，没有则无法自动续期' }),
      field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空使用账号昵称或邮箱' }),
    ],
  });
}

function zcodeConfig(provider: string, label: string, site: string): BuiltinProviderConfig {
  return makeConfig({
    provider, label, family: 'agent',
    desktop: false,
    manualTitle: '填写凭证',
    manualNote: `本家有两个互不替代的凭证，至少填一个：编码套餐 API Key 用于转发推理（${site}）与查询窗口限额；jwt（Coding Plan JWT）用于领取套餐与查询余额。`,
    webLogin: {
      button: '打开 ZCode 授权页', modes: EMBEDDED_EXTERNAL,
      note: `打开 ZCode 官方授权页并用你的账号登录。授权结果由 ZCode 服务端记录，网关自动取回凭证。`,
    },
    fileImport: JSON_FILE,
    manualAnyOf: ['accessToken', 'jwt'],
    fields: [
      field({ key: 'accessToken', label: '编码套餐 API Key', rows: 3, optional: true, placeholder: '用于转发；形如 apiKey.secret 两段点分' }),
      field({ key: 'jwt', label: 'Coding Plan JWT', rows: 3, optional: true, placeholder: '用于领取套餐与查询余额；不填则不能领取与查余额' }),
      field({ key: 'userId', label: '用户 ID', optional: true, placeholder: '可选；用于生成账号 id 与展示名' }),
      field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空自动生成' }),
    ],
  });
}

const CODEARTS = makeConfig({
  provider: 'codearts', label: 'CodeArts', family: 'agent',
  desktop: false,
  manualTitle: '粘贴登录凭据',
  manualNote: '整份粘贴官方插件落盘的凭据 JSON（形如 {"codearts_provider_credential":{…}}，铺平的也行）。必填：access_key_id、secret_access_key、security_token；要能自动续期必须连 refresh_token 与 oauth_context 一起粘。',
  webLogin: {
    button: '打开 CodeArts 授权页', modes: EMBEDDED_EXTERNAL,
    note: '打开华为云 CodeArts 的官方授权页登录：登录完成后官方页面会把浏览器带回网关的 /oauth/callback。远程面板可粘贴最终回调地址。',
  },
  fields: [
    field({
      key: 'credentialJson', label: '凭据 JSON', rows: 8, jsonExpand: true,
      placeholder: '{"codearts_provider_credential":{"access_key_id":"HSTA…","secret_access_key":"…","security_token":"…"}}',
    }),
    field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空使用凭据里的 user_name' }),
  ],
});

const TRAE = makeConfig({
  provider: 'trae', label: 'Trae', family: 'agent',
  desktop: false,
  manualTitle: '填写凭证',
  manualNote: 'accessToken 是 Trae 的 Cloud-IDE-JWT（三段点分），refreshToken 用于到期自动续期（一次一换，换发后旧的作废）。手工粘贴建议连同 machineId / deviceId 一起填。',
  webLogin: {
    button: '打开 Trae 授权页', modes: EMBEDDED_EXTERNAL,
    note: '打开 Trae 的官方授权页（trae.cn）登录：回调落在本机临时端口；Docker / 远程面板请按提示复制地址栏回调地址。',
  },
  fields: [
    field({ key: 'accessToken', label: 'accessToken', rows: 3, placeholder: 'Cloud-IDE-JWT（三段点分）' }),
    field({ key: 'refreshToken', label: 'refreshToken', rows: 2, optional: true, placeholder: '可选；填了才能到期自动续期' }),
    field({ key: 'uid', label: '用户 ID', optional: true, placeholder: '可选；用于去重与展示名' }),
    field({ key: 'machineId', label: 'machineId', optional: true, placeholder: '可选；UUID 形态，与凭据同生共死' }),
    field({ key: 'deviceId', label: 'deviceId', optional: true, placeholder: '可选；纯数字串（8–24 位）' }),
    field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空自动用昵称' }),
  ],
});

const LOOMY = makeConfig({
  provider: 'loomy', label: 'Loomy', family: 'agent',
  desktop: false,
  manualNote: '粘贴的是登录 session（同时是模型网关的 token）。Loomy 没有续期接口，session 有效期约 14 天。',
  smsLogin: { note: '用 Loomy 账号绑定的手机号登录：点「获取验证码」后填入即可。' },
  fileImport: JSON_FILE,
  fields: [
    field({ key: 'session', label: 'session', rows: 3, placeholder: '登录 session（一长串）' }),
    field({ key: 'userId', label: 'userId', optional: true, placeholder: '可选，讯飞侧 userid' }),
    field({ key: 'phone', label: '手机号', optional: true, placeholder: '可选，展示用' }),
    field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空则用脱敏手机号或 userId' }),
  ],
});

const KUKU = makeConfig({
  provider: 'kuku', label: 'KukuAI', family: 'agent',
  manualTitle: '粘贴 Cookie',
  manualNote: 'BDUSS 必填；请粘贴完整 Cookie（其中 PTOKEN 需保留，网关要用它换发业务会话令牌）。支持整段 Cookie 头、Cookie 编辑器 JSON 数组，或 {BDUSS, STOKEN} 对象。',
  webLogin: { button: '打开网页登录', note: '在打开的登录页里用百度账号登录 KukuAI 主站（手机验证码 / 扫码均可）。' },
  fileImport: {
    binary: true, accept: '',
    note: '支持选择 KukuAI 客户端的二进制 SQLite Cookies 文件（将通过 Base64 传给服务端安全解析），也可改用「填写凭证」粘贴完整 Cookie。',
  },
  fields: [
    field({ key: 'cookie', label: 'Cookie', rows: 3, placeholder: 'BDUSS=…; STOKEN=…（或 Cookie 编辑器导出的 JSON）' }),
    field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空则用账号 uk' }),
  ],
});

const COMMANDCODE = makeConfig({
  provider: 'commandcode', label: 'Command Code', family: 'agent',
  desktop: false,
  manualTitle: '粘贴 API Key',
  manualNote: '粘贴 Command Code 的 API Key（user_ 开头）。整行 / 带引号 / 带 Bearer 前缀粘贴均可。',
  fileImport: JSON_FILE,
  fields: [
    field({ key: 'apiKey', label: 'apiKey', rows: 3, placeholder: 'user_ 开头的 API Key（也可直接粘贴 Authorization: Bearer … 整行）' }),
    field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空则用 key 尾号' }),
  ],
});

const ANTIGRAVITY = makeConfig({
  provider: 'antigravity', label: 'Antigravity', family: 'agent',
  desktop: false,
  manualTitle: '粘贴 Google refresh token',
  manualNote: '粘贴 Antigravity 的 Google refresh token（以 1// 开头；直接粘贴含 refresh_token= 的整行也行）。',
  webLogin: { button: '打开 Antigravity 网页登录', modes: EMBEDDED_EXTERNAL, note: '在打开的登录页里登录 Google 账号（Antigravity 的授权页），授权完成后自动加入账号列表。' },
  fields: [
    field({ key: 'refreshToken', label: 'refreshToken', rows: 2, placeholder: '1// 开头的 Google refresh token（也可直接粘贴 refresh_token=… 整行）' }),
    field({ key: 'projectId', label: 'projectId', optional: true, placeholder: '可选（cloudaicompanionProject）：留空自动发现' }),
    field({ key: 'email', label: 'email', optional: true, placeholder: '可选：账号邮箱，用于展示与身份识别' }),
    field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空则用邮箱或令牌尾号' }),
  ],
});

const OFFICEACE = makeConfig({
  provider: 'officeace', label: 'OfficeAce 果办', family: 'agent',
  desktop: false,
  manualTitle: '粘贴网关凭据',
  manualNote: '从 OfficeAce 桌面端 models.json 或别的机器取 baseUrl 与 modelAppKey / modelAppSecret 贴进来。',
  webLogin: { button: '打开授权页', modes: EMBEDDED_EXTERNAL, note: '打开华为云授权页登录：登录完成后网关会自动轮询云端取回授权码并加入账号列表。' },
  fileImport: JSON_FILE,
  fields: [
    field({ key: 'baseUrl', label: '模型网关基址', placeholder: 'https://modelgw-…huaweicloud-agentarts.com/v2', secret: false }),
    field({ key: 'modelAppKey', label: '网关 Key', placeholder: 'model_app_key' }),
    field({ key: 'modelAppSecret', label: '网关 Secret', placeholder: 'model_app_secret' }),
    field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空用「OfficeAce 果办」' }),
  ],
});

const ORCATERM = makeConfig({
  provider: 'orcaterm', label: 'OrcaTerm', family: 'agent',
  manualTitle: '粘贴 accessToken',
  manualNote: '粘贴 OrcaTerm 的 OAuth accessToken（JWT，三段点分）。直接粘贴含 Bearer / ot_session= 的整行也行。',
  webLogin: { button: '打开网页登录', note: '在官方授权页里用微信扫码登录，扫码成功后自动加入账号列表。' },
  fileImport: { ...JSON_FILE, accept: '.json,.bin,application/json' },
  fields: [
    field({ key: 'accessToken', label: 'accessToken', rows: 3, placeholder: 'JWT（三段点分；也可直接粘贴 Bearer 整行或 data.bin 内容）' }),
    field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空则用账号昵称或 userId' }),
  ],
});

const CHATGLM = makeConfig({
  provider: 'chatglm', label: '智谱清言', family: 'web',
  manualTitle: '粘贴访问令牌',
  manualNote: '粘贴智谱清言的访问令牌（JWT，三段点分），或浏览器 Cookies 里 chatglm_token 的值。',
  guestLogin: {
    button: '添加访客账号',
    note: '不需要登录：换发一份访客凭证直接加入账号列表。注意：访客账号没有积分体系，积分/签到能力会跳过。',
  },
  fileImport: JSON_FILE,
  fields: [
    field({ key: 'accessToken', label: 'accessToken', rows: 3, placeholder: 'JWT（三段点分；也可直接粘贴 chatglm_token=… 整行）' }),
    field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空则用账号昵称' }),
  ],
});

function modelscopeConfig(provider: string, label: string, site: string): BuiltinProviderConfig {
  return makeConfig({
    provider, label, family: 'agent',
    desktop: false,
    manualTitle: '粘贴 API 令牌',
    manualNote: `粘贴 ModelScope 的 API 令牌（ms- 开头，在 ${site} 的「访问令牌」页获取）。国内站与国际站账号与令牌不通用。`,
    fileImport: JSON_FILE,
    fields: [
      field({ key: 'accessToken', label: 'accessToken', rows: 3, placeholder: 'ms- 开头的 API 令牌' }),
      field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空则用上游账号昵称' }),
    ],
  });
}

const ATOMCODE = makeConfig({
  provider: 'atomcode', label: 'AtomCode', family: 'agent',
  desktop: false,
  manualTitle: '粘贴令牌对',
  manualNote: '粘贴 AtomCode 的 accessToken 与 refreshToken。续期令牌建议填写——没有它账号无法自动续期。',
  webLogin: { button: '打开授权页', note: '打开 AtomGit 授权页登录：登录完成后网关会自动轮询取回令牌并加入账号列表。' },
  fileImport: JSON_FILE,
  fields: [
    field({ key: 'accessToken', label: '访问令牌', placeholder: 'access_token' }),
    field({ key: 'refreshToken', label: '续期令牌', optional: true, placeholder: 'refresh_token' }),
    field({ key: 'userId', label: '用户 ID', optional: true, placeholder: '可选，用于生成账号标识' }),
    field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空用「AtomCode」' }),
  ],
});

const LOBSTERAI = makeConfig({
  provider: 'lobsterai', label: 'LobsterAI', family: 'agent',
  desktop: false,
  webLogin: { button: '打开 LobsterAI 登录页', modes: EMBEDDED_EXTERNAL, note: '打开 LobsterAI（有道龙虾）的官方登录页并登录（回调在网关端口上，浏览器需与网关同机）。' },
  fields: [],
});

const DOUBAOWORK = makeConfig({
  provider: 'doubaowork', label: '豆包工作', family: 'web',
  desktop: false,
  manualTitle: '粘贴 Cookie',
  manualNote: '粘贴 www.doubao.com 的完整 Cookie（必须含 sessionid），也支持 Cookie JSON 数组或对象。',
  webLogin: { button: '打开网页登录', note: '在豆包官方页面完成登录后，请使用「填写凭证」粘贴完整 Cookie（浏览器面板无法直接读取其它站点 Cookie）。' },
  fileImport: { ...JSON_FILE, note: '选择包含 Cookie 的 JSON 对象，或导出的单账号 JSON 文件。' },
  fields: [
    field({ key: 'cookie', label: 'Cookie', rows: 5, placeholder: 'sessionid=…; sessionid_ss=…; ttwid=…' }),
    field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空则用账号昵称' }),
  ],
});

const DEEPSEEK_WEB = makeConfig({
  provider: 'deepseek-web', label: 'DeepSeek 网页', family: 'web',
  desktop: false,
  manualTitle: '粘贴网页访问令牌',
  manualNote: '在 chat.deepseek.com 登录后，从 Local Storage 复制 userToken 的 value。Cookie 可选。这里不接受收费 API Key。',
  fileImport: JSON_FILE,
  fields: [
    field({ key: 'accessToken', label: '网页访问令牌', rows: 3, placeholder: 'chat.deepseek.com 的 userToken.value，不是收费 API Key' }),
    field({ key: 'cookie', label: '网页 Cookie', rows: 3, optional: true, placeholder: '官方网页正常登录后的 Cookie；风控时请手动更新' }),
    field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空自动生成' }),
  ],
});

function tabbitConfig(provider: string, label: string, site: string, sms: boolean): BuiltinProviderConfig {
  return makeConfig({
    provider, label, family: 'web',
    desktop: false,
    manualTitle: '粘贴网页登录凭证',
    manualNote: `在 ${site} 登录后复制 token 与 user_id，或直接粘贴 Cookie。Cookie 与登录 JWT 至少填一项。`,
    ...(sms ? { smsLogin: { note: '用绑定的手机号登录：点「获取验证码」，收到短信后填入即可。' } } : {}),
    fileImport: { accept: '.json,.txt,text/plain,application/json', note: '选择包含 Cookie / JWT 的 JSON 或文本文件；也可以直接粘贴到表单。' },
    manualAnyOf: ['cookie', 'token'],
    fields: [
      field({ key: 'cookie', label: '网页 Cookie', rows: 3, optional: true, placeholder: 'token=…; user_id=…（也可粘贴整段 Cookie）' }),
      field({ key: 'token', label: '登录 JWT', rows: 3, optional: true, placeholder: '只拿到 JWT 时填这里；Cookie 里有 token 可留空' }),
      field({ key: 'unlockPro', label: '解锁 Premium', optional: true, placeholder: '默认开启；填 0 关闭', secret: false }),
      field({ key: 'clientVersion', label: '客户端版本', optional: true, placeholder: '留空使用默认版本', secret: false }),
      field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空自动生成' }),
    ],
  });
}

function monkeycodeConfig(provider: string, label: string, site: string): BuiltinProviderConfig {
  return makeConfig({
    provider, label, family: 'agent',
    desktop: false,
    manualTitle: '粘贴 session cookie',
    manualNote: `粘贴 ${site} 的 monkeycode_ai_session cookie 值（整段 Cookie 也可以）。无续期接口，约 30 天过期。`,
    webLogin: { button: '打开网页登录', note: '自动读取登录态仅限桌面端；浏览器面板请登录官网后粘贴 session。' },
    fields: [
      field({ key: 'session', label: 'session', rows: 3, placeholder: 'monkeycode_ai_session 的值（也可直接粘贴整段 Cookie）' }),
      field({ key: 'imageId', label: '任务镜像 id', optional: true, placeholder: '可选：留空则自动发现', secret: false }),
      field({ key: 'name', label: '备注名', optional: true, placeholder: '可选，留空则用上游账号名' }),
    ],
  });
}

/** WorkBuddy 专用块（add-workbuddy-provider.tsx）：账号版本（国内/国际）+ 网页 / 文件导入 / 桌面端导入。 */
const WORKBUDDY = makeConfig({
  provider: 'workbuddy', label: 'WorkBuddy', family: 'agent',
  manualTitle: 'WorkBuddy 网页登录',
  webLogin: { button: '打开 WorkBuddy 网页登录', modes: EMBEDDED_EXTERNAL, note: '完成登录后自动加入账号列表。国内版与国际版是两家独立 provider。' },
  fileImport: {
    accept: '.info,.json,application/json',
    note: '选择官方客户端的登录态凭证文件（workbuddy-desktop.info / workbuddy-desktop-ai.info）或 wb2api 导出的账号 JSON（嵌套 / 扁平形均可）。',
  },
  fields: [
    field({ key: 'accessToken', label: 'accessToken', rows: 3, optional: true, placeholder: '粘贴 WorkBuddy access token（或在凭证文件中导入）' }),
  ],
});

/** A2A BUILTIN_CONFIGS 全量 33 家 + WorkBuddy 专用块，共 34 项。 */
export const BUILTIN_FORM_CONFIGS: BuiltinProviderConfig[] = [
  RACCOON,
  CATPAW,
  AUTOCLAW,
  AUTOCLAW_INTL,
  qoderConfig('qoder', 'Qoder 中国版', 'qoder.com.cn'),
  qoderConfig('qoder-intl', 'Qoder 国际版', 'qoder.com'),
  qwenworkConfig('qwenwork', '千问办公国内版', 'qwenwork.cn', true),
  qwenworkConfig('qwenwork-intl', '千问办公国际版', 'qwenwork.ai', false),
  clineConfig('cline-free', 'Cline Free', '（免费额度池）'),
  clineConfig('cline-pass', 'Cline Pass', '（订阅池）'),
  accioConfig('accio', 'Accio 国际版', 'www.accio.com', '国际版与国内版账号凭证不通用'),
  accioConfig('accio-cn', 'Accio 国内版', 'www.accio-ai.com', '国内站与国际站不是同一站'),
  zcodeConfig('zcode', 'ZCode 国内版', 'open.bigmodel.cn'),
  zcodeConfig('zcode-intl', 'ZCode 国际版', 'api.z.ai'),
  CODEARTS,
  TRAE,
  LOOMY,
  KUKU,
  monkeycodeConfig('monkeycode', 'MonkeyCode 国内版', 'monkeycode-ai.com'),
  monkeycodeConfig('monkeycode-intl', 'MonkeyCode 国际版', 'monkeycode-ai.net'),
  COMMANDCODE,
  ANTIGRAVITY,
  OFFICEACE,
  ORCATERM,
  CHATGLM,
  modelscopeConfig('modelscope', 'ModelScope 国内版', 'modelscope.cn'),
  modelscopeConfig('modelscope-intl', 'ModelScope 国际版', 'modelscope.ai'),
  ATOMCODE,
  LOBSTERAI,
  DOUBAOWORK,
  DEEPSEEK_WEB,
  tabbitConfig('tabbit', 'Tabbit 国内版', 'web.tabbit.com', true),
  tabbitConfig('tabbit-intl', 'Tabbit 国际版', 'web.tabbit.ai', false),
  WORKBUDDY,
];

/** 与 A2A 同名的别名导出（方便对照测试与调用方）。 */
export const BUILTIN_CONFIGS = BUILTIN_FORM_CONFIGS;

export const ADD_METHODS: Array<{ id: BuiltinMethodId; label: string }> = [
  { id: 'guest', label: '访客模式（免登录）' },
  { id: 'oauth', label: '网页登录（Zai / Google）' },
  { id: 'sms', label: '手机验证码登录' },
  { id: 'web', label: '网页登录' },
  { id: 'manual', label: '填写凭证' },
  { id: 'file', label: '导入凭证文件' },
  { id: 'desktop', label: '导入桌面端登录态' },
];

/** 常见别名 / 插件 id 归一：如 `deepseek` → `deepseek-web`，`agent2api-wasm-codearts` → `codearts`。 */
const PROVIDER_ALIASES: Record<string, string> = {
  deepseek: 'deepseek-web',
  'deepseek-chat': 'deepseek-web',
  'workbuddy-intl': 'workbuddy',
  'workbuddy-cn': 'workbuddy',
  'workbuddy-ai': 'workbuddy',
  'catpaw-web': 'catpaw',
  'qwen-work': 'qwenwork',
};

export function builtinConfigOf(providerId: string | undefined): BuiltinProviderConfig | undefined {
  if (!providerId) return undefined;
  const raw = providerId.trim();
  if (!raw) return undefined;
  const direct = BUILTIN_FORM_CONFIGS.find(item => item.provider === raw);
  if (direct) return direct;
  const alias = PROVIDER_ALIASES[raw];
  if (alias) return BUILTIN_FORM_CONFIGS.find(item => item.provider === alias);
  // AIGX 插件 id 常带 `agent2api-wasm-` 前缀（见 ProviderIcon.tsx 的归一规则）
  const stripped = raw.replace(/^agent2api-wasm-/, '');
  if (PROVIDER_ALIASES[stripped]) {
    return BUILTIN_FORM_CONFIGS.find(item => item.provider === PROVIDER_ALIASES[stripped]);
  }
  return BUILTIN_FORM_CONFIGS.find(item => item.provider === stripped);
}

export function methodsOf(config: BuiltinProviderConfig): BuiltinAddMethod[] {
  return config.methods;
}

export const manualTitleOf = (config: BuiltinProviderConfig): string => config.manualTitle || '填写凭证添加';

export const maxLengthOf = (item: BuiltinField): number =>
  item.maxLength ?? (item.key === 'name' ? MAX_NAME_LENGTH : MAX_IDENTITY_LENGTH);
