import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { useToast } from './Toast';
import { Modal } from './ui';

/**
 * 管理员账号卡片 + 「修改管理员账号」弹窗（A2A v3.7.5 UsernameDialog / AccountPane）。
 *
 * 后端 `POST /api/panel/change-username` 校验当前密码、更新账号名并撤销其他会话（保留当前会话）。
 * 与 `/profile` 普通资料改名（PUT /api/users/self）分开：此处面向敏感操作要求二次验密。
 */
export default function PanelUsernamePanel(): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const [currentUsername, setCurrentUsername] = useState('');
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const loadMe = useCallback(async () => {
    try {
      const res = await api.getMe();
      const name = res?.data?.username || res?.data?.email || '';
      if (name) setCurrentUsername(String(name));
    } catch {
      /* 读取失败时仅显示占位符，弹窗提交由后端权威校验 */
    }
  }, []);

  useEffect(() => {
    void loadMe();
  }, [loadMe]);

  const openDialog = () => {
    setPassword('');
    setNewName(currentUsername);
    setError('');
    setOpen(true);
  };

  const closeDialog = () => {
    if (busy) return;
    setOpen(false);
  };

  const trimmed = newName.trim();
  const unchanged = trimmed === currentUsername;

  const submit = async (): Promise<void> => {
    if (busy || !password || !trimmed || unchanged) return;
    setBusy(true);
    setError('');
    try {
      const res = await api.changePanelUsername({ currentPassword: password, newUsername: trimmed });
      const updated = res?.data?.username || trimmed;
      setCurrentUsername(updated);
      setOpen(false);
      addToast(t('管理员账号已修改为「{{name}}」，其他设备的登录已失效', { name: updated }));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" id="admin-account-section">
      <div className="card-header">
        <h2>{t('管理员账号')}</h2>
        <p className="card-subtitle">{t('查看或修改管理员账号名；修改账号名需校验当前密码，成功后其他设备会话失效、当前会话保留')}</p>
      </div>
      <div className="card-body">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
          <div>
            <div style={{ fontWeight: 600 }}>{t('登录账号名')}</div>
            <div id="account-username" className="form-hint" style={{ fontSize: 14 }}>{currentUsername || '—'}</div>
          </div>
          <button type="button" id="btn-account-change-username" className="btn btn-secondary" onClick={openDialog}>
            {t('修改账号')}
          </button>
        </div>
      </div>

      <Modal
        open={open}
        onClose={closeDialog}
        disabledClose={busy}
        title={t('修改管理员账号')}
        size="sm"
        footer={(
          <>
            <button type="button" className="btn btn-secondary" onClick={closeDialog} disabled={busy}>
              {t('取消')}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void submit()}
              disabled={busy || !password || !trimmed || unchanged}
            >
              {busy ? t('正在修改…') : t('确认修改')}
            </button>
          </>
        )}
      >
        <form
          className="settings-form"
          onSubmit={event => { event.preventDefault(); void submit(); }}
          autoComplete="off"
        >
          <p className="form-hint">{t('修改账号名后其他设备会话将失效，当前会话保留；下次登录请使用新账号名')}</p>
          {error ? <div className="error-message" role="alert">{error}</div> : null}
          <div className="form-group">
            <label htmlFor="account-new-username">{t('新管理员账号')}</label>
            <input
              id="account-new-username"
              className="form-input"
              type="text"
              maxLength={64}
              autoComplete="username"
              placeholder={t('请输入新的管理员账号（1-64 字符）')}
              value={newName}
              disabled={busy}
              onChange={event => setNewName(event.target.value)}
            />
          </div>
          <div className="form-group">
            <label htmlFor="account-rename-password">{t('当前密码')}</label>
            <input
              id="account-rename-password"
              className="form-input"
              type="password"
              autoComplete="current-password"
              placeholder={t('输入当前登录密码以验证身份')}
              value={password}
              disabled={busy}
              onChange={event => setPassword(event.target.value)}
            />
          </div>
        </form>
      </Modal>
    </div>
  );
}
