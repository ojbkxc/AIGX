import { describe, expect, it } from 'vitest';
import { pricingIcon, vendorMark } from './vendor-mark';

describe('pricingIcon', () => {
  it.each([
    ['google/gemini-2.5-pro', 'google', '/providers/gemini-color.svg'],
    ['models/Gemini-3-flash-preview', 'Google', '/providers/gemini-color.svg'],
    ['gemini2.5-flash', '', '/providers/gemini-color.svg'],
    ['vertex:gemini-2.0-flash', 'openrouter', '/providers/gemini-color.svg'],
    ['Gemma-3-27b-it', 'google', '/model-icons/gemma.svg'],
    ['gpt-4o-mini', '', '/model-icons/openai.svg'],
    ['azure/ChatGPT-4O-latest', 'azure', '/model-icons/openai.svg'],
    ['openai/o3-mini', 'local', '/model-icons/openai.svg'],
    ['openai/deepseek-chat', 'openai', '/model-icons/deepseek.svg'],
    ['DeepSeek-AI/DeepSeek-R1-Distill-Qwen-32B', 'siliconflow', '/model-icons/deepseek.svg'],
    ['sn-deepseek-v4-1-flash-1017', '', '/model-icons/deepseek.svg'],
    ['claude-sonnet-4', 'anthropic', '/model-icons/claude.svg'],
    ['qwen3-coder', 'alibaba', '/model-icons/qwen.svg'],
    ['GLM-4.7', 'zhipu', '/model-icons/zhipu.svg'],
    ['mixtral-8x7b', 'openai', '/providers/mistral-color.svg'],
    ['custom', ' DeepSeek ', '/model-icons/deepseek.svg'],
  ])('resolves %s before the vendor %s', (model, vendor, icon) => {
    expect(pricingIcon(model, vendor)).toBe(icon);
  });

  it('uses only known local assets and rejects partial name matches', () => {
    expect(pricingIcon('custom', 'openrouter')).toBe('/providers/openrouter.png');
    expect(pricingIcon('foo', 'constructor')).toBeUndefined();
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
