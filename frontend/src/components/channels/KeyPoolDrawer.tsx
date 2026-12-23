import { useEffect, useState } from 'react';
import { Gauge, KeyRound, Loader2, Plus, RotateCcw, Timer, Trash2 } from 'lucide-react';
import { api } from '../../api';
import type { ConfirmState } from '../ConfirmDialog';
import { Button } from '../ui';
import { buildApiKeysPayload, channelKeyRows, LEGACY_KEY_ID, type ChannelKeyForm, type ChannelKeySnapshot } from '../../lib/channelKeys';

/** 冷却剩余秒数 → mm:ss（Key 池逐行倒计时） */
function fmtCooldown(secs: number): string {
  const m = Math.floor(secs / 60);
  const s = Math.max(0, secs % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

interface KeyPoolDrawerProps {
  channel: ChannelKeySnapshot & { id: string | number };
  t: (key: string, opts?: Record<string, unknown>) => string;
  addToast: (msg: string, type?: 'success' | 'error' | 'warning') => void;
  confirm: (state: ConfirmState) => void;
  /** 操作成功后刷新父级列表与 Drawer 里的渠道快照 */
  refresh: (id: string | number) => Promise<void>;
}

/**
 * Key 池管理（右侧 Drawer 内容）：多行批量粘贴、逐 Key 启停/测活/清冷却、冷却倒计时。
 *
 * **契约**：所有写操作都走 `PATCH /api/channels/:id` 的 `api_keys` 三态 + 按 id
 * 增量保留（复用 `buildApiKeysPayload`）：提交列表整体替换，未删除的已有行必须
 * 全部按 id 带上；只有完全没改动时才省略字段。
 *
 * 清冷却：后端没有 Key 级专用端点，`apply_api_keys` 对「有 id + 非空 key」的
 * 已有行会重置 `cooldown_until` / `last_error`。这里先 reveal 取回该 Key 的
 * 明文（仅管理员端点），把它按 id 原样重新提交一次——明文只在本函数栈内存在，
 * 不渲染、不落组件 state、请求结束即释放。
 *
 * 测活：后端只有渠道级测活（`POST /api/channels/:id/test`），服务端按 Key 池
 * 顺序逐把探测；认证失败会记录该 Key 的短冷却。这里逐行按钮复用同一端点
 * （不做假的目标 Key 定向），测完刷新快照。
 */
export function KeyPoolDrawer({ channel, t, addToast, confirm, refresh }: KeyPoolDrawerProps): JSX.Element {
  const [rows, setRows] = useState<ChannelKeyForm[]>(() => channelKeyRows(channel));
  /** 进行中的操作标记（keyId / 'batch' / 'test-all'） */
  const [busy, setBusy] = useState<string | null>(null);
  const [batchText, setBatchText] = useState('');
  /** 每秒推进的「现在」（冷却倒计时） */
  const [now, setNow] = useState<number>(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    setRows(channelKeyRows(channel));
  }, [channel]);

  const activeRows = rows.filter((r) => !r.deleted);
  const coolingCount = activeRows.filter(
    (r) => r.enabled && r.cooldown_until && r.cooldown_until > now,
  ).length;
  const enabledCount = activeRows.filter((r) => r.enabled).length;

  useEffect(() => {
    if (coolingCount === 0) return undefined;
    let timer: number | undefined;
    const start = () => {
      if (timer !== undefined) window.clearInterval(timer);
      if (typeof document !== 'undefined' && document.hidden) return;
      timer = window.setInterval(() => {
        if (typeof document === 'undefined' || !document.hidden) {
          setNow(Math.floor(Date.now() / 1000));
        }
      }, 1000);
    };
    const onVisibility = () => {
      if (!document.hidden) {
        setNow(Math.floor(Date.now() / 1000));
        start();
      } else if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    };
    start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [coolingCount]);

  /** 统一的 PATCH 提交通道：mutate 改副本 → buildApiKeysPayload（三态 + id 增量保留）→ PATCH */
  const patchRows = async (
    mutate: (next: ChannelKeyForm[]) => void,
    busyKey: string,
    okMessage: string,
  ): Promise<boolean> => {
    const next = rows.map((r) => ({ ...r }));
    mutate(next);
    const payload = buildApiKeysPayload(next, { multiKey: true, noKey: false });
    // 本 Drawer 的每个动作都会制造变更；payload 为 undefined 说明 mutate 没生效，直接拒绝。
    if (payload === undefined) {
      addToast(t('没有可提交的变更'), 'warning');
      return false;
    }
    setBusy(busyKey);
    try {
      await api.patchChannel(channel.id, { api_keys: payload });
      addToast(okMessage, 'success');
      await refresh(channel.id);
      return true;
    } catch (err) {
      addToast(`${t('操作失败')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
      return false;
    } finally {
      setBusy(null);
    }
  };

  const toggleKey = (row: ChannelKeyForm, enabled: boolean): void => {
    void patchRows(
      (next) => {
        const target = next.find((r) => r.id === row.id);
        if (target) target.enabled = enabled;
      },
      row.id || 'new',
      enabled ? t('已启用该 Key') : t('已停用该 Key'),
    );
  };

  const deleteKey = (row: ChannelKeyForm): void => {
    confirm({
      title: t('删除该 Key'),
      message: t('删除后该 Key 立即从调度池移除，且不可恢复。确定继续？'),
      confirmText: t('删除'),
      danger: true,
      onConfirm: async () => {
        await patchRows(
          (next) => {
            const target = next.find((r) => r.id === row.id);
            if (target) target.deleted = true;
          },
          row.id || 'new',
          t('Key 已删除'),
        );
      },
    });
  };

  const batchAdd = (): void => {
    const lines = batchText.split('\n').map((s) => s.trim()).filter(Boolean);
    const seen = new Set<string>();
    const keys: string[] = [];
    for (const key of lines) {
      if (!seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
    if (keys.length === 0) {
      addToast(t('请先粘贴至少一把 Key（每行一把）'), 'warning');
      return;
    }
    void patchRows(
      (next) => {
        for (const key of keys) next.push({ key, enabled: true, deleted: false, note: '' });
      },
      'batch',
      t('已添加 {{count}} 把 Key', { count: keys.length }),
    ).then((ok) => {
      if (ok) setBatchText('');
    });
  };

  const clearCooldown = async (row: ChannelKeyForm): Promise<void> => {
    if (!row.id) return;
    setBusy(row.id);
    try {
      // 1) 取回明文（仅本次调用内存活，绝不进渲染层）
      const reveal = await api.revealChannelKey(
        channel.id,
        row.id === LEGACY_KEY_ID ? 'legacy' : row.id,
      );
      const plain = reveal.data?.key || '';
      if (!plain) throw new Error(t('无法读取该 Key 的明文'));
      // 2) 按 id 原样重提交（有 id + 非空 key → 后端清 cooldown_until / last_error）
      const next = rows.map((r) => ({ ...r }));
      const target = next.find((r) => r.id === row.id);
      if (!target) throw new Error(t('Key 已不存在'));
      target.key = plain;
      const payload = buildApiKeysPayload(next, { multiKey: true, noKey: false });
      if (payload === undefined) throw new Error(t('没有可提交的变更'));
      await api.patchChannel(channel.id, { api_keys: payload });
      addToast(t('已清除该 Key 的冷却'), 'success');
      await refresh(channel.id);
    } catch (err) {
      addToast(`${t('操作失败')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const testOne = async (row: ChannelKeyForm, all = false): Promise<void> => {
    setBusy(all ? 'test-all' : (row.id || 'test'));
    try {
      const res = await api.testChannel(channel.id);
      const data = (res.data || {}) as { success?: boolean; message?: string; latency_ms?: number };
      addToast(
        data.success
          ? `${t('连通')}: ${data.message || ''} (${data.latency_ms || 0}ms)`
          : `${t('失败')}: ${data.message || ''}`,
        data.success ? 'success' : 'error',
      );
      await refresh(channel.id);
    } catch (err) {
      addToast(`${t('测试失败')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="ch-key-drawer">
      {/* 汇总：可用 / 冷却 / 停用 */}
      <div className="kd-summary">
        <span className="kd-summary-item">{t('共 {{n}} 把 Key', { n: activeRows.length })}</span>
        <span className="kd-summary-item s-ok">{t('启用')} {enabledCount}</span>
        <span className="kd-summary-item s-warn">{t('冷却中')} {coolingCount}</span>
        <span className="kd-summary-item s-off">{t('停用')} {activeRows.length - enabledCount}</span>
        <span className="kd-summary-spacer" />
        <Button
          variant="outline"
          size="xs"
          loading={busy === 'test-all'}
          onClick={() => { void testOne(activeRows[0] ?? { key: '', enabled: true, deleted: false, note: '' }, true); }}
          title={t('渠道级测活：服务端按 Key 池顺序逐把探测，认证失败会记录该 Key 短冷却')}
        >
          <Gauge size={12} /> {t('全部测活')}
        </Button>
      </div>

      {/* 逐 Key 列表 */}
      <div className="kd-list">
        {activeRows.length === 0 && (
          <div className="kd-empty">{t('这个渠道还没有 Key：在下方批量粘贴添加')}</div>
        )}
        {activeRows.map((row) => {
          const cooldownLeft = row.enabled && row.cooldown_until && row.cooldown_until > now
            ? row.cooldown_until - now
            : 0;
          const state = !row.enabled ? 'off' : cooldownLeft > 0 ? 'warn' : 'ok';
          const rowBusy = busy === row.id || busy === 'test';
          return (
            <div key={row.id ?? row.hint} className={`kd-row s-${state}`}>
              <div className="kd-row-main">
                <KeyRound size={13} className="kd-row-icon" />
                <code className="kd-hint" title={row.last_error || undefined}>{row.hint || '••••'}</code>
                {row.legacy && <span className="kd-tag">{t('旧版单 Key')}</span>}
                {row.note && <span className="kd-note">{row.note}</span>}
                {state === 'warn' && (
                  <span className="kd-cooldown" title={t('冷却剩余（认证/额度失败后短暂退避）')}>
                    <Timer size={11} /> {fmtCooldown(cooldownLeft)}
                  </span>
                )}
                {state === 'off' && <span className="kd-tag s-off">{t('停用')}</span>}
                {row.last_error && state !== 'ok' && (
                  <span className="kd-error" title={row.last_error}>{t('最近失败')}</span>
                )}
              </div>
              <div className="kd-row-actions">
                <label className="kd-switch" title={t('该 Key 是否参与调度')}>
                  <input
                    type="checkbox"
                    checked={row.enabled}
                    disabled={rowBusy || busy === 'batch'}
                    onChange={(e) => toggleKey(row, e.target.checked)}
                  />
                  {row.enabled ? t('启用') : t('停用')}
                </label>
                <button
                  type="button"
                  className="kd-icon-btn"
                  disabled={rowBusy || busy === 'batch'}
                  onClick={() => { void testOne(row); }}
                  title={t('渠道级测活：服务端按 Key 池顺序逐把探测，认证失败会记录该 Key 短冷却')}
                  aria-label={t('测活')}
                >
                  {busy !== 'test-all' && busy === 'test' ? <Loader2 size={13} className="animate-spin" /> : <Gauge size={13} />}
                </button>
                {cooldownLeft > 0 && (
                  <button
                    type="button"
                    className="kd-icon-btn"
                    disabled={rowBusy || busy === 'batch'}
                    onClick={() => { void clearCooldown(row); }}
                    title={t('清除该 Key 的冷却（取回明文后按 id 原样重提交，不改变密钥）')}
                    aria-label={t('清冷却')}
                  >
                    {rowBusy ? <Loader2 size={13} className="animate-spin" /> : <RotateCcw size={13} />}
                  </button>
                )}
                <button
                  type="button"
                  className="kd-icon-btn kd-danger"
                  disabled={rowBusy || busy === 'batch'}
                  onClick={() => deleteKey(row)}
                  title={t('删除该 Key')}
                  aria-label={t('删除该 Key')}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* 批量粘贴 */}
      <div className="kd-batch">
        <label htmlFor="kd-batch-input">{t('批量粘贴（每行一把 Key）')}</label>
        <textarea
          id="kd-batch-input"
          className="form-input"
          rows={4}
          placeholder={'sk-...\nsk-...\nsk-...'}
          value={batchText}
          onChange={(e) => setBatchText(e.target.value)}
          spellCheck={false}
          autoComplete="off"
        />
        <div className="kd-batch-actions">
          <span className="kd-batch-hint">
            {t('去空白、行内去重后追加；已有 Key 不受影响（按 id 增量保留）')}
          </span>
          <Button size="sm" loading={busy === 'batch'} disabled={!batchText.trim()} onClick={batchAdd}>
            <Plus size={13} /> {t('批量添加')}
          </Button>
        </div>
      </div>
    </div>
  );
}
