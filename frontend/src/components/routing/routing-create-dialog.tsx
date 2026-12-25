/**
 * 新建路由配置弹窗（对齐 Agent2API v3.5.1 `routing-create-dialog.tsx`）。
 *
 * A2A 的「新增路由配置」是一个二选一弹窗：模型独立路由 / 路由组。
 * - 模型独立路由：从现有模型中选一个，自动列出提供它的全部提供商。
 * - 路由组：组名 → 对外模型 ID → 描述 → 组 id → 选择成员模型。
 *
 * 与 A2A 的语义差异（不合并，逐条登记）：
 * - A2A 要求「选择模型」非空才能建组，且组 ID 由 `randomUUID()` 生成；
 * - AIGX 的组可以没有任何成员（后端允许空成员表，保存时会提示「请求会明确
 *   失败」）；组 id 是语义键，必须由人填、且全仓唯一。
 * 两处都按 AIGX 的后端契约走，UI 文案沿用 A2A 的同义句。
 */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { RoutingGroup } from '../../types/routing-profile';
import { RoutingModelPicker, type RouteModelChoice } from './routing-model-picker';
import { createRouteMembers, routeGroupFieldsError, routeModelKey, RoutingGroupForm, type RoutingGroupFields } from './routing-group-form';
import { sortRoutingModels } from './routing-model-order';

type RouteType = 'model' | 'group';

export function RoutingGroupCreateDialog({ existingIds, catalog, defaultId = '', onSave, onClose }: {
  /** 已有组 id（重名检测） */
  existingIds: string[];
  /** 模型目录候选；缺省 = 目录未接入，选择器展示空态 */
  catalog: RouteModelChoice[];
  /** 组 id 的默认建议值（A2A 用 uuid 自动生成；本仓 id 是语义键，给一个可改的初值） */
  defaultId?: string;
  onSave(group: RoutingGroup): void;
  onClose(): void;
}): JSX.Element {
  const { t } = useTranslation();
  const [type, setType] = useState<RouteType>('model');
  const [search, setSearch] = useState('');
  const [selectedModel, setSelectedModel] = useState('');
  const [fields, setFields] = useState<RoutingGroupFields>({ id: defaultId, name: '', model: '', description: '' });
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState('');

  // ── 模型独立路由分支 ──────────────────────────────────────────────
  // 按模型名聚合：同一模型名可能由多个提供商提供，取去重后的模型名列表
  const allModelNames = useMemo(() => {
    const names = new Set<string>();
    for (const choice of catalog) names.add(choice.model);
    return sortRoutingModels([...names], (m) => m, undefined);
  }, [catalog]);
  const query = search.trim().toLowerCase();
  const models = useMemo(
    () => allModelNames.filter((m) => m.toLowerCase().includes(query)),
    [allModelNames, query],
  );
  const selectedModelValid = allModelNames.includes(selectedModel);

  // ── 路由组分支 ────────────────────────────────────────────────────
  const byKey = new Map(catalog.map((choice) => [routeModelKey(choice), choice]));
  const picked = selected.flatMap((key) => {
    const choice = byKey.get(key);
    return choice ? [choice] : [];
  });

  const create = (): void => {
    if (type === 'model') {
      if (!selectedModelValid) { setError(t('请选择模型')); return; }
      // 模型独立路由：创建一个以该模型名为对外模型 ID 的路由组，
      // 自动把所有提供该模型的 (provider, model) 加入成员
      const memberChoices = catalog.filter((c) => c.model === selectedModel);
      onSave({
        id: fields.id.trim() || selectedModel,
        name: selectedModel,
        model: selectedModel,
        strategy: null,
        sticky: null,
        priority: null,
        description: fields.description.trim(),
        members: createRouteMembers(memberChoices),
      });
      onClose();
      return;
    }
    // 路由组分支
    const message = routeGroupFieldsError(fields, existingIds);
    if (message) {
      setError(t(message));
      return;
    }
    onSave({
      id: fields.id.trim(),
      name: fields.name.trim(),
      model: fields.model.trim().toLowerCase(),
      strategy: null,
      sticky: null,
      priority: null,
      description: fields.description.trim(),
      members: createRouteMembers(picked),
    });
    onClose();
  };

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t('新增路由配置')}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="modal" style={{ maxWidth: 880, width: '94%' }} onClick={(event) => event.stopPropagation()}>
        <div className="modal-header">
          <h3>{t('新增路由配置')}</h3>
          <button type="button" className="modal-close" aria-label={t('关闭')} onClick={onClose}>×</button>
        </div>
        <div className="modal-body">
          {/* 路由类型切换（对齐 A2A SegmentedControl） */}
          <div className="rt-segment" role="tablist" aria-label={t('路由类型')} style={{ marginBottom: 12 }}>
            <button
              type="button"
              role="tab"
              aria-selected={type === 'model'}
              className={`rt-segment-btn${type === 'model' ? ' is-on' : ''}`}
              onClick={() => { setType('model'); setError(''); }}
            >
              {t('模型独立路由')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={type === 'group'}
              className={`rt-segment-btn${type === 'group' ? ' is-on' : ''}`}
              onClick={() => { setType('group'); setError(''); }}
            >
              {t('路由组')}
            </button>
          </div>

          {type === 'model' ? (
            <>
              <p className="rt-config-note">
                {t('从现有模型中创建独立配置，自动列出提供它的全部提供商；之后的修改只跟随这个模型。')}
              </p>
              <input
                className="form-input"
                value={search}
                placeholder={t('搜索模型')}
                aria-label={t('搜索模型')}
                onChange={(event) => setSearch(event.currentTarget.value)}
              />
              <div className="rt-model-choice-list" style={{ marginTop: 8, maxHeight: 320, overflowY: 'auto' }}>
                <button
                  type="button"
                  className="rt-link-btn"
                  style={{ marginBottom: 4 }}
                  onClick={() => setSearch('')}
                >
                  {t('全部')}
                </button>
                {models.map((model) => (
                  <label
                    key={model}
                    className="rt-picker-row"
                    data-checked={selectedModel === model ? '' : undefined}
                  >
                    <input
                      type="radio"
                      name="routing-model-select"
                      checked={selectedModel === model}
                      onChange={() => setSelectedModel(model)}
                    />
                    <span className="rt-picker-model-id" title={model}>{model}</span>
                  </label>
                ))}
                {!models.length ? (
                  <p className="rt-picker-empty">{search.trim() ? t('没有匹配的模型') : t('没有可添加的模型')}</p>
                ) : null}
              </div>
              <p className="rt-config-note">
                {t('共 {{n}} 个可添加的模型', { n: allModelNames.length })}
                {selectedModelValid ? ` · ${selectedModel}` : ''}
              </p>
            </>
          ) : (
            <>
              <p className="rt-config-note">
                {t('可以跨提供商、跨模型多选。同一提供商也可以加入不同模型。')}
              </p>
              <RoutingGroupForm value={fields} onChange={setFields} />
              <RoutingModelPicker choices={catalog} selected={selected} onChange={setSelected} lastUsed={undefined} />
            </>
          )}
          {error ? <p className="rt-config-error" role="alert">{error}</p> : null}
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-outline" onClick={onClose}>{t('取消')}</button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={type === 'model' ? !selectedModelValid : !fields.id.trim()}
            onClick={create}
          >
            {type === 'model' ? t('创建独立配置') : t('创建草稿')}
          </button>
        </div>
      </div>
    </div>
  );
}
