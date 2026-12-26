import { describe, expect, it } from 'vitest';
import type { ManagedModel } from '../types';
import {
  DEFAULT_IMAGE_EDIT_PROMPT,
  DEFAULT_IMAGE_GENERATE_PROMPT,
  IMAGE_SIZE_OPTIONS,
  MAX_REFERENCE_IMAGES,
  dataUrlMime,
  defaultTestProtocol,
  isChatModel,
  isEmbeddingModel,
  isImageGenerationModel,
  isImageProtocol,
  isUnsupportedNonChat,
  isValidImageSize,
  nonChatProtocolsFor,
  testProtocolOptionsFor,
  unsupportedProtocolHint,
  validateReferenceImages,
} from './modelNonChatTest';

function model(capabilities: string[]): Pick<ManagedModel, 'capabilities'> {
  return { capabilities };
}

describe('modelNonChatTest helpers', () => {
  it('classifies chat / image / embedding models from capability tags', () => {
    expect(isChatModel(model(['chat', 'vision']))).toBe(true);
    expect(isImageGenerationModel(model(['image']))).toBe(true);
    // 对话 + 视觉输入的模型不是生图模型
    expect(isImageGenerationModel(model(['chat', 'image']))).toBe(false);
    expect(isEmbeddingModel(model(['embedding']))).toBe(true);
    expect(isEmbeddingModel(model(['Embedding']))).toBe(true);
  });

  it('offers only protocols that have a real outbound implementation', () => {
    expect(nonChatProtocolsFor(model(['chat']))).toEqual([]);
    expect(nonChatProtocolsFor(model(['image']))).toEqual(['images_generations', 'images_edits']);
    expect(nonChatProtocolsFor(model(['embedding']))).toEqual(['embeddings']);
    // rerank / audio 没有出站实现：不提供假选项
    expect(nonChatProtocolsFor(model(['rerank']))).toEqual([]);
    expect(nonChatProtocolsFor(model(['audio', 'tts']))).toEqual([]);
    expect(isUnsupportedNonChat(model(['rerank']))).toBe(true);
    expect(isUnsupportedNonChat(model(['chat']))).toBe(false);
    expect(isUnsupportedNonChat(model(['image']))).toBe(false);
  });

  it('lists dialog protocols plus the model non-chat protocols and picks a default', () => {
    expect(testProtocolOptionsFor(model(['chat']))).toEqual(['chat_completions', 'responses', 'anthropic']);
    expect(testProtocolOptionsFor(model(['image']))).toEqual([
      'chat_completions',
      'responses',
      'anthropic',
      'images_generations',
      'images_edits',
    ]);
    expect(testProtocolOptionsFor(model(['embedding']))).toContain('embeddings');
    expect(defaultTestProtocol(model(['chat']))).toBe('chat_completions');
    expect(defaultTestProtocol(model(['image']))).toBe('images_generations');
    expect(defaultTestProtocol(model(['embedding']))).toBe('embeddings');
  });

  it('flags image protocols and gives actionable failure hints', () => {
    expect(isImageProtocol('images_generations')).toBe(true);
    expect(isImageProtocol('images_edits')).toBe(true);
    expect(isImageProtocol('embeddings')).toBe(false);
    expect(unsupportedProtocolHint('images_edits')).toContain('/v1/images');
    expect(unsupportedProtocolHint('embeddings')).toContain('/v1/embeddings');
    expect(unsupportedProtocolHint('chat_completions')).toBe('');
  });

  it('validates reference images like the backend does', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    expect(validateReferenceImages([png])).toEqual({ ok: true });
    expect(validateReferenceImages([])).toEqual({ ok: true });
    expect(validateReferenceImages(['https://x/y.png']).ok).toBe(false);
    expect(validateReferenceImages(['   ']).ok).toBe(false);
    expect(
      validateReferenceImages(Array.from({ length: MAX_REFERENCE_IMAGES + 1 }, () => png)).ok,
    ).toBe(false);
    expect(dataUrlMime('data:image/webp;base64,AA')).toBe('image/webp');
    expect(dataUrlMime('https://x')).toBe('');
  });

  it('validates image sizes against auto / WxH bounds', () => {
    for (const size of ['', 'auto', 'AUTO', '1024x1024', '8192x1']) {
      expect(isValidImageSize(size), size).toBe(true);
    }
    for (const size of ['1024', '0x100', '1024x8193', 'axb', '-1x10', '1024 x 1024']) {
      expect(isValidImageSize(size), size).toBe(false);
    }
    expect(IMAGE_SIZE_OPTIONS).toContain('auto');
    expect(IMAGE_SIZE_OPTIONS).toContain('1024x1024');
  });

  it('keeps default prompts in sync with the backend sentence', () => {
    expect(DEFAULT_IMAGE_GENERATE_PROMPT).toBe('一只坐在窗台晒太阳的橘猫');
    expect(DEFAULT_IMAGE_EDIT_PROMPT).toBe('把画面改成温暖的日落色调');
  });
});
