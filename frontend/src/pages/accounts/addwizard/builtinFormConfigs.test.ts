import { describe, expect, it } from 'vitest';
import {
  ADD_METHODS, BUILTIN_FORM_CONFIGS, MAX_NAME_LENGTH, builtinConfigOf, manualTitleOf, maxLengthOf, methodsOf,
} from './builtinFormConfigs';
import { CUSTOM_API_TEMPLATES } from './customTemplates';

describe('builtinFormConfigs (A2A BUILTIN_CONFIGS parity)', () => {
  it('covers A2A built-in configs (34 providers, >= 20 required common ones)', () => {
    expect(BUILTIN_FORM_CONFIGS.length).toBeGreaterThanOrEqual(30);
    const ids = new Set(BUILTIN_FORM_CONFIGS.map(item => item.provider));
    for (const required of [
      'workbuddy', 'qoder', 'qoder-intl', 'trae', 'zcode', 'zcode-intl', 'codearts', 'raccoon',
      'autoclaw', 'autoclaw-intl', 'loomy', 'kuku', 'officeace', 'catpaw', 'accio', 'accio-cn',
      'cline-free', 'cline-pass', 'qwenwork', 'qwenwork-intl', 'deepseek-web', 'chatglm',
      'monkeycode', 'monkeycode-intl', 'modelscope', 'modelscope-intl', 'tabbit', 'tabbit-intl',
      'doubaowork', 'antigravity', 'orcaterm', 'atomcode', 'lobsterai', 'commandcode',
    ]) {
      expect(ids.has(required), `missing ${required}`).toBe(true);
    }
    expect(MAX_NAME_LENGTH).toBe(100);
  });

  it('derives add methods from each config rather than a single hardcoded list', () => {
    const raccoon = builtinConfigOf('raccoon')!;
    expect(methodsOf(raccoon).map(m => m.id)).toEqual(expect.arrayContaining(['web', 'manual', 'file']));

    const chatglm = builtinConfigOf('chatglm')!;
    expect(methodsOf(chatglm)[0].id).toBe('guest');

    const autoclaw = builtinConfigOf('autoclaw')!;
    expect(methodsOf(autoclaw).map(m => m.id)).toContain('sms');

    const autoclawIntl = builtinConfigOf('autoclaw-intl')!;
    expect(methodsOf(autoclawIntl).map(m => m.id)).toContain('oauth');

    // KukuAI 文件导入是二进制 SQLite
    const kuku = builtinConfigOf('kuku')!;
    expect(kuku.fileImport?.binary).toBe(true);
    const kukuFile = kuku.methods.find(m => m.id === 'file');
    expect(kukuFile?.binary).toBe(true);

    // LobsterAI 没有手填凭证段（fields 为空）
    const lobsterai = builtinConfigOf('lobsterai')!;
    expect(methodsOf(lobsterai).map(m => m.id)).toEqual(['web']);

    // manual 段按钮走通用「添加账号」
    expect(raccoon.methods.find(m => m.id === 'manual')?.button).toBeTruthy();
    expect(manualTitleOf(raccoon)).toBe('粘贴 token / refreshToken');
  });

  it('never duplicates the shared name field inside manual fields and applies maxLength rules', () => {
    for (const config of BUILTIN_FORM_CONFIGS) {
      for (const field of config.fields) {
        expect(field.key).not.toBe('name');
        expect(field.name).toBe(field.key);
        if (field.required) expect(field.optional).toBe(false);
        expect(maxLengthOf(field)).toBeGreaterThan(0);
      }
      for (const m of config.methods) {
        for (const field of m.fields ?? []) expect(field.key).not.toBe('name');
      }
    }
    expect(maxLengthOf({ key: 'name', name: 'name', label: '备注名', required: false, type: 'text' })).toBe(100);
  });

  it('normalizes aliases and plugin-id prefixes via builtinConfigOf', () => {
    expect(builtinConfigOf('deepseek')?.provider).toBe('deepseek-web');
    expect(builtinConfigOf('agent2api-wasm-codearts')?.provider).toBe('codearts');
    expect(builtinConfigOf('workbuddy-intl')?.provider).toBe('workbuddy');
    expect(builtinConfigOf('unknown-provider')).toBeUndefined();
    expect(builtinConfigOf('')).toBeUndefined();
  });

  it('provides ADD_METHODS metadata and preset API templates (excluding sponsored ad slots)', () => {
    expect(ADD_METHODS.map(m => m.id)).toEqual(['guest', 'oauth', 'sms', 'web', 'manual', 'file', 'desktop']);
    expect(CUSTOM_API_TEMPLATES.length).toBeGreaterThanOrEqual(10);
    expect(CUSTOM_API_TEMPLATES.some(t => t.key === 'openai')).toBe(true);
    expect(CUSTOM_API_TEMPLATES.some(t => t.key === 'anthropic' && t.channelType === 'anthropic')).toBe(true);
    expect(CUSTOM_API_TEMPLATES.every(t => t.baseUrl.startsWith('https://'))).toBe(true);
  });
});
