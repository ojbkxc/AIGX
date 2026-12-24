import { describe, expect, it } from 'vitest';
import {
  TASK_FIELD_TYPE_LABELS,
  parseTaskPluginFileLocal,
  serializeTaskPluginFile,
  taskScriptBody,
  templateLoginCheckin,
  templateWebWatch,
} from './scheduledScriptTemplates';

function headerOf(content: string): Record<string, unknown> {
  const start = content.indexOf('/* @agent2api-task-plugin');
  if (start < 0) throw new Error('missing header');
  const header = content.slice(start, content.indexOf('*/', start) + 2);
  const raw = header.replace(/^\/\*\s*@agent2api-task-plugin\s*/, '').replace(/\*\/$/, '');
  return JSON.parse(raw) as Record<string, unknown>;
}

describe('scheduledScriptTemplates', () => {
  it('builds the login/check-in seed with credentials, actions and body', () => {
    const tpl = templateLoginCheckin();
    expect(tpl.id.startsWith('login-checkin-')).toBe(true);
    expect(tpl.fields.map((f) => f.key)).toEqual(['account', 'password', 'notifyOnSuccess']);
    expect(tpl.fields.find((f) => f.key === 'password')?.secret).toBe(true);
    expect(tpl.actions.map((a) => a.id)).toEqual(['login', 'check', 'logout']);
    expect(tpl.domains).toEqual(['httpbin.org']);
    const body = taskScriptBody(tpl);
    expect(body).toContain('export async function onAction');
    expect(body).toContain('export async function onSchedule');
  });

  it('builds the web-watch seed with notify template actions', () => {
    const tpl = templateWebWatch();
    expect(tpl.actions.map((a) => a.id)).toEqual(['test_fetch', 'test_notify']);
    expect(taskScriptBody(tpl)).toContain('ctx.http.getText');
  });

  it('serializes header + body only (no job values or secrets)', () => {
    const tpl = templateLoginCheckin();
    const content = serializeTaskPluginFile(tpl);
    expect(content.startsWith('/* @agent2api-task-plugin')).toBe(true);
    const header = headerOf(content) as {
      id: string;
      permissions: { domains: string[]; notify: boolean };
      fields: Array<{ key: string; type: string; secret?: boolean }>;
    };
    expect(header.id).toBe(tpl.id);
    expect(header.permissions.domains).toEqual(['httpbin.org']);
    expect(header.permissions.notify).toBe(true);
    // secret 字段声明了但绝不带值
    expect(header.fields.find((f) => f.key === 'password')?.secret).toBe(true);
    expect(JSON.stringify(header)).not.toContain('"value"');
    expect(content).toContain('export async function onSchedule');
  });

  it('round-trips a serialized file through the local parser', () => {
    const tpl = templateWebWatch();
    const content = serializeTaskPluginFile(tpl);
    const parsed = parseTaskPluginFileLocal(content, templateLoginCheckin());
    expect(parsed.error).toBeUndefined();
    expect(parsed.plugin.id).toBe(tpl.id);
    expect(parsed.plugin.fields.map((f) => f.key)).toEqual(['url', 'keyword', 'onlyOnChange']);
    expect(taskScriptBody(parsed.plugin)).toContain('ctx.http.getText');
  });

  it('reports a missing header without throwing', () => {
    const fallback = templateLoginCheckin();
    const parsed = parseTaskPluginFileLocal('export async function onSchedule() {}', fallback);
    expect(parsed.error).toContain('@agent2api-task-plugin');
    expect(parsed.plugin.id).toBe(fallback.id);
  });

  it('exposes the eight supported field types', () => {
    expect(TASK_FIELD_TYPE_LABELS.map((f) => f.value)).toEqual([
      'text', 'password', 'textarea', 'number', 'switch', 'select', 'segmented', 'multiselect',
    ]);
  });
});
