/**
 * 心动梦境 —— 角色卡馆。
 *
 * 定位：把「跟一个具体角色聊天」这件事做成新手可上手的入口。
 * 与「提示词库」的分工：提示词库是**片段**（一句话指令，聊天时当建议），
 * 心动梦境是**角色**（人设 + 场景 + 开场白 + 示例对话，聊天时当系统提示）。
 *
 * 数据落在本机 localStorage（与提示词库同一策略），卡片格式对齐
 * SillyTavern character card v2，可双向导入导出——社区现成的卡能直接用。
 *
 * 开始对话的链路：
 *   建会话 → 写开场白 → 写会话级角色绑定 → 在梦境内打开角色对话。
 */
import FilterDisclosure from '../components/ui/FilterDisclosure';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';
import { Plus, Search, Expand, Sparkles, Pencil, Trash2, Download, Upload, MessageCircle, Tag as TagIcon, Check, Users, RotateCcw, UserRound, FileImage, Star, Copy, Pin, MoreHorizontal, History } from 'lucide-react';
import { api } from '../api';
import { getToken } from '../api/auth-session';
import { AUTH } from '../lib/storage-keys';
import { useToast } from '../components/Toast';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import { Button, Input, Textarea, Badge, EmptyState, Modal, Skeleton } from '../components/ui';
import PersonalPromptPicker from '../components/chat/PersonalPromptPicker';
import { insertSuggestion } from '../lib/chat-first-run';
import PageHeader from '../components/PageHeader';
import { newId } from '../lib/ids';
import type { ChatSessionSummary } from '../types';
import {
  DREAMLAND_KEY,
  DREAMLAND_PROMPT_KEY,
  EMPTY_CHARACTER,
  SAMPLE_CHARACTERS,
  missingSampleCharacters,
  collectTags,
  composeGroupSystemPrompt,
  composeSystemPrompt,
  buildGroupGreeting,
  deleteCharacterOnServer,
  filterCharacters,
  filterFavorites,
  getSampleCharacterGender,
  getSampleCharacterArtwork,
  fromCharacterCard,
  hasSeededSamples,
  loadCharacters,
  loadCharactersFromServer,
  markSamplesSeeded,
  normalizeCharacter,
  pickGreeting,
  pushCharacterToServer,
  saveCharacters,
  saveSessionBinding,
  setDefaultOnServer,
  toCharacterCardV2,
  toggleFavorite,
  duplicateCharacter,
  type CharacterBook,
  type DreamCharacter,
  type LoreEntry,
} from '../lib/dreamland';
import {
  getActivePersona,
  loadPersonas,
  savePersonas,
  setActivePersona,
  type Persona,
} from '../lib/personas';
import { readCardFromPng, writeCardToPng } from '../lib/png-card';
import { isCharx, readCardFromCharx } from '../lib/charx';
import './Dreamland.css';

// 保留导出以兼容旧的角色交接入口。
export { DREAMLAND_PROMPT_KEY };

/* ── 无图头像的渐变占位：名字哈希 → 色相（纯函数，实时算，不持久化）── */

/** FNV-1a 32 位哈希名字 → 0–359 色相。同名同色、改名才换色、同字异序大概率错开。 */
export function dreamlandAvatarHue(name: string): number {
  const key = name.trim();
  if (!key) return 210; // 空名字回落蓝，避免全黑或 NaN
  let h = 2166136261; // FNV-1a offset basis
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % 360;
}

/** 头像串是否是图片地址（URL / data URI / 站内路径）。 */
const isAvatarUrl = (s: string): boolean => /^(https?:|data:|\/)/.test(s);

/** 无图无字时取名字首字，拉丁字母转大写。 */
const firstCharOf = (name: string): string => {
  const ch = Array.from(name.trim())[0] ?? '?';
  return /^[a-z]$/.test(ch) ? ch.toUpperCase() : ch;
};

// Keep the artwork effects off the gallery's critical path. A missing cached chunk
// must never stop the character preview, especially just after an app update.
const DreamlandCardMotion = lazy(() => import('./dreamland-card-motion')
  .catch(() => ({ default: () => null })));

function allowArtworkMotion(): boolean {
  const device = navigator as Navigator & {
    deviceMemory?: number;
    connection?: { saveData?: boolean };
  };
  return !document.hidden && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: no-preference)').matches
    && !device.connection?.saveData && (device.deviceMemory === undefined || device.deviceMemory > 2);
}

function DreamlandArtwork({ character, preview = false, eager = false, motion = false }: {
  character: DreamCharacter;
  preview?: boolean;
  eager?: boolean;
  motion?: boolean;
}) {
  const avatar = character.avatar.trim();
  const avatarSrc = isAvatarUrl(avatar) ? avatar : undefined;
  const cover = getSampleCharacterArtwork(character);
  const thumbnail = cover?.replace(/\.webp$/, '-preview.webp');
  const sources = [preview ? cover : thumbnail, preview ? thumbnail : undefined, avatarSrc]
    .filter((url): url is string => Boolean(url));
  return (
    <DreamlandArtworkMedia
      key={sources.join('|')}
      sources={sources}
      placeholder={avatar && !avatarSrc ? avatar : firstCharOf(character.name)}
      hue={dreamlandAvatarHue(character.name)}
      eager={eager || preview}
      motionId={motion && cover ? character.id : undefined}
    />
  );
}

function DreamlandArtworkMedia({ sources, placeholder, hue, eager, motionId }: {
  sources: string[];
  placeholder: string;
  hue: number;
  eager: boolean;
  motionId?: string;
}) {
  const [broken, setBroken] = useState<string[]>([]);
  const candidate = sources.find((url) => !broken.includes(url));
  return (
    <span className="dreamland-artwork" aria-hidden="true" style={{ '--dl-hue': hue } as React.CSSProperties}>
      {candidate ? (
        <img
          key={candidate}
          src={candidate}
          alt=""
          loading={eager ? 'eager' : 'lazy'}
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setBroken((urls) => [...urls, candidate])}
        />
      ) : <span className="dreamland-artwork-placeholder">{placeholder}</span>}
      {motionId && candidate && (
        <Suspense fallback={null}>
          <DreamlandCardMotion key={motionId} characterId={motionId} />
        </Suspense>
      )}
    </span>
  );
}

// Prefer the existing featured cards only when filling the first row.
const GALLERY_PAIRS = [
  ['sample-warm-night', 'sample-tutor'],
  ['sample-rival', 'sample-elf-archivist'],
  ['sample-detective', 'sample-android'],
  ['sample-architect', 'sample-tea-house'],
  ['sample-restorer', 'sample-swordswoman'],
] as const;

function useGalleryColumns(): 1 | 2 | 4 {
  const getColumns = (): 1 | 2 | 4 => {
    if (!window.matchMedia || window.matchMedia('(min-width: 1280px)').matches) return 4;
    return window.matchMedia('(min-width: 641px)').matches ? 2 : 1;
  };
  const [columns, setColumns] = useState(getColumns);
  useEffect(() => {
    if (!window.matchMedia) return;
    const queries = ['(min-width: 1280px)', '(min-width: 641px)'].map((query) => window.matchMedia(query));
    const update = (): void => setColumns(getColumns());
    queries.forEach((query) => query.addEventListener('change', update));
    update();
    return () => queries.forEach((query) => query.removeEventListener('change', update));
  }, []);
  return columns;
}

function orderFirstGalleryRow(
  characters: DreamCharacter[],
  columns: 1 | 2 | 4,
  priority = characters,
): DreamCharacter[] {
  if (columns === 1) return characters;
  const gender = (character: DreamCharacter) => getSampleCharacterGender(character.id);
  const left = priority.filter((character) => gender(character) === 'male').slice(0, columns / 2);
  const right = priority.filter((character) => gender(character) === 'female').slice(0, columns / 2);
  const selected = new Set([...left, ...right].map((character) => character.id));
  const fill = characters
    .filter((character) => !selected.has(character.id))
    .slice(0, columns - selected.size);
  for (const character of fill) selected.add(character.id);
  return [
    ...left,
    ...fill.filter((character) => gender(character) === 'male'),
    ...fill.filter((character) => gender(character) === null),
    ...fill.filter((character) => gender(character) === 'female'),
    ...right,
    ...characters.filter((character) => !selected.has(character.id)),
  ];
}

type FormState = Omit<DreamCharacter, 'id' | 'createdAt' | 'updatedAt'>;

const EMPTY_FORM: FormState = { ...EMPTY_CHARACTER };
const ROLE_GENDERS = ['all', 'female', 'male'] as const;
type RoleGenderFilter = (typeof ROLE_GENDERS)[number];

export default function Dreamland(): JSX.Element {
  const { t } = useTranslation();
  const [token, setToken] = useState(getToken);
  const [verified, setVerified] = useState<{ token: string; id: string }>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const refresh = () => setToken(getToken());
    const onStorage = (event: StorageEvent) => {
      if (event.key === AUTH.TOKEN || event.key === null) refresh();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', refresh);
    refresh();
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', refresh);
    };
  }, []);

  useEffect(() => {
    setVerified(undefined);
    setFailed(false);
    if (!token) { setFailed(true); return; }
    let live = true;
    void api.getMe().then((response) => {
      if (!live || getToken() !== token) return;
      const id = response.success === true && response.data?.id != null ? String(response.data.id).trim() : '';
      if (id) setVerified({ token, id });
      else setFailed(true);
    }).catch(() => { if (live && getToken() === token) setFailed(true); });
    return () => { live = false; };
  }, [token, retry]);

  if (!verified || verified.token !== token || verified.token !== getToken()) {
    return (
      <div className="dreamland-page">
        <PageHeader title={t('心动梦境')} />
        {failed ? (
          <p role="alert">{t('暂时无法确认当前账号，未加载角色或人设。')} <Button onClick={() => setRetry((n) => n + 1)}>{t('重试')}</Button></p>
        ) : <p role="status">{t('加载中…')}</p>}
      </div>
    );
  }
  return <OwnerDreamland key={verified.id} ownerId={verified.id} ownerToken={verified.token} />;
}

function OwnerDreamland({ ownerId, ownerToken }: { ownerId: string; ownerToken: string }): JSX.Element {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const addToast = useToast();
  const galleryMounted = useRef(false);
  const ownerIsCurrent = useCallback(() => getToken() === ownerToken, [ownerToken]);
  useEffect(() => {
    galleryMounted.current = true;
    return () => { galleryMounted.current = false; };
  }, []);

  const [characters, setCharacters] = useState<DreamCharacter[]>([]);
  /** 服务端对齐是否已结束：未结束且本地无缓存时显示 Skeleton，避免「空态」闪一下再跳出角色。 */
  const [serverChecked, setServerChecked] = useState(false);
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const [activeTag, setActiveTag] = useState('');
  const [roleGender, setRoleGender] = useState<RoleGenderFilter>('all');
  /** 只看收藏（A6）。 */
  const [onlyFavorites, setOnlyFavorites] = useState(false);
  const activeFilters = Number(Boolean(activeTag)) + Number(onlyFavorites) + Number(roleGender !== 'all');
  const clearFilters = () => {
    setQuery('');
    setActiveTag('');
    setRoleGender('all');
    setOnlyFavorites(false);
    searchRef.current?.focus();
  };
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyRetry, setHistoryRetry] = useState(0);
  const [history, setHistory] = useState<ChatSessionSummary[] | 'error' | null>(null);
  useEffect(() => {
    if (!historyOpen || !ownerIsCurrent()) return;
    let cancelled = false;
    void api.listChatSessions().then((response) => {
      if (cancelled || !ownerIsCurrent()) return;
      if (response.success !== true || !Array.isArray(response.data)) {
        setHistory('error');
        return;
      }
      // The signed-in endpoint sorts newest first. Do not infer a Dreamland
      // session from a title or read messages before the user chooses a row.
      setHistory(response.data.filter((session) =>
        typeof session?.id === 'string' && session.id.trim() !== '' &&
        Array.isArray(session.dreamland_character_ids) &&
        session.dreamland_character_ids.some((id) => typeof id === 'string' && id.trim() !== ''),
      ).slice(0, 12));
    }).catch(() => { if (!cancelled && ownerIsCurrent()) setHistory('error'); });
    return () => { cancelled = true; };
  }, [historyOpen, historyRetry, ownerIsCurrent]);

  /** 服务端默认角色 id（A6 消费 default_id）：置顶 + 默认徽标 + 设为默认。 */
  const [defaultId, setDefaultId] = useState('');
  const [editing, setEditing] = useState<DreamCharacter | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [modalOpen, setModalOpen] = useState(false);
  const [mutatingCard, setMutatingCard] = useState(false);
  const mutationLock = useRef(false);
  const draftCardId = useRef<string>();
  const [failedImports, setFailedImports] = useState<DreamCharacter[]>([]);

  const beginCardMutation = (): boolean => {
    if (mutationLock.current) return false;
    mutationLock.current = true;
    setMutatingCard(true);
    return true;
  };
  const endCardMutation = (): void => {
    mutationLock.current = false;
    setMutatingCard(false);
  };
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [startingId, setStartingId] = useState('');
  // State is for rendering; the ref closes the gap between two rapid clicks.
  const startingRef = useRef(false);
  const [previewId, setPreviewId] = useState('');
  const [previewMotion, setPreviewMotion] = useState(false);
  const [hoverMotion, setHoverMotion] = useState('');
  const hoverIntent = useRef<number>();
  const stopHoverMotion = useCallback(() => {
    window.clearTimeout(hoverIntent.current);
    hoverIntent.current = undefined;
    setHoverMotion('');
  }, []);
  useEffect(() => {
    const media = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const stop = () => {
      if (!document.hidden && !media?.matches) return;
      stopHoverMotion();
      setPreviewMotion(false);
    };
    media?.addEventListener?.('change', stop);
    document.addEventListener('visibilitychange', stop);
    return () => {
      window.clearTimeout(hoverIntent.current);
      media?.removeEventListener?.('change', stop);
      document.removeEventListener('visibilitychange', stop);
    };
  }, [stopHoverMotion]);

  function previewArtwork(id: string) {
    stopHoverMotion();
    setPreviewMotion(allowArtworkMotion());
    setPreviewId(id);
  }

  function queueHoverMotion(id: string, pointerType: string) {
    if (pointerType !== 'mouse' || previewId || !allowArtworkMotion()) return;
    stopHoverMotion();
    // A deliberate hover, not a pointer passing over the card on its way elsewhere.
    hoverIntent.current = window.setTimeout(() => {
      if (allowArtworkMotion()) setHoverMotion(id);
    }, 180);
  }
  const previewCharacter = characters.find((character) => character.id === previewId);
  /** 多开场白选择弹窗：非 null 时显示，选完再 startChat(c, index)。 */
  const [greetingPick, setGreetingPick] = useState<DreamCharacter | null>(null);
  /** 组队多选：卡上勾选的角色 id（≥2 才能组队开聊）。 */
  const [pickedIds, setPickedIds] = useState<string[]>([]);
  /** 用户人设（A3）：列表 + 当前选中 id；面板开关 + 正在编辑的人设（null=新建）。 */
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [activePersonaId, setActivePersonaId] = useState('');
  const [personaPanelOpen, setPersonaPanelOpen] = useState(false);
  const [personaEditing, setPersonaEditing] = useState<Persona | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const secondaryActions = useRef<HTMLDetailsElement>(null);
  const [openCardActions, setOpenCardActions] = useState<string | null>(null);
  const runSecondaryAction = (action: () => void) => {
    if (secondaryActions.current) {
      secondaryActions.current.open = false;
      secondaryActions.current.querySelector('summary')?.focus();
    }
    action();
  };

  /* R-03：角色被删除/重置/服务端刷新后，清洗已不存在的勾选，避免
     「已选 N 位角色」虚高、组队按钮可点但实际不足 2 位。 */
  useEffect(() => {
    setPickedIds((prev) => {
      const next = prev.filter((id) => characters.some((c) => c.id === id));
      return next.length === prev.length ? prev : next;
    });
  }, [characters]);

  /* ── 首启：先读本机缓存渲染；再对齐服务端（权威）；空则放内置示例角色 ── */
  useEffect(() => {
    if (!ownerIsCurrent()) return;
    const stored = loadCharacters(ownerId);
    if (stored.length) {
      setCharacters(stored);
    } else if (!hasSeededSamples(ownerId)) {
      const now = Date.now();
      const seeded = SAMPLE_CHARACTERS.map((c) => ({ ...c, createdAt: now, updatedAt: now }));
      setCharacters(seeded);
      saveCharacters(seeded, ownerId);
    } else {
      // 示例已进过体系且本机为空 = 用户主动清空过：不自动复活
      setCharacters([]);
    }
    // 服务端权威对齐：端点可用则覆盖缓存；不可用（404/失败）保留本机缓存，不炸页。
    // 例外：服务端为空列表时不能直接覆盖——后端没有种子数据，首次进入的用户
    // 会被空列表把内置示例卡抹成空白页（真实线上缺陷）。此时分两支：
    //   · 未播种过 → 把内置示例推上服务端（多端一致，下次挂载不再空）；
    //   · 已播种过 → 用户删光了，尊重空列表。
    let cancelled = false;
    void loadCharactersFromServer(api, { cache: false }).then(({ available, items, defaultId: serverDefaultId }) => {
      if (cancelled || !ownerIsCurrent()) return;
      setServerChecked(true);
      if (!available) return;
      if (items.length > 0) {
        markSamplesSeeded(ownerId); // 服务端有卡 = 示例（或用户自己的卡）已进过体系
        setCharacters(items);
        saveCharacters(items, ownerId);
        if (serverDefaultId) setDefaultId(serverDefaultId);
        return;
      }
      if (hasSeededSamples(ownerId)) {
        setCharacters([]);
        saveCharacters([], ownerId);
        return;
      }
      const now = Date.now();
      const seeded = SAMPLE_CHARACTERS.map((c) => ({ ...c, createdAt: now, updatedAt: now }));
      setCharacters(seeded);
      saveCharacters(seeded, ownerId);
      markSamplesSeeded(ownerId);
      for (const c of seeded) void pushCharacterToServer(api, c);
    });
    return () => { cancelled = true; };
  }, [ownerId, ownerIsCurrent]);

  const persist = useCallback((next: DreamCharacter[]) => {
    if (!ownerIsCurrent()) return;
    setCharacters(next);
    saveCharacters(next, ownerId);
  }, [ownerId, ownerIsCurrent]);

  /* ── 用户人设（A3）：首启读列表与当前选中 ── */
  useEffect(() => {
    if (!ownerIsCurrent()) return;
    setPersonas(loadPersonas(ownerId));
    setActivePersonaId(getActivePersona(ownerId)?.id ?? '');
  }, [ownerId, ownerIsCurrent]);

  const persistPersonas = useCallback((next: Persona[]) => {
    if (!ownerIsCurrent()) return;
    setPersonas(next);
    savePersonas(next, ownerId);
  }, [ownerId, ownerIsCurrent]);

  const addPersona = (): void => {
    setPersonaEditing({
      id: newId(),
      name: '',
      identity: '',
      personality: '',
      appearance: '',
      relationship: '',
      description: '',
    });
  };

  const savePersonaDraft = (): void => {
    if (!ownerIsCurrent()) return;
    if (!personaEditing) return;
    const name = personaEditing.name.trim();
    if (!name) {
      addToast(t('先给人设起个名字'), 'warning');
      return;
    }
    // 兼容保留的 description 镜像 identity（旧引用不断链；两者语义相同）。
    const clean: Persona = { ...personaEditing, name, description: personaEditing.identity };
    const exists = personas.some((p) => p.id === clean.id);
    persistPersonas(exists ? personas.map((p) => (p.id === clean.id ? clean : p)) : [clean, ...personas]);
    setPersonaEditing(null);
    addToast(t('人设已保存'));
  };

  const removePersona = (p: Persona): void => {
    // 先关人设面板再弹确认：ConfirmDialog 与 Modal 各自监听 document Escape，
    // 同时打开会两层一起关/焦点互抢。关面板不丢数据（列表已持久化）。
    setPersonaPanelOpen(false);
    setConfirmState({
      title: t('删除人设'),
      message: t('确定删除「{{name}}」这个人设吗？', { name: p.name }),
      confirmText: t('删除'),
      danger: true,
      onConfirm: () => {
        if (!ownerIsCurrent()) return;
        persistPersonas(personas.filter((item) => item.id !== p.id));
        if (activePersonaId === p.id) {
          setActivePersonaId('');
          setActivePersona('', ownerId);
        }
        setConfirmState(null);
        addToast(t('人设已删除'));
      },
    });
  };

  const choosePersona = (id: string): void => {
    if (!ownerIsCurrent()) return;
    const next = activePersonaId === id ? '' : id;
    setActivePersonaId(next);
    setActivePersona(next, ownerId);
  };

  const tags = useMemo(() => collectTags(characters), [characters]);
  const visible = useMemo(() => {
    let list = filterCharacters(characters, query, activeTag);
    if (roleGender !== 'all') list = list.filter((c) => getSampleCharacterGender(c.id) === roleGender);
    if (onlyFavorites) list = filterFavorites(list);
    // 默认角色置顶（其余保持原序）
    if (defaultId) {
      list = [...list].sort((a, b) => (b.id === defaultId ? 1 : 0) - (a.id === defaultId ? 1 : 0));
    }
    return list;
  }, [characters, query, activeTag, roleGender, onlyFavorites, defaultId]);

  const columns = useGalleryColumns();
  const gridStyle = { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` };
  const gallery = useMemo(() => {
    if (query.trim() || activeTag || onlyFavorites || roleGender !== 'all') {
      return orderFirstGalleryRow(visible, columns);
    }
    const byId = new Map(visible.map((character) => [character.id, character]));
    const featured = GALLERY_PAIRS.flat().flatMap((id) => {
      const character = byId.get(id);
      if (!character) return [];
      byId.delete(id);
      return [character];
    });
    return orderFirstGalleryRow(visible, columns, [...featured, ...byId.values()]);
  }, [visible, columns, query, activeTag, onlyFavorites, roleGender]);

  /* ── 卡片管理（A6）：收藏 / 复制 / 设为默认 ── */
  const onToggleFavorite = (c: DreamCharacter): void => {
    if (!ownerIsCurrent() || mutationLock.current) return;
    const next = toggleFavorite(characters, c.id);
    persist(next);
    // 落服务端：否则下次挂载 loadCharactersFromServer 覆盖本地，收藏丢失。
    const updated = next.find((item) => item.id === c.id);
    if (updated) void pushCharacterToServer(api, updated);
  };

  const duplicate = (c: DreamCharacter): void => {
    if (!ownerIsCurrent() || mutationLock.current) return;
    const copy = duplicateCharacter(c);
    persist([copy, ...characters]);
    void pushCharacterToServer(api, copy);
    addToast(t('已复制角色'));
  };

  const setDefault = (c: DreamCharacter): void => {
    if (!ownerIsCurrent() || mutationLock.current) return;
    setDefaultId(c.id);
    void setDefaultOnServer(api, c.id);
    addToast(t('已设为默认角色'));
  };

  /* ── 新建 / 编辑 ── */
  const openCreate = (): void => {
    draftCardId.current = undefined;
    setEditing(null);
    setForm({ ...EMPTY_FORM });
    setModalOpen(true);
  };

  const openEdit = (c: DreamCharacter): void => {
    setEditing(c);
    setForm({
      name: c.name,
      avatar: c.avatar,
      tagline: c.tagline,
      description: c.description,
      personality: c.personality,
      scenario: c.scenario,
      firstMessage: c.firstMessage,
      exampleDialogue: c.exampleDialogue,
      systemPrompt: c.systemPrompt,
      tags: c.tags,
      alternateGreetings: c.alternateGreetings,
      characterBook: c.characterBook,
      postHistoryInstructions: c.postHistoryInstructions,
      creatorNotes: c.creatorNotes,
      creator: c.creator,
      characterVersion: c.characterVersion,
      groupOnlyGreetings: c.groupOnlyGreetings,
      ...(c.nickname !== undefined ? { nickname: c.nickname } : {}),
      ...(c.depthPrompt ? { depthPrompt: c.depthPrompt } : {}),
      talkativeness: c.talkativeness,
      favorite: c.favorite,
      ...(c.extensions ? { extensions: c.extensions } : {}),
      ...(c.cardExtras ? { cardExtras: c.cardExtras } : {}),
    });
    setModalOpen(true);
  };

  /* ── 世界书（折叠区）条目编辑：改的都是 form.characterBook.entries ── */
  const loreEntries = form.characterBook?.entries ?? [];
  const setLoreEntries = (entries: LoreEntry[]): void => {
    const book: CharacterBook = { ...(form.characterBook ?? {}), entries };
    setForm({ ...form, characterBook: entries.length ? book : undefined });
  };
  const addLore = (): void => {
    setLoreEntries([
      ...loreEntries,
      {
        keys: [],
        secondary_keys: [],
        content: '',
        enabled: true,
        insertion_order: 100,
        case_sensitive: false,
        constant: false,
        selective: true,
        position: 'before_char',
      },
    ]);
  };
  const patchLore = (index: number, patch: Partial<LoreEntry>): void => {
    setLoreEntries(loreEntries.map((entry, i) => (i === index ? { ...entry, ...patch } : entry)));
  };
  const removeLore = (index: number): void => {
    setLoreEntries(loreEntries.filter((_, i) => i !== index));
  };

  const submit = async (): Promise<void> => {
    if (!ownerIsCurrent() || !serverChecked) return;
    const name = form.name.trim();
    if (!name) {
      addToast(t('先给角色起个名字'), 'warning');
      return;
    }
    if (!beginCardMutation()) return;
    const now = Date.now();
    const payload = normalizeCharacter({
      ...form,
      name,
      id: editing?.id ?? (draftCardId.current ??= newId()),
      createdAt: editing?.createdAt ?? now,
      updatedAt: now,
    });
    const next = editing
      ? characters.map((c) => (c.id === editing.id ? payload : c))
      : [payload, ...characters];
    try {
      const confirmed = await pushCharacterToServer(api, payload);
      if (!ownerIsCurrent()) return;
      if (!confirmed) {
        addToast(t('保存失败，草稿已保留'), 'error');
        return;
      }
      persist(next);
      setModalOpen(false);
      addToast(editing ? t('角色已保存') : t('角色已创建'));
    } finally {
      endCardMutation();
    }
  };

  const remove = (c: DreamCharacter): void => {
    setConfirmState({
      title: t('删除角色'),
      message: t('确定删除「{{name}}」吗？已开过的对话不会一起删。', { name: c.name }),
      confirmText: t('删除'),
      danger: true,
      onConfirm: async () => {
        if (!ownerIsCurrent() || !serverChecked || !beginCardMutation()) return;
        try {
          const confirmed = await deleteCharacterOnServer(api, c.id);
          if (!ownerIsCurrent()) return;
          if (!confirmed) throw new Error(t('删除失败'));
          persist(characters.filter((item) => item.id !== c.id));
          setConfirmState(null);
          addToast(t('角色已删除'));
        } finally {
          endCardMutation();
        }
      },
    });
  };

  /* ── 开始对话 ── */
  /** 卡片勾选（组队多选；勾满即可「组队开聊」）。 */
  const togglePick = (id: string): void => {
    setPickedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  /** 开始对话：有多开场白时先弹选择。`forcePicker` = 「重开一条线」入口，
   *  没有备用开场白也要弹（让用户明确选一条线重启，而不是直接进）。 */
  const beginChat = (c: DreamCharacter, forcePicker = false): void => {
    if (startingRef.current) return;
    if (forcePicker || c.alternateGreetings.length > 0) {
      setGreetingPick(c);
      return;
    }
    void startChat(c, 0);
  };

  const startChat = async (c: DreamCharacter, greetingIndex = 0): Promise<void> => {
    if (startingRef.current) return;
    startingRef.current = true;
    setStartingId(c.id);
    setGreetingPick(null);
    try {
      await launchChat([c], composeSystemPrompt(c), pickGreeting(c, greetingIndex), c.name);
    } finally {
      startingRef.current = false;
      setStartingId('');
    }
  };

  /** 组队开聊：≥2 角色合成群聊提示词，开场白每人一段（带【名】前缀）。 */
  const startGroupChat = async (): Promise<void> => {
    const picked = characters.filter((c) => pickedIds.includes(c.id));
    if (startingRef.current) return;
    if (picked.length < 2) {
      // R-03：勾选的角色已被删除/重置时不再静默 return，明确提示。
      addToast(t('请至少选择 2 位角色'), 'warning');
      return;
    }
    const submittedSelection = pickedIds;
    startingRef.current = true;
    setStartingId('group');
    try {
      const title = t('群聊：{{names}}', { names: picked.map((c) => c.name).join('、') });
      const created = await launchChat(picked, composeGroupSystemPrompt(picked), buildGroupGreeting(picked), title);
      if (created) {
        // 只清空本次提交的勾选；请求期间重新勾选或取消的结果属于用户的新选择。
        setPickedIds((current) => (current === submittedSelection ? [] : current));
      }
    } finally {
      startingRef.current = false;
      setStartingId('');
    }
  };

  /** 建会话 → 写开场白 → 写会话级绑定 → 打开梦境内对话。单角色与群聊共用。 */
  const launchChat = async (
    cast: DreamCharacter[],
    prompt: string,
    greeting: string,
    title: string,
  ): Promise<boolean> => {
    let sessionId = '';
    if (!ownerIsCurrent()) return false;
    try {
      const created = await api.createChatSession({ title, dreamland_character_ids: cast.map((c) => c.id) });
      if (!ownerIsCurrent()) return false;
      sessionId = created.success !== false && created.data?.user_id === ownerId ? created.data.id : '';
    } catch {
      if (ownerIsCurrent()) addToast(t('会话创建失败，请稍后重试'), 'error');
      return false;
    }
    if (!sessionId) {
      addToast(t('会话创建失败，请稍后重试'), 'error');
      return false;
    }
    try {
      const saved = await api.replaceChatMessages(sessionId, [{ role: 'assistant', content: greeting }], false);
      if (saved.success === false) throw new Error('Dreamland greeting not saved');
    } catch {
      if (ownerIsCurrent()) addToast(t('开场白未保存。角色已选定，你仍可开始聊天。'), 'error');
    }
    if (!ownerIsCurrent()) return false;
    const persisted = saveSessionBinding({
      sessionId,
      ownerId,
      characters: cast.map((c) => ({ id: c.id, name: c.name, avatar: c.avatar })),
      characterIds: cast.map((c) => c.id),
      systemPrompt: prompt,
      updatedAt: Date.now(),
    });
    if (!persisted) addToast(t('此设备无法保存角色缓存，将直接读取会话角色。'));
    if (galleryMounted.current) navigate(`/dreamland/conversation/${encodeURIComponent(sessionId)}`);
    return true;
  };

  /* ── 导入 / 导出 ── */
  /** 触发浏览器下载（挂 DOM + 延迟 revoke，老 Firefox 需要）。 */
  const triggerDownload = (blob: Blob, filename: string): void => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  /** Canvas 现画 400×600 底图（背景 + emoji/首字 + 名字），失败回落 JSON。 */
  const renderCardPng = (c: DreamCharacter): Promise<Blob> => new Promise((resolve, reject) => {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 400;
      canvas.height = 600;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('no 2d context');
      ctx.fillStyle = '#1f2430';
      ctx.fillRect(0, 0, 400, 600);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const avatar = c.avatar.trim();
      if (avatar && !/^(https?:|data:|\/)/.test(avatar)) {
        ctx.font = '140px system-ui, "Segoe UI Emoji", sans-serif';
        ctx.fillText(avatar, 200, 240);
      } else {
        ctx.fillStyle = '#e8eaed';
        ctx.font = '160px system-ui, sans-serif';
        ctx.fillText((c.name || '?').slice(0, 1), 200, 240);
      }
      ctx.fillStyle = '#e8eaed';
      ctx.font = 'bold 34px system-ui, sans-serif';
      ctx.fillText(c.name || '角色', 200, 420);
      if (c.tagline) {
        ctx.fillStyle = '#9aa4b2';
        ctx.font = '18px system-ui, sans-serif';
        ctx.fillText(c.tagline.slice(0, 24), 200, 470);
      }
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('toBlob returned null'));
      }, 'image/png');
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });

  const exportCard = async (c: DreamCharacter, format: 'json' | 'png' = 'json'): Promise<void> => {
    const safeName = (c.name || 'character').replace(/[\\/:*?"<>|]+/g, '_');
    const cardJson = JSON.stringify(toCharacterCardV2(c), null, 2);
    if (format === 'json') {
      try {
        triggerDownload(new Blob([cardJson], { type: 'application/json' }), `${safeName}.json`);
        addToast(t('角色卡已导出'));
      } catch {
        addToast(t('导出失败'), 'error');
      }
      return;
    }
    // PNG：Canvas 底图 → writeCardToPng 嵌 chara；失败回落 JSON
    try {
      const imageBlob = await renderCardPng(c);
      const imageBuf = new Uint8Array(await imageBlob.arrayBuffer());
      const out = writeCardToPng(imageBuf, JSON.stringify(toCharacterCardV2(c)));
      triggerDownload(new Blob([out.buffer as ArrayBuffer], { type: 'image/png' }), `${safeName}.png`);
      addToast(t('角色卡已导出'));
    } catch {
      addToast(t('PNG 导出失败，已回退为 JSON'), 'warning');
      try {
        triggerDownload(new Blob([cardJson], { type: 'application/json' }), `${safeName}.json`);
      } catch {
        addToast(t('导出失败'), 'error');
      }
    }
  };

  /** 解析单个文件 → 角色卡数组（CHARX 走 zip、PNG 走 chunk、其余走 JSON；都支持单卡/数组）。 */
  const parseFile = async (file: File): Promise<{ cards: DreamCharacter[]; error?: 'json' | 'format' }> => {
    if (isCharx(file.name, file.type)) {
      const buf = new Uint8Array(await file.arrayBuffer());
      const raw = await readCardFromCharx(buf);
      if (raw === null) return { cards: [], error: 'format' };
      const card = fromCharacterCard(raw);
      return card ? { cards: [card], error: undefined } : { cards: [], error: 'format' };
    }
    const isPng = file.type === 'image/png' || /\.png$/i.test(file.name);
    if (isPng) {
      const buf = new Uint8Array(await file.arrayBuffer());
      const raw = readCardFromPng(buf);
      if (raw === null) return { cards: [], error: 'format' };
      const card = fromCharacterCard(raw);
      return card ? { cards: [card], error: undefined } : { cards: [], error: 'format' };
    }
    let text: string;
    try {
      text = await file.text();
    } catch {
      return { cards: [], error: 'json' };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch {
      return { cards: [], error: 'json' };
    }
    const list = Array.isArray(raw) ? raw : [raw];
    const cards = list.map(fromCharacterCard).filter((c): c is DreamCharacter => c !== null);
    return cards.length ? { cards, error: undefined } : { cards: [], error: 'format' };
  };

  /** 批量导入：多文件逐张解析，同 id 覆盖，合并进现有卡库。 */
  const importFiles = async (files: File[]): Promise<void> => {
    if (!files.length || !ownerIsCurrent()) return;
    let imported = 0;
    let sawJsonError = false;
    let sawFormatError = false;
    /** 本次导入的卡（仅新增/覆盖的，不推整个列表）。 */
    const importedCards: DreamCharacter[] = [];
    for (const file of files) {
      try {
        const { cards, error } = await parseFile(file);
        if (error === 'json') sawJsonError = true;
        else if (error === 'format') sawFormatError = true;
        for (const card of cards) {
          importedCards.push(card);
          imported += 1;
        }
      } catch {
        sawFormatError = true;
      }
    }
    // Parsing a user file is asynchronous. Never submit old-account cards
    // with the current request client's new login credentials.
    if (!ownerIsCurrent()) return;
    if (imported) await writeImportedCards(importedCards);
    if (!imported && sawJsonError) addToast(t('文件不是合法的 JSON'), 'error');
    else if (!imported && sawFormatError) {
      addToast(t('没认出角色卡格式（支持 character card v2/v3 的 JSON、PNG 或 CHARX）'), 'error');
    }
  };

  const writeImportedCards = async (cards: DreamCharacter[]): Promise<void> => {
    if (!ownerIsCurrent()) return;
    if (!serverChecked || !beginCardMutation()) {
      setFailedImports((current) => [...new Map([...current, ...cards].map((c) => [c.id, c])).values()]);
      return;
    }
    try {
      const confirmed = new Map(characters.map((c) => [c.id, c]));
      const results = new Map<string, DreamCharacter | null>();
      let count = 0;
      for (const c of new Map(cards.map((card) => [card.id, card])).values()) {
        if (!ownerIsCurrent()) return;
        if (await pushCharacterToServer(api, c)) {
          confirmed.set(c.id, c);
          results.set(c.id, null);
          count += 1;
        } else {
          results.set(c.id, c);
        }
      }
      if (!ownerIsCurrent()) return;
      if (count > 0) {
        persist([...confirmed.values()]);
        addToast(t('已导入 {{n}} 个角色', { n: count }));
      }
      setFailedImports((current) => {
        const pending = new Map(current.map((c) => [c.id, c]));
        for (const [id, card] of results) {
          if (card) pending.set(id, card);
          else pending.delete(id);
        }
        return [...pending.values()];
      });
      if (count < results.size) addToast(t('部分失败'), 'error');
    } finally {
      endCardMutation();
    }
  };

  const importCards = (event: React.ChangeEvent<HTMLInputElement>): void => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    void importFiles(files);
  };

  /** 整页拖拽导入：PNG / JSON 卡拖进来即导入。 */
  const [dragging, setDragging] = useState(false);
  const onDrop = (event: React.DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    setDragging(false);
    const files = Array.from(event.dataTransfer.files ?? []);
    if (files.length) void importFiles(files);
  };

  const missingSamples = useMemo(() => missingSampleCharacters(characters), [characters]);
  const addMissingSamples = (): void => {
    if (!ownerIsCurrent() || mutationLock.current) return;
    if (missingSamples.length === 0) return;
    const now = Date.now();
    const added = missingSamples.map((card) => ({ ...card, createdAt: now, updatedAt: now }));
    persist([...characters, ...added]);
    markSamplesSeeded(ownerId);
    for (const card of added) void pushCharacterToServer(api, card);
    addToast(t('已补齐内置角色'));
  };

  return (
    <div
      className={`dreamland-page${dragging ? ' is-dragging' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDragging(false); }}
      onDrop={onDrop}
    >
      <PageHeader
        title={t('心动梦境')}
        subtitle={t('挑一个角色，开始一段对话')}
        actions={
          <div className="dreamland-header-actions">
            <Button variant="outline" onClick={() => { setHistory(null); setHistoryOpen(true); }}>
              <History size={16} aria-hidden="true" /> {t('最近对话')}
            </Button>
            <details
              className="dreamland-extra-actions"
              ref={secondaryActions}
              onBlur={(event) => {
                if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) {
                  event.currentTarget.open = false;
                }
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Escape' || !event.currentTarget.open) return;
                event.stopPropagation();
                event.currentTarget.open = false;
                event.currentTarget.querySelector('summary')?.focus();
              }}
            >
              <summary className="btn btn-outline">
                <MoreHorizontal size={16} aria-hidden="true" /> {t('角色管理')}
              </summary>
              <div className="dreamland-extra-actions-panel">
                <Button variant="ghost" onClick={() => runSecondaryAction(openCreate)}>
                  <Plus size={16} aria-hidden="true" /> {t('新建角色')}
                </Button>
                <Button variant="ghost" onClick={() => runSecondaryAction(() => setPersonaPanelOpen(true))}>
                  <UserRound size={16} aria-hidden="true" /> {t('我的人设')}
                </Button>
                <Button variant="ghost" onClick={() => runSecondaryAction(() => fileRef.current?.click())}>
                  <Upload size={16} aria-hidden="true" /> {t('导入角色卡')}
                </Button>
                {serverChecked && missingSamples.length > 0 && (
                  <Button variant="ghost" onClick={() => runSecondaryAction(addMissingSamples)}>
                    {t('补齐内置角色')}
                  </Button>
                )}
              </div>
            </details>
          </div>
        }
      />
      <input
        ref={fileRef}
        type="file"
        accept="application/json,.json,image/png,.png,.charx,application/zip"
        multiple
        hidden
        onChange={importCards}
      />
      {dragging && (
        <div className="dreamland-dropzone" aria-hidden="true">
          {t('松开导入角色卡（JSON、PNG 或 CHARX，可多选）')}
        </div>
      )}

      <FilterDisclosure
        onResetAdvanced={() => {
          setActiveTag('');
          setRoleGender('all');
          setOnlyFavorites(false);
        }}
        defaultOpen={false}
        activeCount={activeFilters}
        panelClassName="dreamland-filter-panel"
        primary={
          <div className="dreamland-search">
            <Search size={16} className="dreamland-search-icon" />
            <div className="form-group">
              <input
                className="form-input"
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('搜索角色、人设或标签')}
                aria-label={t('搜索角色')}
              />
            </div>
          </div>
        }
      >
        <div className="dreamland-tags" role="group" aria-label={t('角色性别')}>
          {ROLE_GENDERS.map((gender) => {
            const label = gender === 'all' ? t('全部') : gender === 'female' ? t('女角色') : t('男角色');
            return (
              <button
                key={gender}
                type="button"
                className={`dreamland-tag${roleGender === gender ? ' is-active' : ''}`}
                aria-pressed={roleGender === gender}
                onClick={() => setRoleGender(gender)}
              >
                {label}
              </button>
            );
          })}
        </div>
        <div className="dreamland-tags" role="group" aria-label={t('标签')}>
          <button
            type="button"
            className={`dreamland-tag${activeTag ? '' : ' is-active'}`}
            aria-pressed={!activeTag}
            onClick={() => setActiveTag('')}
          >
            {t('全部')}
          </button>
          {tags.map((tag) => (
            <button
              key={tag}
              type="button"
              className={`dreamland-tag${activeTag === tag ? ' is-active' : ''}`}
              aria-pressed={activeTag === tag}
              onClick={() => setActiveTag(activeTag === tag ? '' : tag)}
            >
              {tag}
            </button>
          ))}
        </div>
        <button
          type="button"
          className={`dreamland-fav-toggle${onlyFavorites ? ' is-active' : ''}`}
          onClick={() => setOnlyFavorites((v) => !v)}
          aria-pressed={onlyFavorites}
          title={t('只看收藏')}
        >
          <Star size={14} fill={onlyFavorites ? 'currentColor' : 'none'} /> {t('只看收藏')}
        </button>
      </FilterDisclosure>

      {/* 组队多选条：勾了人出现；≥2 才能开聊 */}
      {pickedIds.length > 0 && (
        <div className="dreamland-pickbar">
          <span>
            <Users size={14} /> {t('已选 {{n}} 位角色', { n: pickedIds.length })}
          </span>
          <div className="dreamland-pickbar-actions">
            <Button variant="outline" onClick={() => setPickedIds([])}>
              {t('取消选择')}
            </Button>
            <Button onClick={() => void startGroupChat()} disabled={pickedIds.length < 2 || Boolean(startingId)}>
              <Users size={16} /> {t('组队开聊')}
            </Button>
          </div>
        </div>
      )}

      {failedImports.length > 0 && (
        <Button variant="outline" disabled={mutatingCard || !serverChecked} onClick={() => void writeImportedCards(failedImports)}>
          {t('部分失败')} · {t('重试')} ({failedImports.length})
        </Button>
      )}
      {!serverChecked && characters.length === 0 ? (
        <div className="dreamland-grid" style={gridStyle} role="status" aria-busy="true" aria-label={t('加载角色中…')}>
          {Array.from({ length: 6 }, (_, i) => (
            <div className="dreamland-card" key={i} aria-hidden="true">
              <Skeleton height={140} radius="12px" />
              <Skeleton height={16} width="60%" style={{ marginTop: 12 }} />
              <Skeleton height={12} width="90%" style={{ marginTop: 8 }} />
              <Skeleton height={12} width="75%" style={{ marginTop: 6 }} />
            </div>
          ))}
        </div>
      ) : visible.length === 0 ? (
        <EmptyState
          variant="guide"
          icon={<Sparkles size={40} strokeWidth={1.6} aria-hidden="true" />}
          title={characters.length ? t('没有匹配的角色') : t('还没有角色')}
          hint={characters.length ? t('换个关键词，或清除筛选。') : t('添加示例，或在角色管理中创建和导入。')}
          action={characters.length ? (
            <Button onClick={clearFilters}>{t('清除筛选')}</Button>
          ) : (
            <Button onClick={addMissingSamples}>{t('添加示例角色')}</Button>
          )}
        />
      ) : (
        <div className="dreamland-grid" style={gridStyle}>
          {gallery.map((c, index) => {
            const picked = pickedIds.includes(c.id);
            const stockArtwork = Boolean(getSampleCharacterArtwork(c));
            return (
              <article
                key={c.id}
                className={`dreamland-card${picked ? ' is-picked' : ''}${c.favorite ? ' is-fav' : ''}`}
              >
                {/* 组队多选：左上角浮动（不与头像抢布局位） */}
                <button
                  type="button"
                  className={`dreamland-pick${picked ? ' is-on' : ''}`}
                  onClick={(e) => { e.stopPropagation(); togglePick(c.id); }}
                  title={picked ? t('移出群聊') : t('选入群聊')}
                  aria-label={t('群聊角色：{{name}}', { name: c.name })}
                  aria-pressed={picked}
                >
                  {picked ? <Check size={13} /> : <Users size={13} />}
                </button>

                <header className="dreamland-card-head">
                  <button
                    type="button"
                    className="dreamland-card-open"
                    onClick={() => previewArtwork(c.id)}
                    data-stock-artwork={stockArtwork || undefined}
                    onPointerEnter={(event) => { if (stockArtwork) queueHoverMotion(c.id, event.pointerType); }}
                    onPointerLeave={stopHoverMotion}
                    aria-haspopup="dialog"
                    aria-label={t('预览角色：{{name}}', { name: c.name })}
                  >
                    <DreamlandArtwork character={c} eager={index === 0}
                      motion={!previewId && hoverMotion === c.id} />
                    <span className="dreamland-preview-badge" aria-hidden="true">
                      <Expand size={14} /> {t('角色预览')}
                    </span>
                  </button>
                  {/* 收藏星：右上角角标 */}
                  <button
                    type="button"
                    className={`dreamland-star${c.favorite ? ' is-on' : ''}`}
                    onClick={(e) => { e.stopPropagation(); onToggleFavorite(c); }}
                    title={c.favorite ? t('取消收藏') : t('收藏')}
                    aria-label={c.favorite ? t('取消收藏') : t('收藏')}
                    aria-pressed={c.favorite}
                  >
                    <Star size={16} fill={c.favorite ? 'currentColor' : 'none'} />
                  </button>
                </header>

                <div className="dreamland-card-title">
                  <h3>
                    {c.name}
                    {c.id === defaultId && <span className="dreamland-default-badge">{t('默认')}</span>}
                  </h3>
                  {c.tagline && <p>{c.tagline}</p>}
                </div>

                {c.description && <p className="dreamland-card-desc">{c.description}</p>}

                {c.tags.length > 0 && (
                  <div className="dreamland-card-tags">
                    {c.tags.slice(0, 3).map((tag) => (
                      <Badge key={tag}>{tag}</Badge>
                    ))}
                    {c.tags.length > 3 && <span>+{c.tags.length - 3}</span>}
                  </div>
                )}

                <footer className="dreamland-card-actions">
                  <Button onClick={() => beginChat(c)} disabled={Boolean(startingId)}>
                    <MessageCircle size={16} /> {startingId === c.id ? t('正在进入…') : t('开始对话')}
                  </Button>

                  <div className="dreamland-card-actions-more"
                    onBlur={(event) => {
                      if (!event.currentTarget.contains(event.relatedTarget)) {
                        setOpenCardActions((current) => current === c.id ? null : current);
                      }
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== 'Escape' || openCardActions !== c.id) return;
                      event.stopPropagation();
                      event.currentTarget.querySelector('button')?.focus();
                      setOpenCardActions(null);
                    }}>
                    <button
                      type="button"
                      className="dreamland-icon-btn"
                      aria-label={t('更多操作')}
                      aria-expanded={openCardActions === c.id}
                      onClick={() => setOpenCardActions((current) => current === c.id ? null : c.id)}
                    >
                      <MoreHorizontal size={18} aria-hidden="true" />
                    </button>
                    {openCardActions === c.id && (
                      <div className="dreamland-card-menu" onClick={(event) => {
                        if (!(event.target instanceof Element) || !event.target.closest('button:not(:disabled)')) return;
                        event.currentTarget.parentElement?.querySelector('button')?.focus();
                        setOpenCardActions(null);
                      }}>
                        <Button variant="ghost" onClick={() => beginChat(c, true)} disabled={Boolean(startingId)}>
                          <RotateCcw size={16} aria-hidden="true" />{t('重开一条线：新会话 + 选一条开场白')}
                        </Button>
                        <Button variant="ghost" onClick={() => openEdit(c)}>
                          <Pencil size={16} aria-hidden="true" />{t('编辑')}
                        </Button>
                        <Button variant="ghost" onClick={() => void exportCard(c, 'json')}>
                          <Download size={16} aria-hidden="true" />{t('导出 JSON 角色卡')}
                        </Button>
                        <Button variant="ghost" onClick={() => void exportCard(c, 'png')}>
                          <FileImage size={16} aria-hidden="true" />{t('导出 PNG 角色卡')}
                        </Button>
                        <Button variant="ghost" onClick={() => duplicate(c)}>
                          <Copy size={16} aria-hidden="true" />{t('复制角色')}
                        </Button>
                        {c.id !== defaultId && (
                          <Button variant="ghost" onClick={() => setDefault(c)}>
                            <Pin size={16} aria-hidden="true" />{t('设为默认角色')}
                          </Button>
                        )}
                        <Button variant="ghost" className="is-danger" onClick={() => remove(c)}>
                          <Trash2 size={16} aria-hidden="true" />{t('删除')}
                        </Button>
                      </div>
                    )}
                  </div>
                </footer>
              </article>
            );
          })}
        </div>
      )}

      <Modal
        open={Boolean(previewCharacter)}
        onClose={() => setPreviewId('')}
        title={previewCharacter?.name}
        size="lg"
        footer={previewCharacter && (
          <Button
            disabled={Boolean(startingId)}
            onClick={() => {
              setPreviewId('');
              beginChat(previewCharacter);
            }}
          >
            <MessageCircle size={16} /> {t('开始对话')}
          </Button>
        )}
      >
        {previewCharacter && (
          <div className="dreamland-character-preview">
            <div className="dreamland-character-stage">
              <DreamlandArtwork character={previewCharacter} preview motion={previewMotion} />
            </div>
            <div className="dreamland-character-story">
              {previewCharacter.tagline && <p className="dreamland-preview-tagline">{previewCharacter.tagline}</p>}
              {previewCharacter.scenario && <p className="dreamland-preview-scenario">{previewCharacter.scenario}</p>}
              {previewCharacter.firstMessage && (
                <blockquote className="dreamland-preview-greeting">{previewCharacter.firstMessage}</blockquote>
              )}
            </div>
          </div>
        )}
      </Modal>

      <Modal
        open={modalOpen}
        onClose={() => { if (!mutationLock.current) setModalOpen(false); }}
        closeOnOverlayClick={false}
        title={editing ? t('编辑角色') : t('新建角色')}
        size="lg"
        footer={
          <>
            <Button variant="outline" disabled={mutatingCard} onClick={() => setModalOpen(false)}>
              {t('取消')}
            </Button>
            <Button disabled={mutatingCard || !serverChecked} onClick={() => void submit()}>{t('保存')}</Button>
          </>
        }
      >
        <div className="dreamland-form">
          <div className="dreamland-form-row">
            <label className="dreamland-field dreamland-field-sm">
              <span>{t('名字')}</span>
              <Input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder={t('例如：温言')}
                autoFocus
              />
            </label>
            <label className="dreamland-field dreamland-field-sm">
              <span>{t('头像')}</span>
              <Input
                value={form.avatar}
                onChange={(e) => setForm({ ...form, avatar: e.target.value })}
                placeholder={t('emoji 或图片链接')}
              />
            </label>
          </div>
          <label className="dreamland-field">
            <span>{t('一句话人设')}</span>
            <Input
              value={form.tagline}
              onChange={(e) => setForm({ ...form, tagline: e.target.value })}
              placeholder={t('卡片上显示，方便一眼挑人')}
            />
          </label>
          <label className="dreamland-field">
            <span>{t('角色设定')}</span>
            <Textarea
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              rows={4}
              placeholder={t('他是谁、做什么的、和你什么关系。写得越具体，演得越像。')}
            />
          </label>
          <div className="dreamland-form-row">
            <label className="dreamland-field">
              <span>{t('性格')}</span>
              <Textarea
                value={form.personality}
                onChange={(e) => setForm({ ...form, personality: e.target.value })}
                rows={3}
                placeholder={t('说话方式、习惯动作、底线')}
              />
            </label>
            <div className="dreamland-field">
            <label className="dreamland-field">
              <span>{t('场景')}</span>
              <Textarea
                value={form.scenario}
                onChange={(e) => setForm({ ...form, scenario: e.target.value })}
                rows={3}
                placeholder={t('你们在哪里、正在发生什么')}
              />
            </label>
              <details className="dreamland-scenario-prompts">
                <summary>{t('从提示词库选场景模板')}</summary>
                <PersonalPromptPicker scenario onInsert={text => setForm(current => ({
                  ...current, scenario: insertSuggestion(current.scenario, text),
                }))} />
              </details>
            </div>
          </div>
          <label className="dreamland-field">
            <span>{t('开场白')}</span>
            <Textarea
              value={form.firstMessage}
              onChange={(e) => setForm({ ...form, firstMessage: e.target.value })}
              rows={3}
              placeholder={t('进入对话时角色说的第一句话，动作可以写在括号里')}
            />
          </label>
          {/* 备用开场白：重开一条线时可选（v2 alternate_greetings） */}
          <div className="dreamland-field">
            <span>{t('备用开场白')}</span>
            <div className="dreamland-alt-list">
              {form.alternateGreetings.map((greeting, index) => (
                <div className="dreamland-alt-item" key={index}>
                  <Textarea
                    value={greeting}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        alternateGreetings: form.alternateGreetings.map((g, i) => (i === index ? e.target.value : g)),
                      })
                    }
                    rows={2}
                    placeholder={t('另一条开场白，重开一条线时可选用')}
                    aria-label={t('备用开场白')}
                  />
                  <button
                    type="button"
                    className="dreamland-lore-remove"
                    onClick={() =>
                      setForm({ ...form, alternateGreetings: form.alternateGreetings.filter((_, i) => i !== index) })
                    }
                    title={t('删除开场白')}
                    aria-label={t('删除开场白')}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
              <Button
                variant="outline"
                type="button"
                onClick={() => setForm({ ...form, alternateGreetings: [...form.alternateGreetings, ''] })}
              >
                <Plus size={16} /> {t('添加备用开场白')}
              </Button>
            </div>
          </div>
          {/* 群聊专用开场白（v3 group_only_greetings）：群聊开局优先取首条 */}
          <div className="dreamland-field">
            <span>{t('群聊专用开场白')}</span>
            <div className="dreamland-alt-list">
              {form.groupOnlyGreetings.map((greeting, index) => (
                <div className="dreamland-alt-item" key={index}>
                  <Textarea
                    value={greeting}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        groupOnlyGreetings: form.groupOnlyGreetings.map((g, i) => (i === index ? e.target.value : g)),
                      })
                    }
                    rows={2}
                    placeholder={t('只在群聊里使用的开场白，群聊开局时优先取第一条')}
                    aria-label={t('群聊专用开场白')}
                  />
                  <button
                    type="button"
                    className="dreamland-lore-remove"
                    onClick={() =>
                      setForm({ ...form, groupOnlyGreetings: form.groupOnlyGreetings.filter((_, i) => i !== index) })
                    }
                    title={t('删除开场白')}
                    aria-label={t('删除开场白')}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
              <Button
                variant="outline"
                type="button"
                onClick={() => setForm({ ...form, groupOnlyGreetings: [...form.groupOnlyGreetings, ''] })}
              >
                <Plus size={16} /> {t('添加群聊开场白')}
              </Button>
            </div>
          </div>
          <div className="dreamland-form-row">
            <label className="dreamland-field dreamland-field-sm">
              <span>{t('昵称（可选）')}</span>
              <Input
                value={form.nickname ?? ''}
                onChange={(e) => setForm({ ...form, nickname: e.target.value || undefined })}
                placeholder={t('群聊里用这个称呼代替角色名')}
              />
            </label>
            <label className="dreamland-field dreamland-field-sm">
              <span>{t('发言倾向')}</span>
              <div className="dreamland-slider-row">
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={form.talkativeness}
                  onChange={(e) => setForm({ ...form, talkativeness: Number(e.target.value) })}
                  className="dreamland-slider"
                  aria-label={t('发言倾向')}
                />
                <span className="dreamland-slider-value">{form.talkativeness.toFixed(2)}</span>
              </div>
            </label>
          </div>
          <label className="dreamland-field">
            <span>{t('示例对话')}</span>
            <Textarea
              value={form.exampleDialogue}
              onChange={(e) => setForm({ ...form, exampleDialogue: e.target.value })}
              rows={4}
              placeholder={t('{{user}}: … / {{char}}: … 按这个格式写几轮，能定住语气')}
            />
          </label>
          <label className="dreamland-field">
            <span>{t('附加要求（可选）')}</span>
            <Textarea
              value={form.systemPrompt}
              onChange={(e) => setForm({ ...form, systemPrompt: e.target.value })}
              rows={2}
              placeholder={t('例如：每段不超过 80 字、不要替用户做决定')}
            />
          </label>
          <label className="dreamland-field">
            <span>
              <TagIcon size={14} /> {t('标签')}
            </span>
            <Input
              value={form.tags.join('，')}
              onChange={(e) =>
                setForm({
                  ...form,
                  tags: e.target.value
                    .split(/[,，\s]+/)
                    .map((s) => s.trim())
                    .filter(Boolean),
                })
              }
              placeholder={t('用逗号分隔，例如：陪伴，深夜')}
            />
          </label>

          {/* 世界书：关键词命中时把条目正文注入 system prompt（折叠区，默认收起） */}
          <details className="dreamland-lore">
            <summary className="dreamland-lore-summary">
              <span>{t('世界书')}</span>
              <span className="dreamland-lore-count">{t('{{n}} 条条目', { n: loreEntries.length })}</span>
            </summary>
            <p className="dreamland-lore-hint">
              {t('按关键词触发的设定条目：对话里提到关键词（或恒注入）时，正文会拼进角色提示词。')}
            </p>
            <div className="dreamland-lore-list">
              {loreEntries.map((entry, index) => (
                <div className="dreamland-lore-item" key={index}>
                  <div className="dreamland-lore-item-head">
                    <Input
                      value={entry.comment ?? ''}
                      onChange={(e) => patchLore(index, { comment: e.target.value })}
                      placeholder={t('条目标题（可选）')}
                      aria-label={t('条目标题')}
                    />
                    <button
                      type="button"
                      className="dreamland-lore-remove"
                      onClick={() => removeLore(index)}
                      title={t('删除条目')}
                      aria-label={t('删除条目')}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                  <Input
                    value={entry.keys.join('，')}
                    onChange={(e) =>
                      patchLore(index, {
                        keys: e.target.value
                          .split(/[,，\s]+/)
                          .map((s) => s.trim())
                          .filter(Boolean),
                      })
                    }
                    placeholder={t('关键词，用逗号分隔（任一命中即激活）')}
                    aria-label={t('关键词')}
                  />
                  <Textarea
                    value={entry.content}
                    onChange={(e) => patchLore(index, { content: e.target.value })}
                    rows={2}
                    placeholder={t('命中后注入的设定正文')}
                    aria-label={t('条目正文')}
                  />
                  <div className="dreamland-lore-flags">
                    <label className="dreamland-lore-flag">
                      <input
                        type="checkbox"
                        checked={entry.enabled}
                        onChange={(e) => patchLore(index, { enabled: e.target.checked })}
                      />
                      {t('启用')}
                    </label>
                    <label className="dreamland-lore-flag">
                      <input
                        type="checkbox"
                        checked={entry.constant}
                        onChange={(e) => patchLore(index, { constant: e.target.checked })}
                      />
                      {t('恒注入')}
                    </label>
                    <label className="dreamland-lore-flag">
                      <input
                        type="checkbox"
                        checked={entry.case_sensitive}
                        onChange={(e) => patchLore(index, { case_sensitive: e.target.checked })}
                      />
                      {t('区分大小写')}
                    </label>
                    <label className="dreamland-lore-flag">
                      <span>{t('位置')}</span>
                      <select
                        className="form-input dreamland-lore-select"
                        value={entry.position}
                        onChange={(e) =>
                          patchLore(index, { position: e.target.value === 'after_char' ? 'after_char' : 'before_char' })
                        }
                        aria-label={t('注入位置')}
                      >
                        <option value="before_char">{t('设定之前')}</option>
                        <option value="after_char">{t('设定之后')}</option>
                      </select>
                    </label>
                    <label className="dreamland-lore-flag">
                      <span>{t('顺序')}</span>
                      <input
                        type="number"
                        className="form-input dreamland-lore-order"
                        value={entry.insertion_order}
                        onChange={(e) => {
                          const n = Number(e.target.value);
                          patchLore(index, { insertion_order: Number.isFinite(n) ? n : 100 });
                        }}
                        aria-label={t('插入顺序')}
                      />
                    </label>
                  </div>
                </div>
              ))}
              <Button variant="outline" onClick={addLore} type="button">
                <Plus size={16} /> {t('添加世界书条目')}
              </Button>
            </div>
          </details>
        </div>
      </Modal>

      <Modal open={historyOpen} onClose={() => setHistoryOpen(false)} title={t('最近对话')} size="md">
        {history === null ? <p role="status">{t('加载中…')}</p> : history === 'error' ? (
          <div className="dreamland-history-empty">
            <p role="alert">{t('暂时无法读取梦境对话。')}</p>
            <Button variant="outline" onClick={() => { setHistory(null); setHistoryRetry((n) => n + 1); }}>{t('重试')}</Button>
          </div>
        ) : history.length ? (
          <ul className="dreamland-history-list">
            {history.map((session) => (
              <li key={session.id}>
                <Link to={`/dreamland/conversation/${encodeURIComponent(session.id)}`}>
                  <MessageCircle size={16} aria-hidden="true" />
                  <span>{typeof session.title === 'string' && session.title.trim() ? session.title.trim() : t('未命名对话')}</span>
                </Link>
              </li>
            ))}
          </ul>
        ) : <p>{t('还没有梦境对话。选一位角色开始。')}</p>}
      </Modal>

      {/* 多开场白选择：选一条再进对话 */}
      <Modal
        open={greetingPick !== null}
        onClose={() => setGreetingPick(null)}
        title={t('选择开场白')}
        size="md"
      >
        <div className="dreamland-greeting-list">
          {greetingPick && (
            <>
              <button
                type="button"
                className="dreamland-greeting-option"
                onClick={() => greetingPick && void startChat(greetingPick, 0)}
              >
                {pickGreeting(greetingPick, 0)}
              </button>
              {greetingPick.alternateGreetings.map((_, index) => (
                <button
                  type="button"
                  className="dreamland-greeting-option"
                  key={index}
                  onClick={() => greetingPick && void startChat(greetingPick, index + 1)}
                >
                  {pickGreeting(greetingPick, index + 1)}
                </button>
              ))}
            </>
          )}
        </div>
      </Modal>

      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />

      {/* 用户人设（A3）：列表 + 新建/编辑 + 选中为当前（{{user}} 与【用户人设】来源） */}
      <Modal
        open={personaPanelOpen}
        onClose={() => { setPersonaPanelOpen(false); setPersonaEditing(null); }}
        title={t('我的人设')}
        size="md"
      >
        <div className="dreamland-persona">
          <p className="dreamland-persona-hint">
            {t('设定你在对话里的身份。选中的人设会替换提示词里的用户占位，并在系统提示中附上你的设定。')}
          </p>
          {personaEditing ? (
            <div className="dreamland-persona-edit">
              <label className="dreamland-field">
                <span>{t('名字')}</span>
                <Input
                  value={personaEditing.name}
                  onChange={(e) => setPersonaEditing({ ...personaEditing, name: e.target.value })}
                  placeholder={t('你在对话里怎么被称呼')}
                  autoFocus
                />
              </label>
              <label className="dreamland-field">
                <span>{t('身份')}</span>
                <Textarea
                  value={personaEditing.identity}
                  onChange={(e) => setPersonaEditing({ ...personaEditing, identity: e.target.value })}
                  rows={3}
                  placeholder={t('你是谁？比如职业、背景、来到这个故事里的缘由')}
                />
              </label>
              <label className="dreamland-field">
                <span>{t('性格')}</span>
                <Textarea
                  value={personaEditing.personality}
                  onChange={(e) => setPersonaEditing({ ...personaEditing, personality: e.target.value })}
                  rows={2}
                  placeholder={t('你的性格和说话方式，比如温柔、直率、爱开玩笑')}
                />
              </label>
              <label className="dreamland-field">
                <span>{t('外貌')}</span>
                <Textarea
                  value={personaEditing.appearance}
                  onChange={(e) => setPersonaEditing({ ...personaEditing, appearance: e.target.value })}
                  rows={2}
                  placeholder={t('你的外貌和形象，比如发型、穿着、气质（可选）')}
                />
              </label>
              <label className="dreamland-field">
                <span>{t('与角色的关系')}</span>
                <Textarea
                  value={personaEditing.relationship}
                  onChange={(e) => setPersonaEditing({ ...personaEditing, relationship: e.target.value })}
                  rows={2}
                  placeholder={t('你和角色的关系，比如青梅竹马、同事、初次相遇')}
                />
              </label>
              <div className="dreamland-persona-edit-actions">
                <Button variant="outline" onClick={() => setPersonaEditing(null)}>
                  {t('取消')}
                </Button>
                <Button onClick={savePersonaDraft}>{t('保存')}</Button>
              </div>
            </div>
          ) : (
            <>
              <div className="dreamland-persona-list">
                {personas.length === 0 && (
                  <p className="dreamland-persona-empty">{t('还没有人设。新建一个，让角色知道你是谁。')}</p>
                )}
                {personas.map((p) => (
                  <div
                    key={p.id}
                    className={`dreamland-persona-item${activePersonaId === p.id ? ' is-active' : ''}`}
                  >
                    <button
                      type="button"
                      className="dreamland-persona-pick"
                      onClick={() => choosePersona(p.id)}
                      aria-pressed={activePersonaId === p.id}
                    >
                      <span className="dreamland-persona-name">{p.name}</span>
                      {(p.relationship || p.identity) && (
                        <span className="dreamland-persona-desc">
                          {p.relationship || p.identity.split('\n')[0]}
                        </span>
                      )}
                      {activePersonaId === p.id && <Check size={14} className="dreamland-persona-check" />}
                    </button>
                    <div className="dreamland-persona-actions">
                      <Button variant="outline" onClick={() => setPersonaEditing(p)} title={t('编辑')}>
                        <Pencil size={14} />
                      </Button>
                      <Button variant="outline" onClick={() => removePersona(p)} title={t('删除')}>
                        <Trash2 size={14} />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
              <Button onClick={addPersona}>
                <Plus size={16} /> {t('新建人设')}
              </Button>
            </>
          )}
        </div>
      </Modal>
    </div>
  );
}

/** 供测试与其它模块复用：本页的存储键（避免字符串散落）。 */
export const DREAMLAND_STORAGE_KEY = DREAMLAND_KEY;
