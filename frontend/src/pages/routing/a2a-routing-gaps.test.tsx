/// <reference types="vite/client" />
import { describe, it, expect } from 'vitest';
// 只读源码文本守卫：本轮收口的 A2A v3.7.4 剩余缺口必须有真实接线，不许只改文案。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const source = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

const routing = source('../Routing.tsx');
const config = source('./RoutingConfigView.tsx');
const sticky = source('../../../components/RouteSticky.tsx');
const replay = source('../../../components/RouteReplay.tsx');
const groupEditor = source('../../../components/routing/GroupEditor.tsx');
const createDialog = source('../../../components/routing/routing-create-dialog.tsx');
const tickets = source('../../../api/endpoints/tickets.ts');
const types = source('../../../types/routing-profile.ts');

describe('routing A2A v3.7.4 remaining-gap closure', () => {
  it('keeps a top-bar sticky entry and a deep-linkable config panel parser', () => {
    // 顶栏常驻「会话粘滞」按钮（A2A routing-page.tsx:300 的同位置入口）
    expect(routing).toMatch(/rt-pagebar-actions[\s\S]{0,400}?会话粘滞[\s\S]{0,200}?scrollToSticky/);
    // 深链：?tab=replay|config、?panel=…、?group=…、?sticky=1、?scope=…
    expect(routing).toContain('tabParam === \'replay\'');
    expect(routing).toContain('parseConfigPanel(params.get(\'panel\'))');
    expect(routing).toContain("params.get('group')");
    expect(routing).toMatch(/q\.get\('sticky'\) === '1'/);
    expect(routing).toContain('wb:routing-errors-open');
    expect(routing).toContain('wb:routing-parallel-open');
    expect(routing).toContain('beforeunload');
  });

  it('scopes the policy summary to the selected layer instead of always global', () => {
    // policyLine 已移到 effectiveStrategy/effectiveSticky 之后，并区分组/模型/全局。
    expect(routing).toMatch(/const policyLine = \([\s\S]*?panel === 'group'/);
    expect(routing).toMatch(/return `\$\{t\('已保存基础策略'\)} · \$\{strategyText\(effectiveStrategy\)} · \$\{t\('粘滞'\)} \$\{stickyText\(effectiveSticky\)}`/);
  });

  it('prunes dangling default_group draft refs when a group is removed', () => {
    expect(routing).toContain('p.default_group && !ids.has(p.default_group)');
  });

  it('passes the current scope to RouteSticky so model-scoped clears work', () => {
    expect(sticky).toMatch(/initialModel[^]*?setModelScope\(initialModel\)/);
    expect(routing).toMatch(/<RouteSticky initialModel=/);
  });

  it('wires fail-first simulation and draft overlay through the preview contract', () => {
    expect(config).toContain('模拟首选失败（推演备选接管）');
    expect(config).toContain('使用当前选中层未保存草稿');
    expect(config).toContain('failFirst: pvFailFirst');
    expect(config).toContain('已模拟首选失败');
    expect(config).toContain('pv.draftApplied');
    expect(tickets).toContain('simulatedFailFirst: body.simulatedFailFirst === true');
    expect(tickets).toContain('draftApplied: body.draftApplied === true');
    expect(types).toContain('fail_first?: boolean;');
    expect(types).toContain('group?: RoutingGroup;');
    expect(types).toContain('profile_scope?: \'global\' | \'model\';');
  });

  it('drops the fake capability-needs promise', () => {
    // 原文案承诺「不具备的账号在该层被过滤掉」，数据面不消费 needs —— 必须改为如实口径。
    expect(config).not.toContain('不具备的账号在该层被过滤掉');
    expect(config).toContain('当前数据面暂不据此过滤候选');
  });

  it('shows real inflight replay projection instead of a misleading 404', () => {
    expect(replay).toContain('inflight');
    expect(replay).toContain('readOnce');
    expect(replay).toContain('clearTimeout(timer)');
    expect(replay).toContain('latency_ms');
    expect(replay).toContain('该在途请求已结束');
  });

  it('persists group description and keeps the call-example honest', () => {
    expect(types).toContain('description?: string;');
    expect(createDialog).toContain('description: fields.description.trim()');
    expect(groupEditor).toContain('dialogGroup.description ?? \'\'');
    expect(groupEditor).toContain('删除路由组');
    expect(groupEditor).not.toContain('保存路由后，在客户端填写此模型 ID');
    expect(groupEditor).toContain('AIGX 当前不按「对外模型 ID」直接建组入口');
  });
});
