import { useEffect, useRef, useState } from 'react';

type Point = { x: number; y: number };
type Edge = { id: string; to: Point; d: string; kind: 'scope' | 'branch'; running: boolean };
type Drawing = { width: number; height: number; edges: Edge[]; junction: Point | null; trunk: string | null };

const ANCHORS = [
  '[data-route-source]', '[data-route-scroll]', '[data-route-node]', '[data-route-account]',
  '[data-route-list]', '[data-route-scope][data-active]', '.routing-canvas', '.routing-config-column',
  '.routing-column-head', '.rt-shell-rail', '.rt-shell-main',
].join(', ');

export default function RoutingCanvasEdges({ root }: { root: React.RefObject<HTMLDivElement | null> }): JSX.Element {
  const svg = useRef<SVGSVGElement>(null);
  const [drawing, setDrawing] = useState<Drawing | null>(null);

  useEffect(() => {
    const canvas = root.current;
    if (!canvas) return;
    let frame = 0;
    const draw = () => {
      const card = canvas.querySelector<HTMLElement>('[data-route-source]');
      const groups = canvas.querySelector<HTMLElement>('[data-route-scroll]');
      if (!card || !groups || !svg.current?.getClientRects().length || !canvas.clientWidth || !canvas.clientHeight) {
        setDrawing(null);
        return;
      }
      const bounds = canvas.getBoundingClientRect();
      const scaleX = bounds.width / canvas.offsetWidth || 1;
      const scaleY = bounds.height / canvas.offsetHeight || 1;
      const left = bounds.left + canvas.clientLeft * scaleX;
      const top = bounds.top + canvas.clientTop * scaleY;
      const point = (x: number, y: number): Point => ({ x: (x - left) / scaleX, y: (y - top) / scaleY });
      const midpoint = (rect: DOMRect) => rect.top + rect.height / 2;
      const visible = (rect: DOMRect, x: number, clip: DOMRect) =>
        rect.width > 0 && rect.height > 0 &&
        x >= bounds.left && x <= bounds.right && (x >= clip.left && x <= clip.right) &&
        midpoint(rect) >= Math.max(clip.top, bounds.top) &&
        midpoint(rect) <= Math.min(clip.bottom, bounds.bottom);

      const source = card.getBoundingClientRect();
      const list = groups.getBoundingClientRect();
      const from = point(source.right, midpoint(source));
      const gutter = (list.left - source.right) / scaleX;
      const fan = { x: from.x + Math.min(10, gutter * .32), y: from.y };
      const edges: Edge[] = [];
      const connect = (id: string, start: Point, to: Point, kind: Edge['kind'], running: boolean, entryX = to.x) => {
        if (entryX <= start.x) return;
        // A2A uses a horizontal 52% cubic control point and a short final lead-in.
        const mid = start.x + (entryX - start.x) * .52;
        const d = `M ${start.x} ${start.y} C ${mid} ${start.y}, ${mid} ${to.y}, ${entryX} ${to.y}`;
        edges.push({ id, to, kind, running, d: entryX === to.x ? d : `${d} H ${to.x}` });
      };

      if (gutter > 12 && visible(source, source.right, bounds)) {
        const selected = canvas.querySelector<HTMLElement>('[data-route-scope][data-active]');
        const rail = canvas.querySelector<HTMLElement>('.rt-shell-rail');
        if (selected && rail) {
          const start = selected.getBoundingClientRect();
          if (visible(start, start.right, rail.getBoundingClientRect())) {
            connect('scope', point(start.right, midpoint(start)), point(source.left, midpoint(source)), 'scope', false);
          }
        }
        for (const node of groups.querySelectorAll<HTMLElement>('[data-route-node]')) {
          if (!node.hasAttribute('data-route-connected')) continue;
          const nodeBounds = node.getBoundingClientRect();
          const accounts = node.querySelectorAll<HTMLElement>('[data-route-account][data-route-connected]');
          const expanded = node.hasAttribute('data-route-expanded');
          if (expanded && accounts.length) {
            for (const account of accounts) {
              const target = account.getBoundingClientRect();
              const clip = account.closest<HTMLElement>('[data-route-list]')?.getBoundingClientRect() ?? nodeBounds;
              if (!visible(target, target.left, list) || !visible(target, target.left, clip)) continue;
              connect(JSON.stringify([node.dataset.routeNode, account.dataset.routeAccount]), fan,
                point(target.left, midpoint(target)), 'branch', account.hasAttribute('data-route-running'),
                point(nodeBounds.left, 0).x - 3);
            }
          } else {
            // An expanded group with no visible included members is not an active member path.
            if (expanded) continue;
            const header = node.querySelector('header')?.getBoundingClientRect() ?? nodeBounds;
            if (!visible(header, nodeBounds.left, list)) continue;
            connect(JSON.stringify([node.dataset.routeNode]), fan, point(nodeBounds.left, midpoint(header)),
              'branch', node.hasAttribute('data-route-running'));
          }
        }
      }

      const hasBranches = edges.some(edge => edge.kind === 'branch');
      setDrawing({
        width: canvas.clientWidth, height: canvas.clientHeight, edges,
        junction: hasBranches ? fan : null,
        trunk: hasBranches ? `M ${from.x} ${from.y} H ${fan.x}` : null,
      });
    };
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; draw(); });
    };
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    let observed = new Set<Element>();
    const observeNodes = () => {
      if (!resize) return;
      const nodes = new Set<Element>([canvas, ...canvas.querySelectorAll(ANCHORS)]);
      for (const node of observed) if (!nodes.has(node)) resize.unobserve(node);
      for (const node of nodes) if (!observed.has(node)) resize.observe(node);
      observed = nodes;
    };
    observeNodes();
    const mutation = new MutationObserver(records => {
      const external = records.filter(record => !svg.current?.contains(record.target));
      if (!external.length) return;
      if (external.some(record => record.type === 'childList' || record.attributeName === 'data-active')) observeNodes();
      schedule();
    });
    mutation.observe(canvas, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ['data-active', 'data-route-connected', 'data-route-expanded', 'data-route-running',
        'data-route-node', 'data-route-account', 'data-open', 'data-closed', 'open', 'hidden'],
    });
    canvas.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    schedule();
    return () => {
      resize?.disconnect();
      mutation.disconnect();
      cancelAnimationFrame(frame);
      canvas.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
    };
  }, [root]);

  return (
    <svg ref={svg} className="routing-canvas-edges" viewBox={drawing ? `0 0 ${drawing.width} ${drawing.height}` : undefined} aria-hidden="true">
      {drawing?.trunk && <path className="routing-canvas-trunk" d={drawing.trunk} />}
      {drawing?.edges.map(edge => (
        <g key={edge.id} data-edge-kind={edge.kind} className={edge.running ? 'is-running' : undefined}>
          <path d={edge.d} />
          <circle cx={edge.to.x} cy={edge.to.y} r={edge.kind === 'scope' ? 2.3 : 2.75} />
        </g>
      ))}
      {drawing?.junction && <circle className="routing-canvas-origin" cx={drawing.junction.x} cy={drawing.junction.y} r={3.5} />}
    </svg>
  );
}
