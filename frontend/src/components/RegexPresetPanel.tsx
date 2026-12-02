/**
 * 正则预设面板（全局正则预设 UI）。
 *
 * 挂在系统设置「正则预设」分类下（Settings.tsx add-only 接入），提供：
 *   - 预设列表：启用开关 / 作用域徽标 / 上移下移（执行顺序）/ 编辑 / 删除；
 *   - 编辑弹窗（FormDialog 原语，不手写 overlay）：名称 / 查找 / 替换 / 标志 /
 *     作用域 + **实时测试预览**（输入样例文本看替换结果 + 编译错误内联提示）；
 *   - 存储走 lib/regex-presets.ts 的 localStorage 读写，坏数据兜底不崩。
 *
 * 与引擎的分工：本组件只做 UI 与持久化编排，查找/替换语义、安全护栏（长度上限、
 * flags 白名单、超时）全在 lib/regex-presets.ts，单一事实源。
 */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Regex, Plus, Pencil, Trash2, ArrowUp, ArrowDown } from 'lucide-react';
import { Button, Input, Select, Switch, Textarea, FormDialog } from './ui';
import ConfirmDialog, { type ConfirmState } from './ConfirmDialog';
import {
  MAX_PATTERN_LEN,
  applyRegexPresets,
  compilePreset,
  createPreset,
  loadRegexPresets,
  removePreset,
  saveRegexPresets,
  setPresetEnabled,
  upsertPreset,
  type RegexPreset,
  type RegexScope,
} from '../lib/regex-presets';
import './RegexPresetPanel.css';

export default function RegexPresetPanel(): JSX.Element {
  const { t } = useTranslation();
  const [presets, setPresets] = useState<RegexPreset[]>(() => loadRegexPresets());
  /** 弹窗草稿；null = 关闭。 */
  const [draft, setDraft] = useState<RegexPreset | null>(null);
  /** 实时预览的样例输入（每次打开弹窗重置为空）。 */
  const [testInput, setTestInput] = useState('');
  const [formError, setFormError] = useState('');
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);

  /** 落盘 + 刷新界面：单一入口，避免两处状态漂移。 */
  const persist = (next: RegexPreset[]): void => {
    setPresets(next);
    saveRegexPresets(next);
  };

  const openCreate = (): void => {
    setDraft(createPreset());
    setTestInput('');
    setFormError('');
  };

  const openEdit = (p: RegexPreset): void => {
    setDraft({ ...p });
    setTestInput('');
    setFormError('');
  };

  const closeDialog = (): void => {
    setDraft(null);
    setFormError('');
  };

  const saveDraft = (): void => {
    if (!draft) return;
    const name = draft.name.trim();
    const find = draft.find;
    if (!name) {
      setFormError(t('规则名称不能为空'));
      return;
    }
    if (!find) {
      setFormError(t('请输入正则'));
      return;
    }
    if (find.length > MAX_PATTERN_LEN) {
      setFormError(`${t('上限')} ${MAX_PATTERN_LEN} ${t('字符')}`);
      return;
    }
    persist(upsertPreset(presets, { ...draft, name }));
    closeDialog();
  };

  const toggle = (id: string, enabled: boolean): void => {
    persist(setPresetEnabled(presets, id, enabled));
  };

  const move = (index: number, dir: -1 | 1): void => {
    const target = index + dir;
    if (target < 0 || target >= presets.length) return;
    const next = presets.slice();
    [next[index], next[target]] = [next[target], next[index]];
    persist(next);
  };

  const askDelete = (p: RegexPreset): void => {
    setConfirmState({
      title: t('删除规则'),
      message: `${t('删除规则')}「${p.name || t('无')}」？`,
      confirmText: t('删除'),
      danger: true,
      onConfirm: () => {
        persist(removePreset(presets, p.id));
      },
    });
  };

  const scopeShortLabel = (scope: RegexScope): string => {
    if (scope === 'send') return t('发送');
    if (scope === 'display') return t('显示');
    return t('回复');
  };

  return (
    <div className="card regex-preset-panel">
      <div className="card-header regex-preset-head">
        <div>
          <h2><Regex size={16} /> {t('正则预设')}</h2>
          <p className="card-subtitle">
            {t('预设作用于聊天消息流，按顺序依次执行')}
          </p>
        </div>
        <Button onClick={openCreate} size="sm">
          <Plus size={14} /> {t('新建规则')}
        </Button>
      </div>

      <div className="card-body">
        {presets.length === 0 ? (
          <div className="regex-preset-empty">{t('暂无规则')}</div>
        ) : (
          <ul className="regex-preset-list">
            {presets.map((p, index) => {
              const { error } = compilePreset(p);
              return (
                <li key={p.id} className="regex-preset-row">
                  <Switch
                    checked={p.enabled}
                    onChange={(next) => toggle(p.id, next)}
                    ariaLabel={t('启用规则')}
                  />
                  <div className="regex-preset-main">
                    <div className="regex-preset-name">
                      {p.name || t('无')}
                      <span className={`regex-preset-scope scope-${p.scope}`}>
                        {scopeShortLabel(p.scope)}
                      </span>
                      {error && (
                        <span className="regex-preset-err" title={t('正则无效')}>
                          {t('正则无效')}
                        </span>
                      )}
                    </div>
                    <code className="regex-preset-pattern">
                      /{p.find}/{p.flags || 'g'}
                    </code>
                  </div>
                  <div className="regex-preset-actions">
                    <button
                      type="button"
                      className="regex-preset-act"
                      title={t('上移')}
                      aria-label={t('上移')}
                      disabled={index === 0}
                      onClick={() => move(index, -1)}
                    >
                      <ArrowUp size={14} />
                    </button>
                    <button
                      type="button"
                      className="regex-preset-act"
                      title={t('下移')}
                      aria-label={t('下移')}
                      disabled={index === presets.length - 1}
                      onClick={() => move(index, 1)}
                    >
                      <ArrowDown size={14} />
                    </button>
                    <button
                      type="button"
                      className="regex-preset-act"
                      title={t('编辑')}
                      aria-label={t('编辑')}
                      onClick={() => openEdit(p)}
                    >
                      <Pencil size={14} />
                    </button>
                    <button
                      type="button"
                      className="regex-preset-act danger"
                      title={t('删除')}
                      aria-label={t('删除')}
                      onClick={() => askDelete(p)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {draft && (
        <PresetEditor
          draft={draft}
          onChange={setDraft}
          testInput={testInput}
          onTestInput={setTestInput}
          error={formError}
          onSubmit={saveDraft}
          onClose={closeDialog}
        />
      )}

      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />
    </div>
  );
}

interface PresetEditorProps {
  draft: RegexPreset;
  onChange: (next: RegexPreset) => void;
  testInput: string;
  onTestInput: (v: string) => void;
  error: string;
  onSubmit: () => void;
  onClose: () => void;
}

/** 编辑弹窗：字段 + 实时测试预览。校验错误由 FormDialog 顶部错误条渲染。 */
function PresetEditor({
  draft,
  onChange,
  testInput,
  onTestInput,
  error,
  onSubmit,
  onClose,
}: PresetEditorProps): JSX.Element {
  const { t } = useTranslation();

  // 实时编译：每次输入重算，用于内联提示 + 预览（模式很短，开销可忽略）。
  const compiled = useMemo(() => compilePreset(draft), [draft]);

  // 预览：只对当前草稿跑一次（enabled 强制 true，让用户看到「生效后」的样子）。
  const preview = useMemo(() => {
    if (!testInput) return '';
    if (compiled.error || !compiled.re) return '';
    return applyRegexPresets(testInput, draft.scope, [{ ...draft, enabled: true }]);
  }, [testInput, draft, compiled]);

  // 匹配次数：compilePreset 已强制补 g，matchAll 可用。
  const matchCount = useMemo(() => {
    if (!testInput || !compiled.re) return 0;
    try {
      return [...testInput.matchAll(compiled.re)].length;
    } catch {
      return 0;
    }
  }, [testInput, compiled]);

  const compileHint = compiled.error === 'invalid'
    ? t('正则无效')
    : compiled.error === 'too-long'
      ? `${t('上限')} ${MAX_PATTERN_LEN} ${t('字符')}`
      : '';

  return (
    <FormDialog
      open
      onClose={onClose}
      editing={draft.name ? draft : undefined}
      title={draft.name ? t('编辑规则') : t('新建规则')}
      error={error}
      onSubmit={onSubmit}
      size="lg"
    >
      <div className="regex-preset-form">
        <Input
          label={t('规则名称')}
          value={draft.name}
          onChange={(e) => onChange({ ...draft, name: e.target.value })}
          placeholder={t('规则名称')}
        />
        <Input
          label={t('查找内容')}
          value={draft.find}
          onChange={(e) => onChange({ ...draft, find: e.target.value })}
          placeholder={t('匹配内容')}
          error={compileHint || undefined}
        />
        <Input
          label={t('替换为')}
          value={draft.replace}
          onChange={(e) => onChange({ ...draft, replace: e.target.value })}
          hint="$1 $2 … 引用捕获组"
        />
        <div className="regex-preset-form-row">
          <Input
            label={t('标志')}
            value={draft.flags}
            onChange={(e) => onChange({ ...draft, flags: e.target.value })}
            placeholder="gimsuy"
            hint={t('标志仅支持 g i m s u y，全局 g 会自动补上')}
          />
          <Select
            label={t('作用域')}
            value={draft.scope}
            onChange={(e) => onChange({ ...draft, scope: e.target.value as RegexScope })}
          >
            <option value="send">{t('发送前（改写你发出的消息）')}</option>
            <option value="receive">{t('接收后（改写模型回复）')}</option>
            <option value="display">{t('展示前（仅影响显示）')}</option>
          </Select>
        </div>

        <div className="regex-preset-preview">
          <Textarea
            label={t('测试输入')}
            value={testInput}
            onChange={(e) => onTestInput(e.target.value)}
            rows={3}
            placeholder={t('示例文本')}
          />
          <div className="regex-preset-preview-out">
            <div className="regex-preset-preview-label">
              {t('测试结果')}
              {testInput && compiled.re ? (
                <span className="regex-preset-count">
                  {t('匹配到 {{n}} 处', { n: matchCount })}
                </span>
              ) : null}
            </div>
            <pre className="regex-preset-preview-body">
              {testInput
                ? compiled.re
                  ? (matchCount > 0 ? preview : t('无匹配'))
                  : compileHint || t('正则无效')
                : ''}
            </pre>
          </div>
        </div>
      </div>
    </FormDialog>
  );
}
