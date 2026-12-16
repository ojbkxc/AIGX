/**
 * AIGX · 表格页脚分页（客户端切片口径）——纯逻辑 + React hook。
 *
 * 对齐 Agent2API table-shell.tsx 的功能集（DOM 手法不照抄）：
 * - 档位合法校验：读回的每页条数不在当前档位表里 → 夹到 fallback（防「存了
 *   不存在的档、表却按它分页」）
 * - 每页条数按表各自记住（localStorage 键带页面域）
 * - 越界自动夹回：total 变小后当前页超出总页数 → 夹回最后一页
 * - 旧键一次性搬迁：页面各自的旧分页键（aigx-mm-pagesize 等）迁到统一键，
 *   搬完删旧键，用户记忆不丢
 *
 * 性能：读走 lazy init；写只在用户改档位时发生；本模块不在 render 内
 * 重复 JSON.parse（档位表是常量数组，legacy 搬迁只在首次 init 扫一次）。
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import Pagination from './Pagination';
import { type StorageKey, getString, remove, setString } from '../../lib/storage';

/** 客户端切片默认档位（对齐上游 CLIENT_PAGE_SIZES；'all' = 全部） */
export const CLIENT_PAGE_SIZES = [20, 50, 100, 200, 'all'] as const;
/** 服务端分页档位（无「全部」档） */
export const SERVER_PAGE_SIZES = [20, 50, 100, 200] as const;
/**
 * 后端单页上限为 100 的接口（工单 `AdminTicketQuery` / 安全事件等）专用档位。
 * 超过上限时后端会 clamp 到 100 并只回 100 行，前端仍按更大档位算页/跳页，
 * 下一页会跳过中间记录；这类页面必须使用本档位表。
 */
export const SERVER_PAGE_SIZES_100 = [20, 50, 100] as const;

export type PageSize = number | 'all';

const isPageSize = (v: unknown, sizes: readonly PageSize[]): v is PageSize =>
  sizes.some((s) => s === v);

/**
 * 每页条数 hook（档位校验 + 旧键一次性搬迁 + 持久化）。
 *
 * @param key 统一存储键（通配族：tablePageSizeKey(<页面域>) 产出）
 * @param sizes 档位表（CLIENT_PAGE_SIZES / SERVER_PAGE_SIZES 或自定义）
 * @param fallback 存储缺失/脏值时的档位（默认 50）
 * @param legacyKeys 旧分页键列表（按优先级；首次读时搬迁到 key 并删旧键）
 */
export function usePageSize(
  key: StorageKey,
  sizes: readonly PageSize[] = CLIENT_PAGE_SIZES,
  fallback: PageSize = 50,
  legacyKeys: StorageKey[] = [],
): [PageSize, (n: PageSize) => void] {
  const [size, setSize] = useState<PageSize>(() => {
    // 旧键一次性搬迁：只在存储缺失时做，搬完删旧键（旧版本回滚会重读默认，可接受）
    if (getString(key) === null && legacyKeys.length) {
      for (const lk of legacyKeys) {
        const raw = getString(lk);
        if (raw === null) continue;
        const n = Number(raw);
        if (Number.isFinite(n) && isPageSize(n, sizes)) {
          setString(key, String(n));
        }
        remove(lk);
        break; // 只认第一个有值的旧键
      }
    }
    const raw = getString(key);
    if (raw === null) return fallback;
    if (raw === 'all' && isPageSize('all', sizes)) return 'all';
    const n = Number(raw);
    return Number.isFinite(n) && isPageSize(n, sizes) ? n : fallback;
  });

  const set = (n: PageSize): void => {
    if (!isPageSize(n, sizes)) return;
    setSize(n);
    setString(key, String(n));
  };

  return [size, set];
}

/**
 * 服务端分页统一 hook —— 收敛全站服务端分页页（Users/Redemptions/Security/
 * Tickets 等）此前各自手写、且普遍存在缺口的四处共性逻辑：
 *
 * 1) 越界自愈：数据返回后 total 变小（如删空末页最后一条 / 筛选后命中变少），
 *    当前页超出总页数 → render 期收敛到最后一页，绝不落到空白页；
 * 2) 每页条数变更：setSize 落盘（复用 usePageSize 的档位校验 + 旧键搬迁）并回第 1 页；
 * 3) 筛选变化：resetDeps 任一变化 → 自动回第 1 页；
 * 4) 统一暴露 page/totalPages/size/setPage/setSize/total/setTotal。
 *
 * 钳位与筛选复位都在 render 期用「同帧 setState」做（React 官方 derived-state
 * 模式）：状态在提交该次渲染前已收敛，故下游加载 effect 只跑一次，不产生
 * 「先按旧页码请求、再按新页码请求」的抖动请求。
 *
 * 接入范式（用例见 users / redemptions / security / tickets）：
 *   const pg = useServerPaging({ key: LS_PSZ, resetDeps: [keyword] });
 *   useEffect(() => { void load(); }, [pg.page, pg.size, ...filters]); // 加载 effect
 *   // load 内：pg.setTotal(res.total)
 *   // 页脚：<TablePaginationFooter total={pg.total} page={pg.page}
 *   //          totalPages={pg.totalPages} size={pg.pageSize}
 *   //          onSizeChange={pg.setSize} onPageChange={pg.setPage} />
 */
export interface UseServerPagingOptions {
  /** 每页条数存储键（透传 usePageSize；通配族用 tablePageSizeKey 产出） */
  key: StorageKey;
  /** 档位表（服务端通常 SERVER_PAGE_SIZES，无 'all' 档） */
  sizes?: readonly PageSize[];
  /** 存储缺失/脏值时的兜底档位（默认 20） */
  fallback?: PageSize;
  /** 旧分页键列表（一次性搬迁，透传 usePageSize） */
  legacyKeys?: StorageKey[];
  /** 筛选依赖：任一变化 → 自动回第 1 页 */
  resetDeps?: readonly unknown[];
}

export interface ServerPaging {
  /** 当前页（1-based，已越界钳位） */
  page: number;
  setPage: (p: number) => void;
  /** 显式回第 1 页（供「查询」按钮等复用；等价于 setPage(1)） */
  resetPage: () => void;
  /** 数值化后的每页条数（服务端无 'all'，恒为 number） */
  size: number;
  /** 原始每页条数（可能为 'all'，仅用于页脚 select 回显） */
  pageSize: PageSize;
  /** 变更每页条数：落盘 + 回第 1 页 */
  setSize: (n: PageSize) => void;
  total: number;
  setTotal: (n: number) => void;
  /** 总页数（至少 1） */
  totalPages: number;
}

export function useServerPaging({
  key,
  sizes = SERVER_PAGE_SIZES,
  fallback = 20,
  legacyKeys = [],
  resetDeps = [],
}: UseServerPagingOptions): ServerPaging {
  const [pageSize, setSizePersist] = usePageSize(key, sizes, fallback, legacyKeys);
  // 服务端分页无 'all' 档；脏值兜底为数值（类型窄化 + 防御）
  const size = typeof pageSize === 'number' ? pageSize : (typeof fallback === 'number' ? fallback : 20);
  const [rawPage, setRawPage] = useState(1);
  const [total, setTotal] = useState(0);

  const totalPages = Math.max(1, Math.ceil(total / Math.max(1, size)));
  // 越界钳位：render 期收敛（rawPage 恒落在 [1, totalPages]）
  const page = Math.min(Math.max(1, rawPage), totalPages);
  if (rawPage !== page) setRawPage(page);

  // 筛选变化 → 回第 1 页：render 期调整，与下游加载 effect 同帧收敛
  const resetKey = JSON.stringify(resetDeps);
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  if (prevResetKey !== resetKey) {
    setPrevResetKey(resetKey);
    if (rawPage !== 1) setRawPage(1);
  }

  const setSize = (n: PageSize): void => {
    setSizePersist(n);
    setRawPage(1);
  };
  const resetPage = (): void => setRawPage(1);

  return {
    page,
    setPage: setRawPage,
    resetPage,
    size,
    pageSize,
    setSize,
    total,
    setTotal,
    totalPages,
  };
}

/**
 * 表格页脚：总数/区间 + 每页档位 + 数字分页 + 跳页框（常驻，一页时禁用）。
 * 对齐上游 table-shell.tsx 页脚功能集；样式挂 `.tbl-foot` 体系。
 */
export function TablePaginationFooter({
  total,
  page,
  totalPages,
  size,
  sizes = CLIENT_PAGE_SIZES,
  onSizeChange,
  onPageChange,
  ariaLabelSize = '每页条数',
}: {
  total: number;
  page: number;
  totalPages: number;
  size: PageSize;
  sizes?: readonly PageSize[];
  onSizeChange: (n: PageSize) => void;
  onPageChange: (p: number) => void;
  ariaLabelSize?: string;
}): JSX.Element {
  const { t } = useTranslation();
  const [jump, setJump] = useState('');
  const submitJump = (): void => {
    const n = Number(jump);
    if (Number.isFinite(n) && n >= 1 && n <= totalPages) onPageChange(Math.floor(n));
    setJump('');
  };
  const from = size === 'all' ? (total > 0 ? 1 : 0) : (page - 1) * size + 1;
  const to = size === 'all' ? total : Math.min(page * size, total);
  return (
    <div className="tbl-foot">
      <span className="tbl-foot-info">
        {t('共')} {total} {t('条')}
        {total > 0 && ` · ${t('当前第')} ${from}–${to} ${t('条')}`}
      </span>
      <div className="tbl-foot-right">
        <select
          className="form-input tbl-pagesize"
          value={String(size)}
          onChange={(e) => {
            const v = e.target.value;
            onSizeChange(v === 'all' ? 'all' : Number(v));
            onPageChange(1);
          }}
          aria-label={t(ariaLabelSize)}
        >
          {sizes.map((n) => (
            <option key={String(n)} value={String(n)}>
              {n === 'all' ? t('全部') : `${n} / ${t('页')}`}
            </option>
          ))}
        </select>
        <Pagination page={page} totalPages={totalPages} onChange={onPageChange} />
        <span className="tbl-jump">
          {t('跳至')}
          <input
            className="form-input tbl-jump-input"
            type="text"
            inputMode="numeric"
            value={jump}
            onChange={(e) => setJump(e.target.value.replace(/\D/g, ''))}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submitJump();
              if (e.key === 'Escape') setJump('');
            }}
            onBlur={submitJump}
            placeholder={String(page)}
            disabled={totalPages <= 1}
            aria-label={t('跳至页码')}
          />
          {t('页')}
        </span>
      </div>
    </div>
  );
}
