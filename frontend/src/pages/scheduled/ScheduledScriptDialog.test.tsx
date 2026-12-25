import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ScheduledScriptDialog, { type ScriptEditorState } from './ScheduledScriptDialog';
import { serializeTaskPluginFile, templateLoginCheckin } from './scheduledScriptTemplates';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
});

function buildEditor(mode: 'import' | 'edit', id: string | null = null): ScriptEditorState {
  return {
    mode,
    id,
    revision: mode === 'edit' ? 1 : null,
    script: serializeTaskPluginFile({ ...templateLoginCheckin(), name: '初始名称', id: id ?? 'demo-script' }),
  };
}

describe('ScheduledScriptDialog Wave 4 fixes', () => {
  it('serializes basic/visual edits back to onChangeScript and allows editing ID only in import mode', () => {
    const onChangeScript = vi.fn();
    function Harness(): JSX.Element {
      const [editor, setEditor] = useState<ScriptEditorState | null>(() => buildEditor('import'));
      return (
        <ScheduledScriptDialog
          editor={editor}
          parsing={false}
          parseError={null}
          parsed={null}
          saving={false}
          onChangeScript={(script) => {
            onChangeScript(script);
            setEditor((prev) => (prev ? { ...prev, script } : prev));
          }}
          onPickFile={() => undefined}
          onSave={() => undefined}
          onClose={() => setEditor(null)}
        />
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByRole('tab', { name: '信息与权限' }));
    const idInput = screen.getByLabelText('插件标识') as HTMLInputElement;
    expect(idInput.disabled).toBe(false);
    fireEvent.change(idInput, { target: { value: 'custom-slug' } });
    expect(onChangeScript).toHaveBeenCalled();
    expect(onChangeScript.mock.calls[onChangeScript.mock.calls.length - 1]?.[0]).toContain('"id": "custom-slug"');

    const nameInput = screen.getByLabelText('插件名称') as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: '已修改名称' } });
    expect(onChangeScript.mock.calls[onChangeScript.mock.calls.length - 1]?.[0]).toContain('"name": "已修改名称"');
  });

  it('clears stale local state when editing raw code and resets tab on reopen', () => {
    const initial = buildEditor('edit', 'fixed-id');
    const onChangeScript = vi.fn();
    const { rerender } = render(
      <ScheduledScriptDialog
        editor={initial}
        parsing={false}
        parseError={null}
        parsed={null}
        saving={false}
        onChangeScript={onChangeScript}
        onPickFile={() => undefined}
        onSave={() => undefined}
        onClose={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: '信息与权限' }));
    expect((screen.getByLabelText('插件标识') as HTMLInputElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('插件名称'), { target: { value: '界面改动' } });
    expect(onChangeScript.mock.calls[onChangeScript.mock.calls.length - 1]?.[0]).toContain('"name": "界面改动"');

    // Switching back to code tab and editing raw script replaces local seed
    fireEvent.click(screen.getByRole('tab', { name: '脚本代码' }));
    const replacement = serializeTaskPluginFile({ ...templateLoginCheckin(), id: 'fixed-id', name: '代码直改' });
    fireEvent.change(screen.getByLabelText('任务脚本'), { target: { value: replacement } });
    rerender(
      <ScheduledScriptDialog
        editor={{ ...initial, script: replacement }}
        parsing={false}
        parseError={null}
        parsed={null}
        saving={false}
        onChangeScript={onChangeScript}
        onPickFile={() => undefined}
        onSave={() => undefined}
        onClose={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole('tab', { name: '信息与权限' }));
    expect((screen.getByLabelText('插件名称') as HTMLInputElement).value).toBe('代码直改');

    // Close and reopen resets active tab back to code
    rerender(
      <ScheduledScriptDialog
        editor={null}
        parsing={false}
        parseError={null}
        parsed={null}
        saving={false}
        onChangeScript={onChangeScript}
        onPickFile={() => undefined}
        onSave={() => undefined}
        onClose={() => undefined}
      />,
    );
    rerender(
      <ScheduledScriptDialog
        editor={buildEditor('import')}
        parsing={false}
        parseError={null}
        parsed={null}
        saving={false}
        onChangeScript={onChangeScript}
        onPickFile={() => undefined}
        onSave={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByRole('tab', { name: '脚本代码' }).getAttribute('aria-selected')).toBe('true');
  });
});
