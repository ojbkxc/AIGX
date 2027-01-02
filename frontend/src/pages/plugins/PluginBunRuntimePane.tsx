/**
 * 「Bun 运行环境」设置面板（对齐 A2A `plugins-bun-runtime-pane.tsx`）。
 *
 * 两种可用来源：系统 PATH 中的 Bun、管理员手动指定的绝对路径；保存后后端
 * 真实探测 `bun --version`。AIGX 尚未接入脚本 provider 执行宿主，所以即使检测
 * 到 Bun 也只显示环境事实，不会把脚本安装/运行说成可用；托管下载明确不提供。
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui';
import {
  getScriptRuntime,
  saveScriptRuntime,
  testScriptRuntime,
  type ScriptRuntimeState,
} from '../../api/scriptRuntime';

type Mode = 'system' | 'custom';

export default function PluginBunRuntimePane(): JSX.Element {
  const { t } = useTranslation();
  const [state, setState] = useState<ScriptRuntimeState | null>(null);
  const [loadError, setLoadError] = useState('');
  const [mode, setMode] = useState<Mode>('system');
  const [customPath, setCustomPath] = useState('');
  const [busy, setBusy] = useState('');
  const [feedback, setFeedback] = useState<{ tone: 'status' | 'alert'; text: string } | null>(null);

  const apply = useCallback((next: ScriptRuntimeState) => {
    setState(next);
    setMode(next.bunMode === 'custom' ? 'custom' : 'system');
    setCustomPath(next.customPath ?? '');
  }, []);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      apply(await getScriptRuntime(signal));
      setLoadError('');
    } catch (error) {
      if (signal?.aborted) return;
      setLoadError(error instanceof Error ? error.message : String(error));
    }
  }, [apply]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const onTest = async () => {
    setBusy('test');
    setFeedback(null);
    try {
      const result = await testScriptRuntime(mode, mode === 'custom' ? customPath.trim() : '');
      setFeedback(result.ok
        ? { tone: 'status', text: t('检测通过：Bun {{version}}（{{path}}）', { version: result.version ?? '', path: result.path ?? '' }) }
        : { tone: 'alert', text: result.message || t('Bun 检测失败') });
    } catch (error) {
      setFeedback({ tone: 'alert', text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy('');
    }
  };

  const onSave = async () => {
    if (mode === 'custom' && !customPath.trim()) {
      setFeedback({ tone: 'alert', text: t('手动指定路径模式需要填写 Bun 可执行文件的绝对路径。') });
      return;
    }
    setBusy('save');
    setFeedback(null);
    try {
      const next = await saveScriptRuntime(mode, mode === 'custom' ? customPath.trim() : '');
      apply(next);
      setFeedback({ tone: 'status', text: t('Bun 运行环境设置已保存。') });
    } catch (error) {
      setFeedback({ tone: 'alert', text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="plugins-settings-pane">
      <h3>{t('Bun 运行环境')}</h3>
      <p className="form-hint">
        {t('用于核对脚本 provider（Magpie / OpenCode / Pi）的 Bun 运行时。AIGX 只做检测与路径保存，尚未接入脚本 provider 执行宿主：即使检测到 Bun，也不能安装、启用或运行脚本；也不提供托管 Bun 下载。')}
      </p>
      {loadError && (
        <p role="alert" className="form-hint">{t('脚本宿主状态读取失败：{{error}}', { error: loadError })}</p>
      )}
      {!state && !loadError && <p className="form-hint" role="status">{t('正在读取脚本宿主状态…')}</p>}
      {state && (
        <>
          <div className="plugins-setting-row">
            <label htmlFor="ps-bun-mode">{t('Bun 来源')}</label>
            <select
              id="ps-bun-mode"
              value={mode}
              disabled={Boolean(busy)}
              onChange={(event) => setMode(event.target.value === 'custom' ? 'custom' : 'system')}
            >
              <option value="system">{t('系统已安装（PATH）')}</option>
              <option value="custom">{t('手动指定路径')}</option>
            </select>
          </div>
          {mode === 'custom' && (
            <div className="plugins-setting-row">
              <label htmlFor="ps-bun-path">{t('Bun 可执行文件绝对路径')}</label>
              <input
                id="ps-bun-path"
                type="text"
                value={customPath}
                disabled={Boolean(busy)}
                placeholder={state.detectedSystemPath ?? t('例如 /usr/local/bin/bun')}
                onChange={(event) => setCustomPath(event.target.value)}
              />
            </div>
          )}
          <p className="form-hint">
            {state.version
              ? t('当前可用：Bun {{version}}（{{path}}）', { version: state.version, path: state.path ?? '' })
              : t('当前未检测到可用 Bun（系统 PATH 检测：{{detected}}）', { detected: state.detectedSystemPath ?? t('未找到') })}
          </p>
          <p className="form-hint">
            {state.version
              ? t('脚本执行宿主尚未接入（原因：{{reason}}），脚本 provider 仍只能浏览目录。', { reason: state.reason || t('未提供') })
              : t('未检测到 Bun（原因：{{reason}}）；脚本 provider 无法安装、启用或运行。', { reason: state.reason || t('未提供') })}
          </p>
          <div className="plugins-badges">
            <Button
              variant="outline"
              size="sm"
              loading={busy === 'test'}
              disabled={Boolean(busy)}
              onClick={() => void onTest()}
            >
              {t('检测 Bun')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={busy === 'save'}
              disabled={Boolean(busy)}
              onClick={() => void onSave()}
            >
              {t('保存 Bun 设置')}
            </Button>
          </div>
          {feedback && <p className="form-hint" role={feedback.tone}>{feedback.text}</p>}
        </>
      )}
    </div>
  );
}
