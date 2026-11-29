/**
 * 「添加账号」弹窗的各家表单配置（逐字移植自 Agent2API 的 add-account-configs.ts，
 * 按 AIGX 的 provider 目录与凭证形态收敛：同一家只保留一个 provider id）。
 *
 * 只放数据、不放 JSX：弹窗组件（components/AddAccountDialog.tsx）按这张表渲染
 * 手填字段、登录方式与说明；新增一家供应商时只改这里。
 *
 * 国内/国际「合并在一个框里」的一家（WorkBuddy）用 `editions` 表达：卡只出现
 * 一次，档位在提交时解析成真实 provider id；`hideCard` 标记的子项不进卡片列表
 * （对齐 Agent2API 的 WorkBuddyBlock / workbuddyProviderId）。其余地区的
 * intl 变体（autoclaw/qoder/accio/zcode/monkeycode）上游也是分开两张卡。
 */

export type AddMethodId = 'web' | 'sms' | 'manual' | 'paste' | 'file' | 'guest' | 'oauth';

export interface AddField {
  /** 表单草稿里的键（也是展示顺序） */
  key: string;
  label: string;
  /** 多行文本（凭据整串） */
  rows?: number;
  optional?: boolean;
  placeholder?: string;
  /**
   * 这一格落到账号请求体的哪个位置：
   * - credential：`api_key`（登录态型供应商的 Cookie / JWT / API Key）
   * - name：备注名
   * - base_url：上游地址
   * - header：额外请求头里的同名头（如 Trae 的 X-Uid）
   */
  target?: 'credential' | 'name' | 'base_url' | 'header';
  /** target=header 时的请求头名（缺省用 key） */
  header?: string;
  /** 整段是 JSON：提交时逐键并进请求体（CodeArts 的凭据就是这种形态） */
  json?: boolean;
}

/**
 * 同一张卡内的「账号版本」档位（对齐 Agent2API WorkBuddyBlock 的版本分段）：
 * 卡只出现一次，提交时才把选中档位解析成真实 provider id。
 */
export interface ProviderEdition {
  /** 该档位对应的真实 provider id（落账号时用） */
  id: string;
  label: string;
  /** 该档位的官方登录页（覆盖 `web.url`） */
  url?: string;
  note?: string;
  hint?: string;
  button?: string;
}

export interface ProviderAddConfig {
  provider: string;
  label: string;
  /**
   * 工厂生成的文案 key 里带 {{label}} / {{site}} 等占位符时的插值参数。
   * 值本身也是 i18n key（如「国际版」「（订阅池…）」），渲染端先 t() 再插值。
   */
  params?: Record<string, string>;
  /**
   * 卡内版本分段（如 WorkBuddy 的 国内版/国际版）。有值时该卡在供应商列表里
   * **只出现一次**，具体 provider 由选中档位决定（见 `effectiveProvider`）。
   */
  editions?: ProviderEdition[];
  /** 仅作为某个 editions 的子项存在，不在供应商列表里单独出现 */
  hideCard?: boolean;
  /** 手填段标题 */
  manualTitle: string;
  /** 手填段说明（纯文本，避免 dangerouslySetInnerHTML） */
  manualNote: string;
  /** 手填段主按钮文案 */
  addButton: string;
  /** 露出的添加方式（按顺序渲染成分段） */
  methods: AddMethodId[];
  fields: AddField[];
  web?: {
    note: string;
    button: string;
    /** 官方登录页（远程网关收不到本机回调，登录完成后回填凭证） */
    url: string;
    hint?: string;
    /** 该家支持把浏览器地址栏里的回调地址粘回网关换取凭证 */
    callback?: boolean;
  };
  sms?: {
    note: string;
  };
  /** 凭证文件导入（#22 file 段说明）：声明后「添加方式」追加「凭证文件」——
   *  选择 JSON/文本文件 → 内容填进粘贴域 → 走既有校验链（后端 #23 结论：
   *  前端解析 + 既有创建端点，无独立端点） */
  fileImport?: { note: string };
  /** 访客模式（#22 guest 段）：后端 #23 结论——AIGX 无 guest/access 端点
   *  （上游在闭源插件里，不猜测实现），形态=指引 + 粘贴访客令牌走既有链 */
  guest?: { note: string };
  /** 网页授权（#22 oauth 段）：指引打开官方授权页 + 粘贴 accessToken
   *  （上游 OauthLoginConfig 的 modes 就是粘贴字段；网页语境无滑块桥） */
  oauth?: { title?: string; note: string; url?: string; button?: string };
}

/** 通用 API Key 型供应商（非登录态）没有独立配置，按 provider 元数据兜底 */
const SESSION_ADD_CONFIGS: Record<string, ProviderAddConfig> = {
  workbuddy: {
    provider: 'workbuddy',
    label: 'WorkBuddy',
    manualTitle: '填写凭证',
    manualNote:
      'accessToken 是官方客户端的登录令牌（形如一长串 JWT）。国内版（WorkBuddy）与国际版（WorkBuddy AI）是两套独立账号，凭证不通用，用上面的「账号版本」切换后分别添加。',
    addButton: '添加 WorkBuddy 账号',
    // 国内 / 国际合并在同一张卡：入口只此一处，选中档位在提交时解析成
    // `workbuddy` / `workbuddy-intl`（对齐 Agent2API WorkBuddyBlock 的「账号版本」）
    editions: [
      { id: 'workbuddy', label: '国内版', url: 'https://www.workbuddy.cn/' },
      { id: 'workbuddy-intl', label: '国际版', url: 'https://www.workbuddy.ai/' },
    ],
    methods: ['web', 'manual'],
    web: {
      note:
        '打开官方登录页并完成登录。远程网关收不到浏览器回调，登录成功后请把客户端登录态里的 accessToken 复制到「填写凭证」；本机部署也可以用客户端凭证文件导入。',
      button: '打开 WorkBuddy 登录页',
      url: 'https://www.workbuddy.cn/',
      hint: '登录完成后回到本弹窗，切到「填写凭证」粘贴 accessToken',
    },
    fields: [
      {
        key: 'accessToken',
        label: 'accessToken',
        rows: 3,
        target: 'credential',
        placeholder: '粘贴 WorkBuddy 的 accessToken（auth.accessToken）',
      },
      {
        key: 'name',
        label: '备注名',
        optional: true,
        target: 'name',
        placeholder: '可选，留空则用凭证里的账号名',
      },
    ],
  },
  xiaohuanxiong: {
    provider: 'xiaohuanxiong',
    label: '小浣熊',
    manualTitle: '粘贴 token / refreshToken',
    manualNote:
      'refreshToken 可选，填了到期可自动续期；两者都能从小浣熊客户端登录态文件（~/.box-agent/config/auth.json）里取到。',
    addButton: '添加小浣熊账号',
    methods: ['web', 'manual'],
    web: {
      note:
        '打开小浣熊官方登录页完成登录。远程网关收不到浏览器回调，登录成功后请把客户端登录态里的 token 复制到「填写凭证」。',
      button: '打开小浣熊登录页',
      url: 'https://xiaohuanxiong.com/',
      hint: '登录完成后回到本弹窗，切到「填写凭证」粘贴 token',
      callback: true,
    },
    fields: [
      {
        key: 'token',
        label: 'token',
        rows: 3,
        target: 'credential',
        placeholder: '粘贴 access_token（一长串 JWT）',
      },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空则用凭证里的账号名' },
    ],
  },
  catpaw: {
    provider: 'catpaw',
    label: 'CatPaw',
    manualTitle: '填写凭证',
    manualNote: 'token 是登录态 Cookie（X-Passport-Token）；CatPaw 没有刷新机制，过期后需在客户端重新登录。',
    addButton: '添加 CatPaw 账号',
    methods: ['web', 'manual'],
    web: {
      note:
        '打开 CatPaw 官方登录页（美团 passport）完成登录。远程网关收不到浏览器回调，登录成功后请把 X-Passport-Token 复制到「填写凭证」。',
      button: '打开 CatPaw 登录页',
      url: 'https://catpaw.meituan.com/',
      hint: '登录完成后回到本弹窗，切到「填写凭证」粘贴 token',
    },
    fields: [
      {
        key: 'token',
        label: 'token',
        rows: 3,
        target: 'credential',
        placeholder: 'CatPaw 的 X-Passport-Token（登录态 Cookie）',
      },
      { key: 'uid', label: 'uid', optional: true, target: 'header', header: 'x-uid', placeholder: '可选，CatPaw 账号标识' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空则用登录名或 uid' },
    ],
  },
  cline: {
    provider: 'cline',
    label: 'Cline',
    manualTitle: '填写凭证',
    manualNote:
      'accessToken 形如 workos:…（不带前缀也会自动补上）；refreshToken 可选，填了可自动续期。两者都能从 Cline 客户端登录态文件（~/.cline/data/settings/providers.json）取到。',
    addButton: '添加 Cline 账号',
    methods: ['web', 'manual'],
    web: {
      note:
        '打开 Cline 官方授权页完成设备授权（授权页给出的一次性代码在浏览器里确认即可）。远程网关无法代替浏览器确认，完成后请把 accessToken 复制到「填写凭证」。',
      button: '打开 Cline 授权页',
      url: 'https://app.cline.bot/',
      hint: '授权完成后回到本弹窗，切到「填写凭证」粘贴 accessToken',
    },
    fields: [
      {
        key: 'accessToken',
        label: 'accessToken',
        rows: 3,
        target: 'credential',
        placeholder: '粘贴 workos:… 开头的令牌（不带前缀也会自动补上）',
      },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空使用账号姓名或令牌指纹' },
    ],
  },
  qoder: {
    provider: 'qoder',
    label: 'Qoder',
    manualTitle: '使用个人访问令牌（PAT）',
    manualNote:
      '在 Qoder 账号设置 → Integrations 生成 PAT（别填 Google / GitHub 的令牌）。中国版与国际版的账号与凭证不通用。COSY 签名由网关自动完成。',
    addButton: '添加 Qoder 账号',
    methods: ['web', 'manual'],
    web: {
      note:
        '打开 Qoder 官方授权页完成设备码授权。远程网关无法自动接收授权结果，完成后请把 accessToken 复制到「填写凭证」。',
      button: '打开 Qoder 授权页',
      url: 'https://qoder.com/',
      hint: '授权完成后回到本弹窗，切到「填写凭证」粘贴访问令牌',
    },
    fields: [
      { key: 'pat', label: 'Qoder PAT', rows: 3, target: 'credential', placeholder: '粘贴 Qoder 个人访问令牌（pt-…）' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空使用账号昵称或邮箱' },
    ],
  },
  accio: {
    provider: 'accio',
    label: 'Accio',
    manualTitle: '填写凭证',
    manualNote:
      'accessToken 是 Accio 的登录凭证（一长串不透明 token，不是 JWT）；refreshToken 可选，填了之后到期能自动续期。国际版与国内版是两套独立账号，凭证不通用。',
    addButton: '添加 Accio 账号',
    methods: ['web', 'manual'],
    web: {
      note:
        '打开 Accio 官方登录页完成登录。远程网关收不到浏览器回调，登录成功后请把 accessToken 复制到「填写凭证」。',
      button: '打开 Accio 登录页',
      url: 'https://www.accio.com/',
      hint: '登录完成后回到本弹窗，切到「填写凭证」粘贴 accessToken',
      callback: true,
    },
    fields: [
      { key: 'accessToken', label: 'accessToken', rows: 3, target: 'credential', placeholder: '粘贴 Accio 的 accessToken' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空使用账号昵称或邮箱' },
    ],
  },
  zcode: {
    provider: 'zcode',
    label: 'ZCode',
    manualTitle: '填写凭证',
    manualNote:
      '两个互不替代的凭证，按你要用的功能填，至少填一个：编码套餐 API Key 用于转发推理（打 open.bigmodel.cn）；jwt 用于领取套餐与查询余额。国内版与国际版是两套独立账号与套餐。',
    addButton: '添加 ZCode 账号',
    methods: ['web', 'manual'],
    web: {
      note:
        '打开 ZCode 官方授权页完成授权。远程网关无法自动取回授权结果，完成后请把编码套餐 API Key 复制到「填写凭证」。',
      button: '打开 ZCode 授权页',
      url: 'https://zcode.z.ai/',
      hint: '授权完成后回到本弹窗，切到「填写凭证」粘贴 API Key',
    },
    fields: [
      {
        key: 'accessToken',
        label: '编码套餐 API Key',
        rows: 3,
        target: 'credential',
        placeholder: '用于转发；形如 apiKey.secret 两段点分（不填则这个账号不能转发）',
      },
      { key: 'jwt', label: 'Coding Plan JWT', rows: 3, optional: true, placeholder: '用于领取套餐与查询余额；不填则这个账号不能领取与查余额' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空自动生成' },
    ],
  },
  codearts: {
    provider: 'codearts',
    label: '华为 CodeArts',
    manualTitle: '粘贴登录凭据',
    manualNote:
      '整份粘贴官方插件 / CLIProxyAPI 落盘的凭据 JSON（形如 {"codearts_provider_credential":{…}}，铺平的也行）。必填：access_key_id、secret_access_key、security_token；要能自动续期，必须连 refresh_token 与 oauth_context 一起粘。临时凭据约一小时到期，缺这半块就续不回来，只能重新登录。',
    addButton: '添加 CodeArts 账号',
    methods: ['web', 'manual'],
    web: {
      note:
        '打开华为云 CodeArts 官方授权页登录。登录完成后浏览器会跳回网关自己的 /oauth/callback；网关跑在另一台机器上时收不到回调，请把地址栏里的最终回调地址（含 code）复制到「填写凭证」旁的说明里按提示换取，或改用整份凭据 JSON 粘贴。',
      button: '打开 CodeArts 授权页',
      url: 'https://devcloud.huaweicloud.com/',
      hint: '远程部署时把地址栏回调地址复制回来，按提示处理',
      callback: true,
    },
    fields: [
      {
        key: 'credentialJson',
        label: '凭据 JSON',
        rows: 8,
        json: true,
        target: 'credential',
        placeholder:
          '{"codearts_provider_credential":{"access_key_id":"HSTA…","secret_access_key":"…","security_token":"…","expires_at":"…","refresh_token":"eyJ…","oauth_context":{…}}}',
      },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空使用凭据里的 user_name' },
    ],
  },
  trae: {
    provider: 'trae',
    label: 'Trae',
    manualTitle: '填写凭证',
    manualNote:
      'accessToken 是 Trae 的 Cloud-IDE-JWT（三段点分）。手工粘贴时请连 machineId / deviceId 一起填：上游把它们与登录时上传的设备公钥绑在一起判设备，凭空换一对会撞 2xxxx 那族设备绑定拒绝。',
    addButton: '添加 Trae 账号',
    methods: ['web', 'manual'],
    web: {
      note:
        '打开 Trae SOLO 官方授权页并用你的 Trae 账号登录。授权完成后官方页面会跳回本机的一个临时端口；远程网关收不到回调，请把地址栏里的回调地址或登录态令牌复制到「填写凭证」。',
      button: '打开 Trae 授权页',
      url: 'https://www.trae.cn/',
      hint: '远程部署时把地址栏回调地址复制回来，或粘贴 accessToken',
      callback: true,
    },
    fields: [
      { key: 'accessToken', label: 'accessToken', rows: 3, target: 'credential', placeholder: 'Cloud-IDE-JWT（三段点分）' },
      { key: 'uid', label: '用户 ID', optional: true, target: 'header', header: 'x-uid', placeholder: '可选；用于去重与展示名' },
      { key: 'machineId', label: 'machineId', optional: true, target: 'header', header: 'x-machine-id', placeholder: '可选；UUID 形态，与凭据同生共死' },
      {
        key: 'deviceId',
        label: 'deviceId',
        optional: true,
        target: 'header',
        header: 'x-device-id',
        placeholder: '可选；纯数字串（上游只收 8–24 位数字）',
      },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空自动用昵称' },
    ],
  },
  loomy: {
    provider: 'loomy',
    label: 'Loomy',
    manualTitle: '填写凭证',
    manualNote:
      '粘贴的是登录 session（同时是模型网关的 token）。Loomy 没有续期接口，session 有效期约 14 天，过期后重新登录即可。也可以用上面的「手机验证码登录」直接发码登录。',
    addButton: '添加 Loomy 账号',
    methods: ['sms', 'manual'],
    sms: {
      note: '用 Loomy 账号绑定的手机号登录：点「获取验证码」后填入即可。这是本家最省事的入口。',
    },
    fields: [
      { key: 'session', label: 'session', rows: 3, target: 'credential', placeholder: '登录 session（一长串）' },
      { key: 'userId', label: 'userId', optional: true, placeholder: '可选，讯飞侧 userid' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空则用脱敏手机号或 userId' },
    ],
  },
  kuku: {
    provider: 'kuku',
    label: 'KukuAI',
    manualTitle: '粘贴 Cookie',
    manualNote:
      'BDUSS 必填；请粘贴完整 Cookie（其中 PTOKEN 必须保留，网关要用它向百度换发 KukuAI 业务会话令牌）。支持整段 Cookie 头、Cookie 编辑器导出的 JSON 数组，或 {BDUSS, STOKEN} 对象。KukuAI 没有刷新机制，登录态过期后重新粘贴即可。',
    addButton: '添加 KukuAI 账号',
    methods: ['web', 'manual'],
    web: {
      note:
        '打开 KukuAI 主站用百度账号登录（手机验证码 / 扫码均可）。远程网关读不到浏览器 Cookie，登录成功后请从浏览器开发者工具复制完整 Cookie，粘贴到「填写凭证」。',
      button: '打开 KukuAI 登录页',
      url: 'https://kuku.baidu.com/',
      hint: '登录完成后把完整 Cookie 粘贴到「填写凭证」',
    },
    fields: [
      {
        key: 'cookie',
        label: 'Cookie',
        rows: 3,
        target: 'credential',
        placeholder: 'BDUSS=…; STOKEN=…（或 Cookie 编辑器导出的 JSON）',
      },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空则用账号 uk' },
    ],
  },
  monkeycode: {
    provider: 'monkeycode',
    label: 'MonkeyCode',
    manualTitle: '粘贴 session cookie',
    manualNote:
      '粘贴网页登录态 cookie monkeycode_ai_session 的值（在浏览器里复制整段 Cookie 直接粘贴也行，网关会自己剥出值）。MonkeyCode 没有续期接口：session 有效期约 30 天（硬限制），过期后重新登录网页、再粘贴一次即可。',
    addButton: '添加 MonkeyCode 账号',
    methods: ['web', 'manual'],
    web: {
      note:
        '打开 MonkeyCode 主站登录。远程网关读不到浏览器 Cookie，登录成功后请复制 monkeycode_ai_session 的值粘贴到「填写凭证」。',
      button: '打开 MonkeyCode 登录页',
      url: 'https://monkeycode-ai.com/',
      hint: '登录完成后把 session cookie 粘贴到「填写凭证」',
    },
    fields: [
      {
        key: 'session',
        label: 'session',
        rows: 3,
        target: 'credential',
        placeholder: 'monkeycode_ai_session 的值（也可直接粘贴整段 Cookie）',
      },
      {
        key: 'imageId',
        label: '任务镜像 id',
        optional: true,
        placeholder: '可选：发起对话必需，留空则由网关从该账号已有任务里自动发现',
      },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空则用上游返回的账号名或账号 id' },
    ],
  },
  commandcode: {
    provider: 'commandcode',
    label: 'Command Code',
    manualTitle: '粘贴 API Key',
    manualNote:
      '粘贴 Command Code 的 API Key（user_ 开头；从官方 CLI 的 ~/.commandcode/auth.json 或网页 studio 获取）。整行 / 带引号 / 带 Bearer 前缀地粘都行，网关会自己剥成裸 key。key 不过期、也没有续期接口，失效后重新获取即可。',
    addButton: '添加 Command Code 账号',
    methods: ['manual'],
    fields: [
      {
        key: 'apiKey',
        label: 'apiKey',
        rows: 3,
        target: 'credential',
        placeholder: 'user_ 开头的 API Key（也可直接粘贴 Authorization: Bearer … 整行）',
      },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空则用 key 尾号' },
    ],
  },
  antigravity: {
    provider: 'antigravity',
    label: 'Antigravity',
    manualTitle: '粘贴 Google refresh token',
    manualNote:
      '粘贴 Antigravity 的 Google refresh token（以 1// 开头；直接粘贴含 refresh_token= 的整行也行）。refresh token 不会过期，access token 到期由网关自动续期。',
    addButton: '添加 Antigravity 账号',
    methods: ['web', 'manual'],
    web: {
      note:
        '在打开的窗口里登录 Google 账号（Antigravity 的授权页）。远程网关收不到 loopback 回调，授权完成后请把 refresh token 粘贴到「填写凭证」。',
      button: '打开 Antigravity 网页登录',
      url: 'https://antigravity.google/',
      hint: '授权完成后回到本弹窗，切到「填写凭证」粘贴 refresh token',
      callback: true,
    },
    fields: [
      {
        key: 'refreshToken',
        label: 'refreshToken',
        rows: 2,
        target: 'credential',
        placeholder: '1// 开头的 Google refresh token（也可直接粘贴 refresh_token=… 整行）',
      },
      { key: 'projectId', label: 'projectId', optional: true, placeholder: '可选（cloudaicompanionProject）：留空由网关自动发现' },
      { key: 'email', label: 'email', optional: true, placeholder: '可选：账号邮箱，用于展示与身份识别' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空则用邮箱或令牌尾号' },
    ],
  },
  officeace: {
    provider: 'officeace',
    label: 'OfficeAce 果办',
    manualTitle: '粘贴网关凭据',
    manualNote:
      '从别的机器（或 OfficeAce 桌面端 models.json）取三项贴进来：模型网关基址（baseUrl，形如 https://modelgw-…/v2）与 modelAppKey / modelAppSecret。这三项就能转发（网关凭据不过期）。',
    addButton: '添加 OfficeAce 账号',
    methods: ['web', 'manual'],
    web: {
      note:
        '打开华为云授权页登录。登录完成后网关会自动轮询云端取回授权码（不需要装 OfficeAce 桌面端，也无需手工回填回调地址）。远程网关无法自动登录时，请把网关凭据粘贴到「填写凭证」。',
      button: '打开授权页',
      url: 'https://www.huaweicloud.com/',
      hint: '登录完成后回到本弹窗等待自动完成（无需粘贴回调地址）',
    },
    fields: [
      { key: 'baseUrl', label: '模型网关基址', target: 'base_url', placeholder: 'https://modelgw-…huaweicloud-agentarts.com/v2' },
      { key: 'modelAppKey', label: '网关 Key', placeholder: 'model_app_key' },
      { key: 'modelAppSecret', label: '网关 Secret', placeholder: 'model_app_secret' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空用「OfficeAce 果办」' },
    ],
  },
  orcaterm: {
    provider: 'orcaterm',
    label: 'OrcaTerm',
    manualTitle: '粘贴 accessToken',
    manualNote:
      '粘贴 OrcaTerm 的 OAuth accessToken（JWT，三段点分；从桌面客户端 data.bin 或 Web 版 Cookie ot_session 获取）。直接粘贴含 Bearer / ot_session= 的整行也行，网关会自己剥成裸 token。添加后由网关自动续期（上游有续期接口）。',
    addButton: '添加 OrcaTerm 账号',
    methods: ['web', 'manual'],
    web: {
      note:
        '在打开的官方 Web 控制台里用微信扫码登录（窗口会自动弹出登录面板；若没有，点左下角头像 → 立即登录）。远程网关读不到浏览器 Cookie，登录成功后请把 ot_session / accessToken 粘贴到「填写凭证」。',
      button: '打开 OrcaTerm 控制台',
      url: 'https://orcaterm.cloud.tencent.com/',
      hint: '扫码完成后把 ot_session / accessToken 粘贴到「填写凭证」',
    },
    fields: [
      {
        key: 'accessToken',
        label: 'accessToken',
        rows: 3,
        target: 'credential',
        placeholder: 'JWT（三段点分；也可直接粘贴 Bearer 整行或 data.bin 内容）',
      },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空则用账号昵称或 userId' },
    ],
  },
  autoclaw: {
    provider: 'autoclaw',
    label: 'AutoClaw 国内版',
    manualTitle: '填写凭证',
    manualNote:
      'token 支持 enc: 前缀（Windows 上自动解密）。未填 refreshToken 无法自动续期。国内版官方唯一登录方式是手机验证码；远程网关没有短信通道，请在客户端登录后粘贴 token。',
    addButton: '添加 AutoClaw 账号',
    methods: ['manual'],
    fields: [
      {
        key: 'token',
        label: 'token',
        rows: 3,
        target: 'credential',
        placeholder: '明文 JWT 或 auth.json 里的 enc: 加密值（自动解密）',
      },
      { key: 'refreshToken', label: 'refreshToken', rows: 2, optional: true, placeholder: '没有则无法自动续期' },
      { key: 'deviceId', label: 'deviceId', optional: true, placeholder: '可选，续期时带上' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空则用 userId' },
    ],
  },
  // AutoClaw 国际版（autoglm-api.autoglm.ai）：与国内版同一套协议与签名指纹，
  // 只有站点不同；账号体系独立，凭证不通用。
  'autoclaw-intl': {
    provider: 'autoclaw-intl',
    label: 'AutoClaw 国际版',
    manualTitle: '填写凭证',
    manualNote:
      '国际版与国内版账号体系独立，请填国际版的凭证。未填 refreshToken 无法自动续期。',
    addButton: '添加 AutoClaw 国际版账号',
    methods: ['manual', 'oauth', 'file'],
    // 网页授权（上游 oauthLogin：国际版唯一登录方式，Zai/Google）。上游点按钮
    // 会先过阿里云滑块（桌面桥 ui/autoclaw-oauth.js），网页语境没有该桥——
    // 如实指引：在官方登录页过滑块并登录后，把 accessToken 粘回本弹窗。
    oauth: {
      note:
        '国际版官方唯一的登录方式是网页授权（Zai / Google）。流程：打开官方登录页 → 完成一次阿里云滑块验证（官方风控）→ 选择 Zai 或 Google 登录 → 从客户端 data.bin 或登录响应里复制 accessToken 粘贴进来。网页弹窗无法替你过滑块，授权页操作完成后回到这里粘贴。',
      url: 'https://autoglm-api.autoglm.ai/',
      button: '打开 AutoClaw 国际版登录页',
    },
    fileImport: { note: '选择官方插件 / CLIProxyAPI 落盘的凭据 JSON（整段含 refreshToken/oauth_context 可自动续期），读入后走粘贴校验链。' },
    fields: [
      { key: 'token', label: 'token', rows: 3, target: 'credential', placeholder: '国际版账号的 access token（明文 JWT）' },
      { key: 'refreshToken', label: 'refreshToken', rows: 2, optional: true, placeholder: '没有则无法自动续期' },
      { key: 'deviceId', label: 'deviceId', optional: true, placeholder: '可选，续期时带上' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空则用 userId' },
    ],
  },
};

/**
 * 拆家的两家（Cline 两池 / WorkBuddy 两地）与几个地区伴生家（Qoder / Accio /
 * ZCode / MonkeyCode）的配置由工厂生成 —— 表单逐字相同，只有 label / 站点提示
 * 不同。与 Agent2API 的 `clineForm` / `qoderForm` / `zcodeForm` 同一手法。
 */
function clineForm(provider: string, label: string, poolNote: string): ProviderAddConfig {
  return {
    provider,
    label,
    params: { label, poolNote },
    manualTitle: '填写凭证',
    manualNote: 'accessToken 形如 workos:…（不带前缀也会自动补上）；refreshToken 可选，填了可自动续期。两者都能从 Cline 客户端登录态文件（~/.cline/data/settings/providers.json）取到。同一个 Cline 账号两个池都能用，这里归入 {{label}}{{poolNote}}。',
    addButton: '添加 {{label}} 账号',
    methods: ['web', 'manual'],
    web: {
      note:
        '打开 Cline 官方授权页完成设备授权（授权页给出的一次性代码在浏览器里确认即可）。远程网关无法代替浏览器确认，完成后请把 accessToken 复制到「填写凭证」。',
      button: '打开 Cline 授权页',
      url: 'https://app.cline.bot/',
      hint: '授权完成后回到本弹窗，切到「填写凭证」粘贴 accessToken',
    },
    fields: [
      { key: 'accessToken', label: 'accessToken', rows: 3, target: 'credential', placeholder: '粘贴 workos:… 开头的令牌（不带前缀也会自动补上）' },
      { key: 'refreshToken', label: 'refreshToken', rows: 2, optional: true, placeholder: '可选，没有则无法自动续期' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空使用账号姓名或令牌指纹' },
    ],
  };
}

function qoderForm(provider: string, label: string, site: string): ProviderAddConfig {
  return {
    provider,
    label,
    params: { label, site },
    manualTitle: '使用个人访问令牌（PAT）',
    manualNote: '在 {{label}} 的 Qoder 账号设置 → Integrations 生成 PAT（别填 Google / GitHub 的令牌）。两个地区的账号与凭证不通用。COSY 签名由网关自动完成。',
    addButton: '添加 Qoder {{label}}账号',
    methods: ['web', 'manual'],
    web: {
      note: '打开 Qoder {{label}}（{{site}}）官方授权页完成设备码授权。远程网关无法自动接收授权结果，完成后请把 accessToken 复制到「填写凭证」。',
      button: '打开 Qoder {{label}}授权页',
      url: site,
      hint: '授权完成后回到本弹窗，切到「填写凭证」粘贴访问令牌',
    },
    fields: [
      { key: 'pat', label: 'Qoder PAT', rows: 3, target: 'credential', placeholder: '粘贴 Qoder 个人访问令牌（pt-…）' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空使用账号昵称或邮箱' },
    ],
  };
}

function zcodeForm(provider: string, label: string, site: string): ProviderAddConfig {
  return {
    provider,
    label,
    params: { label, site },
    manualTitle: '填写凭证',
    manualNote: '两个互不替代的凭证，按你要用的功能填，至少填一个：编码套餐 API Key 用于转发推理（打 {{site}}）；jwt 用于领取套餐与查询余额。国内版与国际版是两套独立账号与套餐。',
    addButton: '添加 {{label}}账号',
    methods: ['web', 'manual'],
    web: {
      note: '打开 ZCode {{label}}官方授权页完成授权。远程网关无法自动取回授权结果，完成后请把编码套餐 API Key 复制到「填写凭证」。',
      button: '打开 ZCode {{label}}授权页',
      url: 'https://zcode.z.ai/',
      hint: '授权完成后回到本弹窗，切到「填写凭证」粘贴 API Key',
    },
    fields: [
      {
        key: 'accessToken',
        label: '编码套餐 API Key',
        rows: 3,
        target: 'credential',
        placeholder: '用于转发；形如 apiKey.secret 两段点分（不填则这个账号不能转发）',
      },
      { key: 'jwt', label: 'Coding Plan JWT', rows: 3, optional: true, placeholder: '用于领取套餐与查询余额；不填则这个账号不能领取与查余额' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空自动生成' },
    ],
  };
}

function monkeycodeForm(provider: string, label: string, site: string): ProviderAddConfig {
  return {
    provider,
    label,
    params: { label, site },
    manualTitle: '粘贴 session',
    manualNote: '粘贴浏览器里 monkeycode_ai_session cookie 的值（{{site}}；整段 Cookie 直接粘也行，网关会自己剥出值）。上游没有 refresh 接口，session 约 30 天，过期只能重新登录网页再粘贴。',
    addButton: '添加 {{label}}账号',
    methods: ['manual'],
    fields: [
      { key: 'session', label: 'monkeycode_ai_session', rows: 3, target: 'credential', placeholder: '粘贴 monkeycode_ai_session 的值或整段 Cookie' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空自动生成' },
    ],
  };
}

/**
 * ModelScope（魔搭）两站：国内版 `modelscope` / 国际版 `modelscope-intl`。
 *
 * ── 一枚令牌两用 ────────────────────────────────────────────
 * 同一个 `ms-` 令牌既作 `Authorization: Bearer` 调推理，又作
 * `Cookie: m_session_id=<令牌>` 读账号身份 / 魔粒余额 / 每日签到。
 * 所以凭据只有一个字段，用户从魔搭的「访问令牌」页复制一次就够。
 *
 * ── 两个站点是两套独立账号 ─────────────────────────────────
 * 国内站（modelscope.cn）与国际站（modelscope.ai）账号体系分开：令牌打错站点
 * 会得到 401，所以两家各一张卡、各填各的令牌。
 *
 * ── 添加时的一次探活 ───────────────────────────────────────
 * 令牌不透明、解不出身份，所以网关添加前必须打一次上游换回账号身份 ——
 * 令牌无效 / 站点点错会在添加的那一刻就说清楚，而不是等第一次转发才失败。
 */
function modelscopeForm(provider: string, label: string, site: string, siteNote: string): ProviderAddConfig {
  return {
    provider,
    label,
    params: { label, site, siteNote },
    manualTitle: '粘贴 API 令牌',
    manualNote: '粘贴 ModelScope 的 API 令牌（ms- 开头，在 {{site}} 的「访问令牌」页获取）。{{siteNote}}这枚令牌两用：网关既用它调推理，也用它读账号身份、魔粒余额与每日签到。令牌长期有效、没有续期接口，失效后重新获取再粘一次即可。',
    addButton: '添加 {{label}}账号',
    methods: ['paste', 'manual'],
    fields: [
      { key: 'accessToken', label: 'accessToken', rows: 3, target: 'credential', placeholder: 'ms- 开头的 API 令牌' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空则用上游账号昵称' },
    ],
  };
}

// 拆家 / 地区伴生：与 SESSION_ADD_CONFIGS 同一张表（后注册覆盖同名键）
Object.assign(SESSION_ADD_CONFIGS, {
  'cline-free': clineForm('cline-free', 'Cline Free', '（免费额度池，模型名带 cline-free/ 前缀）'),
  'cline-pass': clineForm('cline-pass', 'Cline Pass', '（订阅池，模型名带 cline-pass/ 前缀，需要账号有对应订阅）'),
  'qoder-intl': qoderForm('qoder-intl', '国际版', 'https://qoder.com/'),
  'zcode-intl': zcodeForm('zcode-intl', '国际版', 'api.z.ai'),
  'monkeycode-intl': monkeycodeForm('monkeycode-intl', 'MonkeyCode 国际版', 'monkeycode-ai.net'),
  // WorkBuddy 国际版：与国内版同一套 accessToken 粘贴流程，站点不同。
  // 作为 workbuddy 卡的 editions 子项存在，不在供应商列表单独成卡（hideCard）。
  'workbuddy-intl': {
    provider: 'workbuddy-intl',
    label: 'WorkBuddy 国际版',
    hideCard: true,
    manualTitle: '填写凭证',
    manualNote:
      'accessToken 是国际版官方客户端（www.workbuddy.ai）的登录令牌。国内版与国际版是两套独立账号，凭证不通用。',
    addButton: '添加 WorkBuddy 国际版账号',
    methods: ['web', 'manual'],
    web: {
      note:
        '打开国际版官方站点并完成登录。远程网关收不到浏览器回调，登录成功后请把客户端登录态里的 accessToken 复制到「填写凭证」。',
      button: '打开 WorkBuddy AI 登录页',
      url: 'https://www.workbuddy.ai/',
      hint: '登录完成后回到本弹窗，切到「填写凭证」粘贴 accessToken',
    },
    fields: [
      { key: 'accessToken', label: 'accessToken', rows: 3, target: 'credential', placeholder: '粘贴国际版 WorkBuddy 的 accessToken' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空则用凭证里的账号名' },
    ],
  },
  // 粘贴式（网关归一化 + 校验一次后落账号）：MonkeyCode / KukuAI / OrcaTerm /
  // Command Code —— 这几家没有可代跑的网页登录，但粘贴后能立刻校验。
  monkeycode: {
    provider: 'monkeycode',
    label: 'MonkeyCode',
    manualTitle: '粘贴 session cookie',
    manualNote:
      '粘贴网页登录态 cookie monkeycode_ai_session 的值（整段 Cookie 直接粘也行，网关会自己剥出值）。添加时网关会打一次 /api/v1/users/status 校验。没有续期接口，session 约 30 天。',
    addButton: '添加 MonkeyCode 账号',
    methods: ['paste', 'manual'],
    web: {
      note: '先在浏览器登录 MonkeyCode 主站，再回来粘贴 cookie。',
      button: '打开 MonkeyCode 登录页',
      url: 'https://monkeycode-ai.com/',
      hint: '登录后复制 monkeycode_ai_session 粘贴',
    },
    fields: [
      { key: 'session', label: 'session', rows: 3, target: 'credential', placeholder: 'monkeycode_ai_session 的值（也可直接粘贴整段 Cookie）' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空则用上游返回的账号名' },
    ],
  },
  kuku: {
    provider: 'kuku',
    label: 'KukuAI',
    manualTitle: '粘贴 Cookie',
    manualNote:
      'BDUSS 必填；请粘贴完整 Cookie（PTOKEN 必须保留）。添加时网关会打一次 /api/user/info 校验。KukuAI 没有刷新机制，过期后重新粘贴即可。',
    addButton: '添加 KukuAI 账号',
    methods: ['paste', 'manual'],
    web: {
      note: '先在浏览器登录 KukuAI 主站（手机验证码 / 扫码均可），再回来粘贴完整 Cookie。',
      button: '打开 KukuAI 登录页',
      url: 'https://kuku.baidu.com/',
      hint: '登录后复制完整 Cookie 粘贴',
    },
    fields: [
      { key: 'cookie', label: 'Cookie', rows: 3, target: 'credential', placeholder: 'BDUSS=…; STOKEN=…（或 Cookie 编辑器导出的 JSON）' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空则用账号 uk' },
    ],
  },
  orcaterm: {
    provider: 'orcaterm',
    label: 'OrcaTerm',
    manualTitle: '粘贴 accessToken',
    manualNote:
      '粘贴 OrcaTerm 的 OAuth accessToken（JWT，三段点分；从桌面客户端 data.bin 或 Web 版 Cookie ot_session 获取）。直接粘贴含 Bearer / ot_session= 的整行也行，网关会自己剥成裸 token。',
    addButton: '添加 OrcaTerm 账号',
    methods: ['paste', 'manual'],
    web: {
      note: '在官方 Web 控制台里用微信扫码登录，然后从 data.bin 或 ot_session Cookie 取令牌。',
      button: '打开 OrcaTerm 控制台',
      url: 'https://orcaterm.cloud.tencent.com/',
      hint: '扫码完成后把 ot_session / accessToken 粘贴到「粘贴凭证」',
    },
    fields: [
      { key: 'accessToken', label: 'accessToken', rows: 3, target: 'credential', placeholder: 'JWT（三段点分；也可直接粘贴 Bearer 整行或 data.bin 内容）' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空则用账号昵称或 userId' },
    ],
  },
  commandcode: {
    provider: 'commandcode',
    label: 'Command Code',
    manualTitle: '粘贴 API Key',
    manualNote:
      '粘贴 Command Code 的 API Key（user_ 开头）。添加时网关会打一次 /alpha/billing/credits 探活（只有 401/403 才判无效）。',
    addButton: '添加 Command Code 账号',
    methods: ['paste', 'manual'],
    fields: [
      { key: 'apiKey', label: 'API Key', rows: 3, target: 'credential', placeholder: 'user_…' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空自动生成' },
    ],
  },
  // Accio 国内版（www.accio-ai.com）
  'accio-cn': {
    provider: 'accio-cn',
    label: 'Accio 国内版',
    manualTitle: '填写凭证',
    manualNote:
      'accessToken 是 Accio 国内版（www.accio-ai.com）的登录凭证（一长串不透明 token，不是 JWT）。国际版与国内版是两套独立账号，凭证不通用。',
    addButton: '添加 Accio 国内版账号',
    methods: ['web', 'manual'],
    web: {
      note:
        '打开 Accio 国内版官方登录页（www.accio-ai.com）完成登录。远程网关收不到浏览器回调，登录成功后请把 accessToken 复制到「填写凭证」。',
      button: '打开 Accio 国内版登录页',
      url: 'https://www.accio-ai.com/',
      hint: '登录完成后回到本弹窗，切到「填写凭证」粘贴 accessToken',
      callback: true,
    },
    fields: [
      { key: 'accessToken', label: 'accessToken', rows: 3, target: 'credential', placeholder: '粘贴 Accio 国内版的 accessToken' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空使用账号昵称或邮箱' },
    ],
  },
  // ── 2026-11 上游 3.4.2 新增的 5 家（lobsterai/qwenwork 表单已移除：后端无对应实现）───────────────
  // 智谱清言（chatglm.cn）：粘贴访问令牌（JWT）。上游还有访客模式与桌面端
  // 导入，AIGX 表单层只保留粘贴入口（访客/桌面端不在表单配置范围内）。
  chatglm: {
    provider: 'chatglm',
    label: '智谱清言',
    manualTitle: '粘贴访问令牌',
    manualNote:
      '粘贴智谱清言的访问令牌（JWT，三段点分）。获取方式：浏览器打开 chatglm.cn 并登录后，在开发者工具的 Application → Cookies 里复制 chatglm_token 的值（也可以直接粘 chatglm_token=…; 整行）。粘贴后会先向上游校验一次，校验通过才落账号；登录账号的积分、签到能力都能用，之后由网关自动续期。',
    addButton: '添加智谱清言账号',
    methods: ['paste', 'manual', 'guest', 'file'],
    // 访客模式（上游 guestLogin）：后端 #23 结论——guest/access 在上游闭源
    // 插件里，AIGX 不猜测实现；访客令牌粘贴即等价（访客无积分体系，照抄
    // 上游文案的如实声明）
    guest: {
      note:
        '访客模式不需要登录：在 chatglm.cn 未登录状态下打开网页版，从开发者工具的 Application → Cookies 里复制 chatglm_token 的值粘贴进来即可（网关会按访客链路校验落账号）。注意：访客账号没有积分体系——积分、签到、活动领取对访客如实跳过；想要积分就用「粘贴凭证」粘一个已登录账号的令牌。',
    },
    fileImport: { note: '选择官方导出/抓包保存的凭据 JSON（整段），读入后走粘贴校验链。' },
    fields: [
      { key: 'accessToken', label: 'accessToken', rows: 3, target: 'credential', placeholder: 'JWT（三段点分；也可直接粘贴 chatglm_token=… 整行）' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空则用账号昵称' },
    ],
  },
  // ModelScope（魔搭）国内站 / 国际站：两站账号体系独立，各填各的令牌。
  modelscope: modelscopeForm('modelscope', 'ModelScope 国内版', 'modelscope.cn', '这里填国内站（modelscope.cn）的账号：请粘贴国内站的令牌。国际站（modelscope.ai）是另一家 provider、另一套账号，两边的令牌不通用。'),
  'modelscope-intl': modelscopeForm('modelscope-intl', 'ModelScope 国际版', 'modelscope.ai', '这里填国际站（modelscope.ai）的账号：请粘贴国际站的令牌。国内站（modelscope.cn）是另一家 provider、另一套账号，两边的令牌不通用。'),
  // AtomCode（AtomGit / GitCode）：粘贴令牌对（后端 verify_atomcode 粘贴路径已通，
  // 网页登录引擎尚未接入网关，故不提供 web 入口）。
  atomcode: {
    provider: 'atomcode',
    label: 'AtomCode',
    manualTitle: '粘贴令牌对',
    manualNote:
      '在 AtomGit 的 AtomCode 页面登出后取得 accessToken 粘贴进来即可添加账号。refreshToken / userId 仅展示，网关不提取、不换证（续期随插件走），粘贴 accessToken 就能落账号；约 7 天到期后需重新粘贴新令牌。',
    addButton: '添加 AtomCode 账号',
    methods: ['paste', 'manual'],
    fields: [
      { key: 'accessToken', label: '访问令牌', target: 'credential', placeholder: 'access_token' },
      { key: 'refreshToken', label: '续期令牌', optional: true, placeholder: 'refresh_token' },
      { key: 'userId', label: '用户 ID', optional: true, placeholder: '可选，用于生成账号标识' },
      { key: 'name', label: '备注名', optional: true, target: 'name', placeholder: '可选，留空用「AtomCode」' },
    ],
  },
});

/** 添加方式分段的中文标题 */
export const ADD_METHOD_LABELS: Record<AddMethodId, string> = {
  web: '网页登录',
  sms: '手机验证码登录',
  manual: '填写凭证',
  paste: '粘贴凭证（校验后添加）',
  file: '凭证文件',
  guest: '访客模式',
  oauth: '网页授权',
};

export function addConfigOf(provider: string): ProviderAddConfig | undefined {
  return SESSION_ADD_CONFIGS[provider];
}

/** 该 provider 是否只在母卡的版本分段里出现（不在供应商列表单独成卡） */
export function isCardHidden(kind: string): boolean {
  return SESSION_ADD_CONFIGS[kind]?.hideCard === true;
}

/** 该 provider 归属的卡片 kind：版本子项返回其母卡，其余返回自身 */
export function cardKindOf(kind: string): string {
  if (!isCardHidden(kind)) return kind;
  for (const [base, config] of Object.entries(SESSION_ADD_CONFIGS)) {
    if (config.editions?.some((edition) => edition.id === kind)) return base;
  }
  return kind;
}

/** 当前选中的版本档位（无 editions 时返回 undefined） */
export function editionOf(kind: string, edition: string): ProviderEdition | undefined {
  const config = SESSION_ADD_CONFIGS[cardKindOf(kind)];
  if (!config?.editions?.length) return undefined;
  return config.editions.find((item) => item.id === edition) || config.editions[0];
}

/** 选中的版本档位对应的真实 provider id（无 editions 时即自身） */
export function effectiveProvider(kind: string, edition: string): string {
  return editionOf(kind, edition)?.id || kind;
}

/* ─── 预置 API / 自定义协议（与账号池页共用同一份目录）────────────── */

export type ProviderProtocol = 'openai' | 'anthropic' | 'gemini';

export interface PresetProviderItem {
  key: string;
  name: string;
  protocol: ProviderProtocol;
  base_url: string;
  hint?: string;
  /** Base URL 输入框占位提示（自建面板没有固定地址时给，对齐 Agent2API placeholder） */
  placeholder?: string;
  /** 预填的账号级额外请求头（对齐 Agent2API quirks.headers；
      如 Cline Pass 的客户端形态头是硬门槛，缺了一律 403） */
  headers?: Record<string, string>;
  /** 预勾「该上游无需鉴权」（Ollama/OpenCode Zen 免费档，对齐 Agent2API account.noAuth） */
  no_auth?: boolean;
}

/** 预置端点模板（逐条对齐 Agent2API `preset-providers.js` 的 PRESET_PROVIDERS：
 *  顺序、命名、协议与说明文案全抄；与内置目录同地址的会在渲染时去重） */
/** Anthropic coding 端点的 beta 特性头（对齐 Agent2API ANTHROPIC_BETA_HEADERS） */
const ANTHROPIC_BETA_HEADERS: Record<string, string> = {
  'Anthropic-Beta': 'claude-code-20250219,interleaved-thinking-2025-05-14',
};

export const PRESET_PROVIDERS: PresetProviderItem[] = [
  { key: 'openai', name: 'OpenAI', protocol: 'openai', base_url: 'https://api.openai.com/v1' },
  {
    key: 'anthropic', name: 'Anthropic', protocol: 'anthropic', base_url: 'https://api.anthropic.com',
    headers: { ...ANTHROPIC_BETA_HEADERS },
  },
  {
    key: 'openrouter', name: 'OpenRouter', protocol: 'openai', base_url: 'https://openrouter.ai/api/v1',
    hint: '一个 Key 用遍多家模型，模型名用「厂商/模型」全称（如 deepseek/deepseek-chat）',
    // OpenRouter 的推荐标识头（缺了不影响转发，对齐 Agent2API 同款行为）
    headers: { 'HTTP-Referer': 'https://aigx.local', 'X-Title': 'AIGX' },
  },
  {
    key: 'huggingface', name: 'HuggingFace', protocol: 'openai', base_url: 'https://router.huggingface.co/v1',
    hint: '走 Inference Providers 路由，Key 在 hf.co/settings/tokens 创建',
  },
  {
    key: 'nvidia', name: 'NVIDIA', protocol: 'openai', base_url: 'https://integrate.api.nvidia.com/v1',
    hint: 'NVIDIA NIM 托管端点，Key 在 integrate.api.nvidia.com 申请',
  },
  {
    key: 'deepseek', name: 'DeepSeek', protocol: 'openai', base_url: 'https://api.deepseek.com',
    hint: 'Anthropic 兼容端点在 https://api.deepseek.com/anthropic（协议换 anthropic 时填它）',
  },
  {
    key: 'glm', name: 'GLM Coding', protocol: 'anthropic', base_url: 'https://api.z.ai/api/anthropic',
    hint: '国际版 z.ai 的 Coding 套餐；OpenAI 兼容地址为 https://api.z.ai/api/coding/paas/v4',
    headers: { ...ANTHROPIC_BETA_HEADERS },
  },
  {
    key: 'glm-cn', name: 'GLM 中国', protocol: 'openai', base_url: 'https://open.bigmodel.cn/api/coding/paas/v4',
    hint: '智谱 bigmodel.cn 的 Coding 套餐，Key 在 open.bigmodel.cn/usercenter/apikeys',
  },
  {
    key: 'minimax', name: 'Minimax Coding', protocol: 'anthropic', base_url: 'https://api.minimax.io/anthropic',
    hint: '国际站 Coding 套餐；OpenAI 兼容地址为 https://api.minimax.io/v1',
    headers: { ...ANTHROPIC_BETA_HEADERS },
  },
  {
    key: 'minimax-cn', name: 'Minimax 中国', protocol: 'anthropic', base_url: 'https://api.minimaxi.com/anthropic',
    hint: '国内站（minimaxi.com）；OpenAI 兼容地址为 https://api.minimaxi.com/v1',
    headers: { ...ANTHROPIC_BETA_HEADERS },
  },
  {
    key: 'siliconflow', name: 'SiliconFlow', protocol: 'openai', base_url: 'https://api.siliconflow.com/v1',
    hint: '国内站为 https://api.siliconflow.cn/v1',
  },
  {
    key: 'volcengine-ark', name: '火山方舟', protocol: 'openai', base_url: 'https://ark.cn-beijing.volces.com/api/coding/v3',
    hint: '火山引擎 Coding 套餐；通用推理接入点为 https://ark.cn-beijing.volces.com/api/v3',
  },
  {
    key: 'alicode', name: 'Alibaba', protocol: 'openai', base_url: 'https://coding.dashscope.aliyuncs.com/v1',
    hint: '阿里云百炼 Coding 套餐（国内站）',
  },
  {
    key: 'alicode-intl', name: 'Alibaba Coding', protocol: 'openai', base_url: 'https://coding-intl.dashscope.aliyuncs.com/v1',
    hint: '阿里云百炼 Coding 套餐（国际站）',
  },
  {
    key: 'alims-intl', name: 'Alibaba Studio', protocol: 'openai', base_url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    hint: '阿里云百炼模型服务（国际站，OpenAI 兼容模式）',
  },
  {
    key: 'alitp-intl', name: 'Alibaba Token Plan', protocol: 'openai', base_url: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
    hint: '阿里云 Token Plan 套餐（国际站）',
  },
  {
    key: 'xiaomi-tokenplan', name: '小米 MiMo (Token Plan)', protocol: 'openai', base_url: 'https://token-plan-sgp.xiaomimimo.com/v1',
    hint: '小米 MiMo Token Plan 套餐（新加坡站）',
  },
  {
    key: 'opencode-go', name: 'OpenCode Go', protocol: 'openai', base_url: 'https://opencode.ai/zen/go/v1',
    hint: '同地址换 anthropic 协议即走它的 Claude 兼容端点。转发必须填 OpenCode Go 的 API Key（订阅制；获取模型清单不需要 Key，但发请求上游会回 401「Missing API key」）',
  },
  {
    key: 'opencode-zen', name: 'OpenCode Zen', protocol: 'openai', base_url: 'https://opencode.ai/inference/v1',
    hint: '免费模型不用填 Key（默认勾上「该上游无需鉴权」）；付费模型则填 Zen 的 API Key',
    no_auth: true,
  },
  {
    key: 'clinepass', name: 'Cline Pass', protocol: 'openai', base_url: 'https://api.cline.bot/api/v1',
    hint: 'Cline Pass 的 API Key 在 app.cline.bot 获取（订阅制）；端点为 OpenAI 兼容，模型清单以 Cline 控制台为准，模型名在模型管理里按裸名添加；上游按客户端形态校验，所需的客户端请求头已随卡预置',
    // 客户端形态头（上游硬门槛：X-CLIENT-TYPE: cline-sdk 缺了一律 403）——
    // 对齐 Agent2API 抄自 Cline 官方适配器的 DEFAULT_HEADERS
    headers: {
      'User-Agent': 'Cline/3.0.62',
      'HTTP-Referer': 'https://cline.bot',
      'X-Title': 'Cline',
      'X-IS-MULTIROOT': 'false',
      'X-CLIENT-TYPE': 'cline-sdk',
      'X-CLIENT-VERSION': '3.0.62',
      'X-PLATFORM': 'terminal',
      'X-PLATFORM-VERSION': '3.0.62',
      'X-CORE-VERSION': '0.0.70',
    },
  },
  {
    key: 'ollama-local', name: 'Ollama（本地）', protocol: 'openai', base_url: 'http://localhost:11434/v1',
    hint: '本机 Ollama 的 OpenAI 兼容端点，无需 API Key（默认已勾上「该上游无需鉴权」，鉴权头一个都不发）',
    no_auth: true,
  },
  // ── 自建聚合面板与商汤日日新：随余额查询一起接入，「后到居后」追加 ──
  {
    key: 'sub2api', name: 'Sub2API', protocol: 'openai', base_url: '',
    placeholder: 'https://你的 Sub2API 站点地址（OpenAI 兼容填到 /v1）',
    hint: '自建聚合面板：填你自己的站点地址',
  },
  {
    key: 'newapi', name: 'NewAPI', protocol: 'openai', base_url: '',
    placeholder: 'https://你的 NewAPI 站点地址（OpenAI 兼容填到 /v1）',
    hint: '自建聚合面板：填你自己的站点地址',
  },
  {
    key: 'sensenova', name: '商汤日日新', protocol: 'openai', base_url: 'https://api.sensenova.cn/compatible-mode/v1',
    hint: '商汤日日新的 OpenAI 兼容端点',
  },
];

/** 自定义分段：三种协议，地址由用户自己填。
 *  （hintKey 字段已删——#57：全仓无 t(hintKey) 消费点，死字段；地址格式
 *  说明由 CUSTOM_BASE_HINT 按协议动态给出，AddAccountDialog.tsx:1560。） */
export const CUSTOM_PROTOCOLS: Array<{ kind: string; labelKey: string }> = [
  { kind: 'openai_compatible', labelKey: 'OpenAI 兼容（自定义地址）' },
  { kind: 'anthropic', labelKey: 'Anthropic 兼容（自定义地址）' },
  { kind: 'gemini', labelKey: 'Gemini 兼容（自定义地址）' },
];

/** 协议 → 落库 provider kind（预置模板按协议落到对应兼容 kind）。 */
export function presetKind(protocol: ProviderProtocol): string {
  if (protocol === 'anthropic') return 'anthropic';
  if (protocol === 'gemini') return 'gemini';
  return 'openai_compatible';
}

/** URL 归一（去尾斜杠 / 小写），用于内置与预置同地址去重。 */
export function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}
