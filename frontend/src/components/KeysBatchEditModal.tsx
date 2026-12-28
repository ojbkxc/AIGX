/**
 * 批量编辑 Key 弹窗（对齐 A2A v3.7.4 `keys-batch-modal.tsx`）。
 *
 * 核心口径：**仅覆盖发生改动的配置项**，未勾「修改」的维度完全不发，
 * 各 Key 保持原值；每条逐个调用 `onApply`（后端 PUT /api/tokens/:id），
 * 逐条统计成败，不伪造整批成功。
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Input, Modal, MultiSelect } from './ui';
import UsageLimitEditor, {
  EMPTY_USAGE_LIMIT_FORM,
  usageLimitFromForm,
  type UsageLimitForm,
} from './UsageLimitEditor';

export interface BatchEditDraft {
  dirtyExpiry: boolean;
  /** '' = 永久；否则 datetime-local 值 */
  expiresAt: string;
  dirtyProviders: boolean;
  allowedProviders: string[];
  dirtyModels: boolean;
  allowedModels: string[];
  dirtyConcurrency: boolean;
  maxConcurrent: string;
  dirtyUsage: boolean;
  usage: UsageLimitForm;
}

export const INITIAL_BATCH_EDIT_DRAFT: BatchEditDraft = {
  dirtyExpiry: false,
  expiresAt: '',
  dirtyProviders: false,
  allowedProviders: [],
  dirtyModels: false,
  allowedModels: [],
  dirtyConcurrency: false,
  maxConcurrent: '',
  dirtyUsage: false,
  usage: { ...EMPTY_USAGE_LIMIT_FORM },
};

function toLocalInputFromMs(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function buildBatchPatch(
  draft: BatchEditDraft,
): { patch?: Record<string, unknown>; error?: string } {
  const patch: Record<string, unknown> = {};
  if (draft.dirtyExpiry) {
    const raw = draft.expiresAt.trim();
    if (!raw) {
      patch.expires_at = null;
    } else {
      const ms = new Date(raw).getTime();
      if (Number.isNaN(ms) || ms <= 0) return { error: '请输入有效的到期时间' };
      patch.expires_at = Math.floor(ms / 1000);
    }
  }
  if (draft.dirtyProviders) patch.allowed_providers = draft.allowedProviders.map((s) => s.trim()).filter(Boolean);
  if (draft.dirtyModels) patch.allowed_models = draft.allowedModels.map((s) => s.trim()).filter(Boolean);
  if (draft.dirtyConcurrency) {
    const raw = draft.maxConcurrent.trim();
    if (!raw || raw === '0') {
      patch.max_concurrent = null;
    } else {
      const num = Number(raw);
      if (!Number.isInteger(num) || num < 1 || num > 10000) {
        return { error: '最大并发必须是 1-10000 的整数（0 或留空表示不限制）' };
      }
      patch.max_concurrent = num;
    }
  }
  if (draft.dirtyUsage) {
    const parsed = usageLimitFromForm(draft.usage);
    if (parsed.error) return { error: '用量上限必须是大于 0 的整数' };
    patch.usageLimit = parsed.limit;
  }
  if (Object.keys(patch).length === 0) return { error: '请至少修改一项配置再保存' };
  return { patch };
}

export interface KeyBatchEditModalProps {
  targets: Array<{ id: string | number; name: string }>;
  providerOptions: string[];
  modelOptions: string[];
  onClose: () => void;
  /** 返回 {ok, fail} 汇总；弹窗自身负责进度与错误展示 */
  onApply: (patches: Array<{ id: string | number; patch: Record<string, unknown> }>) => Promise<{ ok: number; fail: number; firstError: string }>;
}

export default function KeyBatchEditModal({
  targets,
  providerOptions,
  modelOptions,
  onClose,
  onApply,
}: KeyBatchEditModalProps): JSX.Element {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<BatchEditDraft>(INITIAL_BATCH_EDIT_DRAFT);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [summary, setSummary] = useState('');

  const presetDays = (days: number | null): void => {
    setDraft((prev) => ({
      ...prev,
      dirtyExpiry: true,
      expiresAt: days == null ? '' : toLocalInputFromMs(Date.now() + days * 86400_000),
    }));
  };

  const submit = async (): Promise<void> => {
    if (busy) return;
    const built = buildBatchPatch(draft);
    if (built.error || !built.patch) {
      setError(t(built.error || '请至少修改一项配置再保存'));
      return;
    }
    setBusy(true);
    setError('');
    setSummary('');
    try {
      const result = await onApply(targets.map((item) => ({ id: item.id, patch: built.patch as Record<string, unknown> })));
      if (result.fail > 0) {
        setError(
          t('已更新 {{ok}} 把 Key，{{fail}} 把失败：{{reason}}', {
            ok: result.ok,
            fail: result.fail,
            reason: result.firstError,
          }),
        );
      } else {
        setSummary(t('已批量更新 {{n}} 把 Key，未改动的配置保持各 Key 原值', { n: result.ok }));
        setTimeout(onClose, 600);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const Section = ({
    dirtyKey,
    title,
    children,
  }: {
    dirtyKey: 'dirtyExpiry' | 'dirtyProviders' | 'dirtyModels' | 'dirtyConcurrency' | 'dirtyUsage';
    title: string;
    children: React.ReactNode;
  }): JSX.Element => (
    <div style={{ borderTop: '1px solid var(--border-color, #eee)', paddingTop: 10, marginBottom: 10 }}>
      <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, marginBottom: 6 }}>
        <input
          type="checkbox"
          checked={draft[dirtyKey]}
          disabled={busy}
          onChange={(e) => setDraft({ ...draft, [dirtyKey]: e.target.checked })}
        />
        {title}
      </label>
      {children}
    </div>
  );

  return (
    <Modal
      open
      onClose={() => { if (!busy) onClose(); }}
      closeOnOverlayClick={!busy}
      size="lg"
      title={t('批量编辑 Key（已选 {{n}} 把）', { n: targets.length })}
      footer={(
        <>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>{t('取消')}</Button>
          <Button type="button" onClick={() => void submit()} disabled={busy}>
            {busy ? t('保存中…') : t('批量保存')}
          </Button>
        </>
      )}
    >
      <p className="form-hint" style={{ marginBottom: 10 }}>
        {t('仅覆盖勾选了「修改」的配置项，未改动项各自保留原值。')}
      </p>
      {error ? <div className="error-message" role="alert">{error}</div> : null}
      {summary ? <div className="success-message">{summary}</div> : null}

      <Section dirtyKey="dirtyExpiry" title={t('有效期')}>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
          <Button type="button" size="xs" variant="outline" onClick={() => presetDays(null)}>{t('永久')}</Button>
          <Button type="button" size="xs" variant="outline" onClick={() => presetDays(1)}>{t('1 天')}</Button>
          <Button type="button" size="xs" variant="outline" onClick={() => presetDays(7)}>{t('7 天')}</Button>
          <Button type="button" size="xs" variant="outline" onClick={() => presetDays(30)}>{t('30 天')}</Button>
        </div>
        <Input
          label={t('到期时间')}
          type="datetime-local"
          value={draft.expiresAt}
          disabled={busy || !draft.dirtyExpiry}
          onChange={(e) => setDraft({ ...draft, expiresAt: e.target.value })}
        />
      </Section>

      <Section dirtyKey="dirtyProviders" title={t('提供商')}>
        <MultiSelect
          value={draft.allowedProviders}
          onChange={(list) => setDraft({ ...draft, allowedProviders: list })}
          options={providerOptions}
          placeholder={t('留空 = 不限制')}
        />
      </Section>

      <Section dirtyKey="dirtyModels" title={t('模型')}>
        <MultiSelect
          value={draft.allowedModels}
          onChange={(list) => setDraft({ ...draft, allowedModels: list })}
          options={modelOptions}
          placeholder={t('留空 = 不限制')}
        />
      </Section>

      <Section dirtyKey="dirtyConcurrency" title={t('最大并发')}>
        <Input
          label={t('最大并发')}
          type="number"
          min={0}
          max={10000}
          placeholder={t('留空或 0 表示不限制')}
          value={draft.maxConcurrent}
          disabled={busy || !draft.dirtyConcurrency}
          onChange={(e) => setDraft({ ...draft, maxConcurrent: e.target.value })}
        />
      </Section>

      <Section dirtyKey="dirtyUsage" title={t('用量限制')}>
        <UsageLimitEditor
          form={draft.usage}
          onChange={(usage) => setDraft({ ...draft, usage })}
        />
      </Section>
    </Modal>
  );
}
