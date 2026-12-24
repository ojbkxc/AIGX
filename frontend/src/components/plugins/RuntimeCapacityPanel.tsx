import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Input } from '../ui';
import {
  getRuntimeCapacity,
  updateRuntimeCapacity,
  type CapacitySettings,
  type CapacitySnapshot,
} from '../../api/runtimeCapacity';

const MIB = 1024 * 1024;
const POLL_MS = 3000;

type NumericField = {
  key: Exclude<keyof CapacitySettings, 'mode' | 'providerLimits'>;
  label: string;
  min: number;
  max: number;
};

function statusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' && Number.isInteger(status) ? status : undefined;
}

function validField(field: NumericField, value: number): boolean {
  if (!Number.isSafeInteger(value)) return false;
  if (field.key === 'memoryMib') return value === 0 || (value >= 128 && value <= 262144);
  return value >= field.min && value <= field.max;
}

export default function RuntimeCapacityPanel(): JSX.Element {
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<CapacitySnapshot | null>(null);
  const [draft, setDraft] = useState<CapacitySettings | null>(null);
  const [draftRevision, setDraftRevision] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const edited = useRef(false);
  const generation = useRef(0);
  const inFlight = useRef<AbortController | null>(null);
  const loadControllerRef = useRef<AbortController | null>(null);
  const translate = useRef(t);
  translate.current = t;

  const fields: NumericField[] = [
    { key: 'maxConversations', label: t('对话并发上限'), min: 1, max: 4096 },
    { key: 'maxInteractive', label: t('登录与续期并发'), min: 4, max: 256 },
    { key: 'maxBackground', label: t('后台任务并发'), min: 1, max: 256 },
    { key: 'backgroundPerProvider', label: t('单提供商后台并发'), min: 1, max: 64 },
    { key: 'maxImages', label: t('图片任务并发'), min: 1, max: 128 },
    { key: 'maxConnections', label: t('出站连接上限'), min: 64, max: 32768 },
    { key: 'memoryMib', label: t('运行内存预算（MiB）'), min: 0, max: 262144 },
    { key: 'queueRequests', label: t('排队请求上限'), min: 1, max: 16384 },
    { key: 'queueMemoryMib', label: t('排队内存上限（MiB）'), min: 8, max: 4096 },
    { key: 'queueWaitSeconds', label: t('最长排队时间（秒）'), min: 1, max: 120 },
  ];

  const describeError = useCallback((failure: unknown, kind: 'load' | 'save'): string => {
    const tr = translate.current;
    switch (statusOf(failure)) {
      case 403: return tr('权限不足，只有管理员可以查看或修改运行容量。');
      case 409: return tr('运行容量已在其他位置修改，请重新读取后再保存。');
      case 503: return tr('运行容量接口尚未就绪');
      case 400: return failure instanceof Error && failure.message ? failure.message : tr('运行容量设置无效');
      default: return kind === 'load' ? tr('读取运行容量失败。') : tr('运行容量保存失败。');
    }
  }, []);

  const load = useCallback(async (showLoading: boolean) => {
    loadControllerRef.current?.abort();
    const controller = new AbortController();
    loadControllerRef.current = controller;
    const id = ++generation.current;
    if (showLoading) setError('');
    try {
      const next = await getRuntimeCapacity(controller.signal);
      if (controller.signal.aborted || generation.current !== id) return;
      setSnapshot(next);
      if (showLoading) setError('');
      if (!edited.current) {
        setDraft(next.settings);
        setDraftRevision(next.revision);
      }
    } catch (failure) {
      if (controller.signal.aborted || generation.current !== id) return;
      if (showLoading) setError(describeError(failure, 'load'));
    } finally {
      if (loadControllerRef.current === controller) loadControllerRef.current = null;
    }
  }, [describeError]);

  useEffect(() => {
    generation.current += 1;
    edited.current = false;
    setSnapshot(null);
    setDraft(null);
    setDraftRevision('');
    setBusy(false);
    setSaved(false);
    void load(true);
    const timer = window.setInterval(() => {
      if (!document.hidden) void load(false);
    }, POLL_MS);
    return () => {
      window.clearInterval(timer);
      generation.current += 1;
      loadControllerRef.current?.abort();
      inFlight.current?.abort();
    };
  }, [load]);

  async function save(): Promise<void> {
    if (!draft || !draftRevision || busy) return;
    const invalid = fields.find(field => !validField(field, draft[field.key]));
    if (invalid) {
      setError(t('设置值超出允许范围。'));
      return;
    }
    if (inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    const id = generation.current;
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      const next = await updateRuntimeCapacity({ settings: draft, revision: draftRevision }, controller.signal);
      if (controller.signal.aborted || generation.current !== id) return;
      setSnapshot(next);
      setDraft(next.settings);
      setDraftRevision(next.revision);
      edited.current = false;
      setSaved(true);
    } catch (failure) {
      if (controller.signal.aborted || generation.current !== id) return;
      setError(describeError(failure, 'save'));
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null;
        setBusy(false);
      }
    }
  }

  function patch<K extends keyof CapacitySettings>(key: K, value: CapacitySettings[K]): void {
    edited.current = true;
    setDraft(previous => previous ? { ...previous, [key]: value } : previous);
    setSaved(false);
  }

  const changed = !!draft && !!snapshot && JSON.stringify(draft) !== JSON.stringify(snapshot.settings);
  const effective = snapshot?.effective;
  const usage = snapshot?.usage;
  const invalidField = draft ? fields.find(field => !validField(field, draft[field.key])) : undefined;

  return (
    <div className="plugin-center-capacity">
      <p className="form-hint">
        {t('自动管理按运行内存预算调节容量；手动设置仍保留内存保护和上游账号限制。')}
      </p>
      {!snapshot && !error && <p role="status">{t('正在加载运行容量…')}</p>}
      {snapshot && draft && (
        <>
          <div className="plugin-center-heading">
            <label className="plugin-center-capacity-mode">
              {t('运行容量')}
              <select
                aria-label={t('运行容量')}
                value={draft.mode}
                disabled={busy}
                onChange={event => patch('mode', event.target.value === 'manual' ? 'manual' : 'auto')}
              >
                <option value="auto">{t('自动管理')}</option>
                <option value="manual">{t('手动设置')}</option>
              </select>
            </label>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void load(true)}>
              {t('刷新')}
            </Button>
          </div>
          {effective && usage && (
            <dl className="plugin-center-capacity-usage">
              <dt>{t('正在处理')}</dt><dd>{usage.requests} / {effective.conversations}</dd>
              <dt>{t('排队中')}</dt><dd>{usage.queued}</dd>
              <dt>{t('后台任务')}</dt><dd>{usage.background} / {effective.background}</dd>
              <dt>{t('运行内存')}</dt><dd>{Math.ceil(usage.memoryBytes / MIB)} / {Math.floor(effective.memoryBytes / MIB)} MiB</dd>
            </dl>
          )}
          {(effective?.memoryPressure || effective?.cpuPressure) && (
            <p className="form-hint" role="status">{t('当前资源紧张，已暂停启动新的后台和图片任务。')}</p>
          )}
          {draft.mode === 'manual' && (
            <div className="plugin-center-capacity-fields">
              {fields.map(field => (
                <Input
                  key={field.key}
                  type="number"
                  min={field.min}
                  max={field.max}
                  step={1}
                  label={field.label}
                  value={draft[field.key]}
                  disabled={busy}
                  error={validField(field, draft[field.key]) ? undefined : t('设置值超出允许范围。')}
                  onChange={event => patch(field.key, Number(event.target.value))}
                />
              ))}
              <p className="form-hint plugin-center-capacity-span">
                {t('运行内存填 0 表示自动；降低并发上限不会主动中断请求，降低内存预算可能影响后续分配。')}
              </p>
            </div>
          )}
        </>
      )}
      {(error || snapshot?.error) && <p role="alert" className="plugin-center-alert">{error || snapshot?.error}</p>}
      {snapshot && draft && (
        <div className="plugin-center-actions">
          <Button
            variant="outline"
            size="sm"
            disabled={!changed || busy || !!invalidField}
            loading={busy}
            onClick={() => void save()}
          >
            {busy ? t('保存中') : t('保存')}
          </Button>
          {saved && <span role="status" className="form-hint">{t('运行容量已保存')}</span>}
        </div>
      )}
    </div>
  );
}
