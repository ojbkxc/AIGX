import { describe, expect, it } from 'vitest';
import { vendorMark } from './vendor-mark';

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
