import { useEffect, useRef, useState } from 'react';
import { Bot, Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import './ModelPicker.css';

export interface ModelPickerProps {
  /** 当前模型值（受控） */
  value: string;
  /** 模型变化回调 */
  onChange: (model: string) => void;
  /** 指定渠道模型列表（渠道调试场景）；留空走网关模型列表 */
  channelModels?: string[];
  /** 锁定模型列表：channelModels 即唯一数据源，为空也不回退网关列表
   *  （渠道调试"留空=全部"渠道下拉只显示该渠道自己的模型） */
  lockToChannel?: boolean;
  /** 紧凑 pill 形态（顶栏） */
  compact?: boolean;
  /** 组件重挂载时重置值 */
  key?: string;
}

/**
 * ModelPicker — 全局模型选择器（Open WebUI 顶部 pill 形态）。
 * 抽离自 ChatDebugger，供 /chat 顶栏与调试器复用；支持搜索、
 * 键盘上下选择、Enter 确认、Esc 关闭、点击外部关闭。
 */
export default function ModelPicker({
  value,
  onChange,
  channelModels = [],
  lockToChannel = false,
  compact = false,
}: ModelPickerProps): JSX.Element {
  const { t } = useTranslation();
  const [remoteModels, setRemoteModels] = useState<string[]>([]);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [idx, setIdx] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const searchRef = useRef<HTMLInputElement | null>(null);
  // A locked channel with no declared models must not query the global list.
  const useChannelList = lockToChannel || channelModels.length > 0;
  const models = useChannelList ? channelModels : remoteModels;
  const loading = !useChannelList && loadState === 'loading';
  const failed = !useChannelList && loadState === 'failed';

  useEffect(() => {
    if (useChannelList) return;
    let mounted = true;
    setLoadState('loading');
    setRemoteModels([]);
    api.listModels()
      .then(({ data }) => {
        if (!mounted) return;
        setRemoteModels((data ?? []).flatMap((item) =>
          typeof item?.id === 'string' && item.id.trim() ? [item.id] : []));
        setLoadState('ready');
      })
      .catch(() => { if (mounted) setLoadState('failed'); });
    return () => { mounted = false; };
  }, [attempt, useChannelList]);

  useEffect(() => {
    const onDoc = (e: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  const q = query.trim().toLowerCase();
  const visible = q ? models.filter((m) => m.toLowerCase().includes(q)) : models;
  const clamp = (i: number): number => Math.max(0, Math.min(visible.length - 1, i));

  const pick = (m: string): void => {
    onChange(m);
    setOpen(false);
    setQuery('');
  };

  return (
    <div className={`model-picker ${compact ? 'model-picker-compact' : ''}`} ref={rootRef}>
      <button
        type="button"
        className="model-picker-btn"
        onClick={() => setOpen((v) => !v)}
        title={value || t('选择模型')}
        aria-expanded={open}
      >
        <Bot size={14} />
        <span className="model-picker-name">{value || t('选择模型')}</span>
      </button>
      {open && (
        <div className="model-picker-pop">
          <div className="model-picker-search">
            <Search size={13} />
            <input
              autoFocus
              ref={searchRef}
              aria-label={t('搜索模型…')}
              placeholder={t('搜索模型…')}
              value={query}
              onChange={(e) => { setQuery(e.target.value); setIdx(0); }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setIdx((i) => clamp(i + 1));
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setIdx((i) => clamp(i - 1));
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  const m = visible[clamp(idx)];
                  if (m) pick(m);
                } else if (e.key === 'Escape') {
                  // 只关本地下拉，必须阻止冒泡：外层弹窗（useDialogBehavior 在
                  // document 上监听 Escape）若也收到会把整张弹窗一起关掉——
                  // 嵌套下拉的 Escape 与弹窗的 Escape 是两件事，不能联动。
                  e.stopPropagation();
                  setOpen(false);
                  setQuery('');
                }
              }}
            />
            {visible.length > 0 && (
              <span className="model-picker-count">{visible.length}</span>
            )}
          </div>
          <div className="model-picker-list">
            {loading ? (
              <div className="model-picker-empty" role="status">{t('加载中…')}</div>
            ) : failed ? (
              <div className="model-picker-empty model-picker-feedback">
                <span role="alert">{t('模型列表加载失败，重试不会清除你输入的内容。')}</span>
                <button type="button" className="btn btn-outline btn-sm"
                  onClick={() => { searchRef.current?.focus(); setAttempt((n) => n + 1); }}>
                  {t('重试')}
                </button>
              </div>
            ) : visible.length === 0 ? (
              <div className="model-picker-empty" role="status">
                {t(models.length === 0 ? '暂无可用模型' : '无匹配模型')}
              </div>
            ) : null}
            {visible.map((m, i) => (
              <button
                type="button"
                key={m}
                className={`model-picker-item ${m === value ? 'active' : ''} ${i === clamp(idx) ? 'hover' : ''}`}
                onMouseEnter={() => setIdx(clamp(i))}
                onClick={() => pick(m)}
              >
                {m}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}