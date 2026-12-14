import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { loadPersonalPrompts } from '../../lib/personal-prompts';
import { Button, Input } from '../ui';
import './PersonalPromptPicker.css';

/** Shared literal-text preview. Selecting a row is never an insertion. */
export default function PersonalPromptPicker({ onInsert, scenario = false }: {
  onInsert: (text: string) => void;
  scenario?: boolean;
}): JSX.Element {
  const { t } = useTranslation();
  const [prompts] = useState(loadPersonalPrompts);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<number | null>(null);
  const needle = query.trim().toLowerCase();
  const matches = prompts.map((prompt, index) => ({ prompt, index })).filter(({ prompt }) =>
    !needle || [prompt.name, prompt.content, ...prompt.tags].some(value => value.toLowerCase().includes(needle)));
  const preview = matches.find(({ index }) => index === selected)?.prompt;

  return (
    <div className="personal-prompt-picker">
      <div className="personal-prompt-heading">
      <p className="personal-prompt-note">
        {scenario
          ? t('模板只追加到场景草稿；检查正文后再保存角色。')
          : t('预览后追加到聊天草稿，仍由你手动发送。')}
      </p>
      <a href="/prompts" target="_blank" rel="noopener noreferrer">{t('管理提示词')}</a>
      </div>
      <Input type="search" value={query} aria-label={t('搜索提示词')} placeholder={t('搜索提示词')}
        onChange={(event) => { setQuery(event.target.value); setSelected(null); }} />
      {matches.length ? (
        <ul className="personal-prompt-list">
          {matches.map(({ prompt, index }) => (
            <li key={index}>
              <Button variant="ghost" aria-pressed={selected === index} onClick={() => setSelected(index)}>
                <span>{prompt.name}</span>
                {prompt.tags.length ? <small>{prompt.tags.slice(0, 3).join(' · ')}</small> : null}
              </Button>
            </li>
          ))}
        </ul>
      ) : <p role="status">{prompts.length ? t('没有匹配的提示词') : t('本设备没有已启用的提示词。')}</p>}
      {preview ? (
        <section className="personal-prompt-preview" aria-label={t('提示词预览')}>
          <strong>{t('提示词预览')}</strong>
          <pre>{preview.content}</pre>
          <Button onClick={() => onInsert(preview.content)}>
            {scenario ? t('追加到场景') : t('追加到草稿')}
          </Button>
        </section>
      ) : null}
    </div>
  );
}
