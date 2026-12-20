import type { ComponentType } from 'react';
import { describe, expect, it } from 'vitest';
import { registryFromModule } from './panel-registry';
import type { WorkspacePanelId } from './types';

const fakePanel = (() => null) as unknown as ComponentType<never>;

describe('插件工作区面板注册表提取', () => {
  it('只接受已知面板 id 与组件形态（函数 / React 组件对象）', () => {
    const registry = registryFromModule({
      PLUGIN_WORKSPACE_PANELS: {
        home: fakePanel,
        installed: fakePanel,
        sources: { $$typeof: Symbol.for('react.lazy') },
        providers: 'not-a-component',
        unknown: fakePanel,
      },
    });
    expect(Object.keys(registry).sort()).toEqual(['home', 'installed', 'sources']);
  });

  it('模块缺失或导出形态不对时返回空表，不抛错', () => {
    expect(registryFromModule(undefined)).toEqual({});
    expect(registryFromModule(null)).toEqual({});
    expect(registryFromModule({})).toEqual({});
    expect(registryFromModule({ PLUGIN_WORKSPACE_PANELS: [] })).toEqual({});
  });

  it('覆盖全部约定面板 id 时全部保留', () => {
    const ids: WorkspacePanelId[] = [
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
    const registry = registryFromModule({
      PLUGIN_WORKSPACE_PANELS: Object.fromEntries(ids.map(id => [id, fakePanel])),
    });
    expect(Object.keys(registry).sort()).toEqual([...ids].sort());
  });
});
