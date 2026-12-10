/**
 * FormDialog — 表单弹窗原语，复用 Modal。
 *
 * 把各页面表单弹窗各自手写的「遮罩 + 标题 + 错误条 + 取消/保存底栏 +
 * 提交中态」收进一个组件，页面只负责表单内容与提交逻辑：
 *   - open/onClose 走 Modal：Esc / Tab 焦点圈定 / 滚动锁 / 焦点还原；
 *     遮罩点击默认不关闭（closeOnOverlayClick=false，表单草稿不因误点丢失）；
 *   - editing 区分编辑与新建模式：未显式传 title 时按模式给默认标题（编辑/创建），
 *     只复用既有 i18n 词条，不新增 key；
 *   - onSubmit 由底栏「保存」按钮触发；saving=true 时两个底栏按钮禁用并显示
 *     「保存中…」，防重复提交；
 *   - error 渲染在表单顶部（弹窗 body 内，不被遮罩遮挡——页面级错误在弹窗里
 *     看不见是旧弹窗的固有坑）；
 *   - footer 不传时渲染默认 取消/保存 底栏，传了则原样使用。
 *
 * 表单值与提交逻辑仍由调用方管理（组件不接管表单状态）：调用方在打开时回填
 * 初值、在 onSubmit 里做校验与提交，失败时把错误文案放进 error，成功后自行
 * onClose（应在提交落定后再关，避免提交在后台跑而弹窗先消失）。
 *
 * onSubmit 的错误通道：同步抛错与未接住的 Promise rejection 都兜底渲染进
 * 错误条（同 ConfirmDialog 的教训——异常被事件处理吞掉时弹窗不关、无文案，
 * 用户以为操作成功），调用方自己接住的错误仍走 error prop。
 */
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import Modal, { type ModalSize } from './Modal';
import Button from './Button';
import './FormDialog.css';

export interface FormDialogProps {
  open: boolean;
  onClose: () => void;
  /** 弹窗标题；不传时按 editing 推断默认标题（编辑/创建） */
  title?: React.ReactNode;
  /** 正在编辑的对象；null/undefined 表示新建模式（仅用于默认标题推断） */
  editing?: unknown;
  /** 提交处理（「保存」按钮触发）；失败时把错误文案放进 error，成功后自行 onClose */
  onSubmit: () => void | Promise<void>;
  /** 提交中：禁用底栏两个按钮并显示「保存中…」 */
  saving?: boolean;
  /** 表单级错误：渲染在表单顶部（弹窗 body 内，不被遮罩遮挡） */
  error?: React.ReactNode;
  /** 自定义底部；不传则渲染默认 取消/保存 底栏 */
  footer?: React.ReactNode;
  size?: ModalSize;
  /** 保存按钮文案，默认「保存」；saving 时仍显示「保存中…」 */
  submitLabel?: React.ReactNode;
  /** 点遮罩是否关闭，默认 false：表单草稿不因误点遮罩被静默丢弃
   *  （迁移前各页面手搓弹窗均无遮罩关闭，保持行为一致） */
  closeOnOverlayClick?: boolean;
  /** 是否禁止一切关闭通道（Esc / × / 遮罩 / 取消）。缺省跟随 saving：
   *  提交进行中不允许关闭，否则请求在后台继续、失败文案落到已关闭的弹窗里。 */
  disabledClose?: boolean;
  children: React.ReactNode;
}

export default function FormDialog({
  open,
  onClose,
  title,
  editing,
  onSubmit,
  saving = false,
  error,
  footer,
  size,
  submitLabel,
  closeOnOverlayClick = false,
  disabledClose,
  children,
}: FormDialogProps): JSX.Element | null {
  const { t } = useTranslation();
  /** onSubmit 同步抛错 / 未接住的 rejection 兜底进来的本地错误 */
  const [localError, setLocalError] = useState('');

  // 关闭（或重新打开）时清掉本地错误：避免上一次同步抛错的文案残留在
  // 下一次打开的弹窗里，且来源不明。
  useEffect(() => {
    if (!open) setLocalError('');
  }, [open]);

  // 未显式传标题时按模式兜底：编辑模式「编辑」、新建模式「创建」。
  const resolvedTitle = title ?? (editing != null ? t('编辑') : t('创建'));

  const handleSubmit = (): void => {
    let result: void | Promise<void>;
    try {
      result = onSubmit();
    } catch (err) {
      // 同步抛错（校验不通过、缺前置条件）必须走错误通道：直接抛出去会被
      // React 事件处理吞掉，弹窗不关、也没有任何文案。
      setLocalError(err instanceof Error ? err.message : String(err));
      return;
    }
    // 异步失败也兜底：调用方没接住 rejection 时不让弹窗静默卡在
    // 「保存中…」没有任何反馈。调用方自己接住的 rejection 不会走到这里。
    if (result instanceof Promise) {
      result.catch((err) => {
        setLocalError(err instanceof Error ? err.message : String(err));
      });
    }
  };

  const defaultFooter = (
    <>
      <Button variant="outline" onClick={onClose} disabled={saving}>
        {t('取消')}
      </Button>
      <Button onClick={handleSubmit} disabled={saving}>
        {saving && <Loader2 size={14} className="ui-form-dialog-spin" />}
        {saving ? t('保存中…') : submitLabel ?? t('保存')}
      </Button>
    </>
  );

  // 本地错误优先于 error prop：它是最近一次提交尝试的直接反馈。
  const shownError = localError !== '' ? localError : error;

  return (
    <Modal
      open={open}
      onClose={() => { if (!(disabledClose ?? saving)) onClose(); }}
      title={resolvedTitle}
      size={size}
      footer={footer ?? defaultFooter}
      closeOnOverlayClick={closeOnOverlayClick}
      disabledClose={disabledClose ?? saving}
    >
      {shownError ? (
        <div className="ui-form-dialog-error" role="alert">
          {shownError}
        </div>
      ) : null}
      {children}
    </Modal>
  );
}
