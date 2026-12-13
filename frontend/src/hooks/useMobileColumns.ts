import { useEffect } from 'react';

/**
 * 移动端列名注入 hook（对照 Agent2API `mobile-columns.js`）。
 *
 * 在窄屏（≤767px）时，把表头 th 的文字写入对应 td 的 data-col 属性，
 * 配合 CSS 的 `td::before { content: attr(data-col) }` 在卡片化布局中
 * 显示列名标签。桌面端不碰 DOM。
 *
 * 用法：在表格所在页面的根组件里调用 `useMobileColumns()`。
 * #18 锦上添花：原来 document.body 全子树监听 + 60ms 合并后重绘全部表格，
 * 任何无关 DOM 变动（弹窗/toast/tooltip）都会触发全量重绘。现改为按需绑定：
 * - MutationObserver 从变更记录里只圈出受影响的 .table-wrapper 表格重绘；
 * - ResizeObserver 绑定每个表格，列宽/尺寸变化按需重绘；
 * - 断点跨越（≤767px ↔ 桌面）用 matchMedia 事件整体重绘一次。
 */
export function useMobileColumns(): void {
  useEffect(() => {
    const MAX_WIDTH = 767;

    function labelOf(el: Element): string {
      const clone = el.cloneNode(true) as Element;
      // 摘掉列宽把手、提示等附属节点，只取主名
      clone.querySelectorAll('.column-resize-handle, .col-grip, .th-hint, .tip-q, svg').forEach((n) =>
        n.remove()
      );
      const text = (clone.textContent || '').replace(/\s+/g, ' ').trim();
      // 去掉尾部括号说明
      return text.replace(/[（(][^）)]*[）)]\s*$/, '').trim() || text;
    }

    // 只更新本 hook 写入的列名，保留页面自带的 data-col。
    const generated = new WeakMap<Element, string>();
    function paintTable(table: HTMLTableElement): void {
      const labels = Array.from(table.querySelectorAll('thead th'), labelOf);
      table.querySelectorAll('tbody tr').forEach((tr) => {
        Array.from(tr.children).forEach((td, i) => {
          if (td.tagName !== 'TD') return;
          const current = td.getAttribute('data-col');
          if (current !== null && current !== generated.get(td)) {
            generated.delete(td);
            return;
          }
          const label = labels[i];
          if (label) {
            if (label !== current) td.setAttribute('data-col', label);
            generated.set(td, label);
          } else if (current !== null) {
            td.removeAttribute('data-col');
            generated.delete(td);
          }
        });
      });
    }

    const mq = window.matchMedia(`(max-width: ${MAX_WIDTH}px)`);
    const dirty = new Set<HTMLTableElement>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resizeObserver = new ResizeObserver((entries) => {
      if (!mq.matches) return;
      for (const { target } of entries) {
        if (target.isConnected && target.closest('.table-wrapper')) {
          paintTable(target as HTMLTableElement);
        } else {
          resizeObserver.unobserve(target);
        }
      }
    });

    function flush(): void {
      timer = undefined;
      for (const table of dirty) {
        if (!table.isConnected || !table.closest('.table-wrapper')) continue;
        paintTable(table);
        resizeObserver.observe(table);
      }
      dirty.clear();
    }

    const observer = new MutationObserver((records) => {
      for (const record of records) {
        const target = record.target instanceof Element ? record.target : record.target.parentElement;
        // 纯数据值变化不影响列名。表头翻译有时只改变文本节点。
        if (record.type === 'characterData' && !target?.closest('th')) continue;
        const table = target?.closest<HTMLTableElement>('.table-wrapper table');
        if (table) dirty.add(table);
        // 路由懒加载可能一次挂载含整张表格的容器。
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node instanceof HTMLTableElement && node.closest('.table-wrapper')) dirty.add(node);
          node.querySelectorAll<HTMLTableElement>('.table-wrapper table').forEach((t) => dirty.add(t));
        }
      }
      // 共用一个批次，避免后到的记录覆盖先前待更新的其他表格。
      if (dirty.size && timer === undefined) timer = setTimeout(flush, 60);
    });

    function disconnect(): void {
      observer.disconnect();
      resizeObserver.disconnect();
      clearTimeout(timer);
      timer = undefined;
      dirty.clear();
    }

    function onBreakpoint(): void {
      disconnect();
      if (!mq.matches) return;
      document.querySelectorAll<HTMLTableElement>('.table-wrapper table').forEach((t) => dirty.add(t));
      flush();
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    }
    onBreakpoint();
    mq.addEventListener('change', onBreakpoint);
    return () => {
      mq.removeEventListener('change', onBreakpoint);
      disconnect();
    };
  }, []);
}
