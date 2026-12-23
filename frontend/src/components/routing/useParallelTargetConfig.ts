/**
 * useParallelTargetConfig —— 配置视图与路由组卡片共用的「按目标开关并发」数据钩子
 * （对齐 Agent2API v3.7.4 routing-page.tsx 的 `saveQuickParallel` + `parallelView`）。
 *
 * 职责：
 * - 拉取 `GET /api/routing/parallel`（设置 + 版本 + 目标清单 + `executionWired`）；
 * - 保存一个目标：先取最新版本，再用 `withTargetOverride` 原子合并后
 *   `PUT {settings, revision}`（版本冲突 409 → 重新拉取并抛错，不静默覆盖）；
 * - 监听 `rt:parallel-changed`：总览面板保存后（同页其他 mount）这里立刻同步，
 *   弹窗里的「当前生效」摘要不会停在旧值。
 *
 * 失败不吞：`load`/`save` 的错误都落到 `error`，调用方如实展示。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { request } from '../../api/client';
import {
  DEFAULT_PARALLEL_SETTINGS,
  PARALLEL_CHANGED_EVENT,
  withTargetOverride,
  type ParallelOverride,
  type ParallelSettings,
  type ParallelTargetView,
} from '../../pages/routing/ParallelRequestsPanel';

export interface ParallelView {
  settings: ParallelSettings;
  defaults: ParallelSettings;
  revision: string;
  configured: boolean;
  targets: ParallelTargetView[];
  executionWired?: boolean;
}

/** 事件名 `PARALLEL_CHANGED_EVENT` 与总览面板同源（由 ParallelRequestsPanel 导出并 import）。 */

function statusOf(err: unknown): number | undefined {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function useParallelTargetConfig(active: boolean) {
  const [view, setView] = useState<ParallelView | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const load = useCallback(async (): Promise<void> => {
    try {
      const res = await request<{ success?: boolean; data?: ParallelView }>('GET', '/api/routing/parallel');
      if (!alive.current) return;
      if (!res?.success || !res.data) throw new Error('Invalid parallel policy response');
      setView(res.data);
      setError('');
    } catch (err) {
      if (alive.current) setError(errText(err));
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void load();
  }, [active, load]);

  useEffect(() => {
    if (!active) return;
    const sync = (): void => {
      void load();
    };
    window.addEventListener(PARALLEL_CHANGED_EVENT, sync);
    return () => window.removeEventListener(PARALLEL_CHANGED_EVENT, sync);
  }, [active, load]);

  /**
   * 保存单个目标。`view` 为 null（尚未拉到）时先拉一次，避免把「无版本」当
   * 空配置写库（后端会 400「缺少 revision」）。
   */
  const saveTarget = useCallback(
    async (targetId: string, enabled: boolean, override: ParallelOverride | null): Promise<void> => {
      setBusy(true);
      setError('');
      try {
        const latest = await request<{ success?: boolean; data?: ParallelView }>('GET', '/api/routing/parallel');
        if (!latest?.success || !latest.data) throw new Error('Invalid parallel policy response');
        const settings = withTargetOverride(
          latest.data.settings ?? DEFAULT_PARALLEL_SETTINGS,
          targetId,
          enabled,
          override,
        );
        const saved = await request<{ success?: boolean; data?: ParallelView }>('PUT', '/api/routing/parallel', {
          settings,
          revision: latest.data.revision,
        });
        if (!saved?.success || !saved.data) throw new Error('Invalid parallel policy response');
        if (!alive.current) return;
        setView(saved.data);
        window.dispatchEvent(new CustomEvent<ParallelView>(PARALLEL_CHANGED_EVENT, { detail: saved.data }));
      } catch (err) {
        const message = statusOf(err) === 409
          ? '并发请求设置已在其他窗口修改，请重新读取后保存。'
          : errText(err);
        if (alive.current) {
          setError(message);
          void load();
        }
        throw err;
      } finally {
        if (alive.current) setBusy(false);
      }
    },
    [load],
  );

  return { view, error, busy, load, saveTarget };
}
