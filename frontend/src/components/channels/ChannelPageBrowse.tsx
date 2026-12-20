import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../../api';
import { parseChannelPage, type ChannelPage } from '../../lib/channel-page-result';
import { Button } from '../ui';
import FilterDisclosure from '../ui/FilterDisclosure';
import './ChannelPageBrowse.css';

const states = [['all', '全部状态'], ['on', '已启用'], ['off', '已禁用']] as const;
const kinds = [['all', '全部形态'], ['key', 'API Key'], ['account', '账号池']] as const;
const types = [
  ['all', '全部类型'], ['openai_compatible', 'OpenAI 兼容'], ['anthropic', 'Anthropic'],
  ['gemini', 'Gemini'], ['vertex', 'Vertex'], ['zai', 'Z.ai'], ['cloudflare', 'CF'],
  ['plugin', '插件'], ['account', '账号池'],
] as const;
const sorts = [['default', '默认'], ['priority', '优先级'], ['response', '响应快'], ['balance', '余额多'], ['name', '名称']] as const;
const sizes = ['20', '50', '100'] as const;
const fields = ['search', 'state', 'kind', 'channel_type', 'sort', 'page_size'] as const;

function allow(raw: string | null, options: readonly (readonly [string, string])[]): string {
  return options.find(([value]) => value === raw)?.[0] ?? options[0][0];
}

export default function ChannelPageBrowse(): JSX.Element {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const [mobile] = useState(() => !!window.matchMedia?.('(max-width: 767px)').matches);
  const pageRaw = Number(params.get('page'));
  const page = Number.isSafeInteger(pageRaw) && pageRaw > 0 ? pageRaw : 1;
  const size = Number(sizes.find((value) => value === params.get('page_size')) ?? sizes[0]);
  const state = allow(params.get('state'), states);
  const kind = allow(params.get('kind'), kinds);
  const type = allow(params.get('channel_type'), types);
  const sort = allow(params.get('sort'), sorts);
  const search = Array.from((params.get('search') ?? '').trim()).slice(0, 256).join('');
  const filterKey = JSON.stringify([size, state, kind, type, sort, search]);
  const [refresh, setRefresh] = useState(0);
  const requestKey = JSON.stringify([filterKey, page, refresh]);
  const [result, setResult] = useState<{ key: string; page: ChannelPage | null; error?: string } | null>(null);
  const current = result?.key === requestKey ? result : null;
  useEffect(() => {
    const controller = new AbortController();
    void api.listChannels({
      view: 'page', page, page_size: size, state, kind, channel_type: type, sort, search,
    }, controller.signal).then((response) => {
      if (!controller.signal.aborted) setResult({ key: requestKey, page: parseChannelPage(response, page, size) });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setResult({
        key: requestKey,
        page: null,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return () => controller.abort();
  }, [page, size, state, kind, type, sort, search, requestKey]);

  const workspaceParams = new URLSearchParams(params);
  for (const key of ['browse', 'page', ...fields]) workspaceParams.delete(key);
  workspaceParams.set('workspace', 'legacy');
  const workspace = '/channels?' + workspaceParams.toString();

  function applyFilters(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const next = new URLSearchParams(params);
    next.delete('page');
    for (const field of fields) {
      const value = String(values.get(field) ?? '').trim();
      if (value) next.set(field, value);
      else next.delete(field);
    }
    setParams(next);
  }

  function pageLink(target: number): string {
    const next = new URLSearchParams(params);
    next.set('page', String(target));
    return '?' + next.toString();
  }

  const data = current?.page;
  const lastPage = data ? Math.max(1, Math.ceil(data.total / size)) : undefined;

  const searchField = <label>{t('搜索供应商')}<input className="form-input" name="search" defaultValue={search} maxLength={256} /></label>;
  const submit = <Button type="submit" size="sm">{t('应用筛选')}</Button>;
  const options = (
    <>
      <label>{t('状态')}{selectOptions('state', states, state, t)}</label>
      <label>{t('形态')}{selectOptions('kind', kinds, kind, t)}</label>
      <label>{t('类型')}{selectOptions('channel_type', types, type, t)}</label>
      <label>{t('排序')}{selectOptions('sort', sorts, sort, t)}</label>
      <label>{t('每页条数')}
        <select className="form-input" name="page_size" defaultValue={size}>
          {sizes.map((value) => <option key={value}>{value}</option>)}
        </select>
      </label>
    </>
  );

  return (
    <section className="card ch-paged-browse" aria-label={t('分页浏览渠道')}>
      <header>
        <div>
          <h2>{t('分页浏览渠道')}</h2>
          <p>{t('这是只读浏览。编辑、跨页全选和批量操作仍在完整管理列表。')}</p>
        </div>
        <Link className="btn btn-outline btn-sm" to={workspace}>{t('返回完整管理列表')}</Link>
      </header>
      <form key={filterKey} onSubmit={applyFilters}>
        {mobile ? (
          <MobileBrowseFilters
            activeCount={[state !== 'all', kind !== 'all', type !== 'all', sort !== 'default'].filter(Boolean).length}
            primary={<>{searchField}{submit}</>}
          >
            {options}
          </MobileBrowseFilters>
        ) : <>{searchField}{options}{submit}</>}
      </form>
      {current === null && <p role="status">{t('加载中...')}</p>}
      {current !== null && data === null && (
        <p role="alert">
          {current.error || t('服务器未返回有效分页数据，请使用完整管理列表。')}{' '}
          <Button variant="outline" size="sm" onClick={() => setRefresh((v) => v + 1)}>{t('重试')}</Button>
        </p>
      )}
      {data && lastPage !== undefined && (
        <>
          <p role="status">
            {t('第 {{page}} / {{pages}} 页 · {{total}} 个匹配 · 共 {{all}} 个渠道', {
              page, pages: lastPage, total: data.total, all: data.allTotal,
            })}
          </p>
          {data.rows.length === 0 ? (
            <p>{page > lastPage ? t('这一页已不存在，请返回最后一页。') : t('没有匹配的供应商')}</p>
          ) : (
            <div className="ch-paged-scroll">
              <table>
                <thead>
                  <tr><th>#</th><th>{t('名称')}</th><th>{t('类型')}</th><th>{t('状态')}</th>
                    <th>{t('优先级')}</th><th>{t('响应')}</th><th>{t('管理')}</th></tr>
                </thead>
                <tbody>
                  {data.rows.map((row) => (
                    <tr key={row.id}>
                      <td>{row.seq || '—'}</td>
                      <td>{row.name}</td>
                      <td>{row.channel_type || '—'}</td>
                      <td>{row.status === 'enabled' ? t('已启用') : t('已禁用')}</td>
                      <td>{row.priority ?? '—'}</td>
                      <td>{typeof row.response_time === 'number' ? `${row.response_time} ms` : '—'}</td>
                      <td>
                        <Link to={`/channels?channel_id=${encodeURIComponent(String(row.id))}`}>
                          {t('在管理列表打开')}
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <nav aria-label={t('渠道分页')}>
            {page > lastPage ? <Link to={pageLink(lastPage)}>{t('返回最后一页')}</Link> : (
              <>
                {page > 1 && <Link to={pageLink(page - 1)}>{t('上一页')}</Link>}
                {page < lastPage && <Link to={pageLink(page + 1)}>{t('下一页')}</Link>}
              </>
            )}
          </nav>
        </>
      )}
    </section>
  );
}

function MobileBrowseFilters({ primary, children, activeCount }: {
  primary: ReactNode;
  children: ReactNode;
  activeCount: number;
}): JSX.Element {
  const panel = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState(activeCount);
  // Keep the search and page size when resetting the four advanced filters.
  const filters = () => Array.from(panel.current?.querySelectorAll<HTMLSelectElement>('select:not([name="page_size"])') ?? []);
  return (
    <FilterDisclosure
      primary={primary}
      defaultOpen={false}
      activeCount={count}
      onResetAdvanced={() => {
        for (const select of filters()) select.selectedIndex = 0;
        setCount(0);
        panel.current?.closest('form')?.requestSubmit();
      }}
    >
      <div ref={panel} className="ch-browse-options"
        onChange={() => setCount(filters().filter((select) => select.selectedIndex > 0).length)}>
        {children}
      </div>
    </FilterDisclosure>
  );
}

function selectOptions(
  name: string,
  options: readonly (readonly [string, string])[],
  value: string,
  t: (label: string) => string,
): JSX.Element {
  return (
    <select className="form-input" name={name} defaultValue={value}>
      {options.map(([id, label]) => <option key={id} value={id}>{t(label)}</option>)}
    </select>
  );
}
