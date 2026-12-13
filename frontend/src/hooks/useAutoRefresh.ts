import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import type { ScheduledTaskItem } from '../types';

const tasksKey = ['page-refresh-tasks'] as const;

/** 控件和计时器共享一次管理员任务查询。写回成功后立即同步，避免旧 GET 覆盖新设置。 */
export function useAutoRefresh(
  taskId: string,
  refresh: () => void | Promise<void>,
  active = true,
) {
  const client = useQueryClient();
  const { data } = useQuery({
    queryKey: tasksKey,
    queryFn: async () => (await api.getScheduledTasks()).data?.tasks ?? [],
    enabled: active,
    staleTime: 60_000,
    refetchInterval: 60_000,
    refetchOnWindowFocus: 'always',
    retry: false,
  });
  const task = active ? data?.find((item) => item.id === taskId) : undefined;
  const onSaved = async (saved: ScheduledTaskItem): Promise<void> => {
    await client.cancelQueries({ queryKey: tasksKey });
    client.setQueryData<ScheduledTaskItem[]>(tasksKey, (prev) =>
      prev?.map((item) => item.id === saved.id ? saved : item),
    );
  };
  const intervalMs = task?.enabled ? task.interval * (task.unit === 'minutes' ? 60_000 : 1000) : 0;
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const pollingRef = useRef(false);

  // 数据轮询定时器：配置一变就重排；卸载时清表。任务被关掉时不排定时器
  // （而不是排一个永不触发的），否则「关掉了但定时器还在跑」会让「间隔改了却像没生效」
  // 变得难排查。页面隐藏时**真正停止** interval（不是让它空转），可见时再起。
  useEffect(() => {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;

    const tick = (): void => {
      if (document.hidden) return; // 双保险：可见性切换竞态下也不在后台打请求
      if (pollingRef.current) return; // 上一轮没回来就跳过这一拍
      pollingRef.current = true;
      void Promise.resolve().then(() => refreshRef.current())
        .catch(() => undefined)
        .finally(() => {
          pollingRef.current = false;
        });
    };

    let timer: number | undefined;
    const start = (): void => {
      if (timer !== undefined) return;
      timer = window.setInterval(tick, intervalMs);
    };
    const stop = (): void => {
      if (timer === undefined) return;
      window.clearInterval(timer);
      timer = undefined;
    };
    const onVisibility = (): void => {
      if (document.hidden) stop();
      else start();
    };

    if (!document.hidden) start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [intervalMs, taskId]);
  return { task, onSaved };
}
