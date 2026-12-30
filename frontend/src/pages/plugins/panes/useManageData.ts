import { useEffect, useMemo, useState } from 'react';
import { listPluginInstalls, listPluginSources, type PluginInstall, type PluginSource } from '../../../api/pluginCenter';
import { getTaskPluginsPayload, listTaskJobs, type TaskJob, type TaskPlugin, type TaskPluginsPayload } from '../../../api/taskPlugins';
import {
  collectorEntries,
  failedResource,
  installedCollectorVersions,
  type Resource,
} from '../resourceTypes';

export function useScheduledCatalog(reload: number, enabled = true): Resource<TaskPluginsPayload> {
  const [catalog, setCatalog] = useState<Resource<TaskPluginsPayload>>({ kind: 'loading' });
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    getTaskPluginsPayload(controller.signal).then(
      (value) => { if (!controller.signal.aborted) setCatalog({ kind: 'ready', value }); },
      (error) => { if (!controller.signal.aborted) setCatalog(failedResource(error) as Resource<TaskPluginsPayload>); },
    );
    return () => controller.abort();
  }, [reload, enabled]);
  return catalog;
}

/**
 * 定时任务 rail 的数据：任务插件 + 任务实例（真实 `/api/task-plugins`、`/api/task-jobs`）。
 * 两个接口分别结算；一个挂了不把另一个也判失败（也不把失败伪造成空列表）。
 */
export function useScheduledData(reload: number, sharedCatalog?: Resource<TaskPluginsPayload>): {
  plugins: Resource<TaskPlugin[]>;
  jobs: Resource<TaskJob[]>;
  catalog: Resource<TaskPluginsPayload>;
  loading: boolean;
} {
  const local = useScheduledCatalog(reload, !sharedCatalog);
  const catalog = sharedCatalog ?? local;
  const plugins = useMemo<Resource<TaskPlugin[]>>(() => catalog.kind === 'ready'
    ? { kind: 'ready', value: catalog.value.plugins } : catalog, [catalog]);
  const [jobs, setJobs] = useState<Resource<TaskJob[]>>({ kind: 'loading' });

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setJobs({ kind: 'loading' });
    listTaskJobs(controller.signal).then(
      (value) => { if (active) setJobs({ kind: 'ready', value }); },
      (error) => { if (active) setJobs(failedResource(error) as Resource<TaskJob[]>); },
    );
    return () => { active = false; controller.abort(); };
  }, [reload]);

  return { plugins, jobs, catalog, loading: plugins.kind === 'loading' && jobs.kind === 'loading' };
}

/**
 * 用量采集 rail 的数据：插件 sources 的 local_collector 目录条目 + 安装记录。
 * AIGX 没有采集运行接口，这里只读目录/安装状态，不推断运行结果。
 */
export function useCollectorsData(reload: number, enabled = true): {
  sources: Resource<PluginSource[]>;
  installs: Resource<PluginInstall[]>;
  loading: boolean;
  entries: ReturnType<typeof collectorEntries>;
  installRows: ReturnType<typeof installedCollectorVersions>;
} {
  const [sources, setSources] = useState<Resource<PluginSource[]>>({ kind: 'loading' });
  const [installs, setInstalls] = useState<Resource<PluginInstall[]>>({ kind: 'loading' });

  useEffect(() => {
    if (!enabled) return undefined;
    const controller = new AbortController();
    let active = true;
    setSources({ kind: 'loading' });
    setInstalls({ kind: 'loading' });
    listPluginSources(controller.signal).then(
      (value) => { if (active) setSources({ kind: 'ready', value }); },
      (error) => { if (active) setSources(failedResource(error) as Resource<PluginSource[]>); },
    );
    listPluginInstalls(controller.signal).then(
      (value) => { if (active) setInstalls({ kind: 'ready', value }); },
      (error) => { if (active) setInstalls(failedResource(error) as Resource<PluginInstall[]>); },
    );
    return () => { active = false; controller.abort(); };
  }, [reload, enabled]);

  const entries = useMemo(
    () => (sources.kind === 'ready' ? collectorEntries(sources.value) : []),
    [sources],
  );
  const installRows = useMemo(
    () => (installs.kind === 'ready' ? installedCollectorVersions(installs.value) : []),
    [installs],
  );

  return {
    sources,
    installs,
    loading: sources.kind === 'loading' && installs.kind === 'loading',
    entries,
    installRows,
  };
}
