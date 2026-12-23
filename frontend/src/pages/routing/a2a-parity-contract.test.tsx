/// <reference types="vite/client" />
import { describe, it, expect } from 'vitest';
// 只读源码文本，不走真实模块：同批跑其它路由测试时能拿到干净的虚拟模块图。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const source = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
import zh from '../../i18n/zh.json';
import en from '../../i18n/en.json';
import zhHant from '../../i18n/zh-Hant.json';

/**
 * A2A v3.7.4 路由页（routing-page.tsx）1:1 对照守卫。
 * 参照实现（只读，可能不在本机）：D:\tmp\a2a-beta4\desktop-tauri\ui-islands\src\islands\routing-page.tsx
 * 差距矩阵：docs/a2a-routing-parity.md
 *
 * 只做源码标记断言：A2A 路由页每个可见区块在 AIGX 必须有对应入口；
 * AIGX 后端没有的能力（并发多路发车数据面）必须以文案说明，不许伪装成已执行。
 *
 * 源码在每条用例里现读（`source()` 放进 it）：模块级读取会在收集阶段就把 tsx 文本
 * 带进模块图，同批跑 `Routing.test.tsx` 时后者拿到的虚拟模块状态不同，懒加载页面
 * 迟迟不挂载、5s 用例超时。
 */
const ALL_SOURCES = ['../Routing.tsx', './RoutingConfigView.tsx', '../../components/routing/RoutingWorkspace.tsx', './ParallelRequestsPanel.tsx'];

describe('routing page 1:1 with A2A', () => {
  it('keeps the A2A mode switch: config / replay / plugins / proxy', () => {
    const page = source('../Routing.tsx');
    expect(page).toMatch(/type RoutingMode = 'config' \| 'replay' \| 'plugins' \| 'proxy'/);
    for (const marker of ['路由配置', '请求回放', '插件路由', '路由网络']) {
      expect(page, marker).toContain(marker);
    }
  });

  it('keeps every config panel: global / errors / parallel / compact / vision / title / group', () => {
    const page = source('../Routing.tsx');
    expect(page).toMatch(/type ConfigPanel = 'global' \| 'errors' \| 'parallel' \| 'compact' \| 'vision' \| 'title' \| 'group'/);
    for (const marker of ['全局默认', '错误处理', '并发请求', '特殊请求路由', '自定义路由组']) {
      expect(page, marker).toContain(marker);
    }
  });

  it('keeps policy, sticky, profile and preview controls', () => {
    const config = source('./RoutingConfigView.tsx');
    for (const marker of ['路由策略', '会话粘滞', '生效优先级', '能力需求', '分层档案', '预演', '保存路由', '路由关系图']) {
      expect(config, marker).toContain(marker);
    }
  });

  it('keeps replay filters and request log', () => {
    const page = source('../Routing.tsx');
    // 回放左栏已切到 flow 端点（A2A 同端同参）：窗口 5/10/30/60 分钟 + 仅在途 + 模型下拉 + 搜索。
    // 「仅失败」随 flow 口径移除（A2A flow 不提供失败过滤），不在标记里。
    for (const marker of ['请求日志', '搜索请求、模型或账号', '仅在途', '全部模型', '重置筛选', '回放链接已复制']) {
      expect(page, marker).toContain(marker);
    }
  });

  it('keeps the model override comparison workspace', () => {
    const workspace = source('../../components/routing/RoutingWorkspace.tsx');
    for (const marker of ['模型覆盖对比', '来源层', '该模型生效值']) {
      expect(workspace, marker).toContain(marker);
    }
  });

  it('states honestly what the backend cannot do instead of faking it', () => {
    const page = source('../Routing.tsx');
    const config = source('./RoutingConfigView.tsx');
    const workspace = source('../../components/routing/RoutingWorkspace.tsx');
    const parallel = source('./ParallelRequestsPanel.tsx');
    // 并发多路发车：数据面已接通（executionWired）。旧版视图（无该字段）仍必须明说
    // 「数据面尚未接入并发多路发车执行」，不把配置伪装成已执行。
    expect(parallel).toContain('数据面尚未接入并发多路发车执行');
    expect(parallel).toContain('executionWired');
    // 档案保存端点缺失 / 无版本校验：必须明说，不假装已保存
    expect(config).toContain('保存端点未就绪');
    expect(config).toContain('当前服务未提供版本校验');
    // 候选预演缺失
    expect(page).toContain('当前服务不支持候选预演');
    // 工作台端点缺失
    expect(workspace).toContain('路由工作台端点尚未就绪');
  });

  it('has a gap matrix document and every marker exists in all three locales', () => {
    const doc = source('../../../../docs/a2a-routing-parity.md');
    const all = ALL_SOURCES.map(source).join('\n');
    expect(doc).toContain('差距矩阵');
    const locales = [zh, en, zhHant] as Record<string, string>[];
    for (const key of ['路由配置', '请求回放', '插件路由', '路由网络', '错误处理', '并发请求']) {
      expect(all, key).toContain(key);
      for (const loc of locales) expect(Object.prototype.hasOwnProperty.call(loc, key), key).toBe(true);
    }
  });
});
