/**
 * AIGX · 鉴权会话单点（Phase 2 基建）：登录态读取、鉴权请求头、清会话与 401 统一处理。
 *
 * 原 client.ts / sync.ts / network.ts / stream.ts / endpoints 里各自内联的
 * 「401 → 清会话 + 跳登录页」块收敛到本模块；行为与原 client.ts 401 分支严格等价：
 *   - 有令牌且不在登录页（含子路径）：清除整组登录态键并跳 /login；
 *   - 无令牌或已在登录页：不动会话、不跳转；
 *   - 任何情况下都抛 Error('Unauthorized')。
 *
 * skipAuthRedirect 的判定留在调用方：登录 / TOTP / 改密等**以 401 表达业务错误**
 * 的接口不参与登出逻辑（与原 client.ts 一致），这类调用方自己处理错误文案，
 * 不得调用 handleUnauthorized。
 *
 * 存储读写一律复用 Phase 1 的 lib/storage 封装，键取自 storage-keys 的 AUTH
 * 命名空间——键名字面量不落本模块；存储不可用（隐私模式 / 禁用 / 配额满）
 * 一律静默，与原 client.ts 吞掉 localStorage 异常的口径一致。
 */
import { getString, remove } from '../lib/storage';
import { STORAGE_KEYS } from '../lib/storage-keys';

const { AUTH } = STORAGE_KEYS;

/** 登录页路径：已在此页或其子路径时不重复跳转、不清会话（判据与原 client.ts 一致） */
const LOGIN_PATH = '/login';

/** 读取登录令牌；无令牌或存储不可用返回 null */
export function getToken(): string | null {
  return getString(AUTH.TOKEN);
}

/** 鉴权请求头：无令牌返回空对象（不带 Authorization 头） */
export function authHeaders(): Record<string, string> {
  const token = getToken();
  if (!token) return {};
  return { Authorization: `Bearer ${token}` };
}

/** 清除整组登录态键（token/email/username/role/expires_at/must_change_password） */
export function clearSession(): void {
  remove(AUTH.TOKEN);
  remove(AUTH.EMAIL);
  remove(AUTH.USERNAME);
  remove(AUTH.ROLE);
  remove(AUTH.EXPIRES_AT);
  remove(AUTH.MUST_CHANGE_PASSWORD);
}

/**
 * 401 统一处理（与原 client.ts 401 分支严格等价）：有令牌且不在登录页 →
 * 清会话并跳登录页；无论是否执行了清理，必抛 Error('Unauthorized')。
 *
 * 仅在「401 且调用方未声明 skipAuthRedirect」时调用；skipAuthRedirect 接口
 * （登录 / 二次验证 / 改密等）由调用方自行处理错误，不调用本函数。
 */
export function handleUnauthorized(): never {
  const token = getToken();
  if (token && !window.location.pathname.startsWith(LOGIN_PATH)) {
    clearSession();
    if (window.location.pathname !== LOGIN_PATH) {
      window.location.href = LOGIN_PATH;
    }
  }
  throw new Error('Unauthorized');
}
