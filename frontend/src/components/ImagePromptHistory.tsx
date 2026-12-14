import { useTranslation } from 'react-i18next';

export default function ImagePromptHistory({ prompts, savable, allowReuse, error, onSave, onUse, onDelete, onClear }: {
  prompts: string[];
  savable: boolean;
  allowReuse: boolean;
  error: boolean;
  onSave: () => void;
  onUse: (prompt: string) => void;
  onDelete: (prompt: string) => void;
  onClear: () => void;
}) {
  const { t } = useTranslation();
  return (
    <details className="image-prompt-history">
      <summary>{t('本机保存的生图提示词')}</summary>
      <p>{t('只保存你主动保存的提示词，不保存图片或密钥。不要保存包含敏感信息的提示词。')}</p>
      <button type="button" className="btn btn-outline btn-sm" disabled={!savable} onClick={onSave}>
        {t('保存上次成功生成的提示词')}
      </button>
      {error && <p role="alert">{t('无法更新本机提示词记录。')}</p>}
      {prompts.length > 0 && (
        <>
          {!allowReuse && <p>{t('清空当前草稿后，可填入已保存的提示词。')}</p>}
          <ul>
            {prompts.map((prompt) => (
              <li key={prompt}>
                <p>{prompt}</p>
                <button type="button" className="btn btn-outline btn-sm" disabled={!allowReuse} onClick={() => onUse(prompt)}>
                  {t('填入草稿')}
                </button>
                <button type="button" className="btn btn-outline btn-sm" onClick={() => onDelete(prompt)}>
                  {t('删除')}
                </button>
              </li>
            ))}
          </ul>
          <button type="button" className="btn btn-outline btn-sm" onClick={onClear}>{t('清空本机提示词记录')}</button>
        </>
      )}
    </details>
  );
}
