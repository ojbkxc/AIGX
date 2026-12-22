import { describe, expect, it } from 'vitest';
import { pricingIcon, vendorMark } from './vendor-mark';

describe('pricingIcon', () => {
  it.each([
    ['google/gemini-2.5-pro', 'google', 'gemini'],
    ['models/Gemini-3-flash-preview', 'Google', 'gemini'],
    ['gemini2.5-flash', '', 'gemini'],
    ['vertex:gemini-2.0-flash', 'openrouter', 'gemini'],
    ['Gemma-3-27b-it', 'google', 'gemma'],
    ['gpt-4o-mini', '', 'openai'],
    ['azure/ChatGPT-4O-latest', 'azure', 'openai'],
    ['openai/o3-mini', 'local', 'openai'],
    ['openai/deepseek-chat', 'openai', 'deepseek'],
    ['DeepSeek-AI/DeepSeek-R1-Distill-Qwen-32B', 'siliconflow', 'deepseek'],
    ['sn-deepseek-v4-1-flash-1017', '', 'deepseek'],
    ['claude-sonnet-4', 'anthropic', 'claude'],
    ['qwen3-coder', 'alibaba', 'qwen'],
    ['GLM-4.7', 'zhipu', 'zhipu'],
    ['custom', ' DeepSeek ', 'deepseek'],
  ])('resolves %s before the vendor %s', (model, vendor, icon) => {
    expect(pricingIcon(model, vendor)).toBe(`/model-icons/${icon}.svg`);
  });

  it('uses only known local assets and rejects partial name matches', () => {
    expect(pricingIcon('custom', 'openrouter')).toBe('/providers/openrouter.png');
    expect(pricingIcon('legacy', 'google')).toBeUndefined();
    expect(pricingIcon('geminix', 'https://example.com/bad.svg')).toBeUndefined();
    expect(pricingIcon('mygpt', '../deepseek')).toBeUndefined();
    expect(pricingIcon('deepseekish', null)).toBeUndefined();
  });
});

describe('vendorMark', () => {
  it('uses a stable brand colour and the vendor initial for known vendors', () => {
    const openai = vendorMark('OpenAI', 'gpt-x');
    expect(openai.letter).toBe('O');
    expect(openai.key).toBe('OpenAI');
    expect(openai.bg).not.toBe(vendorMark('Anthropic').bg);
    expect(openai.fg).toBe('#ffffff');
  });

  it('falls back to the model initial and neutral colour when the vendor is missing', () => {
    const mark = vendorMark(undefined, 'claude-3');
    expect(mark.letter).toBe('C');
    expect(mark.key).toBe('');
    expect(vendorMark(null, 'zephyr').bg).toBe(vendorMark('', 'other').bg);
  });

  it('is case-insensitive on the vendor key', () => {
    expect(vendorMark('OPENAI').bg).toBe(vendorMark('openai').bg);
    expect(vendorMark(' OpenAI ').bg).toBe(vendorMark('openai').bg);
  });

  it('never returns an empty letter', () => {
    expect(vendorMark('', '').letter).toBe('?');
  });
});
