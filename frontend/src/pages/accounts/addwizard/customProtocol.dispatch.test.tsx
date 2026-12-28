import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import CustomProviderPanel from './CustomProviderPanel';
import { isProtocolDispatchSupported } from './customProtocol';

describe('自定义提供商协议分发假开放收敛', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({}) }));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('isProtocolDispatchSupported 只对未接入分发协议返回 false', () => {
    for (const p of ['tts', 'gemini_tts', 'images_edits']) {
      expect(isProtocolDispatchSupported(p)).toBe(false);
    }
    for (const p of ['chat_completions', 'responses', 'anthropic', 'gemini', 'images', 'embeddings']) {
      expect(isProtocolDispatchSupported(p)).toBe(true);
    }
  });

  it('协议下拉禁用 tts / gemini_tts / images_edits 并注明不支持分发', () => {
    render(<CustomProviderPanel />);
    const select = screen.getByLabelText('协议') as HTMLSelectElement;
    const options = Array.from(select.querySelectorAll('option'));
    const byValue = (v: string) => options.find(o => o.value === v) as HTMLOptionElement;
    for (const p of ['tts', 'gemini_tts', 'images_edits']) {
      expect(byValue(p).disabled, `${p} option should be disabled`).toBe(true);
      expect(byValue(p).textContent).toContain('网关暂不支持分发');
    }
    expect(byValue('chat_completions').disabled).toBe(false);
    expect(byValue('anthropic').disabled).toBe(false);
    expect(select.value).toBe('chat_completions');
  });
});
