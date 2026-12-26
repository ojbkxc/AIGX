import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FlaskConical, Loader2 } from 'lucide-react';
import { useToast } from './Toast';
import { Switch } from './ui';
import type { ManagedModel } from '../types';
import { startSingleModelTest } from '../lib/modelTestRunner';
import {
  IMAGE_SIZE_OPTIONS,
  MAX_REFERENCE_IMAGE_BYTES,
  MAX_REFERENCE_IMAGES,
  DEFAULT_IMAGE_EDIT_PROMPT,
  DEFAULT_IMAGE_GENERATE_PROMPT,
  defaultTestProtocol,
  isImageProtocol,
  nonChatProtocolsFor,
  readFileAsDataUrl,
  testProtocolOptionsFor,
  validateReferenceImages,
  type TestProtocol,
} from '../lib/modelNonChatTest';

/** 与后端 DEFAULT_PROMPT 同句 */
const DEFAULT_PROMPT = '你好';

/** 思考等级候选（后端原样透传给 bridge；off = 显式关闭） */
const REASONING_OPTIONS = ['low', 'medium', 'high', 'off'] as const;

export interface ModelTestTarget {
  provider: string;
  providerLabel: string;
  model: ManagedModel;
}

interface Props {
  target: ModelTestTarget;
  onClose: () => void;
}

function sourceKey(s: { kind: string; channel_id: string; account_id?: string }): string {
  return s.kind === 'account' ? `a:${s.account_id}` : `c:${s.channel_id}`;
}

/**
 * 模型测试参数弹窗（对照 Agent2API v3.7.6 model-test-dialog 参数层）。
 *
 * 点「开始测试」后把选中来源交给全局后台 runner（`startSingleModelTest`），
 * 参数层关闭，结果由全局宿主渲染的后台任务结果弹窗展示。
 */
export default function ModelTestDialog({ target, onClose }: Props): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const { model } = target;

  const [systemPrompt, setSystemPrompt] = useState('');
  const [prompt, setPrompt] = useState(DEFAULT_PROMPT);
  const [reasoning, setReasoning] = useState('');
  const [stream, setStream] = useState(true);
  const [protocol, setProtocol] = useState<TestProtocol>(() => defaultTestProtocol(model));
  const [imageSize, setImageSize] = useState<string>('auto');
  const [refImages, setRefImages] = useState<string[]>([]);
  const [refError, setRefError] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [proxyMode, setProxyMode] = useState<'' | 'direct' | 'custom'>('');
  const [proxyCustom, setProxyCustom] = useState('');
  const [starting, setStarting] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(() => {
    const sources = model.sources ?? [];
    const first = sources.find((s) => s.kind === 'account') ?? sources[0];
    return first ? new Set([sourceKey(first)]) : new Set();
  });

  const usable = useMemo(() => model.sources ?? [], [model]);
  const protocolOptions = useMemo(() => testProtocolOptionsFor(model), [model]);
  const nonChatList = useMemo(() => nonChatProtocolsFor(model), [model]);
  const isNonChat = isImageProtocol(protocol) || protocol === 'embeddings';
  const selectableSources = useMemo(
    () => (isNonChat ? usable.filter((s) => s.kind !== 'account') : usable),
    [usable, isNonChat],
  );

  const togglePick = (key: string) => {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleProtocolChange = (next: TestProtocol) => {
    setProtocol(next);
    setRefError('');
    if (prompt === DEFAULT_PROMPT || prompt === DEFAULT_IMAGE_GENERATE_PROMPT || prompt === DEFAULT_IMAGE_EDIT_PROMPT) {
      if (next === 'images_generations') setPrompt(DEFAULT_IMAGE_GENERATE_PROMPT);
      else if (next === 'images_edits') setPrompt(DEFAULT_IMAGE_EDIT_PROMPT);
      else setPrompt(DEFAULT_PROMPT);
    }
    const chatLike = next === 'chat_completions' || next === 'responses' || next === 'anthropic';
    const kept = usable.filter((s) => chatLike || s.kind !== 'account');
    setPicked((prev) => {
      const nextSet = new Set([...prev].filter((key) => kept.some((s) => sourceKey(s) === key)));
      if (nextSet.size === 0 && kept[0]) nextSet.add(sourceKey(kept[0]));
      return nextSet;
    });
  };

  const pickReferenceFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const next = [...refImages];
    for (const file of Array.from(files)) {
      if (next.length >= MAX_REFERENCE_IMAGES) break;
      if (!file.type.startsWith('image/')) {
        setRefError(t('仅支持图片文件'));
        continue;
      }
      if (file.size > MAX_REFERENCE_IMAGE_BYTES) {
        setRefError(t('单张图片不能超过 8MB'));
        continue;
      }
      try {
        next.push(await readFileAsDataUrl(file));
      } catch {
        setRefError(t('图片读取失败，请重试'));
      }
    }
    setRefImages(next);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const start = () => {
    if (starting) return;
    const chosen = selectableSources.filter((s) => picked.has(sourceKey(s)));
    if (chosen.length === 0) return;
    if (protocol === 'images_edits') {
      const check = validateReferenceImages(refImages);
      if (!check.ok) {
        setRefError(check.reason);
        return;
      }
    }
    const proxySpec = proxyMode === 'direct' ? 'direct' : proxyMode === 'custom' ? proxyCustom.trim() : '';
    setStarting(true);
    const result = startSingleModelTest({
      model,
      provider: target.provider,
      providerLabel: target.providerLabel,
      sources: chosen,
      params: {
        prompt,
        systemPrompt,
        reasoning,
        stream,
        protocol,
        size: isImageProtocol(protocol) && imageSize !== 'auto' ? imageSize : undefined,
        images: protocol === 'images_edits' ? refImages : undefined,
        proxy: proxySpec || undefined,
      },
    });
    if (!result.ok) {
      setStarting(false);
      addToast(result.reason || t('无法启动模型测试'), 'error');
      return;
    }
    // 参数层关闭，由全局宿主展示聚焦任务的结果弹窗
    onClose();
  };

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t('测试模型')}
      onMouseDown={(e) => { e.stopPropagation(); }}
      onClick={(e) => {
        if (e.target !== e.currentTarget) return;
        onClose();
      }}
    >
      <div className="modal mt-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>
            <FlaskConical size={15} style={{ verticalAlign: '-2px', marginRight: 6 }} />
            {t('测试模型')}
          </h3>
          <button className="modal-close" onClick={onClose} aria-label={t('关闭')}>
            &times;
          </button>
        </div>
        <div className="modal-body">
          <div className="mt-target">
            <code className="mt-mid">{model.id}</code>
            <span className="mm-src-tag provider">{target.providerLabel}</span>
            <span className="mt-target-tip">
              {t('以模型本名直发上游；别名映射不参与本次测试')}
            </span>
          </div>

          <div className="form-group">
            <label>{isNonChat ? t('测试协议') : t('对话协议')}</label>
            <select
              className="form-input"
              value={protocol}
              onChange={(e) => handleProtocolChange(e.target.value as TestProtocol)}
              disabled={protocolOptions.length <= 1}
            >
              {protocolOptions.includes('chat_completions') && (
                <option value="chat_completions">{t('chat_completions（原生链路，默认）')}</option>
              )}
              {protocolOptions.includes('responses') && (
                <option value="responses">{t('responses（OpenAI Responses 透传）')}</option>
              )}
              {protocolOptions.includes('anthropic') && (
                <option value="anthropic">{t('anthropic（Anthropic 线格式）')}</option>
              )}
              {protocolOptions.includes('images_generations') && (
                <option value="images_generations">{t('images_generations（文生图 /v1/images/generations）')}</option>
              )}
              {protocolOptions.includes('images_edits') && (
                <option value="images_edits">{t('images_edits（图片编辑 /v1/images/edits）')}</option>
              )}
              {protocolOptions.includes('embeddings') && (
                <option value="embeddings">{t('embeddings（嵌入 /v1/embeddings）')}</option>
              )}
            </select>
            {nonChatList.length === 0 && (
              <span className="form-hint">
                {t('该模型未声明可测的非对话能力；语音 / 重排等无出站实现的协议不提供测试入口。')}
              </span>
            )}
          </div>

          {isImageProtocol(protocol) && (
            <div className="form-group">
              <label>{t('输出尺寸')}</label>
              <select
                className="form-input"
                value={imageSize}
                onChange={(e) => setImageSize(e.target.value)}
              >
                {IMAGE_SIZE_OPTIONS.map((size) => (
                  <option key={size} value={size}>
                    {size === 'auto' ? t('auto（上游默认）') : size}
                  </option>
                ))}
              </select>
            </div>
          )}

          {protocol === 'images_edits' && (
            <div className="form-group">
              <label>{t('参考图（1-4 张）')}</label>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                hidden
                onChange={(e) => { void pickReferenceFiles(e.target.files); }}
              />
              <div className="mt-stream-row" style={{ flexWrap: 'wrap', gap: 8 }}>
                <button type="button" className="btn btn-outline btn-sm" onClick={() => fileInputRef.current?.click()}>
                  {t('选择图片')}
                </button>
                {refImages.map((img, index) => (
                  <span key={`${index}-${img.length}`} className="mm-src-tag provider">
                    {t('图 {{n}}', { n: index + 1 })}{' '}
                    <button type="button" onClick={() => setRefImages((prev) => prev.filter((_, i) => i !== index))}>×</button>
                  </span>
                ))}
              </div>
              {refError && <div className="mt-slot-err" role="alert">{refError}</div>}
            </div>
          )}

          {!isNonChat && (
            <>
              <div className="form-group">
                <label>{t('系统提示词（可选）')}</label>
                <textarea
                  className="form-input"
                  rows={2}
                  maxLength={4000}
                  value={systemPrompt}
                  onChange={(e) => setSystemPrompt(e.target.value)}
                  placeholder={t('留空则不携带')}
                />
              </div>
              <div className="mt-grid">
                <div className="form-group">
                  <label>{t('思考等级')}</label>
                  <select
                    className="form-input"
                    value={reasoning}
                    onChange={(e) => setReasoning(e.target.value)}
                  >
                    <option value="">{t('不指定')}</option>
                    {REASONING_OPTIONS.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="form-group">
                  <label>{t('流式请求')}</label>
                  <div className="mt-stream-row">
                    <Switch checked={stream} onChange={setStream} ariaLabel={t('流式请求')} />
                    <span className="mt-stream-tip">{t('同时验证 SSE 链路与首字延迟')}</span>
                  </div>
                </div>
              </div>
            </>
          )}

          <div className="form-group">
            <label>{t('用户提示词')}</label>
            <textarea
              className="form-input"
              rows={2}
              maxLength={4000}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </div>

          <div className="mt-grid">
            <div className="form-group">
              <label>{t('测试出口')}</label>
              <select
                className="form-input"
                value={proxyMode}
                onChange={(e) => setProxyMode(e.target.value as typeof proxyMode)}
              >
                <option value="">{t('跟随账号（不指定）')}</option>
                <option value="direct">{t('直连')}</option>
                <option value="custom">{t('指定节点 / URL')}</option>
              </select>
            </div>
          </div>
          {proxyMode === 'custom' && (
            <div className="form-group">
              <label>{t('节点 / 代理地址')}</label>
              <input
                className="form-input"
                value={proxyCustom}
                onChange={(e) => setProxyCustom(e.target.value)}
                placeholder="node:<id> / pool:<id> / http://host:port"
              />
              <span className="form-hint">
                {t('节点用 node:<id>，代理池条目用 pool:<id>，或直接填代理 URL；留空 = 跟随账号')}
              </span>
            </div>
          )}

          <div className="form-group">
            <label>
              {t('测试来源')}
              <span className="mt-src-actions">
                <button type="button" onClick={() => setPicked(new Set(selectableSources.map(sourceKey)))}>
                  {t('全选')}
                </button>
                <button type="button" onClick={() => setPicked(new Set())}>
                  {t('清空')}
                </button>
              </span>
            </label>
            <div className="mt-sources">
              {selectableSources.map((s) => {
                const key = sourceKey(s);
                return (
                  <label key={key} className={`mt-source${picked.has(key) ? ' on' : ''}`}>
                    <input
                      type="checkbox"
                      checked={picked.has(key)}
                      onChange={() => togglePick(key)}
                    />
                    <span className={`mm-src-tag${s.kind === 'account' ? '' : ' provider'}`}>
                      {s.kind === 'account' ? t('账号') : t('供应商')}
                    </span>
                    <span className="mt-source-name">{s.name}</span>
                  </label>
                );
              })}
            </div>
          </div>

          <p className="mt-note">
            {t('真实链路 · 消耗上游少量额度（管理员免站内计费） · 启动后在顶栏后台运行，可随时最小化或中止')}
          </p>
        </div>
        <div className="modal-footer">
          <button className="btn btn-outline" onClick={onClose}>
            {t('关闭')}
          </button>
          <button
            className="btn btn-primary"
            onClick={start}
            disabled={starting || picked.size === 0 || selectableSources.length === 0}
          >
            {starting ? (
              <>
                <Loader2 size={13} className="spin" /> {t('启动中…')}
              </>
            ) : (
              t('开始测试')
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
