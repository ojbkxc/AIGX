/**
 * 非对话模型测试（生图 / 图片编辑 / 嵌入）的纯逻辑 —— 对照 Agent2API v3.7.6
 * `ui-islands/src/islands/model-test-shared.ts` 与 `model-test-image-controls.tsx`
 * 的可适配子集（AIGX 渠道桥只支持 OpenAI 图片协议与 `/v1/embeddings`）。
 *
 * 本文件只放无副作用纯函数、常量与类型，不调 t()：文案 key 由 .tsx 用字面量
 * t('…') 渲染（与 lib/modelBatchTest.ts 同一约定，保证 i18n 扫描器收齐）。
 */
import type { ManagedModel } from '../types';

export type NonChatProtocol = 'images_generations' | 'images_edits' | 'embeddings';

/** 图片编辑单次最多参考图（与后端 MAX_TEST_REFERENCE_IMAGES 同值）。 */
export const MAX_REFERENCE_IMAGES = 4;
/** 参考图原始文件上限（8MB，与后端 data URL 字符上限 ≈12MB 对齐）。 */
export const MAX_REFERENCE_IMAGE_BYTES = 8 * 1024 * 1024;
/** 生图尺寸候选（A2A model-test-image-controls）；`auto` = 上游默认。 */
export const IMAGE_SIZE_OPTIONS = ['auto', '1024x1024', '1536x1024', '1024x1536'] as const;
/** 生图留空时的默认提示词（与后端 DEFAULT_IMAGE_GENERATE_PROMPT 同句）。 */
export const DEFAULT_IMAGE_GENERATE_PROMPT = '一只坐在窗台晒太阳的橘猫';
/** 图片编辑留空时的默认提示词（与后端 DEFAULT_IMAGE_EDIT_PROMPT 同句）。 */
export const DEFAULT_IMAGE_EDIT_PROMPT = '把画面改成温暖的日落色调';

const NON_CHAT_CAPS = ['embedding', 'rerank', 'image', 'audio'] as const;

function caps(model: Pick<ManagedModel, 'capabilities'>): string[] {
  return (model.capabilities ?? []).map((c) => String(c).toLowerCase());
}

/** 对话模型判定：带 `chat` 能力标签（同 modelBatchTest.isNonChatModel 的反面）。 */
export function isChatModel(model: Pick<ManagedModel, 'capabilities'>): boolean {
  return caps(model).includes('chat');
}

/** 生图模型：带 `image` 能力标签且不是对话模型（对话 + 视觉输入的模型不能当生图测）。 */
export function isImageGenerationModel(model: Pick<ManagedModel, 'capabilities'>): boolean {
  const list = caps(model);
  return list.some((c) => c.includes('image')) && !list.includes('chat');
}

/**
 * 嵌入模型：带 `embedding` 标签。`audio`（tts/stt）不在这里 —— AIGX 渠道桥没有
 * 音频出站实现，测试弹窗按要求**不放** tts 假选项。
 */
export function isEmbeddingModel(model: Pick<ManagedModel, 'capabilities'>): boolean {
  return caps(model).some((c) => c.includes('embedding'));
}

/** 模型可用的非对话测试协议（空数组 = 不是非对话模型，只走对话协议）。 */
export function nonChatProtocolsFor(
  model: Pick<ManagedModel, 'capabilities'>,
): NonChatProtocol[] {
  if (isChatModel(model)) return [];
  const out: NonChatProtocol[] = [];
  if (isImageGenerationModel(model)) {
    out.push('images_generations', 'images_edits');
  }
  if (isEmbeddingModel(model)) out.push('embeddings');
  // 其它非对话模型（rerank / audio / 未知）没有可用出站实现：不提供假选项
  return out;
}

/** 某个具体能力标签是否属于「无出站实现」的不可测范畴（仅供 UI 提示文案用）。 */
export function isUnsupportedNonChat(model: Pick<ManagedModel, 'capabilities'>): boolean {
  if (!caps(model).some((c) => NON_CHAT_CAPS.some((needle) => c.includes(needle)))) return false;
  return nonChatProtocolsFor(model).length === 0;
}

/** 数据 URL 的 MIME（`data:image/png;base64,...` → `image/png`）；非 data URL 返回 ''。 */
export function dataUrlMime(link: string): string {
  if (!link.startsWith('data:')) return '';
  const head = link.slice(5).split(';')[0]?.trim() ?? '';
  return head;
}

/**
 * 解析参考图输入（`data:` URL 或 http(s) 链接）。
 *
 * AIGX 渠道测试只能直送 `data:` URL（后端拒绝远程地址）；选中非 data URL 时返回
 * 明确原因，让 UI 给出可执行提示而不是发一个注定 400 的请求。
 */
export function validateReferenceImages(
  links: readonly string[],
): { ok: true } | { ok: false; reason: string } {
  if (links.length > MAX_REFERENCE_IMAGES) {
    return { ok: false, reason: `最多 ${MAX_REFERENCE_IMAGES} 张参考图` };
  }
  for (const link of links) {
    if (!link.trim()) return { ok: false, reason: '参考图内容为空' };
    if (!link.startsWith('data:')) {
      return { ok: false, reason: '参考图需为 data URL（本页会把本地图片读成 data URL）' };
    }
  }
  return { ok: true };
}

/** 生图尺寸校验（`auto` / 空 = 上游默认；`WxH` 每边 1..=8192）。 */
export function isValidImageSize(size: string): boolean {
  const trimmed = size.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return true;
  const match = /^(\d{1,4})x(\d{1,4})$/i.exec(trimmed);
  if (!match) return false;
  const w = Number(match[1]);
  const h = Number(match[2]);
  return w >= 1 && w <= 8192 && h >= 1 && h <= 8192;
}

/** 测试弹窗协议的完整清单（对话三选一 + 能真实走通的非对话协议）。 */
export type TestProtocol =
  | 'chat_completions'
  | 'responses'
  | 'anthropic'
  | NonChatProtocol;

/** 可选的测试协议：对话三选一 + 该模型能力支持的非对话协议（无假选项）。 */
export function testProtocolOptionsFor(
  model: Pick<ManagedModel, 'capabilities'>,
): TestProtocol[] {
  return ['chat_completions', 'responses', 'anthropic', ...nonChatProtocolsFor(model)];
}

/** 默认协议：能测的非对话模型直接落到它唯一的非对话协议，其余 = chat_completions。 */
export function defaultTestProtocol(model: Pick<ManagedModel, 'capabilities'>): TestProtocol {
  return nonChatProtocolsFor(model)[0] ?? 'chat_completions';
}

/** 非对话协议是否需要用户提示词以外的参数（尺寸 / 参考图）。 */
export function isImageProtocol(protocol: TestProtocol | string): boolean {
  return protocol === 'images_generations' || protocol === 'images_edits';
}

/** 失败时按协议给「下一步怎么做」的提示键；'' = 通用提示即可。 */
export function unsupportedProtocolHint(protocol: TestProtocol | string): string {
  if (protocol === 'images_generations' || protocol === 'images_edits') {
    return '上游不支持 /v1/images 或该模型未开启图片能力：到「渠道」页核对该渠道的图片端点。';
  }
  if (protocol === 'embeddings') {
    return '上游不支持 /v1/embeddings：确认该渠道的 OpenAI 兼容端点与向量模型名。';
  }
  return '';
}

/**
 * FileReader 结果 → data URL（供组件在 onChange 里调用）。
 *
 * 纯函数包装只是为了让组件测试可注入假 reader；resolve 的值形如
 * `data:image/png;base64,...`。
 */
export function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.readAsDataURL(file);
  });
}
