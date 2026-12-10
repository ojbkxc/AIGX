// OAuth 配置面板的**判据层**测试（纯函数）。
//
// 为什么测这些函数而不是只测渲染：这里三处判据写错都会造成线上事故，且
// 渲染层看不见——
// 1. secret 回读是掩码，"留空 = 不修改" 必须靠「不发送字段」实现；一旦改成发送空串，
//    后端 `handle_update_oauth_config` 会把空串真的写进配置（settings.rs:991-995），
//    该 provider 的登录立刻失效，且原 secret 不可恢复。
// 2. ready 判据三家不同（github/linuxdo 不看 redirect_uri、google 看），界面把它当同一口径
//    就会显示「已启用」而登录必失败。
// 3. 回调地址长/短两套形态的识别错一位，用户就会拿错的串去平台登记，
//    得到 `redirect_uri is not associated with this application`。
import { describe, expect, it } from 'vitest';
import {
  GOOGLE_DEFAULT_SCOPE,
  OAUTH_BIND_ERROR_FALLBACK_KEY,
  OAUTH_ERROR_FALLBACK_KEY,
  STATE_PLACEHOLDER,
  allOauthProvidersEnabled,
  authorizeUrlPreview,
  authorizeUrlPreviewWarnings,
  buildOauthUpdate,
  classifyCallback,
  deriveSiteOrigin,
  emptyDraft,
  enabledOauthProviders,
  isMaskedSecret,
  isOauthProviderEnabled,
  longCallbackUrl,
  normalizeOauthAvailability,
  oauthBindErrorI18nKey,
  oauthErrorI18nKey,
  readiness,
  readyRequiresRedirectUri,
  secretConfigured,
  shortCallbackUrl,
} from './oauth';
import zh from '@/i18n/zh.json';
import en from '@/i18n/en.json';
import zhHant from '@/i18n/zh-Hant.json';
import type { OauthProviderConfig } from '@/types/oauth';

function cfg(patch: Partial<OauthProviderConfig> = {}): OauthProviderConfig {
  return {
    client_id: 'cid',
    client_secret: '...',
    redirect_uri: 'https://api.example.com/api/auth/github/callback',
    ready: true,
    ...patch,
  };
}

describe('buildOauthUpdate —— 省略=不改，空串=清空', () => {
  it('秘钥留空时**不发送** client_secret（这是「不修改」的唯一正确实现）', () => {
    const update = buildOauthUpdate(
      { client_id: 'cid2', client_secret: '', redirect_uri: cfg().redirect_uri },
      cfg(),
    );
    expect(update).not.toBeNull();
    expect(update).toHaveProperty('client_id', 'cid2');
    expect(Object.prototype.hasOwnProperty.call(update, 'client_secret')).toBe(false);
  });

  it('什么都没改 → 返回 null（界面据此禁用保存按钮）', () => {
    expect(buildOauthUpdate(emptyDraft(cfg()), cfg())).toBeNull();
  });

  it('只改 redirect_uri → 载荷里只有 redirect_uri', () => {
    const update = buildOauthUpdate(
      {
        client_id: 'cid',
        client_secret: '',
        redirect_uri: 'https://api.example.com/oauth/github',
      },
      cfg(),
    );
    expect(update).toEqual({ redirect_uri: 'https://api.example.com/oauth/github' });
  });

  it('输入新秘钥 → 发送新值', () => {
    const update = buildOauthUpdate(
      { client_id: 'cid', client_secret: 's3cret', redirect_uri: cfg().redirect_uri },
      cfg(),
    );
    expect(update).toEqual({ client_secret: 's3cret' });
  });

  it('显式清除 → 发送空串（后端据此真的清空）', () => {
    const update = buildOauthUpdate(
      { client_id: 'cid', client_secret: '', redirect_uri: cfg().redirect_uri },
      cfg(),
      { clearSecret: true },
    );
    expect(update).toEqual({ client_secret: '' });
  });

  it('未配置过秘钥时点清除 → 不产生载荷（否则会写一条无意义的空串）', () => {
    const update = buildOauthUpdate(
      { client_id: 'cid', client_secret: '', redirect_uri: cfg().redirect_uri },
      cfg({ client_secret: '' }),
      { clearSecret: true },
    );
    expect(update).toBeNull();
  });

  it('前端输入首尾空格被裁掉后再比对（避免仅空格差异触发保存）', () => {
    const update = buildOauthUpdate(
      { client_id: ' cid ', client_secret: '', redirect_uri: ` ${cfg().redirect_uri} ` },
      cfg(),
    );
    expect(update).toBeNull();
  });
});

describe('掩码判定', () => {
  it('`...` 与含 `***` 都算掩码（与后端 is_masked_secret 同语义）', () => {
    expect(isMaskedSecret('...')).toBe(true);
    expect(isMaskedSecret(' ... ')).toBe(true);
    expect(isMaskedSecret('ab***cd')).toBe(true);
    expect(isMaskedSecret('real-secret')).toBe(false);
  });

  it('服务端回读非空即视为「已配置」（读不到原值，只能这样判断）', () => {
    expect(secretConfigured('...')).toBe(true);
    expect(secretConfigured('')).toBe(false);
    expect(secretConfigured('   ')).toBe(false);
  });
});

describe('readiness —— 2026-12-10 起三家统一：三元组缺一不可', () => {
  it('readyRequiresRedirectUri 三家都为 true（后端 ready() 已统一）', () => {
    expect(readyRequiresRedirectUri('google')).toBe(true);
    expect(readyRequiresRedirectUri('github')).toBe(true);
    expect(readyRequiresRedirectUri('linuxdo')).toBe(true);
  });

  it('google：缺 redirect_uri 判未就绪', () => {
    const r = readiness(
      'google',
      { client_id: 'cid', client_secret: '', redirect_uri: '' },
      true,
    );
    expect(r.ready).toBe(false);
    expect(r.missing).toContain('redirect_uri 为空');
  });

  it('github：id+secret 齐但 redirect_uri 为空 → 未就绪（P1-3 修复后的口径）', () => {
    const r = readiness(
      'github',
      { client_id: 'cid', client_secret: '', redirect_uri: '' },
      true,
    );
    expect(r.ready).toBe(false);
    expect(r.missing).toEqual(['redirect_uri 为空']);
    expect(r.warnings).toEqual([]);
  });

  it('缺 client_id / client_secret / redirect_uri 逐条点名（linuxdo）', () => {
    const r = readiness('linuxdo', { client_id: '', client_secret: '', redirect_uri: '' }, false);
    expect(r.ready).toBe(false);
    expect(r.missing).toEqual(['client_id 为空', 'client_secret 为空', 'redirect_uri 为空']);
  });

  it('只输入了新秘钥（服务端尚未保存）也算已配置 —— 否则用户刚填完仍显示未启用', () => {
    const r = readiness(
      'github',
      { client_id: 'cid', client_secret: 'new', redirect_uri: 'https://a.example/oauth/github' },
      false,
    );
    expect(r.ready).toBe(true);
    expect(r.warnings).toEqual([]);
    // 形态正确时给一条「去控制台逐字符核对」的正向诊断
    expect(r.notes.join('|')).toContain('完全一致');
  });

  it('redirect_uri 不带协议 / 不是两套回调之一 → 告警（且不再给「逐字符核对」提示）', () => {
    const r = readiness(
      'github',
      { client_id: 'cid', client_secret: '', redirect_uri: 'api.example.com/whatever' },
      true,
    );
    const joined = r.warnings.join('|');
    expect(joined).toContain('http://');
    expect(joined).toContain('既不是 /api/auth/<provider>/callback 也不是 /oauth/<provider>');
    expect(r.notes).toEqual([]);
  });

  it('redirect_uri 以 / 结尾 → 告警（控制台登记值也必须带同样的斜杠）', () => {
    const r = readiness(
      'google',
      { client_id: 'cid', client_secret: '', redirect_uri: 'https://a.example/oauth/google/' },
      true,
    );
    expect(r.ready).toBe(true);
    expect(r.warnings.join('|')).toContain('结尾斜杠');
  });
});

describe('classifyCallback —— 两套回调形态识别', () => {
  it('长 / 短 / 其它 / 空', () => {
    expect(classifyCallback('https://api.x.com/api/auth/github/callback', 'github')).toBe('long');
    expect(classifyCallback('https://api.x.com/oauth/github', 'github')).toBe('short');
    expect(classifyCallback('https://api.x.com/auth/callback', 'github')).toBe('other');
    expect(classifyCallback('   ', 'github')).toBe('empty');
  });

  it('容忍结尾斜杠与 query（平台侧常带回参数）', () => {
    expect(classifyCallback('https://api.x.com/oauth/github/', 'github')).toBe('short');
    expect(classifyCallback('https://api.x.com/api/auth/google/callback?x=1', 'google')).toBe(
      'long',
    );
  });

  it('provider 必须对上：拿 github 的回调去配 linuxdo 判为 other', () => {
    expect(classifyCallback('https://api.x.com/oauth/github', 'linuxdo')).toBe('other');
  });
});

describe('回调候选地址拼接', () => {
  it('去掉站点尾斜杠再拼，避免 //', () => {
    expect(longCallbackUrl('https://api.x.com/', 'google')).toBe(
      'https://api.x.com/api/auth/google/callback',
    );
    expect(longCallbackUrl('https://api.x.com///', 'google')).toBe(
      'https://api.x.com/api/auth/google/callback',
    );
    expect(shortCallbackUrl('https://api.x.com/', 'linuxdo')).toBe('https://api.x.com/oauth/linuxdo');
  });
});

describe('deriveSiteOrigin —— 站点根必须从配置里反推，不能用当前源', () => {
  it('长/短两种形态都能反推出根', () => {
    expect(deriveSiteOrigin('https://api.lxseek.com/api/auth/github/callback', 'github')).toBe(
      'https://api.lxseek.com',
    );
    expect(deriveSiteOrigin('https://api.lxseek.com/oauth/github', 'github')).toBe(
      'https://api.lxseek.com',
    );
    // 子路径部署（控制台挂在 /aigx 下）也能反推
    expect(deriveSiteOrigin('https://x.com/aigx/oauth/google', 'google')).toBe(
      'https://x.com/aigx',
    );
  });

  it('容忍结尾斜杠 / query，并保持根不带斜杠', () => {
    expect(deriveSiteOrigin('https://api.x.com/oauth/github/', 'github')).toBe('https://api.x.com');
    expect(deriveSiteOrigin('https://api.x.com/oauth/github?x=1', 'github')).toBe(
      'https://api.x.com',
    );
  });

  it('不是两套回调之一 / 为空 → null（交给下一级来源，不瞎猜）', () => {
    expect(deriveSiteOrigin('', 'github')).toBeNull();
    expect(deriveSiteOrigin('https://api.x.com/auth/callback', 'github')).toBeNull();
    // provider 对不上也算认不出
    expect(deriveSiteOrigin('https://api.x.com/oauth/github', 'linuxdo')).toBeNull();
  });
});

describe('authorizeUrlPreview —— 与后端 2026-12-10 编码口径逐字节一致', () => {
  it('github：参数顺序不变，全部百分号编码（scope 的冒号也编码）', () => {
    const url = authorizeUrlPreview('github', {
      client_id: 'Ov23',
      client_secret: '',
      redirect_uri: 'https://api.x.com/api/auth/github/callback',
    });
    expect(url).toBe(
      'https://github.com/login/oauth/authorize?client_id=Ov23&redirect_uri=https%3A%2F%2Fapi.x.com%2Fapi%2Fauth%2Fgithub%2Fcallback&scope=user%3Aemail&state=00000000-0000-4000-8000-000000000000',
    );
  });

  it('linuxdo：response_type 在最前，redirect_uri 编码', () => {
    const url = authorizeUrlPreview('linuxdo', {
      client_id: 'Wx',
      client_secret: '',
      redirect_uri: 'https://api.x.com/oauth/linuxdo',
    });
    expect(url).toBe(
      'https://connect.linux.do/oauth2/authorize?response_type=code&client_id=Wx&redirect_uri=https%3A%2F%2Fapi.x.com%2Foauth%2Flinuxdo&state=00000000-0000-4000-8000-000000000000',
    );
  });

  it('google：空 scope 回落默认值 openid email profile（空格 → %20）', () => {
    const url = authorizeUrlPreview('google', {
      client_id: 'gid',
      client_secret: '',
      redirect_uri: 'https://api.x.com/api/auth/google/callback',
    });
    expect(url).toBe(
      'https://accounts.google.com/o/oauth2/v2/auth?client_id=gid&redirect_uri=https%3A%2F%2Fapi.x.com%2Fapi%2Fauth%2Fgoogle%2Fcallback&response_type=code&scope=openid%20email%20profile&state=00000000-0000-4000-8000-000000000000',
    );
    expect(GOOGLE_DEFAULT_SCOPE).toBe('openid email profile');
  });

  it('google：传后端运行时生效 scope → 预览用它（不再假设默认值）', () => {
    const url = authorizeUrlPreview(
      'google',
      { client_id: 'gid', client_secret: '', redirect_uri: 'https://a.example/oauth/google' },
      { scope: 'openid email' },
    );
    expect(url).toContain('scope=openid%20email&state=');
  });

  it('google：scope 为空白串时回落默认值', () => {
    const url = authorizeUrlPreview(
      'google',
      { client_id: 'gid', client_secret: '', redirect_uri: 'https://a.example/oauth/google' },
      { scope: '   ' },
    );
    expect(url).toContain('scope=openid%20email%20profile&state=');
  });

  it('redirect_uri 现在整体编码（& 与 ? 不再拆坏 query）', () => {
    const url = authorizeUrlPreview('github', {
      client_id: 'c',
      client_secret: '',
      redirect_uri: 'https://a.example/cb?x=1&y=2',
    });
    expect(url).toContain('redirect_uri=https%3A%2F%2Fa.example%2Fcb%3Fx%3D1%26y%3D2&scope=');
  });

  it('state 占位符是 UUID 形状（编码后不变，便于与真实串比对）', () => {
    expect(STATE_PLACEHOLDER).toMatch(/^[0-9a-f-]{36}$/);
    expect(encodeURIComponent(STATE_PLACEHOLDER)).toBe(STATE_PLACEHOLDER);
  });

  it('fixer-oauth-backend 提供的三条真实 Location 示例逐字节匹配（仅 state 换成占位 UUID）', () => {
    // 来源：fixer-oauth-backend 2026-12-10 消息里的 dummy 示例，state=s1
    const samples: Array<{
      provider: 'github' | 'google' | 'linuxdo';
      draft: { client_id: string; client_secret: string; redirect_uri: string };
      url: string;
      scope?: string;
    }> = [
      {
        provider: 'google',
        draft: {
          client_id: 'gid.apps.googleusercontent.com',
          client_secret: '',
          redirect_uri: 'https://api.example.com/api/auth/google/callback',
        },
        url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=gid.apps.googleusercontent.com&redirect_uri=https%3A%2F%2Fapi.example.com%2Fapi%2Fauth%2Fgoogle%2Fcallback&response_type=code&scope=openid%20email%20profile&state=',
      },
      {
        provider: 'github',
        draft: {
          client_id: 'hid',
          client_secret: '',
          redirect_uri: 'https://api.example.com/api/auth/github/callback',
        },
        url: 'https://github.com/login/oauth/authorize?client_id=hid&redirect_uri=https%3A%2F%2Fapi.example.com%2Fapi%2Fauth%2Fgithub%2Fcallback&scope=user%3Aemail&state=',
      },
      {
        provider: 'linuxdo',
        draft: {
          client_id: 'lid',
          client_secret: '',
          redirect_uri: 'https://api.example.com/api/auth/linuxdo/callback',
        },
        url: 'https://connect.linux.do/oauth2/authorize?response_type=code&client_id=lid&redirect_uri=https%3A%2F%2Fapi.example.com%2Fapi%2Fauth%2Flinuxdo%2Fcallback&state=',
      },
    ];
    for (const s of samples) {
      expect(authorizeUrlPreview(s.provider, s.draft, { scope: s.scope })).toBe(
        `${s.url}${STATE_PLACEHOLDER}`,
      );
    }
  });

  it('编码集与后端 encode_query_value 一致：`!\'()*` 与 UTF-8 都编码（encodeURIComponent 会放过前五个）', () => {
    const url = authorizeUrlPreview('github', {
      client_id: "a!b'c(d)e*f",
      client_secret: '',
      redirect_uri: 'https://a.example/oauth/github',
    });
    // RFC 3986 unreserved 之外全部 %XX；~ 是 unreserved，原样保留
    expect(url).toContain('client_id=a%21b%27c%28d%29e%2Af&');
    const utf8 = authorizeUrlPreview('github', {
      client_id: '中文',
      client_secret: '',
      redirect_uri: 'https://a.example/oauth/github',
    });
    expect(utf8).toContain('client_id=%E4%B8%AD%E6%96%87&');
  });
});

describe('authorizeUrlPreviewWarnings —— 难以核对的回调地址字符', () => {
  it('& / 空格 / ? / # 各自点名', () => {
    expect(authorizeUrlPreviewWarnings('https://a/b?x=1')).toHaveLength(1); // 只有 ? 一条
    expect(authorizeUrlPreviewWarnings('https://a/b&c')).toHaveLength(1);
    expect(authorizeUrlPreviewWarnings('https://a/b c')).toHaveLength(1);
    expect(authorizeUrlPreviewWarnings('https://a/b#frag')).toHaveLength(1);
  });

  it('干净地址零告警（否则告警会变成噪声）', () => {
    expect(authorizeUrlPreviewWarnings('https://api.x.com/oauth/github')).toEqual([]);
    expect(authorizeUrlPreviewWarnings('')).toEqual([]);
  });
});

// ── 公开可用性：登录页/个人中心按钮显隐 ──────────────────────────────

describe('normalizeOauthAvailability —— 公开可用性端点 adapter', () => {
  it('定稿形状：{success,data:{provider:{enabled}}}', () => {
    expect(
      normalizeOauthAvailability({
        success: true,
        data: {
          github: { enabled: true },
          google: { enabled: false },
          linuxdo: { enabled: true },
        },
      }),
    ).toEqual({ github: true, google: false, linuxdo: true });
  });

  it('防御：直接给根对象（未拆信封）也能解析', () => {
    expect(
      normalizeOauthAvailability({
        github: { enabled: false },
        google: { enabled: true },
        linuxdo: { enabled: false },
      }),
    ).toEqual({ github: false, google: true, linuxdo: false });
  });

  it('防御：条目是裸布尔或早期草案的 ready 字段', () => {
    expect(
      normalizeOauthAvailability({ github: true, google: { ready: false }, linuxdo: false }),
    ).toEqual({ github: true, google: false, linuxdo: false });
  });

  it('防御：数组形态 [{provider, enabled}]', () => {
    expect(
      normalizeOauthAvailability([
        { provider: 'github', enabled: false },
        { provider: 'google', enabled: true },
      ]),
    ).toEqual({ github: false, google: true, linuxdo: true }); // 缺失项保守视为可用
  });

  it('缺失某个 provider 键 → 保守视为可用（宁可多显示，不误藏已配置项）', () => {
    expect(normalizeOauthAvailability({ data: { google: { enabled: false } } })).toEqual({
      github: true,
      google: false,
      linuxdo: true,
    });
  });

  it('无法识别 / null / 空对象 → null（调用方回退全部显示）', () => {
    expect(normalizeOauthAvailability(null)).toBeNull();
    expect(normalizeOauthAvailability('oops')).toBeNull();
    expect(normalizeOauthAvailability({})).toBeNull();
    expect(normalizeOauthAvailability({ data: {} })).toBeNull();
  });
});

describe('按钮可用性：失败/未知必须回退为全部显示', () => {
  it('null（加载中/接口失败/超时）→ 三家全部可用', () => {
    expect(isOauthProviderEnabled(null, 'github')).toBe(true);
    expect(isOauthProviderEnabled(null, 'google')).toBe(true);
    expect(isOauthProviderEnabled(null, 'linuxdo')).toBe(true);
    expect(enabledOauthProviders(null)).toEqual(['github', 'google', 'linuxdo']);
  });

  it('只有后端明确 enabled=false 的才隐藏', () => {
    const map = { github: true, google: false, linuxdo: true } as const;
    expect(enabledOauthProviders({ ...map })).toEqual(['github', 'linuxdo']);
    expect(isOauthProviderEnabled({ ...map }, 'google')).toBe(false);
  });

  it('全 false 时返回空列表（登录页整块隐藏）', () => {
    expect(enabledOauthProviders({ github: false, google: false, linuxdo: false })).toEqual([]);
    expect(allOauthProvidersEnabled()).toEqual({ github: true, google: true, linuxdo: true });
  });
});

// ── 错误码映射（callback 与绑定） ────────────────────────────────────

/** fixer-oauth-backend 2026-12-10 定稿的 callback 错误码全表 */
const BACKEND_LOGIN_ERROR_CODES = [
  'not_configured',
  'missing_state',
  'invalid_state',
  'no_code',
  'access_denied',
  'invalid_client',
  'redirect_uri_mismatch',
  'invalid_scope',
  'invalid_grant',
  'invalid_request',
  'token_exchange_failed',
  'userinfo_failed',
  'upstream_failed',
  'disabled',
  'need_bind',
  'create_failed',
];

describe('oauthErrorI18nKey —— /login#oauth_error=<code> → 三语文案', () => {
  it.each(BACKEND_LOGIN_ERROR_CODES)('%s 有专属文案（不是兜底）', (code) => {
    const key = oauthErrorI18nKey(code);
    expect(key).not.toBe(OAUTH_ERROR_FALLBACK_KEY);
    expect(key.trim()).not.toBe('');
  });

  it('任务书里的 redirect_mismatch 简写与后端 redirect_uri_mismatch 同文案', () => {
    expect(oauthErrorI18nKey('redirect_mismatch')).toBe(
      oauthErrorI18nKey('redirect_uri_mismatch'),
    );
  });

  it('未知码 / 空码 → 兜底文案（不把原始码甩给用户）', () => {
    expect(oauthErrorI18nKey('some_future_code')).toBe(OAUTH_ERROR_FALLBACK_KEY);
    expect(oauthErrorI18nKey('')).toBe(OAUTH_ERROR_FALLBACK_KEY);
    expect(oauthErrorI18nKey('  ')).toBe(OAUTH_ERROR_FALLBACK_KEY);
  });

  it('容忍首尾空白', () => {
    expect(oauthErrorI18nKey('  not_configured  ')).toBe(
      oauthErrorI18nKey('not_configured'),
    );
  });
});

/** fixer-oauth-backend 2026-12-10 定稿的绑定回跳 reason 全表 */
const BACKEND_BIND_ERROR_REASONS = [
  'taken',
  'conflict',
  'unknown_user',
  'persist_failed',
  'no_code',
  'not_configured',
  'access_denied',
  'invalid_client',
  'redirect_uri_mismatch',
  'invalid_scope',
  'invalid_grant',
  'invalid_request',
  'token_exchange_failed',
  'userinfo_failed',
  'upstream_failed',
];

describe('oauthBindErrorI18nKey —— /profile#oauth_bind=<provider>&status=error&reason=<r>', () => {
  it.each(BACKEND_BIND_ERROR_REASONS)('%s 有专属文案（不是兜底）', (reason) => {
    const key = oauthBindErrorI18nKey(reason);
    expect(key).not.toBe(OAUTH_BIND_ERROR_FALLBACK_KEY);
    expect(key.trim()).not.toBe('');
  });

  it('未知 reason（含空串）→ 兜底文案', () => {
    expect(oauthBindErrorI18nKey('weird_future_reason')).toBe(OAUTH_BIND_ERROR_FALLBACK_KEY);
    expect(oauthBindErrorI18nKey('')).toBe(OAUTH_BIND_ERROR_FALLBACK_KEY);
  });
});

// ── i18n 三语齐全性：映射函数返回的每个 key 都必须入包 ────────────────

describe('错误码 / 诊断文案必须有 zh / en / zh-Hant 三语 key', () => {
  // 用真实调用把 readiness / preview 会产出的动态文案（i18n key）也收集进来，
  // 这些 key 在 .ts 里、i18n:check 扫不到，最容易漏出包。
  const messyReadiness = readiness(
    'github',
    { client_id: '', client_secret: '', redirect_uri: 'api.example.com/x' },
    false,
  );
  const slashReadiness = readiness(
    'google',
    { client_id: 'cid', client_secret: '', redirect_uri: 'https://a.example/oauth/google/' },
    true,
  );

  const mappedKeys = new Set<string>([
    OAUTH_ERROR_FALLBACK_KEY,
    OAUTH_BIND_ERROR_FALLBACK_KEY,
    ...BACKEND_LOGIN_ERROR_CODES.map((c) => oauthErrorI18nKey(c)),
    ...BACKEND_BIND_ERROR_REASONS.map((r) => oauthBindErrorI18nKey(r)),
    ...messyReadiness.missing,
    ...messyReadiness.warnings,
    ...messyReadiness.notes,
    ...slashReadiness.missing,
    ...slashReadiness.warnings,
    ...slashReadiness.notes,
    ...authorizeUrlPreviewWarnings('https://a.example/b?x=1&y=2#z'),
  ]);
  // 任务书点名的简写码也一并钉住
  mappedKeys.add(oauthErrorI18nKey('redirect_mismatch'));

  type Bundle = Record<string, string>;
  const bundles: Array<[string, Bundle]> = [
    ['zh', zh as Bundle],
    ['en', en as Bundle],
    ['zh-Hant', zhHant as Bundle],
  ];

  it.each(bundles)('%s.json 包含全部映射 key', (_name, bundle) => {
    const missing = [...mappedKeys].filter(
      (key) => !Object.prototype.hasOwnProperty.call(bundle, key),
    );
    expect(missing).toEqual([]);
  });

  it('en / zh-Hant 的值不能是 [TODO en] 占位或与简体原文完全相同（漏翻检测）', () => {
    const keys = [...mappedKeys];
    const untranslatedEn = keys.filter((k) => (en as Bundle)[k]?.startsWith('[TODO en]'));
    expect(untranslatedEn).toEqual([]);
    // zh-Hant：简体原文的 key 必须真的转过繁体（映射表里的 key 全部含汉字）
    const sameAsZh = keys.filter((k) => (zhHant as Bundle)[k] === (zh as Bundle)[k]);
    expect(sameAsZh).toEqual([]);
  });
});
