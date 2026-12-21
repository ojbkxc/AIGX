/**
 * 组的增删改弹窗（对齐 Agent2API v3.5.1 `routing-group-dialogs.tsx`）。
 *
 * 两个弹窗：
 * 1. `RoutingGroupDialog` —— 编辑路由组字段（组名 / 对外模型 ID / 描述 / 组 id）。
 *    底部按钮 A2A 是「取消 / 应用到草稿」：本仓同样只改草稿，真正落盘由
 *    页面底部的「保存档案」负责（A2A 也是这一步才 save）。
 * 2. `RoutingMemberDialog` —— 添加参与模型：模型选择器 + 「添加 · N」。
 *
 * 账号级「参与账号」弹窗已随账号池整体下线删除。
 */
import type React from 'react';
import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import type { RoutingMember } from '../../types/routing-profile';
import { RoutingModelPicker } from './routing-model-picker';
import type { RouteModelChoice } from './routing-model-picker';
import {
  createRouteMembers,
  routeGroupFieldsError,
  routeModelKey,
  RoutingGroupForm,
  ROUTING_MEMBER_LIMIT,
  type RoutingGroupFields,
} from './routing-group-form';

/** 弹窗外壳（AIGX 的 modal-* 体系；A2A 用 Dialog） */
function RoutingDialog({ title, width, onClose, footer, children }: {
  title: string;
  width?: number;
  onClose(): void;
  footer: React.ReactNode;
  children: React.ReactNode;
}): JSX.Element {
  const { t } = useTranslation();
  // 挂到 body：画布列（.routing-config-column）带 z-index:1 自成层叠上下文，
  // 留在列内的 fixed 遮罩会被右列账号组压住，弹窗底部按钮点不到。
  return createPortal(
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="modal" style={{ maxWidth: width ?? 600, width: '92%' }} onClick={(event) => event.stopPropagation()}>
        <div className="modal-header">
          <h3>{title}</h3>
          <button type="button" className="modal-close" aria-label={t('关闭')} onClick={onClose}>
            ×
          </button>
        </div>
        <div className="modal-body">{children}</div>
        <div className="modal-footer">{footer}</div>
      </div>
    </div>,
    document.body,
  );
}

export function RoutingGroupDialog({ fields, otherIds, onSave, onClose }: {
  fields: RoutingGroupFields;
  /** 其它组的 id（重名检测） */
  otherIds: string[];
  onSave(fields: RoutingGroupFields): void;
  onClose(): void;
}): JSX.Element {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<RoutingGroupFields>(fields);
  const [error, setError] = useState('');
  const save = (): void => {
    const message = routeGroupFieldsError(draft, otherIds, fields.id);
    if (message) {
      setError(t(message));
      return;
    }
    onSave({ id: draft.id.trim(), name: draft.name.trim(), model: draft.model.trim().toLowerCase(), description: draft.description?.trim() ?? '' });
    onClose();
  };
  return (
    <RoutingDialog
      title={t('编辑路由组')}
      onClose={onClose}
      footer={<>
        <button type="button" className="btn btn-outline" onClick={onClose}>{t('取消')}</button>
        <button type="button" className="btn btn-primary" onClick={save}>{t('应用到草稿')}</button>
      </>}
    >
      <p className="rt-config-note">
        {t('把不同提供商、不同模型组合成一个入口。客户端使用对外模型 ID 发起请求。')}
      </p>
      <RoutingGroupForm value={draft} onChange={setDraft} />
      {error ? <p className="rt-config-error" role="alert">{error}</p> : null}
    </RoutingDialog>
  );
}

export function RoutingMemberDialog({ choices, members, catalogStatus = 'ready', onRefreshCatalog, onAdd, onClose }: {
  choices: RouteModelChoice[];
  members: RoutingMember[];
  catalogStatus?: 'loading' | 'ready' | 'error';
  onRefreshCatalog?(): void | Promise<void>;
  onAdd(members: RoutingMember[]): void;
  onClose(): void;
}): JSX.Element {
  const { t } = useTranslation();
  const [selected, setSelected] = useState<string[]>([]);
  const options = useMemo(() => {
    const existing = new Set(members.map(routeModelKey));
    return choices.filter(choice => !existing.has(routeModelKey(choice)));
  }, [choices, members]);
  const byKey = useMemo(() => new Map(options.map(choice => [routeModelKey(choice), choice])), [options]);
  useEffect(() => {
    if (catalogStatus !== 'ready') return;
    setSelected(previous => previous.every(key => byKey.has(key)) ? previous : previous.filter(key => byKey.has(key)));
  }, [byKey, catalogStatus]);
  const picked = selected.flatMap((key) => {
    const choice = byKey.get(key);
    return choice ? [choice] : [];
  });
  const limit = Math.max(0, ROUTING_MEMBER_LIMIT - members.length);
  const add = (): void => {
    if (catalogStatus !== 'ready' || !picked.length || picked.length > limit) return;
    onAdd(createRouteMembers(picked));
    onClose();
  };
  return (
    <RoutingDialog
      title={t('添加参与模型')}
      onClose={onClose}
      footer={<>
        <button type="button" className="btn btn-outline" onClick={onClose}>{t('取消')}</button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={catalogStatus !== 'ready' || !picked.length || picked.length > limit}
          onClick={add}
        >
          {t('添加')} · {picked.length}
        </button>
      </>}
    >
      <p className="rt-config-note">{t('可以跨提供商、跨模型多选。同一提供商也可以加入不同模型。')}</p>
      {catalogStatus === 'loading' && <p role="status" className="rt-config-note">{t('正在读取已启用的模型…')}</p>}
      {catalogStatus === 'error' && <p role="alert" className="rt-config-note">{t('读取模型目录失败，未使用旧数据添加。')}</p>}
      <RoutingModelPicker choices={options} selected={selected} onChange={setSelected}
        limit={limit} disabled={catalogStatus !== 'ready'} />
      <p className="rt-config-note">{t('这里只列出模型管理中已启用的模型。未找到时，先去模型管理登记或启用，再回来刷新。')}</p>
      <div className="settings-actions">
        <Link className="btn btn-outline btn-sm" to="/model-manage" target="_blank" rel="noopener noreferrer">
          {t('打开模型管理（新窗口）')}
        </Link>
        {onRefreshCatalog && (
          <button type="button" className="btn btn-outline btn-sm" disabled={catalogStatus === 'loading'}
            onClick={() => void onRefreshCatalog()}>
            {t('刷新模型目录')}
          </button>
        )}
      </div>
    </RoutingDialog>
  );
}
