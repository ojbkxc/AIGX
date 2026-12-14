import { useRef, useState, type KeyboardEvent } from 'react';
import { Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ChatCheckIcon, ChatSearchIcon } from '../../pages/chat-icons';
import { changeChatModels, chatModelGroups, readChatModels } from './chat-model-memory';

interface Props {
  owner?: string;
  canRemember?: () => boolean;
  models: string[];
  model: string | null;
  loading: boolean;
  onPick: (name: string) => void;
}

export default function ChatModelChoices({ owner, canRemember, models, model, loading, onPick }: Props): JSX.Element {
  const { t } = useTranslation();
  const [keyword, setKeyword] = useState('');
  const [memory, setMemory] = useState(() => readChatModels(owner));
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const groups = chatModelGroups(models, keyword, memory);
  const hasMatches = groups.some((group) => group.names.length);
  const titles = { favorites: t('收藏模型'), recent: t('最近使用的模型'), all: t('其他可用模型'), results: '' };

  const navigate = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.nativeEvent.isComposing || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    const choices = Array.from(list.current?.querySelectorAll<HTMLButtonElement>('[data-chat-model-choice]') ?? []);
    const current = choices.indexOf(event.target as HTMLButtonElement);
    if (event.target !== search.current && current < 0) return;
    if (!choices.length) return;
    event.preventDefault();
    if (event.key === 'ArrowUp' && current === 0) search.current?.focus();
    else if (current < 0) choices[event.key === 'ArrowUp' ? choices.length - 1 : 0]?.focus();
    else choices[Math.min(choices.length - 1, current + (event.key === 'ArrowUp' ? -1 : 1))]?.focus();
  };

  return (
    <div className="asst-model-choices" onKeyDown={navigate}>
      <label className="asst-search">
        <input
          ref={search}
          autoFocus
          value={keyword}
          aria-label={t('搜索模型…')}
          placeholder={t('搜索模型…')}
          onChange={(event) => setKeyword(event.currentTarget.value)}
        />
        <ChatSearchIcon size={13} />
      </label>
      <div
        className="asst-sub-list"
        ref={list}
        onMouseDown={(event) => {
          // On touch devices, blurring search can resize the viewport between
          // pointer down/up, moving the list out from under the user's tap.
          if (document.activeElement === search.current && (event.target as Element).closest('button')) {
            event.preventDefault();
          }
        }}
      >
        {!hasMatches && (
          <div className="asst-sub-empty" role="status">
            {loading ? t('正在读取可用模型…') : keyword.trim() ? t('没有匹配的模型') : t('没有可用的模型')}
          </div>
        )}
        {groups.map(({ kind, names }) => names.length > 0 && (
          <div key={kind} role={titles[kind] ? 'group' : undefined} aria-label={titles[kind] || undefined}>
            {titles[kind] && <div className="asst-model-group-title" aria-hidden="true">{titles[kind]}</div>}
            {names.map((name) => (
              <div className="asst-model-row" key={name}>
                <button
                  type="button"
                  data-chat-model-choice
                  aria-pressed={name === model}
                  className={`asst-sub-item${name === model ? ' selected' : ''}`}
                  title={name}
                  onClick={() => onPick(name)}
                >
                  <span className="mono">{name}</span>
                  <span className="asst-sub-tail">{name === model && <ChatCheckIcon size={12} />}</span>
                </button>
                {owner && (
                  <button
                    type="button"
                    className="asst-model-star"
                    aria-label={t('收藏模型 {{model}}', { model: name })}
                    aria-pressed={memory.favorites.includes(name)}
                    onClick={() => {
                      if (canRemember && !canRemember()) return;
                      setMemory(changeChatModels(owner, 'favorite', name));
                      // Moving to another section can replace the row; keep keyboard focus usable.
                      search.current?.focus({ preventScroll: true });
                    }}
                  >
                    <Star size={15} aria-hidden="true" />
                  </button>
                )}
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
