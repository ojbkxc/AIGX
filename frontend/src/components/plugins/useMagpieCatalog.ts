import { useCallback, useEffect, useRef, useState } from 'react';
import {
  listMagpieCatalog,
  refreshMagpieCatalog,
  type MagpieCatalog,
} from '../../api/magpieCatalog';
import { request } from '../../api/client';

/** 首次 GET 可能返回 entries: [] + refreshing:true；有界轮询，不做无限重试。 */
export const MAGPIE_CATALOG_POLL_MS = 1500;
export const MAGPIE_CATALOG_MAX_POLLS = 4;

export type MagpieCatalogResource =
  | { kind: 'loading' }
  | { kind: 'ready'; catalog: MagpieCatalog }
  | { kind: 'unavailable'; status?: number }
  | { kind: 'error'; status?: number };

/** 脚本宿主运行环境状态（`GET /api/plugins/scripts/runtime`）。 */
export type ScriptRuntimeStatus = {
  supported: boolean;
  host: string;
  reason: string;
  message: string;
  capabilities: Record<string, boolean>;
};

export type ScriptRuntimeResource =
  | { kind: 'loading' }
  | { kind: 'ready'; status: ScriptRuntimeStatus }
  | { kind: 'unavailable'; status?: number }
  | { kind: 'error'; status?: number };

function parseRuntimeStatus(data: Record<string, unknown>): ScriptRuntimeStatus {
  const capabilities = (typeof data.capabilities === 'object' && data.capabilities !== null)
    ? Object.fromEntries(
      Object.entries(data.capabilities as Record<string, unknown>)
        .filter(([, value]) => typeof value === 'boolean'),
    ) as Record<string, boolean>
    : {};
  return {
    supported: data.supported === true,
    host: typeof data.host === 'string' ? data.host : 'unknown',
    reason: typeof data.reason === 'string' ? data.reason : '',
    message: typeof data.message === 'string' ? data.message : '',
    capabilities,
  };
}

/**
 * 读取脚本宿主运行环境状态。接口 503/失败如实返回，不假设「不支持」；
 * 只有真实 supported=false 才据此禁用脚本安装/运行按钮。
 */
export function useScriptRuntime(enabled = true): readonly [ScriptRuntimeResource, () => void] {
  const [resource, setResource] = useState<ScriptRuntimeResource>({ kind: 'loading' });
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setResource({ kind: 'loading' });
    request<{ success?: boolean; data?: Record<string, unknown> }>(
      'GET', '/api/plugins/scripts/runtime', null, { signal: controller.signal },
    ).then(
      (payload) => {
        if (controller.signal.aborted) return;
        const data = payload?.data;
        if (!data || typeof data !== 'object') {
          setResource({ kind: 'error' });
          return;
        }
        setResource({ kind: 'ready', status: parseRuntimeStatus(data) });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setResource({ kind: 'unavailable', status: statusOf(error) });
      },
    );
    return () => controller.abort();
  }, [enabled, generation]);
  return [resource, () => setGeneration((value) => value + 1)] as const;
}

function statusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' && Number.isInteger(status) ? status : undefined;
}

function failureResource(error: unknown): MagpieCatalogResource {
  const status = statusOf(error);
  return status === 503 ? { kind: 'unavailable', status } : { kind: 'error', status };
}

export type MagpieCatalogState = {
  resource: MagpieCatalogResource;
  refreshing: boolean;
  refreshError: number | undefined;
  refresh: () => Promise<boolean>;
  reload: () => void;
};

/**
 * 读取喜鹊插件目录（GET /api/plugins/magpie/catalog）。
 * refreshing:true 时延迟重读最多 MAGPIE_CATALOG_MAX_POLLS 次；刷新失败保留旧快照。
 */
export function useMagpieCatalog(enabled = true): MagpieCatalogState {
  const [resource, setResource] = useState<MagpieCatalogResource>({ kind: 'loading' });
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<number | undefined>(undefined);
  const [generation, setGeneration] = useState(0);
  const tokenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearPending = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const poll = useCallback((controller: AbortController, token: number, retries: number) => {
    listMagpieCatalog(controller.signal).then(catalog => {
      if (token !== tokenRef.current) return;
      setResource({ kind: 'ready', catalog });
      if (catalog.refreshing && retries < MAGPIE_CATALOG_MAX_POLLS) {
        timerRef.current = setTimeout(() => {
          if (token === tokenRef.current) poll(controller, token, retries + 1);
        }, MAGPIE_CATALOG_POLL_MS);
      }
    }, error => {
      if (token !== tokenRef.current || controller.signal.aborted) return;
      setResource(previous => previous.kind === 'ready' ? previous : failureResource(error));
    });
  }, []);

  useEffect(() => {
    setRefreshing(false);
    setRefreshError(undefined);
    if (!enabled) return;
    const token = ++tokenRef.current;
    clearPending();
    const controller = new AbortController();
    abortRef.current = controller;
    setResource(previous => (
      previous.kind === 'ready' && previous.catalog.refreshing ? previous : { kind: 'loading' }
    ));
    poll(controller, token, 0);
    return () => {
      tokenRef.current += 1;
      clearPending();
    };
  }, [enabled, clearPending, poll, generation]);

  const refresh = useCallback(() => {
    if (refreshing || !enabled) return Promise.resolve(false);
    setRefreshing(true);
    setRefreshError(undefined);
    const token = ++tokenRef.current;
    clearPending();
    const controller = new AbortController();
    abortRef.current = controller;
    return refreshMagpieCatalog(controller.signal).then(catalog => {
      if (token !== tokenRef.current) return false;
      setResource({ kind: 'ready', catalog });
      setRefreshing(false);
      if (catalog.refreshing) {
        const pollController = new AbortController();
        abortRef.current = pollController;
        timerRef.current = setTimeout(() => {
          if (token === tokenRef.current) poll(pollController, token, 0);
        }, MAGPIE_CATALOG_POLL_MS);
      }
      return true;
    }, error => {
      if (token !== tokenRef.current || controller.signal.aborted) return false;
      // 刷新失败保留旧快照，只显示刷新失败状态。
      setRefreshError(statusOf(error) ?? 0);
      setRefreshing(false);
      return false;
    });
  }, [enabled, refreshing, clearPending, poll]);

  const reload = useCallback(() => setGeneration(value => value + 1), []);

  return { resource, refreshing, refreshError, refresh, reload };
}
