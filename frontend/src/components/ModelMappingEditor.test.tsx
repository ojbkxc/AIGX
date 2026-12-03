/**
 * ModelMappingEditor —— `onValidityChange` 语义钉桩（P2-18）。
 *
 * 复现过的原始缺陷：组件回调语义是「valid=true 表示映射有效」，而
 * Channels.tsx 直接把回调值当 `mappingInvalid` 用（`onValidityChange={setMappingInvalid}`），
 * 语义反了 —— 映射**有效**时保存按钮反而被禁用，编辑渠道弹窗一律无法保存
 * （CI e2e `channels-balance-refresh` 5 例红、保存按钮 disabled 实证）。
 *
 * 这里钉住组件侧契约：空映射 → true（有效）；有源无目标 / 重复源 → false。
 */
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import ModelMappingEditor from './ModelMappingEditor';
import '../i18n';

function lastValidity(fn: ReturnType<typeof vi.fn>): boolean {
  const calls = fn.mock.calls;
  return calls[calls.length - 1]?.[0] as boolean;
}

describe('ModelMappingEditor onValidityChange 语义', () => {
  it('空映射（未配置）视为有效', () => {
    const onValidityChange = vi.fn();
    render(
      <ModelMappingEditor value={{}} onChange={() => {}} onValidityChange={onValidityChange} />
    );
    expect(lastValidity(onValidityChange)).toBe(true);
  });

  it('完整映射（源与目标都非空）视为有效', () => {
    const onValidityChange = vi.fn();
    render(
      <ModelMappingEditor
        value={{ 'glm-4.7-flash': 'glm-4.7-flash-upstream' }}
        onChange={() => {}}
        onValidityChange={onValidityChange}
      />
    );
    expect(lastValidity(onValidityChange)).toBe(true);
  });

  it('有源无目标视为无效', () => {
    const onValidityChange = vi.fn();
    render(
      <ModelMappingEditor
        value={{ 'glm-4.7-flash': '' }}
        onChange={() => {}}
        onValidityChange={onValidityChange}
      />
    );
    expect(lastValidity(onValidityChange)).toBe(false);
  });
});
