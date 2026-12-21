/**
 * ModelSquareOrderDialog —— 管理员「模型价格排序」设置弹窗（new-api 模型价格排序对照）。
 *
 * 契约（与本波 pricing-backend 对齐，全部可缺并优雅降级）：
 * - `GET /api/pricing/model-square` → `{ setting, order, usage, days, sampled }`；
 * - `PUT /api/pricing/model-square` 支持部分字段：
 *   `{ sort_mode: 'manual'|'usage'|'mixed', sort_metric: 'requests'|'tokens',
 *      sort_days: 1|7|30, sort_models: string[] }`。
 *
 * 旧后端（404 / 失败）时**显式标不可用**，不伪造设置，也不提供保存；
 * 用量排行只渲染后端返回的真实数字，没有就明示「暂无数据」。
 * 保存成功后失效 `pricing/public` 与 `pricing/model-square`，公开页的推荐排序
 * 与用量排序立即刷新。
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { api } from '../../api';
import type { ModelSquareSetting, ModelSquareSettingPayload } from '../../api/endpoints/pricing';
import { Button, Modal } from '../ui';
import { useToast } from '../Toast';
import { formatNumber } from '../../lib/format';
import './ModelSquareOrderDialog.css';

export interface ModelSquareOrderDialogProps {
  open: boolean;
  onClose: () => void;
  /** 可加入排序 / 置顶列表的模型名（当前可见全集）。 */
  availableModels: string[];
  /** 保存成功后的回调（例如刷新公开定价）。 */
  onSaved?: () => void | Promise<void>;
}

const DEFAULT_DRAFT: ModelSquareSetting = {
  sort_mode: 'manual',
  sort_metric: 'requests',
  sort_days: 7,
  sort_models: [],
};

const DAY_OPTIONS: Array<[1 | 7 | 30, string]> = [[1, '最近 1 天'], [7, '最近 7 天'], [30, '最近 30 天']];

export default function ModelSquareOrderDialog({
  open,
  onClose,
  availableModels,
  onSaved,
}: ModelSquareOrderDialogProps): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<ModelSquareSetting>(DEFAULT_DRAFT);
  const [addPick, setAddPick] = useState('');
  const [saving, setSaving] = useState(false);
  const initialized = useRef(false);

  const squareQuery = useQuery({
    queryKey: ['pricing', 'model-square'],
    queryFn: async () => {
      const response = await api.getModelSquareSetting();
      if (!response.success || !response.data || !response.data.setting) {
        throw new Error('Invalid model square setting');
      }
      return response.data;
    },
    enabled: open,
    retry: false,
  });

  useEffect(() => {
    if (!open) {
      initialized.current = false;
      setAddPick('');
      return;
    }
    const setting = squareQuery.data?.setting;
    if (setting && !initialized.current) {
      initialized.current = true;
      setDraft({
        sort_mode: setting.sort_mode === 'usage' || setting.sort_mode === 'mixed' ? setting.sort_mode : 'manual',
        sort_metric: setting.sort_metric === 'tokens' ? 'tokens' : 'requests',
        sort_days: setting.sort_days === 1 || setting.sort_days === 30 ? setting.sort_days : 7,
        sort_models: Array.isArray(setting.sort_models)
          ? setting.sort_models.filter((name): name is string => typeof name === 'string')
          : [],
      });
    }
  }, [open, squareQuery.data]);

  const unavailable = squareQuery.isError || (squareQuery.isSuccess && !squareQuery.data?.setting);
  const data = squareQuery.data;

  const move = (index: number, delta: number): void => {
    setDraft((prev) => {
      const next = [...prev.sort_models];
      const target = index + delta;
      if (target < 0 || target >= next.length) return prev;
      [next[index], next[target]] = [next[target], next[index]];
      return { ...prev, sort_models: next };
    });
  };
  const removeModel = (name: string): void => {
    setDraft((prev) => ({ ...prev, sort_models: prev.sort_models.filter((item) => item !== name) }));
  };
  const addModel = (): void => {
    const name = addPick.trim();
    if (!name) return;
    setDraft((prev) => (prev.sort_models.includes(name) ? prev : { ...prev, sort_models: [...prev.sort_models, name] }));
    setAddPick('');
  };
  const addCandidates = availableModels.filter((name) => !draft.sort_models.includes(name));

  const save = async (): Promise<void> => {
    if (saving || unavailable) return;
    setSaving(true);
    try {
      const payload: ModelSquareSettingPayload = {
        sort_mode: draft.sort_mode,
        sort_metric: draft.sort_metric,
        sort_days: draft.sort_days,
        sort_models: draft.sort_models,
      };
      const response = await api.updateModelSquareSetting(payload);
      if (!response.success) throw new Error('Invalid model square update');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['pricing', 'model-square'] }),
        queryClient.invalidateQueries({ queryKey: ['pricing', 'public'] }),
        queryClient.invalidateQueries({ queryKey: ['models', 'available', 'price-table'] }),
      ]);
      addToast(t('模型价格排序已保存'), 'success');
      await onSaved?.();
      onClose();
    } catch (err) {
      addToast(err instanceof Error ? err.message : t('保存失败'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const usageRows = Array.isArray(data?.usage) ? data.usage.slice(0, 10) : [];
  const showList = draft.sort_mode === 'manual' || draft.sort_mode === 'mixed';

  return (
    <Modal
      open={open}
      onClose={() => { if (!saving) onClose(); }}
      title={t('模型价格排序')}
      size="lg"
      disabledClose={saving}
      footer={unavailable ? (
        <Button variant="outline" size="sm" onClick={onClose}>{t('关闭')}</Button>
      ) : (
        <>
          <Button variant="outline" size="sm" onClick={onClose} disabled={saving}>{t('取消')}</Button>
          <Button variant="primary" size="sm" onClick={() => void save()} disabled={saving || squareQuery.isLoading}>
            {saving ? t('保存中...') : t('保存排序')}
          </Button>
        </>
      )}
    >
      <div className="mpg-order">
        {squareQuery.isLoading && <p className="mpg-order-muted">{t('加载中...')}</p>}
        {unavailable && (
          <div className="mpg-order-empty" role="status">
            <strong>{t('暂不可用')}</strong>
            <span>{t('当前后端不支持模型价格排序设置（接口不可用），排序仍由客户端规则与服务端默认顺序决定。')}</span>
          </div>
        )}
        {!squareQuery.isLoading && !unavailable && (
          <>
            <div className="mpg-order-row">
              <label>
                <span>{t('排序方式')}</span>
                <select
                  className="form-input"
                  value={draft.sort_mode}
                  disabled={saving}
                  onChange={(event) => {
                    const value = event.target.value;
                    setDraft((prev) => ({
                      ...prev,
                      sort_mode: value === 'usage' || value === 'mixed' ? value : 'manual',
                    }));
                  }}
                >
                  <option value="manual">{t('手动排序')}</option>
                  <option value="usage">{t('按使用量自动排序')}</option>
                  <option value="mixed">{t('置顶模型 + 按使用量排序')}</option>
                </select>
              </label>
              {draft.sort_mode !== 'manual' && (
                <>
                  <label>
                    <span>{t('统计指标')}</span>
                    <select
                      className="form-input"
                      value={draft.sort_metric}
                      disabled={saving}
                      onChange={(event) => setDraft((prev) => ({
                        ...prev,
                        sort_metric: event.target.value === 'tokens' ? 'tokens' : 'requests',
                      }))}
                    >
                      <option value="requests">{t('请求数')}</option>
                      <option value="tokens">{t('Token 数')}</option>
                    </select>
                  </label>
                  <label>
                    <span>{t('统计周期')}</span>
                    <select
                      className="form-input"
                      value={draft.sort_days}
                      disabled={saving}
                      onChange={(event) => {
                        const n = Number(event.target.value);
                        setDraft((prev) => ({ ...prev, sort_days: n === 1 || n === 30 ? n : 7 }));
                      }}
                    >
                      {DAY_OPTIONS.map(([value, label]) => (
                        <option key={value} value={value}>{t(label)}</option>
                      ))}
                    </select>
                  </label>
                </>
              )}
            </div>

            {showList && (
              <section className="mpg-order-section" aria-label={t('模型顺序')}>
                <h3>{draft.sort_mode === 'mixed' ? t('置顶模型（按此顺序优先展示）') : t('模型顺序')}</h3>
                {draft.sort_models.length === 0 ? (
                  <p className="mpg-order-muted">{t('尚未添加模型；未在列表中的模型按名称排序。')}</p>
                ) : (
                  <ol className="mpg-order-list">
                    {draft.sort_models.map((name, index) => (
                      <li key={name}>
                        <span className="mpg-order-name">{name}</span>
                        <button
                          type="button"
                          className="mpg-order-icon-btn"
                          aria-label={t('上移 {{model}}', { model: name })}
                          disabled={saving || index === 0}
                          onClick={() => move(index, -1)}
                        >
                          <ArrowUp size={14} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="mpg-order-icon-btn"
                          aria-label={t('下移 {{model}}', { model: name })}
                          disabled={saving || index === draft.sort_models.length - 1}
                          onClick={() => move(index, 1)}
                        >
                          <ArrowDown size={14} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="mpg-order-icon-btn is-danger"
                          aria-label={t('移除 {{model}}', { model: name })}
                          disabled={saving}
                          onClick={() => removeModel(name)}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                        </button>
                      </li>
                    ))}
                  </ol>
                )}
                <div className="mpg-order-add">
                  <select
                    className="form-input"
                    aria-label={t('选择要添加的模型')}
                    value={addPick}
                    disabled={saving || addCandidates.length === 0}
                    onChange={(event) => setAddPick(event.target.value)}
                  >
                    <option value="">{t('选择要添加的模型')}</option>
                    {addCandidates.map((name) => <option key={name} value={name}>{name}</option>)}
                  </select>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={saving || !addPick}
                    onClick={addModel}
                  >
                    <Plus size={14} aria-hidden="true" />
                    {t('添加')}
                  </Button>
                </div>
              </section>
            )}

            {draft.sort_mode !== 'manual' && (
              <section className="mpg-order-section" aria-label={t('用量排行')}>
                <h3>{t('用量排行（最近 {{days}} 天）', { days: draft.sort_days })}</h3>
                {usageRows.length === 0 ? (
                  <div className="mpg-order-empty" role="status">
                    <strong>{t('暂无数据')}</strong>
                    <span>{t('后端尚未返回用量统计（可能未开启用量导出或统计窗口内无请求）。')}</span>
                  </div>
                ) : (
                  <table className="mpg-order-usage">
                    <thead>
                      <tr>
                        <th>{t('模型')}</th>
                        <th className="ta-right">{t('请求数')}</th>
                        <th className="ta-right">{t('Token 数')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {usageRows.map((row) => (
                        <tr key={row.model_name}>
                          <td>{row.model_name}</td>
                          <td className="ta-right">{formatNumber(row.requests ?? 0)}</td>
                          <td className="ta-right">{formatNumber(row.tokens ?? 0)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {data?.sampled && <p className="mpg-order-muted">{t('日志扫描达到上限，用量为采样统计。')}</p>}
              </section>
            )}
            <p className="mpg-order-muted">
              {t('保存后立即影响模型价格的「推荐排序 / 请求最多 / Token 最多」排序选项。')}
            </p>
          </>
        )}
      </div>
    </Modal>
  );
}
