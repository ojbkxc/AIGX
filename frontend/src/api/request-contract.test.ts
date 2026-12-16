/**
 * #21 请求级筛选契约回归。
 *
 * 不渲染 UI、不 mock `api` 对象：直接 mock `fetch`，断言页面/端点最终真正发出的
 * URL 查询串（参数名、值、编码）。筛选「填入后」才会出现的分支（中文、空格、`+`、
 * `&`、`#`、markdown 换行、0、空串）都在这里钉住，防止参数名/编码回退。
 *
 * 后端解析路径注释对应当前源码：
 * - tickets: src/api/admin/tickets.rs `AdminTicketQuery` / `UserTicketQuery`
 * - maintenance: src/maintenance/types.rs `Query`（camelCase）+ storage.rs `run_matches`
 * - purge: src/api/admin/purge.rs `PurgeQuery` / `PresetQuery` / `SuggestQuery` / `SkeletonQuery`
 * - tools: src/api/admin/tools.rs `get_servers` / `test_provider` / `install_targets` / `install_info`
 * - security: src/api/admin/security.rs `SecurityEventsQuery`
 * - alerts: src/api/admin/legacy.rs `AlertHistoryQuery`
 * - system-info: src/api/admin/system_info.rs `SystemInfoParams`
 * - debug: src/api/admin/debug.rs `TrafficQuery`
 * - users: src/api/admin/users.rs `ListUsersQuery`
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './index';
import { buildQuery, reportWindowQs } from './client';

function fakeResponse(body: unknown = { success: true, data: [] }): Response {
  const text = body === null || body === undefined ? '' : JSON.stringify(body);
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'Content-Type': 'application/json' }),
    text: async () => text,
  } as unknown as Response;
}

const fetchMock = vi.fn();

async function urlOf(call: () => Promise<unknown>): Promise<URL> {
  await call();
  const [raw] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1] as [string, RequestInit];
  return new URL(raw, 'http://localhost');
}

beforeEach(() => {
  localStorage.clear();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(fakeResponse());
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('共享查询串封装 client.ts', () => {
  it('buildQuery 跳过空串/undefined、保留 0，并编码中文/空格/+/&', () => {
    expect(buildQuery({
      empty: '',
      skip: undefined as unknown as string,
      n: 0,
      text: 'a b+c&d',
      zh: '退款',
    })).toBe('n=0&text=a+b%2Bc%26d&zh=%E9%80%80%E6%AC%BE');
  });

  it('reportWindowQs：缺省 30 天；start+end 同时存在时优先于 days', () => {
    expect(reportWindowQs({})).toBe('days=30');
    expect(reportWindowQs({ days: 7 })).toBe('days=7');
    expect(reportWindowQs({ start: '2026-11-01', end: '2026-11-07' }))
      .toBe('start=2026-11-01&end=2026-11-07');
    expect(reportWindowQs({ days: 30, start: '2026-11-01', end: '2026-11-07' }))
      .toBe('start=2026-11-01&end=2026-11-07');
  });

  it('报表窗口端点把 days 与自定义 start/end 写到最终 URL', async () => {
    const custom = await urlOf(() => api.getReportOverview({ start: '2026-11-01', end: '2026-11-07' }));
    expect(custom.pathname).toBe('/api/dashboard/report/overview');
    expect(custom.search).toBe('?start=2026-11-01&end=2026-11-07');

    const days = await urlOf(() => api.getReportDailyTrend({ days: 7 }));
    expect(days.pathname).toBe('/api/dashboard/report/daily_trend');
    expect(days.search).toBe('?days=7');
  });
});

describe('Tickets 筛选参数', () => {
  it('adminListTickets 发出 page/page_size/status/reply_status/search/queue 且编码正确', async () => {
    const rawSearch = '退款 + 空格 & 值#1/x';
    const url = await urlOf(() => api.adminListTickets({
      page: 2,
      page_size: 50,
      status: 0,
      reply_status: 1,
      search: rawSearch,
      queue: 'manual',
    }));
    expect(url.pathname).toBe('/api/admin/tickets');
    expect(url.search).toBe(
      '?page=2&page_size=50&status=0&reply_status=1'
      + '&search=%E9%80%80%E6%AC%BE+%2B+%E7%A9%BA%E6%A0%BC+%26+%E5%80%BC%231%2Fx'
      + '&queue=manual',
    );
    expect(url.searchParams.get('search')).toBe(rawSearch);
    expect(url.searchParams.get('queue')).toBe('manual');
  });

  it('adminListTickets 无参数时不带查询串；listTickets 详情 id 编码', async () => {
    const list = await urlOf(() => api.adminListTickets());
    expect(list.pathname).toBe('/api/admin/tickets');
    expect(list.search).toBe('');

    const detail = await urlOf(() => api.listTickets('t/a+b c'));
    expect(detail.pathname).toBe('/api/tickets');
    expect(detail.search).toBe('?id=t%2Fa%2Bb%20c');
  });

  it('签到 / 用户名检查 / 积分流水 / 钱包流水参数与编码', async () => {
    expect((await urlOf(() => api.checkinStatus({ eligibility: true }))).search).toBe('?eligibility=1');
    expect((await urlOf(() => api.checkinStatus())).search).toBe('');

    const check = await urlOf(() => api.checkUsername('张三 +x'));
    expect(check.pathname).toBe('/api/users/check');
    expect(check.searchParams.get('username')).toBe('张三 +x');

    const records = await urlOf(() => api.userRecords({ days: 7, offset: 0, limit: 20, type: 'earned' }));
    expect(records.pathname).toBe('/api/user/records');
    expect(records.search).toBe('?days=7&offset=0&limit=20&type=earned');

    const ledger = await urlOf(() => api.walletLedger({ userId: 'u/1', limit: 50, cursor: 'c 1+2' }));
    expect(ledger.pathname).toBe('/api/users/u%2F1/quota-ledger');
    expect(ledger.searchParams.get('cursor')).toBe('c 1+2');
    expect(ledger.searchParams.get('limit')).toBe('50');
  });
});

describe('维护任务筛选参数', () => {
  it('getMaintenanceOverview 发出 camelCase taskId 及 source/status/keyword/offset/limit', async () => {
    const url = await urlOf(() => api.getMaintenanceOverview({
      taskId: 'modelRefresh',
      source: 'manual',
      status: 'success',
      keyword: '账号 + 空格',
      offset: 0,
      limit: 10,
    }));
    expect(url.pathname).toBe('/api/maintenance');
    expect(url.searchParams.get('taskId')).toBe('modelRefresh');
    expect(url.searchParams.get('source')).toBe('manual');
    expect(url.searchParams.get('status')).toBe('success');
    expect(url.searchParams.get('keyword')).toBe('账号 + 空格');
    expect(url.searchParams.get('offset')).toBe('0');
    expect(url.searchParams.get('limit')).toBe('10');
    expect(url.search).not.toMatch(/ /);
  });

  it('空筛选值不发送，但 offset=0 保留', async () => {
    const url = await urlOf(() => api.getMaintenanceOverview({
      taskId: '',
      source: undefined,
      status: '',
      keyword: '',
      offset: 0,
      limit: 10,
    }));
    expect(Array.from(url.searchParams.keys())).toEqual(['offset', 'limit']);
  });
});

describe('破甲 Console 筛选/请求参数', () => {
  it('listPurgePresets 发出 q/vendor/model/offset/limit 并编码中文与特殊字符', async () => {
    const q = '注入 + 测试&1';
    const url = await urlOf(() => api.listPurgePresets({
      q,
      vendor: 'OpenAI',
      model: 'gpt-4o',
      offset: 50,
      limit: 25,
    }));
    expect(url.pathname).toBe('/api/purge/presets');
    expect(url.searchParams.get('q')).toBe(q);
    expect(url.searchParams.get('vendor')).toBe('OpenAI');
    expect(url.searchParams.get('model')).toBe('gpt-4o');
    expect(url.searchParams.get('offset')).toBe('50');
    expect(url.searchParams.get('limit')).toBe('25');
    expect(url.search).not.toMatch(/ /);

    const bare = await urlOf(() => api.listPurgePresets());
    expect(bare.pathname).toBe('/api/purge/presets');
    expect(bare.search).toBe('');
  });

  it('getPurge / coverage / fallback 的 fresh 与 model 参数', async () => {
    const purge = await urlOf(() => api.getPurge({ skills: 'fresh', models: 'fresh' }));
    expect(purge.pathname).toBe('/api/purge');
    expect(purge.search).toBe('?skills=fresh&models=fresh');

    const coverage = await urlOf(() => api.getPurgeCoverage({ models: 'fresh' }));
    expect(coverage.pathname).toBe('/api/purge/models/coverage');
    expect(coverage.search).toBe('?models=fresh');

    const fallback = await urlOf(() => api.suggestPurgeFallback({
      limit: 5,
      models: 'fresh',
      model: 'deepseek v3+pro',
    }));
    expect(fallback.pathname).toBe('/api/purge/fallback/suggest');
    expect(fallback.searchParams.get('limit')).toBe('5');
    expect(fallback.searchParams.get('models')).toBe('fresh');
    expect(fallback.searchParams.get('model')).toBe('deepseek v3+pro');
  });

  it('getPurgeSkillSkeleton 对多行正文/中文/+& 做完整 query 编码', async () => {
    const values = {
      name: '我的技能 +1',
      description: '描述 & 说明',
      keywords: '甲, 乙',
      body: '第一行\nsecond + line & more',
    };
    const url = await urlOf(() => api.getPurgeSkillSkeleton(values));
    expect(url.pathname).toBe('/api/purge/skills/skeleton');
    for (const [key, value] of Object.entries(values)) {
      expect(url.searchParams.get(key)).toBe(value);
    }
    // 值的 & 不得被当成参数分隔符；整串恰好 4 个参数。
    expect(url.search.split('&')).toHaveLength(4);
    expect(url.search).not.toContain('第一行');
  });
});

describe('工具服务筛选/探测参数', () => {
  it('listToolServices 的 protocol 与无参数形态', async () => {
    expect((await urlOf(() => api.listToolServices('mcp'))).search).toBe('?protocol=mcp');
    const bare = await urlOf(() => api.listToolServices());
    expect(bare.pathname).toBe('/api/tools/servers');
    expect(bare.search).toBe('');
  });

  it('testToolProvider 把 key_id/operation 放到查询串并对路径 provider 编码', async () => {
    const url = await urlOf(() => api.testToolProvider('tavily', {
      keyId: 'key +1',
      operation: 'fetch',
    }));
    expect(url.pathname).toBe('/api/tools/providers/tavily/test');
    expect(url.searchParams.get('key_id')).toBe('key +1');
    expect(url.searchParams.get('operation')).toBe('fetch');
    const init = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]?.[1] as RequestInit;
    expect(init.method).toBe('POST');
  });

  it('getToolInstallTargets / getToolInstallInfo 编码 service 与 protocol', async () => {
    const targets = await urlOf(() => api.getToolInstallTargets('web-search', 'skill'));
    expect(targets.pathname).toBe('/api/tools/install-targets');
    expect(targets.search).toBe('?service=web-search&protocol=skill');

    const encoded = await urlOf(() => api.getToolInstallTargets('image generation/+', 'mcp'));
    expect(encoded.searchParams.get('service')).toBe('image generation/+');
    expect(encoded.searchParams.get('protocol')).toBe('mcp');

    const info = await urlOf(() => api.getToolInstallInfo('image-generation'));
    expect(info.pathname).toBe('/api/tools/install-info');
    expect(info.search).toBe('?service=image-generation');
  });
});

describe('其余页面共享查询参数', () => {
  it('安全事件分页/时间范围/类型', async () => {
    const url = await urlOf(() => api.getSecurityEvents({
      page: 3,
      size: 50,
      range: '7d',
      type: 'auth_failure',
    }));
    expect(url.pathname).toBe('/api/monitor/security/events');
    expect(url.searchParams.get('page')).toBe('3');
    expect(url.searchParams.get('size')).toBe('50');
    expect(url.searchParams.get('range')).toBe('7d');
    expect(url.searchParams.get('type')).toBe('auth_failure');
  });

  it('告警历史 limit 与系统信息 hideUsername', async () => {
    const history = await urlOf(() => api.getAlertHistory(50));
    expect(history.pathname).toBe('/api/alerts/history');
    expect(history.search).toBe('?limit=50');

    expect((await urlOf(() => api.getSystemInfo(true))).search).toBe('?hideUsername=1');
    const plain = await urlOf(() => api.getSystemInfo(false));
    expect(plain.pathname).toBe('/api/system-info');
    expect(plain.search).toBe('');
  });

  it('调试报文详情 id、网关验证、精确日志请求 id 编码', async () => {
    const traffic = await urlOf(() => api.getDebugTrafficDetail('req/1 +a'));
    expect(traffic.pathname).toBe('/api/debug/traffic');
    expect(traffic.searchParams.get('id')).toBe('req/1 +a');

    const verification = await urlOf(() => api.getGatewayVerification({
      key_id: 'k 1+',
      model: 'models/gpt-4o',
      request_id: 'r&1',
    }));
    expect(verification.pathname).toBe('/api/logs/gateway-verification');
    expect(verification.searchParams.get('key_id')).toBe('k 1+');
    expect(verification.searchParams.get('model')).toBe('models/gpt-4o');
    expect(verification.searchParams.get('request_id')).toBe('r&1');

    const exact = await urlOf(() => api.getExactRequestLog('req-1'));
    expect(exact.pathname).toBe('/api/logs/requests/exact');
    expect(exact.search).toBe('?request=req-1');
  });

  it('用户搜索（全局搜索）keyword/page/page_size', async () => {
    const url = await urlOf(() => api.listUsers({
      page: 1,
      page_size: 50,
      keyword: '张 三+1',
    }));
    expect(url.pathname).toBe('/api/users');
    expect(url.searchParams.get('page')).toBe('1');
    expect(url.searchParams.get('page_size')).toBe('50');
    expect(url.searchParams.get('keyword')).toBe('张 三+1');
  });
});
