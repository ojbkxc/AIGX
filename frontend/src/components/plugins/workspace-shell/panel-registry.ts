/**
 * 面板注册表的唯一接入点。
 *
 * 面板由 plugin-menu-panels 在 `components/plugins/workspace/` 独占实现，并从
 * `components/plugins/workspace/index.ts` 导出 `PLUGIN_WORKSPACE_PANELS`。
 * 菜单壳通过 `import.meta.glob` 惰性发现该模块：
 *   - 该文件存在（集成后）→ 自动加载并渲染对应面板；
 *   - 该文件不存在（本壳独立分支）→ 返回空注册表，由面板槽位渲染诚实回退说明。
 *
 * 这样两条分支各自可独立 tsc / vitest / 构建，合并后无需再改一行接线。
 */
import { useEffect, useState } from 'react';
import type {
  WorkspacePanelComponent,
  WorkspacePanelId,
  WorkspacePanelRegistry,
} from './types';

type PanelModule = { PLUGIN_WORKSPACE_PANELS?: unknown };

const PANEL_MODULE_LOADERS = import.meta.glob<PanelModule>('../workspace/index.ts');

const PANEL_IDS: readonly WorkspacePanelId[] = [
  'home',
  'installed',
  'providers',
  'scheduled',
  'collectors',
  'sources',
  'file-inspect',
  'settings',
  'notes',
];

function isComponentLike(value: unknown): value is WorkspacePanelComponent {
  if (typeof value === 'function') return true;
  // React.lazy / React.memo / forwardRef 产物是带 $$typeof 的对象。
  return typeof value === 'object' && value !== null && '$$typeof' in value;
}

/** 从模块命名空间里提取注册表；未知/非法条目被丢弃，不抛错。 */
export function registryFromModule(module: PanelModule | null | undefined): WorkspacePanelRegistry {
  const raw = module?.PLUGIN_WORKSPACE_PANELS;
  if (!raw || typeof raw !== 'object') return {};
  const source = raw as Record<string, unknown>;
  const registry: WorkspacePanelRegistry = {};
  for (const id of PANEL_IDS) {
    const candidate = source[id];
    if (isComponentLike(candidate)) registry[id] = candidate;
  }
  return registry;
}

let cached: Promise<WorkspacePanelRegistry> | null = null;

/** 惰性加载面板注册表（整个会话只尝试一次）。 */
export function loadWorkspacePanelRegistry(): Promise<WorkspacePanelRegistry> {
  if (cached) return cached;
  const loader = Object.values(PANEL_MODULE_LOADERS)[0];
  cached = loader
    ? loader().then(registryFromModule, () => ({}))
    : Promise.resolve({});
  return cached;
}

/** 测试注入用：重置缓存（仅测试调用）。 */
export function resetWorkspacePanelRegistryForTests(): void {
  cached = null;
}

export type WorkspacePanelRegistryState = {
  loaded: boolean;
  panels: WorkspacePanelRegistry;
};

/**
 * 读取面板注册表。传入 `override`（仅测试/嵌入场景）时直接使用，不触发 glob 加载。
 */
export function useWorkspacePanelRegistry(
  override?: WorkspacePanelRegistry,
): WorkspacePanelRegistryState {
  const [state, setState] = useState<WorkspacePanelRegistryState>(() =>
    override ? { loaded: true, panels: override } : { loaded: false, panels: {} },
  );

  useEffect(() => {
    if (override) {
      setState({ loaded: true, panels: override });
      return;
    }
    let active = true;
    void loadWorkspacePanelRegistry().then(panels => {
      if (active) setState({ loaded: true, panels });
    });
    return () => {
      active = false;
    };
  }, [override]);

  return state;
}
