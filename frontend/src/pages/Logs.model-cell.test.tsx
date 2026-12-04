/**
 * 请求日志「模型」单元格长名回归（2026-12-04 审计）：
 * 模型列本身有 ellipsis+title，但 origin_model 副行（.lg-subtext）原来既没有
 * ellipsis 也没有 title —— 长上游 ID 会撑行且看不到全名。这里钉住：
 * 1. 副行带自己的全名 title；
 * 2. 非 admin / 上游名等于展示名时不渲染副行（不泄露上游模型）。
 */
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { ModelCell } from './Logs';

const MODEL = 'glm-4.7-flash';
const LONG_ORIGIN = 'sn-sensenova-6-8-flash-lite-upstream-very-long-name';

function renderCell(model: string, originModel: string | undefined, admin: boolean): ReturnType<typeof render> {
  return render(
    <table>
      <tbody>
        <tr>
          <ModelCell model={model} originModel={originModel} admin={admin} />
        </tr>
      </tbody>
    </table>,
  );
}

describe('ModelCell — 上游真名副行', () => {
  it('admin：模型名 td 带全名 title，副行 origin_model 也带全名 title', () => {
    const { container } = renderCell(MODEL, LONG_ORIGIN, true);
    const td = container.querySelector('td.lg-cell-model') as HTMLElement;
    expect(td.getAttribute('title')).toBe(MODEL);
    const sub = td.querySelector('.lg-subtext') as HTMLElement;
    expect(sub).toBeTruthy();
    expect(sub.getAttribute('title')).toBe(LONG_ORIGIN);
    expect(sub.textContent).toContain(LONG_ORIGIN);
  });

  it('普通用户：不渲染上游真名副行（后端剥离口径的前端兜底）', () => {
    const { container } = renderCell(MODEL, LONG_ORIGIN, false);
    expect(container.querySelector('.lg-subtext')).toBeNull();
  });

  it('上游名与展示名相同：不渲染无信息量的副行', () => {
    const { container } = renderCell(MODEL, MODEL, true);
    expect(container.querySelector('.lg-subtext')).toBeNull();
  });
});
