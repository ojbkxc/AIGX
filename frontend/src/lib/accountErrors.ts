// Map the account API's known messages to actionable UI copy. Do not display
// proxy messages, deployment configuration, or unknown storage errors.
const messages = new Map<string, string>([
  ['验证码错误', '验证码错误，请核对后重试'],
  ['验证码已过期或不存在，请重新获取', '验证码已过期，请重新获取'],
  ['二次验证会话已过期，请重新登录', '两步验证已过期，请返回登录重试'],
  ['Invalid or expired reset token', '重置链接无效或已过期，请重新获取'],
  ['注册已关闭', '注册已关闭'],
  ['邮箱后缀不在注册白名单内', '这个邮箱后缀暂不支持注册'],
  ['注册失败: email already exists', '该邮箱已注册，请登录或重置密码'],
  ['用户名已存在', '用户名已被占用，请换一个'],
  ['密码长度至少6位', '密码长度至少6位'],
  ['旧密码不正确', '当前密码不正确，请重试'],
]);

function rawMessage(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : '';
}

function statusOf(error: unknown): number | undefined {
  return error instanceof Error ? (error as Error & { status?: number }).status : undefined;
}

export function accountErrorKey(error: unknown, fallback: string): string {
  const raw = rawMessage(error);
  const status = statusOf(error);
  if (status !== undefined && status >= 500) return fallback;
  if (status === 429 || /频繁|too many/i.test(raw)) return '尝试过于频繁，请稍后再试';
  if (/网络连接失败|Failed to fetch|NetworkError/i.test(raw)) return '网络连接失败，请检查网络后重试';
  return messages.get(raw) ?? fallback;
}

export function signInErrorKey(error: unknown, mode: 'password' | 'code' | 'totp'): string {
  const raw = rawMessage(error);
  const status = statusOf(error);
  let fallback = '登录失败，请稍后重试';
  if (status === 403) fallback = '该账号已被禁用或没有登录权限';
  if (status === 401 || raw === 'Unauthorized' || /invalid credentials/i.test(raw)) {
    fallback = mode === 'password'
      ? '账号或密码错误，请检查后重试'
      : mode === 'code' ? '验证码错误，请核对后重试' : '两步验证失败';
  }
  return accountErrorKey(error, fallback);
}
