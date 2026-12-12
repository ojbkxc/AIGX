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
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { RoutingMember } from '../../types/routing-profile';
import { RoutingModelPicker } from './routing-model-picker';
import type { RouteModelChoice } from './routing-model-picker';
import {
  createRouteMembers,
  routeGroupFieldsError,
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
  return (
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
    </div>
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

export function RoutingMemberDialog({ choices, members, onAdd, onClose }: {
  choices: RouteModelChoice[];
  members: RoutingMember[];
  onAdd(members: RoutingMember[]): void;
  onClose(): void;
}): JSX.Element {
  const { t } = useTranslation();
  const [selected, setSelected] = useState<string[]>([]);
  const options = choices.filter(
    (choice) => !members.some(
      (member) => member.provider === choice.provider && member.model.toLowerCase() === choice.model.toLowerCase(),
    ),
  );
  const byKey = new Map(options.map((choice) => [`${choice.provider}\u0000${choice.model.toLowerCase()}`, choice]));
  const picked = selected.flatMap((key) => {
    const choice = byKey.get(key);
    return choice ? [choice] : [];
  });
  const limit = Math.max(0, ROUTING_MEMBER_LIMIT - members.length);
  const add = (): void => {
    if (!picked.length || picked.length > limit) return;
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
          disabled={!picked.length || picked.length > limit}
          onClick={add}
        >
          {t('添加')} · {picked.length}
        </button>
      </>}
    >
      <p className="rt-config-note">{t('可以跨提供商、跨模型多选。同一提供商也可以加入不同模型。')}</p>
      <RoutingModelPicker choices={options} selected={selected} onChange={setSelected} limit={limit} />
      <p className="rt-config-note">{t('仅列出真实目录中的对话模型，不自动更改模型映射。')}</p>
    </RoutingDialog>
  );
}
