import QuotaAmount from '../components/QuotaAmount';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Copy, Check, Pencil, Plus, Trash2, Gift } from 'lucide-react';
import { api } from '../api';
import { useToast } from '../components/Toast';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import { Button, Card, Input, EmptyState, Select, SkeletonTable, FormDialog, Modal } from '../components/ui';
import PageHeader from '../components/PageHeader';
import { isMembershipTier } from '../lib/membership-tier';
import type { MembershipTier } from '../types';
import { copyText } from '../lib/clipboard';
import './Plans.css';

interface PlanItem {
  id: string;
  name: string;
  price?: number;
  quota?: number;
  duration_days?: number;
  group?: string;
  allowed_models?: string[] | null;
  description?: string;
  enabled?: boolean;
  issued_count?: number;
  created_at?: number;
  // ── 订阅化扩展（#85）────────────────────────────────────────
  plan_type?: string;
  membership_tier?: MembershipTier | null;
  duration_unit?: string;
  duration_value?: number;
  custom_seconds?: number;
  total_amount?: number;
  quota_reset_period?: string;
  quota_reset_custom_seconds?: number;
  allow_balance_pay?: boolean;
  allow_wallet_overflow?: boolean;
  max_purchase_per_user?: number;
  block_same_plan_overlap?: boolean;
  upgrade_group?: string;
  downgrade_group?: string;
  sort_order?: number;
  billing_mode?: string;
  usage_pack_ratio?: number | null;
  [key: string]: unknown;
}

interface PlanFormState {
  name: string;
  price: string;
  quota: string;
  duration_days: string;
  group: string;
  allowed_models: string;
  description: string;
  enabled: boolean;
  // ── 订阅化字段（#85）────────────────────────────────────────
  plan_type: 'once' | 'subscription';
  membership_tier: MembershipTier | '';
  duration_unit: string;
  duration_value: string;
  custom_seconds: string;
  total_amount: string;
  quota_reset_period: string;
  quota_reset_custom_seconds: string;
  allow_balance_pay: boolean;
  allow_wallet_overflow: boolean;
  max_purchase_per_user: string;
  block_same_plan_overlap: boolean;
  upgrade_group: string;
  downgrade_group: string;
  sort_order: string;
  billing_mode: string;
}

const EMPTY_FORM: PlanFormState = {
  name: '',
  price: '',
  quota: '',
  duration_days: '30',
  group: 'default',
  allowed_models: '',
  description: '',
  enabled: true,
  plan_type: 'once',
  membership_tier: '',
  duration_unit: 'month',
  duration_value: '1',
  custom_seconds: '',
  total_amount: '',
  quota_reset_period: 'never',
  quota_reset_custom_seconds: '',
  allow_balance_pay: true,
  allow_wallet_overflow: true,
  max_purchase_per_user: '',
  block_same_plan_overlap: false,
  upgrade_group: '',
  downgrade_group: '',
  sort_order: '0',
  billing_mode: 'token',
};

interface IssuedKeyState {
  name: string;
  key: string;
  planName: string;
}

const PLANS_KEY = ['plans', 'list'] as const;
const PLAN_GROUPS_KEY = ['plans', 'groups'] as const;

export default function Plans({ embedded = false }: { embedded?: boolean } = {}): JSX.Element {
  const addToast = useToast();
  const { t } = useTranslation();

  // 套餐列表（useQuery；data 恒为数组）
  const plansQuery = useQuery({
    queryKey: PLANS_KEY,
    queryFn: async (): Promise<PlanItem[]> => {
      const res = await api.listPlans();
      return Array.isArray(res?.data) ? (res.data as unknown as PlanItem[]) : [];
    },
  });
  // 分组下拉数据（useQuery；失败静默为空数组，与原 `.catch(() => null)` 口径一致）
  const groupsQuery = useQuery({
    queryKey: PLAN_GROUPS_KEY,
    queryFn: async (): Promise<{ name?: string }[]> => {
      const res = await api.listGroups();
      return Array.isArray(res?.data) ? (res.data as { name?: string }[]) : [];
    },
  });
  const plans = plansQuery.data ?? [];
  const groups = groupsQuery.data ?? [];
  const loading = plansQuery.isPending;
  /** 套餐列表读取错误（FE-17：直接由 query 派生，成功 refetch 后自动消失；
   *  error 状态保留给表单/动作失败，不再被列表错误污染） */
  const listError = plansQuery.isError
    ? (plansQuery.error instanceof Error ? plansQuery.error.message : String(plansQuery.error))
    : '';
  const [error, setError] = useState('');

  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);

  const [showModal, setShowModal] = useState(false);
  const [editing, setEditing] = useState<PlanItem | null>(null);
  const [form, setForm] = useState<PlanFormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);

  // 发 key 后一次性明文展示（关闭后仅可经令牌页「查看」取回）
  const [issuedKey, setIssuedKey] = useState<IssuedKeyState | null>(null);
  const [issuingId, setIssuingId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const openCreate = () => {
    setEditing(null);
    setForm(EMPTY_FORM);
    setShowModal(true);
  };

  const openEdit = (p: PlanItem) => {
    setEditing(p);
    setForm({
      name: p.name || '',
      price: p.price != null ? String(p.price) : '',
      quota: p.quota != null ? String(p.quota) : '',
      duration_days: p.duration_days != null ? String(p.duration_days) : '0',
      group: p.group || 'default',
      allowed_models: Array.isArray(p.allowed_models) ? p.allowed_models.join(', ') : '',
      description: p.description || '',
      enabled: p.enabled !== false,
      plan_type: p.plan_type === 'subscription' ? 'subscription' : 'once',
      membership_tier: isMembershipTier(p.membership_tier) ? p.membership_tier : '',
      duration_unit: p.duration_unit || 'month',
      duration_value: p.duration_value != null ? String(p.duration_value) : '1',
      custom_seconds: p.custom_seconds ? String(p.custom_seconds) : '',
      total_amount: p.total_amount ? String(p.total_amount) : '',
      quota_reset_period: p.quota_reset_period || 'never',
      quota_reset_custom_seconds: p.quota_reset_custom_seconds ? String(p.quota_reset_custom_seconds) : '',
      allow_balance_pay: p.allow_balance_pay !== false,
      allow_wallet_overflow: p.allow_wallet_overflow !== false,
      max_purchase_per_user: p.max_purchase_per_user ? String(p.max_purchase_per_user) : '',
      block_same_plan_overlap: p.block_same_plan_overlap === true,
      upgrade_group: p.upgrade_group || '',
      downgrade_group: p.downgrade_group || '',
      sort_order: p.sort_order != null ? String(p.sort_order) : '0',
      billing_mode: p.billing_mode || 'token',
    });
    setShowModal(true);
  };

  const closeModal = () => {
    setShowModal(false);
    setEditing(null);
  };

  const totalAmount = Number(form.total_amount);
  const salePrice = Number(form.price);
  const canBlockSamePlanOverlap = form.plan_type === 'subscription'
    && form.billing_mode === 'token'
    && Number.isFinite(salePrice) && salePrice > 0
    && Number.isInteger(totalAmount) && totalAmount > 0
    && form.quota_reset_period === 'never'
    && Number(form.max_purchase_per_user) === 0;
  const overlapEligibility = t('仅支持有售价、固定按量额度、不周期重置且无终身限购的订阅。');

  // Esc 关闭编辑/发 key 弹窗（键盘可达性）
  // Esc 关闭发 key 弹窗（编辑弹窗由 FormDialog 接管）。

  const handleSave = async (): Promise<void> => {
    if (!form.name.trim()) {
      addToast(t('套餐名称为必填项'), 'error');
      return;
    }
    const isSub = form.plan_type === 'subscription';
    const blockOverlap = isSub && form.block_same_plan_overlap;
    if (blockOverlap && !canBlockSamePlanOverlap) {
      addToast(overlapEligibility, 'error');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const payload: Record<string, unknown> = {
        name: form.name.trim(),
        price: Number(form.price || 0),
        quota: Number(form.quota || 0),
        duration_days: Number(form.duration_days || 0),
        group: form.group || 'default',
        allowed_models: form.allowed_models
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        description: form.description.trim(),
        enabled: form.enabled,
        plan_type: form.plan_type,
        sort_order: Number(form.sort_order || 0),
      };
      if (isSub) {
        payload.duration_unit = form.duration_unit;
        payload.duration_value = Number(form.duration_value || 0);
        payload.custom_seconds = Number(form.custom_seconds || 0);
        payload.total_amount = Number(form.total_amount || 0);
        payload.quota_reset_period = form.quota_reset_period;
        payload.quota_reset_custom_seconds = Number(form.quota_reset_custom_seconds || 0);
        payload.allow_balance_pay = form.allow_balance_pay;
        payload.allow_wallet_overflow = form.allow_wallet_overflow;
        payload.max_purchase_per_user = Number(form.max_purchase_per_user || 0);
        payload.upgrade_group = form.upgrade_group.trim();
        payload.downgrade_group = form.downgrade_group.trim();
        payload.billing_mode = form.billing_mode;
      }
      if (blockOverlap !== (editing?.block_same_plan_overlap === true)) {
        payload.block_same_plan_overlap = blockOverlap;
      }
      const previousTier = editing?.membership_tier;
      const currentTier = isSub && form.membership_tier ? form.membership_tier : null;
      if (currentTier !== (isMembershipTier(previousTier) ? previousTier : null)) {
        payload.membership_tier = currentTier;
      }
      if (editing) payload.id = editing.id;
      await api.upsertPlan(payload);
      addToast(editing ? t('套餐已更新') : t('套餐已创建'));
      closeModal();
      await plansQuery.refetch();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = (p: PlanItem) => {
    setConfirmState({
      title: t('删除套餐'),
      message: t('确定删除套餐「{{name}}」？已发放的密钥不受影响。', { name: p.name }),
      confirmText: t('删除'),
      danger: true,
      onConfirm: async () => {
        setError('');
        try {
          await api.deletePlan(p.id);
          addToast(t('套餐已删除'));
          await plansQuery.refetch();
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      },
    });
  };

  // 按套餐发 key：核心交付动作（响应一次性返回明文密钥）
  const handleIssueKey = async (p: PlanItem) => {
    setIssuingId(p.id);
    setError('');
    try {
      const res = await api.issuePlanKey(p.id, {});
      const data = (res?.data ?? {}) as { plain_key?: string; key?: string; name?: string };
      const key = data.plain_key || data.key;
      if (key) {
        setIssuedKey({ name: data.name || p.name, key: String(key), planName: p.name });
      }
      addToast(t('密钥已生成，请立即复制交付买家'));
      await plansQuery.refetch();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIssuingId(null);
    }
  };

  const handleToggleEnabled = async (p: PlanItem) => {
    setError('');
    try {
      await api.upsertPlan({
        ...p,
        id: p.id,
        enabled: !(p.enabled !== false),
      });
      addToast(p.enabled !== false ? t('已停售') : t('已上架'));
      await plansQuery.refetch();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const copyToClipboard = (text: string) => {
    void copyText(text).then((ok) => {
      if (ok) {
        addToast(t('已复制到剪贴板'));
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      } else {
        addToast(t('复制失败，请手动选择复制'), 'error');
      }
    });
  };

  const fmtDuration = (d: number | undefined): string => {
    const v = Number(d || 0);
    if (v <= 0) return t('永不过期');
    if (v % 365 === 0) return `${v / 365}${t('年')}`;
    if (v % 30 === 0) return `${v / 30}${t('个月')}`;
    return `${v}${t('天')}`;
  };

  // 订阅时长展示（#85）
  const fmtSubDuration = (p: PlanItem): string => {
    if (p.duration_unit === 'custom') {
      const s = Number(p.custom_seconds || 0);
      if (s <= 0) return t('未配置');
      if (s % 86400 === 0) return `${s / 86400}${t('天')}`;
      if (s % 3600 === 0) return `${s / 3600}${t('小时')}`;
      return `${s}${t('秒')}`;
    }
    const unitMap: Record<string, string> = { year: t('年'), month: t('月'), day: t('天'), hour: t('小时') };
    const v = Number(p.duration_value || 0);
    if (v <= 0) return t('未配置');
    return `${v} ${unitMap[p.duration_unit || 'month'] || ''}`;
  };

  const fmtResetPeriod = (period: string | undefined): string => {
    const map: Record<string, string> = {
      never: t('不重置'),
      daily: t('每日'),
      weekly: t('每周'),
      monthly: t('每月'),
      custom: t('自定义'),
    };
    return map[period || 'never'] || period || t('不重置');
  };

  if (loading) return <SkeletonTable columns={6} rows={5} />;

  return (
    <div>
      <PageHeader
        hidden={embedded}
        title={t('套餐管理')}
        subtitle={t('定义按量套餐模板：买家付款后按套餐发放带额度与有效期的 API 密钥')}
      />

      {/* 列表错误只在已有数据时置顶；无数据时下方渲染独立错误态（FE-16） */}
      {listError && plans.length > 0 && <div className="error-message">{listError}</div>}

      <Card
        title={`${t('套餐列表')} (${plans.length})`}
        actions={<Button onClick={openCreate}><Plus size={14} /> {t('创建套餐')}</Button>}
      >
        {listError && plans.length === 0 ? (
          /* FE-16：读取失败不能渲染成「暂无套餐」+ 创建按钮（管理员会误判而重复创建） */
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, padding: '32px 0' }}>
            <div className="error-message">{listError}</div>
            <Button variant="outline" size="sm" onClick={() => void plansQuery.refetch()}>{t('重试')}</Button>
          </div>
        ) : plans.length === 0 ? (
          <EmptyState
            message={t('暂无套餐，创建第一个套餐模板')}
            icon="📦"
            action={<Button onClick={openCreate}>{t('创建套餐')}</Button>}
          />
        ) : (
          <div className="plans-grid">
            {plans.map((p) => (
              <div key={p.id} className={`plan-card ${p.enabled === false ? 'plan-disabled' : ''}`}>
                <div className="plan-card-head">
                  <div className="plan-card-title">
                    <span className="plan-name">{p.name}</span>
                    {p.plan_type === 'subscription' && <span className="badge badge-info">{t('订阅')}</span>}
                    {p.plan_type === 'subscription' && isMembershipTier(p.membership_tier) &&
                      <span className="badge">{p.membership_tier === 'default' ? t('普通用户') : p.membership_tier === 'plus' ? 'Plus' : 'Pro'}</span>}
                    <span className={`badge ${p.enabled === false ? 'badge-neutral' : 'badge-success'}`}>
                      {p.enabled === false ? t('已停售') : t('在售')}
                    </span>
                  </div>
                  <div className="plan-price">
                    {p.price ? `¥${Number(p.price).toFixed(2)}` : '—'}
                  </div>
                </div>
                <div className="plan-card-body">
                  {p.plan_type === 'subscription' ? (
                    <>
                      <div className="plan-meta">
                        <span className="plan-meta-label">{t('时长')}</span>
                        <span>{fmtSubDuration(p)}</span>
                      </div>
                      <div className="plan-meta plan-meta-primary">
                        <span className="plan-meta-label">{t('订阅配额')}</span>
                        <span>{p.total_amount ? <QuotaAmount value={p.total_amount} unit /> : t('不限')}</span>
                      </div>
                      <div className="plan-meta">
                        <span className="plan-meta-label">{t('周期重置')}</span>
                        <span>{fmtResetPeriod(p.quota_reset_period)}</span>
                      </div>
                      <div className="plan-meta">
                        <span className="plan-meta-label">{t('计费模式')}</span>
                        <span>{p.billing_mode === 'count' ? t('按次') : t('按量')}</span>
                      </div>
                      {p.block_same_plan_overlap === true && (
                        <div className="plan-meta">
                          <span className="plan-meta-label">{t('同套餐续购限制')}</span>
                          <span>{t('额度实际用完或到期后才可续购')}</span>
                        </div>
                      )}
                      {p.upgrade_group && (
                        <div className="plan-meta">
                          <span className="plan-meta-label">{t('升级分组')}</span>
                          <span>{p.upgrade_group}</span>
                        </div>
                      )}
                    </>
                  ) : (
                    <>
                      <div className="plan-meta plan-meta-primary">
                        <span className="plan-meta-label">{t('额度')}</span>
                        <span>{p.quota ? <QuotaAmount value={p.quota} unit /> : t('不限')}</span>
                      </div>
                      <div className="plan-meta">
                        <span className="plan-meta-label">{t('有效期')}</span>
                        <span>{fmtDuration(p.duration_days)}</span>
                      </div>
                    </>
                  )}
                  <div className="plan-meta">
                    <span className="plan-meta-label">{t('分组')}</span>
                    <span>{p.group || 'default'}</span>
                  </div>
                  {p.plan_type !== 'subscription' && (
                    <div className="plan-meta">
                      <span className="plan-meta-label">{t('已发放')}</span>
                      <span>{Number(p.issued_count || 0)}</span>
                    </div>
                  )}
                  {p.description && <p className="plan-desc">{p.description}</p>}
                </div>
                <div className="plan-card-actions">
                  {p.plan_type === 'subscription' ? (
                    <span className="plan-sub-hint" title={t('订阅套餐由用户在钱包页用余额购买')}>{t('余额购买制')}</span>
                  ) : (
                    <Button size="sm" onClick={() => handleIssueKey(p)} disabled={p.enabled === false || issuingId === p.id}>
                      <Gift size={14} /> {issuingId === p.id ? t('生成中...') : t('发放密钥')}
                    </Button>
                  )}
                  <Button variant="outline" size="sm" onClick={() => handleToggleEnabled(p)}>
                    {p.enabled !== false ? t('停售') : t('上架')}
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => openEdit(p)} aria-label={t('编辑套餐')} title={t('编辑套餐')}>
                    <Pencil size={14} />
                  </Button>
                  <Button variant="danger" size="sm" onClick={() => handleDelete(p)} aria-label={t('删除套餐')} title={t('删除套餐')}>
                    <Trash2 size={14} />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* 套餐编辑弹窗 */}
      <FormDialog
        open={showModal}
        onClose={closeModal}
        title={editing ? t('编辑套餐') : t('创建套餐')}
        editing={editing}
        onSubmit={handleSave}
        saving={saving}
        error={error}
        submitLabel={editing ? t('保存') : t('创建')}
      >
              <Select
                label={t('套餐类型')}
                hint={form.plan_type === 'subscription'
                  ? t('固定用量包（如 Plus/Pro）需由后端按精确套餐 ID 匹配：匹配后购买页显示独立 30 天有效期与用量倍率（Plus ×0.85、Pro ×0.7225），并要求按量计费、有限额度、不重置。名称和会员档位标签本身不决定倍率。')
                  : undefined}
                value={form.plan_type}
                onChange={(e) => setForm({ ...form, plan_type: e.target.value as 'once' | 'subscription' })}
              >
                <option value="once">{t('按量套餐（发 API 密钥）')}</option>
                <option value="subscription">{t('时长订阅（余额购买）')}</option>
              </Select>
              {form.plan_type === 'subscription' && (
                <Select
                  label={t('会员档位')}
                  hint={t('仅用于个人中心展示，不决定用量倍率或模型权限；用量倍率由后端按精确套餐 ID 匹配（Plus ×0.85、Pro ×0.7225）。新购和新绑定生效，既有订阅及自动续费不变。')}
                  value={form.membership_tier}
                  onChange={(e) => setForm({ ...form, membership_tier: isMembershipTier(e.target.value) ? e.target.value : '' })}
                >
                  <option value="">{t('不设会员档位')}</option>
                  <option value="default">{t('普通用户')}</option>
                  <option value="plus">Plus</option>
                  <option value="pro">Pro</option>
                </Select>
              )}
              <Input
                label={`${t('名称')} *`}
                placeholder={t('例如：入门包 100K tokens')}
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                autoFocus
              />
              <Input
                label={`${t('售价')} ${t('(元，展示用)')}`}
                type="number"
                step="0.01"
                placeholder="9.9"
                value={form.price}
                onChange={(e) => setForm({ ...form, price: e.target.value })}
              />
              {form.plan_type === 'once' ? (
                <>
                  <Input
                    label={`${t('额度上限')} ${t('(0 = 不限额度)')}`}
                    type="number"
                    placeholder="100000"
                    value={form.quota}
                    onChange={(e) => setForm({ ...form, quota: e.target.value })}
                    hint={t('单位：额度')}
                  />
                  <Input
                    label={`${t('有效期天数')} ${t('(0 = 永不过期)')}`}
                    type="number"
                    placeholder="30"
                    value={form.duration_days}
                    onChange={(e) => setForm({ ...form, duration_days: e.target.value })}
                  />
                </>
              ) : (
                <>
                  <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 12 }}>
                    <Select
                      label={t('订阅时长单位')}
                      value={form.duration_unit}
                      onChange={(e) => setForm({ ...form, duration_unit: e.target.value })}
                    >
                      <option value="year">{t('年')}</option>
                      <option value="month">{t('月')}</option>
                      <option value="day">{t('天')}</option>
                      <option value="hour">{t('小时')}</option>
                      <option value="custom">{t('自定义')}</option>
                    </Select>
                    {form.duration_unit === 'custom' ? (
                      <Input
                        label={`${t('自定义秒数')} *`}
                        type="number"
                        placeholder="2592000"
                        value={form.custom_seconds}
                        onChange={(e) => setForm({ ...form, custom_seconds: e.target.value })}
                      />
                    ) : (
                      <Input
                        label={`${t('时长数值')} *`}
                        type="number"
                        min="1"
                        placeholder="1"
                        value={form.duration_value}
                        onChange={(e) => setForm({ ...form, duration_value: e.target.value })}
                      />
                    )}
                  </div>
                  <Input
                    label={`${t('订阅总配额')} ${t('(0 = 不限)')}`}
                    type="number"
                    placeholder="500000"
                    hint={`${t('单位：额度')} · ${t('订阅期内可用总额度，耗尽后按下方策略处理')}`}
                    value={form.total_amount}
                    onChange={(e) => setForm({ ...form, total_amount: e.target.value })}
                  />
                  <Select
                    label={t('计费模式')}
                    value={form.billing_mode}
                    onChange={(e) => setForm({ ...form, billing_mode: e.target.value })}
                  >
                    <option value="token">{t('按量计费（按 token × 定价）')}</option>
                    <option value="count">{t('按次计费（每次固定扣额度）')}</option>
                  </Select>
                  <Select
                    label={t('配额周期重置')}
                    value={form.quota_reset_period}
                    onChange={(e) => setForm({ ...form, quota_reset_period: e.target.value })}
                  >
                    <option value="never">{t('不重置')}</option>
                    <option value="daily">{t('每日重置')}</option>
                    <option value="weekly">{t('每周重置')}</option>
                    <option value="monthly">{t('每月重置')}</option>
                    <option value="custom">{t('自定义周期')}</option>
                  </Select>
                  {form.quota_reset_period === 'custom' && (
                    <Input
                      label={`${t('重置周期秒数')} *`}
                      type="number"
                      placeholder="604800"
                      value={form.quota_reset_custom_seconds}
                      onChange={(e) => setForm({ ...form, quota_reset_custom_seconds: e.target.value })}
                    />
                  )}
                  <Select
                    label={t('余额购买')}
                    value={form.allow_balance_pay ? 'on' : 'off'}
                    onChange={(e) => setForm({ ...form, allow_balance_pay: e.target.value === 'on' })}
                  >
                    <option value="on">{t('允许用户用余额购买')}</option>
                    <option value="off">{t('禁止余额购买')}</option>
                  </Select>
                  <Select
                    label={t('池耗尽回退钱包')}
                    value={form.allow_wallet_overflow ? 'on' : 'off'}
                    onChange={(e) => setForm({ ...form, allow_wallet_overflow: e.target.value === 'on' })}
                  >
                    <option value="on">{t('允许：订阅池耗尽后继续扣钱包余额')}</option>
                    <option value="off">{t('禁止：池耗尽即拒绝请求')}</option>
                  </Select>
                  <Input
                    label={`${t('每用户限购次数')} ${t('(0 = 不限)')}`}
                    type="number"
                    placeholder="1"
                    value={form.max_purchase_per_user}
                    onChange={(e) => setForm({ ...form, max_purchase_per_user: e.target.value })}
                  />
                  <Select
                    label={t('同套餐续购限制')}
                    hint={canBlockSamePlanOverlap
                      ? t('开启后，同一个套餐须等额度实际用完或到期才可续购。不同套餐不受此限制。')
                      : overlapEligibility}
                    disabled={!canBlockSamePlanOverlap && !form.block_same_plan_overlap}
                    value={form.block_same_plan_overlap ? 'on' : 'off'}
                    onChange={(e) => setForm({ ...form, block_same_plan_overlap: e.target.value === 'on' })}
                  >
                    <option value="off">{t('关闭')}</option>
                    <option value="on" disabled={!canBlockSamePlanOverlap}>{t('开启')}</option>
                  </Select>
                  <Select
                    label={t('购买后升级分组')}
                    value={form.upgrade_group}
                    onChange={(e) => setForm({ ...form, upgrade_group: e.target.value })}
                  >
                    <option value="">{t('不变更')}</option>
                    {groups.filter((g) => g.name).map((g) => (
                      <option key={g.name} value={g.name}>{g.name}</option>
                    ))}
                  </Select>
                  <Select
                    label={t('到期回退分组')}
                    value={form.downgrade_group}
                    onChange={(e) => setForm({ ...form, downgrade_group: e.target.value })}
                  >
                    <option value="">{t('回退购买前分组')}</option>
                    {groups.filter((g) => g.name).map((g) => (
                      <option key={g.name} value={g.name}>{g.name}</option>
                    ))}
                  </Select>
                  <Input
                    label={t('展示排序（升序）')}
                    type="number"
                    value={form.sort_order}
                    onChange={(e) => setForm({ ...form, sort_order: e.target.value })}
                  />
                </>
              )}
              <Select
                label={t('分组')}
                value={form.group}
                onChange={(e) => setForm({ ...form, group: e.target.value })}
              >
                <option value="default">default</option>
                {groups.filter((g) => g.name && g.name !== 'default').map((g) => (
                  <option key={g.name} value={g.name}>{g.name}</option>
                ))}
              </Select>
              <Input
                label={`${t('模型白名单')} ${t('(逗号分隔，留空则允许全部)')}`}
                placeholder="glm-5.2, deepseek-v3"
                value={form.allowed_models}
                onChange={(e) => setForm({ ...form, allowed_models: e.target.value })}
              />
              <Input
                label={t('描述')}
                placeholder={t('可选')}
                hint={t('用户钱包购买页与购买确认会显示价格、倍率、独立有效期、旧额度包保留与续费方式；此处描述作为补充说明。')}
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
              />
              <Select
                label={t('状态')}
                value={form.enabled ? 'on' : 'off'}
                onChange={(e) => setForm({ ...form, enabled: e.target.value === 'on' })}
              >
                <option value="on">{t('上架')}</option>
                <option value="off">{t('停售')}</option>
              </Select>
      </FormDialog>

      {/* 发 key 成功：一次性明文展示（对齐 Keys 页创建成功契约） */}
      {issuedKey && (
        <Modal
          open
          onClose={() => setIssuedKey(null)}
          closeOnOverlayClick
          size="sm"
          title={`${t('密钥已生成')} — ${issuedKey.planName}`}
          footer={<Button onClick={() => setIssuedKey(null)}>{t('完成')}</Button>}
        >
          <div className="success-message">{t('套餐密钥发放成功！')}</div>
          <div className="form-group">
            <label>{t('API 密钥')}</label>
            <div className="generated-key-box">
              <code className="generated-key">{issuedKey.key}</code>
            </div>
            <p className="key-warning">{t('请立即复制交付买家，关闭后可在 API 密钥页通过「查看」取回。')}</p>
          </div>
          <Button onClick={() => copyToClipboard(issuedKey.key)} style={{ width: '100%' }}>
            {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? t('已复制') : t('复制到剪贴板')}
          </Button>
        </Modal>
      )}

      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />
    </div>
  );
}
