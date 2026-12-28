import { useEffect, useState, type ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { useToast } from '../Toast';
import { Button, FormDialog, Input, Textarea } from '../ui';
import type { CustomSkillInspectResult } from '../../types/a2a';

interface PackageSourceState {
  format: 'zip' | 'markdown';
  filename: string;
  content_base64?: string;
  content_text?: string;
}

async function fileToSource(file: File, maxBytes: number, t: (k: string) => string): Promise<{ source?: PackageSourceState; error?: string }> {
  const lower = file.name.toLowerCase();
  if (file.size > maxBytes) {
    return { error: lower.endsWith('.zip') ? t('ZIP 压缩包不能超过 10 MB') : t('SKILL.md 文件不能超过 1 MB') };
  }
  if (lower.endsWith('.zip')) {
    const buf = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < buf.length; i += chunk) {
      binary += String.fromCharCode(...buf.subarray(i, i + chunk));
    }
    return { source: { format: 'zip', filename: file.name, content_base64: btoa(binary) } };
  }
  if (lower.endsWith('.md')) {
    return { source: { format: 'markdown', filename: file.name, content_text: await file.text() } };
  }
  return { error: t('仅支持 .zip 压缩包或 .md（SKILL.md）文件') };
}

interface CustomSkillDialogProps {
  editingId?: string | null;
  onClose: () => void;
  onSaved: () => void;
}

export default function CustomSkillDialog({ editingId, onClose, onSaved }: CustomSkillDialogProps): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const isEdit = Boolean(editingId);

  const [loading, setLoading] = useState(isEdit);
  const [inspecting, setInspecting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [version, setVersion] = useState('1.0.0');
  const [skillMd, setSkillMd] = useState('');
  const [files, setFiles] = useState<string[]>([]);
  const [packageMissing, setPackageMissing] = useState(false);
  const [source, setSource] = useState<PackageSourceState | null>(null);
  const [replaceSource, setReplaceSource] = useState<PackageSourceState | null>(null);
  const [hasFrontmatter, setHasFrontmatter] = useState(true);

  useEffect(() => {
    if (!editingId) return;
    let alive = true;
    setLoading(true);
    api.getCustomSkill(editingId)
      .then((res) => {
        if (!alive) return;
        const s = res.skill;
        if (!s) {
          setError(t('未找到该自定义 Skill'));
          return;
        }
        setSlug(s.slug);
        setName(s.name);
        setDescription(s.description);
        setVersion(s.version);
        setSkillMd(s.skill_md);
        setFiles(s.files);
        setPackageMissing(s.package_missing);
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [editingId, t]);

  const handleFile = async (file: File): Promise<void> => {
    setError('');
    const max = file.name.toLowerCase().endsWith('.zip') ? 10 * 1024 * 1024 : 1024 * 1024;
    const converted = await fileToSource(file, max, t);
    if (!converted.source) {
      setError(converted.error || t('文件读取失败'));
      return;
    }
    setInspecting(true);
    try {
      const info: CustomSkillInspectResult = await api.inspectCustomSkill(converted.source);
      setFiles(info.files);
      setHasFrontmatter(info.has_frontmatter);
      if (isEdit) {
        setReplaceSource(converted.source);
        if (info.format === 'markdown' && !info.has_frontmatter) {
          setSkillMd(info.skill_md_preview);
        }
      } else {
        setSource(converted.source);
        setSlug(info.suggested_slug);
        setName(info.name);
        setDescription(info.description);
        setVersion(info.version || '1.0.0');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setInspecting(false);
    }
  };

  const onFileChange = (e: ChangeEvent<HTMLInputElement>): void => {
    const file = e.target.files?.[0];
    if (file) void handleFile(file);
    e.target.value = '';
  };

  const submit = async (): Promise<void> => {
    setError('');
    setSaving(true);
    try {
      if (isEdit && editingId) {
        const body: Record<string, unknown> = {
          name: name.trim(),
          description: description.trim(),
          version: version.trim(),
        };
        if (replaceSource) {
          body.replace_package = replaceSource;
        } else {
          body.skill_md = skillMd;
        }
        await api.updateCustomSkill(editingId, body);
        addToast(t('自定义 Skill 已保存'));
      } else {
        if (!source) {
          setError(t('请先选择要上传的 Skill 包文件'));
          return;
        }
        await api.createCustomSkill({
          slug: slug.trim(),
          name: name.trim(),
          description: description.trim(),
          version: version.trim(),
          format: source.format,
          filename: source.filename,
          content_base64: source.content_base64,
          content_text: source.content_text,
        });
        addToast(t('自定义 Skill 已上传'));
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <FormDialog
      open
      onClose={onClose}
      title={isEdit ? t('编辑自定义 Skill') : t('上传自定义 Skill')}
      size="lg"
      onSubmit={submit}
      saving={saving || loading || inspecting}
      error={error}
      submitLabel={isEdit ? t('保存') : t('上传')}
    >
      {loading ? (
        <p>{t('正在加载…')}</p>
      ) : (
        <div className="form-group" style={{ gap: 12 }}>
          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              const f = e.dataTransfer.files?.[0];
              if (f) void handleFile(f);
            }}
            style={{ border: '1px dashed var(--border, #94a3b8)', borderRadius: 8, padding: 16 }}
          >
            <p style={{ margin: '0 0 8px' }}>
              {isEdit ? t('可选：拖入新 ZIP / .md 文件以重新上传 Skill 包（不选则只更新下方文本与元数据）') : t('拖入 ZIP 或 SKILL.md 文件，或点击选择文件')}
            </p>
            <input type="file" accept=".zip,.md" onChange={onFileChange} disabled={inspecting} aria-label={t('选择 Skill 包文件')} />
            <p className="form-hint">{t('ZIP ≤ 10MB（自动剥离单层顶层目录），单个 .md ≤ 1MB。')}</p>
          </div>

          {packageMissing && <div className="error-message">{t('本地包文件缺失，请重新上传包后再安装到客户端。')}</div>}
          {!isEdit && !hasFrontmatter && files.length > 0 && (
            <div className="form-hint" role="status">{t('SKILL.md 缺少完整 frontmatter（name/description），保存时将自动补齐。')}</div>
          )}

          {!isEdit && (
            <div className="form-group">
              <label>{t('目录标识（slug，客户端 skills 下的目录名）')} *</label>
              <Input value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="my-skill" />
            </div>
          )}
          <div className="form-group">
            <label>{t('显示名称')}</label>
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="form-group">
            <label>{t('简介')}</label>
            <Input value={description} onChange={(e) => setDescription(e.target.value)} />
          </div>
          <div className="form-group">
            <label>{t('版本')}</label>
            <Input value={version} onChange={(e) => setVersion(e.target.value)} placeholder="1.0.0" />
          </div>

          {isEdit && (
            <div className="form-group">
              <label>{t('SKILL.md 内容')}</label>
              <Textarea rows={14} value={replaceSource ? t('（已选择新上传包，保存时以新包内容为准）') : skillMd} disabled={Boolean(replaceSource)} onChange={(e) => setSkillMd(e.target.value)} style={{ fontFamily: 'monospace' }} />
              {replaceSource && (
                <Button variant="outline" size="sm" onClick={() => setReplaceSource(null)}>{t('取消重新上传，改回编辑原 SKILL.md')}</Button>
              )}
            </div>
          )}

          {files.length > 0 && (
            <div className="form-group">
              <label>{t('包内文件清单（{{count}} 个）', { count: files.length })}</label>
              <div style={{ maxHeight: 140, overflow: 'auto' }}>
                {files.map((f) => <div key={f}><code>{f}</code></div>)}
              </div>
            </div>
          )}
          <p className="form-hint">{t('自定义 Skill 免 API Key 安装；安装后按目录 slug 与标记识别卸载，不改动其它目录。')}</p>
        </div>
      )}
    </FormDialog>
  );
}
