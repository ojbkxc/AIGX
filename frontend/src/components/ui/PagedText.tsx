/**
 * AIGX · PagedText —— 大文本分页预览（对齐 A2A PagedTextViewer）。
 *
 * 背景：日志详情里 debug.request_body / response_body / upstream_url 以及
 * 审计日志 before/after 可能达到几 MB。一次性把整段塞进 `<pre>` 会让弹窗
 * 卡死、内存暴涨。这里按「≤ 64KB 原样渲染；> 64KB 折叠为首页 + 分页浏览」
 * 的口径处理，并提供「复制全文」（复制的是完整原文，而非当前页）。
 *
 * 分页按 UTF-16 码元切，切点落在代理对（emoji / 补充平面汉字）之间时自动
 * 避让，避免把字符拆成乱码。每页上限 512KB（按 UTF-8 字节计，页内按码元
 * 累加换算）。
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight, Copy, Check } from 'lucide-react';
import { copyText } from '../../lib/clipboard';
import './PagedText.css';

/** 折叠阈值：内容 UTF-8 字节数超过该值才启用分页（64KB） */
export const PAGED_TEXT_COLLAPSE_BYTES = 64 * 1024;
/** 单页字节上限（512KB） */
export const PAGED_TEXT_PAGE_BYTES = 512 * 1024;

/** 计算字符串的 UTF-8 字节长度（不依赖 TextEncoder，避免 jsdom/旧环境差异） */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** 人类可读的字节大小（1.2 MB / 340 KB / 512 B） */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

/**
 * 按 UTF-8 字节上限把文本切成 [start, end) 码元区间。
 * 逐字符累加字节；切点落在代理对之间时把该代理对整体并入下一页。
 */
export function splitRangesByBytes(text: string, maxBytes = PAGED_TEXT_PAGE_BYTES): Array<[number, number]> {
  const len = text.length;
  if (len === 0) return [];
  const ranges: Array<[number, number]> = [];
  let start = 0;
  while (start < len) {
    let bytes = 0;
    let end = start;
    while (end < len) {
      const code = text.charCodeAt(end);
      let charBytes = 3;
      let step = 1;
      if (code < 0x80) {
        charBytes = 1;
      } else if (code < 0x800) {
        charBytes = 2;
      } else if (code >= 0xd800 && code <= 0xdbff && end + 1 < len) {
        const next = text.charCodeAt(end + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          charBytes = 4;
          step = 2;
        }
      }
      // 已到页上限且当前字符会溢出：结束本页（至少收 1 个字符避免死循环）
      if (end > start && bytes + charBytes > maxBytes) break;
      bytes += charBytes;
      end += step;
      if (bytes >= maxBytes) break;
    }
    if (end <= start) end = Math.min(len, start + 1);
    ranges.push([start, end]);
    start = end;
  }
  return ranges;
}

export interface PagedTextProps {
  /** 原始全文（用于字节判定、分页与「复制全文」） */
  text: string;
  /** `<pre>` 的无障碍标签（区块标题文案） */
  ariaLabel?: string;
  /** 附加到根容器的类名（沿用调用方的 `<pre>` 样式体系） */
  className?: string;
  /** 附加到 `<pre>` 的类名（如 log-detail-pre 既有样式） */
  preClassName?: string;
  /** 折叠阈值（默认 64KB；单测可注入小值） */
  collapseBytes?: number;
  /** 单页字节上限（默认 512KB；单测可注入小值） */
  pageBytes?: number;
  /** 是否提供「复制全文」按钮（默认 true） */
  copyable?: boolean;
}

/**
 * 大文本分页预览。
 *
 * - 字节数 ≤ collapseBytes：原样渲染（不引入任何控件，零回归）；
 * - 否则默认折叠为首页（pageBytes 上限）+ 分页控件 + 「复制全文」。
 */
export default function PagedText({
  text,
  ariaLabel,
  className,
  preClassName,
  collapseBytes = PAGED_TEXT_COLLAPSE_BYTES,
  pageBytes = PAGED_TEXT_PAGE_BYTES,
  copyable = true,
}: PagedTextProps): JSX.Element {
  const { t } = useTranslation();
  const [page, setPage] = useState(0);
  const [copied, setCopied] = useState(false);

  const bytes = useMemo(() => utf8ByteLength(text), [text]);
  const needsPaging = bytes > collapseBytes;

  // 文本变化时回到首页（弹窗在同一条目上刷新不会残留越界页码）
  useEffect(() => {
    setPage(0);
  }, [text]);

  const ranges = useMemo(
    () => (needsPaging ? splitRangesByBytes(text, pageBytes) : []),
    [needsPaging, text, pageBytes],
  );
  const totalPages = Math.max(1, ranges.length);
  const safePage = Math.min(page, totalPages - 1);
  const slice = needsPaging
    ? text.slice(ranges[safePage]?.[0] ?? 0, ranges[safePage]?.[1] ?? text.length)
    : text;

  const handleCopy = async (): Promise<void> => {
    // 复制的是完整原文（不是当前页）——大文本报文的用途就是整段贴出去
    const ok = await copyText(text);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className={`paged-text${className ? ` ${className}` : ''}`}>
      <pre className={preClassName ?? 'paged-text-pre'} aria-label={ariaLabel} tabIndex={0}>
        {slice}
      </pre>
      {needsPaging && (
        <div className="paged-text-bar">
          <span className="paged-text-meta">
            {totalPages > 1
              ? t('第 {{page}} / {{total}} 页（共 {{size}}）', {
                  page: safePage + 1,
                  total: totalPages,
                  size: formatByteSize(bytes),
                })
              : t('共 {{size}}', { size: formatByteSize(bytes) })}
          </span>
          <div className="paged-text-actions">
            {totalPages > 1 && (
              <>
                <button
                  type="button"
                  className="paged-text-btn"
                  disabled={safePage <= 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                >
                  <ChevronLeft size={13} />
                  {t('上一页')}
                </button>
                <button
                  type="button"
                  className="paged-text-btn"
                  disabled={safePage >= totalPages - 1}
                  onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                >
                  {t('展开下一页')}
                  <ChevronRight size={13} />
                </button>
              </>
            )}
            {copyable && (
              <button
                type="button"
                className="paged-text-btn"
                onClick={() => { void handleCopy(); }}
              >
                {copied ? <Check size={13} /> : <Copy size={13} />}
                {copied ? t('已复制到剪贴板') : t('复制全文')}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
