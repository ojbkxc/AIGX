/**
 * 插件账号 provider 图标映射 —— 照 A2A `ui-shared/provider-icons.ts` 的
 * `BUILTIN_PROVIDER_ICONS`（2026-12 审计 ba2afa3），把 AIGX 的 provider id
 * 归一到随前端发布的 `/providers/*` 资源。
 *
 * AIGX 的 `ProviderOption.provider` / `Account.provider` 是安装插件 entryId，
 * 形如 `agent2api-wasm-codearts`、`agent2api-wasm-workbuddy-intl`；图标表键
 * 是去掉前缀后的短 id（与 A2A 一致）。只使用本地随包资产，不做任意外链
 * （AIGX 没有 A2A 的运行时插件图标缓存字段，因此不读 window.* 图标）。
 */

/** 短 provider id → `public/providers` 下的文件名。 */
export const PROVIDER_ICON_FILES: Readonly<Record<string, string>> = {
  // —— A2A BUILTIN_PROVIDER_ICONS 的映射（含别名）——
  workbuddy: 'workbuddy.png',
  'workbuddy-intl': 'workbuddy.png',
  raccoon: 'raccoon.png',
  catpaw: 'catpaw.png',
  autoclaw: 'autoclaw.png',
  'autoclaw-intl': 'autoclaw.png',
  qoder: 'qoder.png',
  'qoder-intl': 'qoder.png',
  cline: 'cline.png',
  'cline-free': 'cline.png',
  'cline-pass': 'cline.png',
  accio: 'accio.png',
  'accio-cn': 'accio.png',
  'accio-intl': 'accio.png',
  zcode: 'zcode.png',
  'zcode-intl': 'zcode.png',
  codearts: 'codearts.png',
  trae: 'trae.png',
  loomy: 'loomy.png',
  kuku: 'kuku.png',
  monkeycode: 'monkeycode.png',
  'monkeycode-intl': 'monkeycode.png',
  commandcode: 'commandcode.png',
  antigravity: 'antigravity.png',
  'agy-cli': 'antigravity.png',
  officeace: 'officeace.png',
  orcaterm: 'orcaterm.png',
  chatglm: 'chatglm.png',
  'deepseek-web': 'deepseek.png',
  deepseek: 'deepseek.png',
  tabbit: 'tabbit.png',
  'tabbit-intl': 'tabbit.png',
  modelscope: 'modelscope.png',
  'modelscope-intl': 'modelscope.png',
  atomcode: 'atomcode.png',
  lobsterai: 'lobsterai.png',
  doubaowork: 'doubaowork.png',
  cursor: 'cursor.svg',
  kiro: 'kiro.svg',
  astudio: 'astudio.png',
  quwork: 'quwork.png',
  devin: 'devin.svg',
  factory: 'factory.svg',
  zed: 'zed.svg',
  grok: 'grok.svg',
  'minimax-code': 'minimax-code.svg',
  'minimax-code-global': 'minimax-code.svg',
  qwenwork: 'qwenwork.svg',
  'qwenwork-intl': 'qwenwork.svg',
  'qwenwork-enterprise': 'qwenwork.svg',
  'kimi-work': 'kimi-work.svg',
  opendesign: 'opendesign.svg',
  'nous-portal': 'nous-portal.svg',
  'claude-subscription': 'anthropic.png',
  'codex-subscription': 'openai.png',
  'chatgpt-subscription': 'openai.png',
  'copilot-subscription': 'copilot.svg',
  'gemini-subscription': 'gemini-cli.svg',
  'gemini-cli': 'gemini-cli.svg',

  // —— AIGX 已有的其余 provider 资产（含 A2A request-brand 常见别名）——
  anthropic: 'anthropic.png',
  openai: 'openai.png',
  openrouter: 'openrouter.png',
  siliconflow: 'siliconflow.png',
  'siliconflow-cn': 'siliconflow.png',
  glm: 'glm.png',
  'glm-cn': 'glm-cn.png',
  minimax: 'minimax.png',
  'minimax-cn': 'minimax-cn.png',
  nvidia: 'nvidia.png',
  huggingface: 'huggingface.png',
  sensenova: 'sensenova.png',
  'volcengine-ark': 'volcengine-ark.png',
  alicode: 'alicode.png',
  'alicode-intl': 'alicode-intl.png',
  alims: 'alims-intl.png',
  'alims-intl': 'alims-intl.png',
  alitp: 'alitp-intl.png',
  'alitp-intl': 'alitp-intl.png',
  beichen: 'beichen.png',
  newapi: 'newapi.png',
  sub2api: 'sub2api.png',
  'ollama-local': 'ollama-local.png',
  ollama: 'ollama-local.png',
  'opencode-go': 'opencode-go.png',
  'opencode-zen': 'opencode-zen.png',
  'xiaomi-tokenplan': 'xiaomi-tokenplan.png',
  kimi: 'kimi.svg',
  lmstudio: 'lmstudio.svg',
  longcat: 'longcat.svg',
  groq: 'groq.svg',
  xai: 'xai.svg',
  mistral: 'mistral-color.svg',
  stepfun: 'stepfun-color.svg',
  tencentcloud: 'tencentcloud-color.svg',
  aihubmix: 'aihubmix-color.svg',
  'gemini-color': 'gemini-color.svg',

  // —— 2026-12-22 补齐热门插件品牌图标（来自 A2A 社区目录/官方 plugin-assets）——
  'welfare-hub-loomy': 'welfare-hub-loomy.png',
  'welfare-hub-comate': 'welfare-hub-comate.svg',
  'welfare-hub-scnet': 'welfare-hub-scnet.svg',
  'amd-token-factory': 'amd-token-factory.png',
  scnet: 'scnet.svg',
  'scnet-lite': 'scnet.svg',
  'scnet-agent2api': 'scnet.svg',
  'scnet-lite-agent2api': 'scnet.svg',
  dumate: 'dumate.png',
  codar: 'codar.png',
  'longcat-agent2api': 'longcat.svg',
};

const PLUGIN_PREFIXES = ['agent2api-wasm-', 'agent2api-'];
const FALLBACK_SUFFIXES = ['-intl', '-cn'];

/** AIGX provider id 归一：去插件前缀 + 小写。 */
export function normalizeProviderKey(provider: string): string {
  let key = provider.trim().toLowerCase();
  for (const prefix of PLUGIN_PREFIXES) {
    if (key.startsWith(prefix)) {
      key = key.slice(prefix.length);
      break;
    }
  }
  return key;
}

function lookup(key: string): string | undefined {
  const direct = Object.prototype.hasOwnProperty.call(PROVIDER_ICON_FILES, key) ? PROVIDER_ICON_FILES[key] : undefined;
  if (direct) return direct;
  // 未单独收录的 `*-intl` / `*-cn` 变体退到同名基础家（仅当基础家已收录）。
  for (const suffix of FALLBACK_SUFFIXES) {
    if (key.length > suffix.length && key.endsWith(suffix)) {
      const baseKey = key.slice(0, -suffix.length);
      const base = Object.prototype.hasOwnProperty.call(PROVIDER_ICON_FILES, baseKey) ? PROVIDER_ICON_FILES[baseKey] : undefined;
      if (base) return base;
    }
  }
  return undefined;
}

/** 图标 URL；未收录返回 null（调用方回退首字母徽章）。 */
export function providerIconUrl(provider: string | null | undefined): string | null {
  if (!provider) return null;
  const file = lookup(normalizeProviderKey(provider));
  return file ? `/providers/${file}` : null;
}

/** 无图标时的首字母（照 A2A：label.trim().slice(0,1).toUpperCase() || '?'）。 */
export function providerInitial(label: string | null | undefined): string {
  return String(label ?? '').trim().slice(0, 1).toUpperCase() || '?';
}
