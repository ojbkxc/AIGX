/**
 * 面板品牌自定义 hook（对标 Agent2API 3.5.0）。
 *
 * - 登录页 / 侧栏在无会话状态下也能渲染品牌：用公开端点 `GET /api/public/branding`。
 * - 应用启动时调用一次 `applyBrandingToDocument` 即可：设置 `document.title`、
 *   替换 `<link rel="icon">` 的 href。favicon 始终有值（后端已回落到 logo）。
 * - 品牌数据在设置页保存后不自动刷新（需重新加载页面或重新调用 hook）。
 */
import { useEffect, useState } from 'react';
import { endpoints as usersModelsApi } from '../api/endpoints/users_models';
import type { BrandingData } from '../types';

/** 默认品牌（后端未响应/失败时回退，与后端默认值一致） */
const DEFAULT_BRANDING: BrandingData = {
  panel_name: 'AIGX',
  logo_url: '/logo.png',
  favicon_url: '/logo.png',
  title: 'AIGX — AI 中转网关',
};

/** 应用品牌到 document（title + favicon），幂等。 */
function applyBrandingToDocument(b: BrandingData): void {
  if (typeof document !== 'undefined') {
    document.title = b.title || `${b.panel_name} — AI 中转网关`;
    const faviconLink = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (faviconLink) {
      faviconLink.href = b.favicon_url || b.logo_url || '/logo.png';
    } else {
      const link = document.createElement('link');
      link.rel = 'icon';
      link.href = b.favicon_url || b.logo_url || '/logo.png';
      document.head.appendChild(link);
    }
  }
}

/**
 * 获取面板品牌信息。
 *
 * - 首次调用会拉取公开端点；失败回退 DEFAULT_BRANDING。
 * - 返回的数据同时应用于 document（title/favicon）。
 * - `enabled` 控制是否在挂载时自动拉取（默认 true）。
 */
export function useBranding(enabled = true): BrandingData {
  const [branding, setBranding] = useState<BrandingData>(DEFAULT_BRANDING);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void loadBranding().then((b) => {
      if (cancelled || !b) return;
      setBranding(b);
      applyBrandingToDocument(b);
    });
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return branding;
}

/** 成功结果的缓存时长：足够覆盖「登录 ↔ 注册」「切换账号」这类短时重挂载。 */
const BRANDING_TTL_MS = 60_000;

let cachedBranding: { data: BrandingData; at: number } | null = null;
let inflightBranding: Promise<BrandingData | null> | null = null;

/** 并发挂载与短时重挂载共享同一次 `/api/public/branding` 请求；失败不缓存，下次可重试。 */
function loadBranding(): Promise<BrandingData | null> {
  if (cachedBranding && Date.now() - cachedBranding.at < BRANDING_TTL_MS) {
    return Promise.resolve(cachedBranding.data);
  }
  if (inflightBranding) return inflightBranding;
  inflightBranding = usersModelsApi
    .getPublicBranding()
    .then((res) => {
      if (!res.success || !res.data) return null;
      const b = res.data;
      if (typeof b.panel_name !== 'string' || !b.panel_name.trim()) return null;
      cachedBranding = { data: b, at: Date.now() };
      return b;
    })
    .catch(() => null)
    .finally(() => {
      inflightBranding = null;
    });
  return inflightBranding;
}

/** 测试用：清掉模块级缓存（生产代码不需要调用）。 */
export function resetBrandingCache(): void {
  cachedBranding = null;
  inflightBranding = null;
}

export default useBranding;
