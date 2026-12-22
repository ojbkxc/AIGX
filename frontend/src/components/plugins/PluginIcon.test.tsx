import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pluginIconUrl } from '../../lib/pluginIcons';
import { PROVIDER_ICON_FILES } from '../../lib/providerIcons';
import PluginIcon from './PluginIcon';

afterEach(cleanup);

describe('plugin branding', () => {
  it.each([
    ['agent2api-wasm-deepseek-web', '/providers/deepseek.png'],
    ['agent2api-wasm-scnet-lite', '/providers/scnet.svg'],
    ['agent2api-collector-gemini-cli', '/providers/gemini-cli.svg'],
    ['agent2api-collector-opencode', '/providers/opencode-go.png'],
    ['@magpie-community/opencode-atomcode-auth', '/providers/atomcode.png'],
    ['agent2api-collector-claude-code', '/model-icons/claude.svg'],
    ['agent2api-task-newapi-login-checkin', '/providers/newapi.png'],
    ['@magpie-community/opencode-gemini-web-auth', '/providers/gemini-color.svg'],
    ['magpie-deepseekweb2api', '/providers/deepseek.png'],
  ])('resolves %s to the local, shipped asset', (id, url) => {
    expect(pluginIconUrl(id)).toBe(url);
    expect(existsSync(resolve('public', url.slice(1)))).toBe(true);
  });

  it('only uses bundled assets for provider-derived marks, and rejects ambiguous or unknown declarations', () => {
    for (const file of Object.values(PROVIDER_ICON_FILES)) expect(existsSync(resolve('public/providers', file))).toBe(true);
    expect(pluginIconUrl('custom', ['gemini'])).toBe('/providers/gemini-color.svg');
    expect(pluginIconUrl('custom', ['workbuddy', 'workbuddy-intl'])).toBe('/providers/workbuddy.png');
    expect(pluginIconUrl('custom', ['kiro', 'gemini'])).toBeNull();
    expect(pluginIconUrl('custom', ['kiro', 'other'])).toBeNull();
    expect(pluginIconUrl('agent2api-wasm-kiro', ['gemini'])).toBe('/providers/kiro.svg');
    for (const untrusted of ['__proto__', 'constructor', 'constructor-cn', 'https://bad.invalid/logo.svg', 'custom-gemini-tool']) {
      expect(pluginIconUrl(untrusted)).toBeNull();
    }
  });

  it('retains a decorative fixed-size mark after a failed image and accepts a different identity', () => {
    const { container, rerender } = render(<PluginIcon pluginId="kiro" label="Kiro" size={24} />);
    const mark = container.firstElementChild as HTMLElement;
    expect(mark.getAttribute('aria-hidden')).toBe('true');
    expect(mark.style.width).toBe('24px');
    fireEvent.error(mark.querySelector('img')!);
    expect(mark.querySelector('img')).toBeNull();
    expect(mark.textContent).toBe('K');
    expect(mark.style.height).toBe('24px');
    rerender(<PluginIcon pluginId="gemini" label="Gemini" size={24} />);
    expect(mark.querySelector('img')?.getAttribute('src')).toBe('/providers/gemini-color.svg');
  });

  it.each(['local_collector', 'scheduled_task'])('uses a glyph for unknown %s rather than guessing from its label', (family) => {
    const { container } = render(<PluginIcon pluginId="unknown" label="Gemini" family={family} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();
  });
});
