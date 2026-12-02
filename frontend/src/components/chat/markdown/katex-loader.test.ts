import { describe, expect, it } from 'vitest';
import { hasMath } from './katex-loader';

/**
 * hasMath 门禁（R3）：决定是否懒加载 KaTeX。
 *
 * 关键取舍：宁可漏判（显示 `$x$` 原文）也不要误判（白下载 ~100KB 数学引擎）。
 * 但**单字母变量 `$x$` 是最常见的数学写法**，此前因要求「定界符间≥2 字符」被漏判，
 * 现放行单字符，同时保留「两端非空白」排除货币/路径误判。
 */
describe('hasMath — 单字符行内公式（R3）', () => {
  it('$x$ 单字符命中', () => {
    expect(hasMath('Solve for $x$ please.')).toBe(true);
  });

  it('多字符行内公式仍命中', () => {
    expect(hasMath('$a+b=c$')).toBe(true);
    expect(hasMath('质能方程 $E=mc^2$')).toBe(true);
  });

  it('块级 $$…$$ 命中', () => {
    expect(hasMath('$$\nE=mc^2\n$$')).toBe(true);
  });

  it('无定界符不命中', () => {
    expect(hasMath('普通文本，没有公式')).toBe(false);
  });
});

describe('hasMath — 防误判', () => {
  it('行内 code 里的 $ 不算公式', () => {
    expect(hasMath('run `echo $HOME` now')).toBe(false);
  });

  it('围栏代码块里的 $ 不算公式', () => {
    expect(hasMath('```sh\necho $PATH\n```')).toBe(false);
  });

  it('货币 "$5 and $"（定界符内侧有空白）不误判', () => {
    expect(hasMath('it costs $5 and $ then more')).toBe(false);
  });
});
