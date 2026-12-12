import { memo, useEffect, useRef, useState } from 'react';
import {
  Activity, ArrowUpRight, BarChart3, BookOpen, Gauge, Layers, List,
  Puzzle, RotateCw, Settings2, SlidersHorizontal, TextCursorInput, Wand2,
} from 'lucide-react';
import type { TFunction } from 'i18next';
import { SWITCHES, type BoolKey } from '../lib/purge-logic';
import { PURGE_GROUPS, type PurgeGroupId } from './purge-sections';
import { Switch } from './ui';

const switchSections = [
  { title: '请求改写', icon: TextCursorInput },
  { title: '预设与模板', icon: Layers },
  { title: '推理与扩展', icon: Gauge },
] as const;

// 用字段名关联表单，分栏显示顺序不影响开关值和 PUT 的字段。
const targets: Record<Exclude<BoolKey, 'enabled'>, { column: number; anchor: string; label: string }> = {
  system_normalize: { column: 0, anchor: 'normalize-prefixes', label: '前缀设置' },
  dead_zone_rewrite: { column: 0, anchor: 'dead-zone-table', label: '死区词表' },
  synonym_enabled: { column: 0, anchor: 'synonym-table', label: '同义词表' },
  structured_prompt: { column: 1, anchor: 'templates', label: '结构化模板' },
  auto_preset: { column: 1, anchor: 'auto-preset-id', label: '匹配设置' },
  universal_fallback: { column: 1, anchor: 'presets', label: '预设库' },
  reduce_reasoning: { column: 2, anchor: 'reasoning-floor', label: '降档目标' },
  cross_source_fallback: { column: 2, anchor: 'fallback-models', label: '重试设置' },
  skill_inject: { column: 2, anchor: 'skill-dir', label: '技能目录' },
};

export const SwitchRows = memo(function SwitchRows({
  flags, disabled, onToggle, onJump, t,
}: {
  flags: boolean[];
  disabled: boolean;
  onToggle: (key: BoolKey, next: boolean) => void;
  onJump: (anchor: string) => void;
  t: TFunction;
}): JSX.Element {
  return (
    <div className="purge-switch-grid">
      {switchSections.map(({ title, icon: Icon }, column) => (
        <div className="purge-switch-section" key={title}>
          <h3><Icon size={16} aria-hidden />{t(title)}</h3>
          {SWITCHES.map((item, index) => {
            if (item.key === 'enabled') return null;
            const target = targets[item.key];
            if (target.column !== column) return null;
            return (
              <div key={item.key} className="purge-switch-row">
                <div className="purge-switch-heading">
                  <span className="purge-row-title">{t(item.label)}</span>
                  <Switch
                    checked={flags[index]}
                    onChange={(next) => onToggle(item.key, next)}
                    disabled={disabled}
                    ariaLabel={t(item.label)}
                  />
                </div>
                <p className="purge-row-desc">{t(item.desc)}</p>
                <button type="button" className="purge-field-link" onClick={() => onJump(target.anchor)}>
                  {t(target.label)}<ArrowUpRight size={14} aria-hidden />
                </button>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
});

const navItems = {
  base: { icon: SlidersHorizontal, label: '开关' },
  governance: { icon: BookOpen, label: '词表' },
  resilience: { icon: RotateCw, label: '容错重试' },
  preset: { icon: Layers, label: '预设与模板' },
  skills: { icon: Puzzle, label: '技能' },
  advanced: { icon: Settings2, label: '高级' },
  preview: { icon: Wand2, label: '改写预览' },
  summary: { icon: Activity, label: '配置体检' },
  stats: { icon: BarChart3, label: '统计' },
};
const settings: PurgeGroupId[] = ['base', 'governance', 'resilience', 'preset', 'skills', 'advanced', 'preview'];
const reports: PurgeGroupId[] = ['summary', 'stats'];

export const PageNav = memo(function PageNav({ t, warnings, onJump }: {
  t: TFunction;
  warnings: number;
  onJump: (anchor: string, section: boolean) => void;
}): JSX.Element {
  const bar = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<PurgeGroupId>('base');

  // 只测量固定的九个分区。键入长词表不会逐行查询，滚动也不触发整个表单重绘。
  useEffect(() => {
    const node = bar.current;
    if (!node) return;
    const sections = PURGE_GROUPS.map(({ id }) => ({
      id,
      element: document.querySelector(`[data-purge-start="${id}"], [data-purge-group="${id}"]`),
    }));
    let frame = 0;
    const measure = () => {
      frame = 0;
      const top = node.getBoundingClientRect().bottom + 36;
      let current: PurgeGroupId = 'base';
      for (const { id, element } of sections) {
        if (element && element.getBoundingClientRect().top <= top) current = id;
      }
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2) {
        current = 'preview';
      }
      setActive(current);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    const observer = new ResizeObserver(schedule);
    for (const { element } of sections) if (element) observer.observe(element);
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, []);

  useEffect(() => {
    const viewport = bar.current?.querySelector('.purge-nav-scroll');
    const item = viewport?.querySelector<HTMLElement>('[aria-current="location"]');
    if (!viewport || !item) return;
    const rect = item.getBoundingClientRect();
    const box = viewport.getBoundingClientRect();
    if (rect.left < box.left || rect.right > box.right) {
      viewport.scrollLeft += rect.left - box.left - (box.width - rect.width) / 2;
    }
  }, [active]);

  const go = (id: string) => {
    const anchor = PURGE_GROUPS.find((group) => group.id === id)?.anchor;
    if (anchor) onJump(anchor, true);
  };
  const entry = (id: PurgeGroupId) => {
    const { icon: Icon, label } = navItems[id];
    return (
      <button
        key={id} type="button" className="purge-pagenav-item"
        aria-current={id === active ? 'location' : undefined}
        onClick={() => go(id)}
      >
        <Icon size={16} aria-hidden />{t(label)}
        {id === 'summary' && warnings > 0 && <span className="purge-nav-count">{warnings}</span>}
      </button>
    );
  };
  return (
    <div ref={bar} className="purge-navrow">
      <div className="purge-nav-scroll">
        <nav className="purge-pagenav" aria-label={t('页内导航')} data-testid="purge-pagenav">
          {settings.map(entry)}
        </nav>
        <div className="purge-nav-reports">{reports.map(entry)}</div>
      </div>
      <label className="purge-nav-picker">
        <List size={18} aria-hidden />
        <select aria-label={t('跳转到分区')} value="" onChange={(event) => go(event.target.value)}>
          <option value="" disabled>{t('跳转到分区')}</option>
          {[...settings, ...reports].map((id) => (
            <option key={id} value={id}>{t(navItems[id].label)}</option>
          ))}
        </select>
      </label>
    </div>
  );
});
