import { describe, expect, it, beforeEach } from 'vitest';
import { fmtCost, formatCurrency, formatDateTime, formatNumber, formatSize, modelBadgeColor, toCsv } from './format';
import { setQuotaPerYuan } from './quotaRate';

describe('fmtCost（分 → 元，统一两位小数）', () => {
  it('按 200 额度 = 1 元折算 + 千分位两位', () => {
    expect(fmtCost(246900)).toBe('¥1,234.50');
    expect(fmtCost(0)).toBe('¥0.00');
    expect(fmtCost(200)).toBe('¥1.00');
    expect(fmtCost(1)).toBe('¥0.01');
    expect(fmtCost(246913578)).toBe('¥1,234,567.89');
  });

  it('负数额号在币号外（-¥1.50）', () => {
    expect(fmtCost(-300)).toBe('-¥1.50');
    expect(fmtCost(-246900)).toBe('-¥1,234.50');
  });

  it('null / undefined → —', () => {
    expect(fmtCost(null)).toBe('—');
    expect(fmtCost(undefined)).toBe('—');
  });

  it('英文档同样千分位两位小数', () => {
    expect(fmtCost(246900, 'en')).toBe('¥1,234.50');
  });

  it('随兑换倍率动态折算', () => {
    // 后台把倍率改成 1 元 = 100 额度后，同样的额度数应折成两倍金额
    setQuotaPerYuan(100);
    expect(fmtCost(123450)).toBe('¥1,234.50');
    expect(fmtCost(200)).toBe('¥2.00');
    setQuotaPerYuan(200);
  });
});

describe('formatCurrency（元 → 币种符号 + 千分位两位小数）', () => {
  it('zh 档默认 CNY，负号在币号外', () => {
    expect(formatCurrency(1234.5)).toBe('¥1,234.50');
    expect(formatCurrency(0)).toBe('¥0.00');
    expect(formatCurrency(-1.5)).toBe('-¥1.50');
    expect(formatCurrency(2469135.78)).toBe('¥2,469,135.78');
  });

  it('英文档仍是 ¥（不写成 CN¥），千分位跟随 locale', () => {
    expect(formatCurrency(1234.5, 'en')).toBe('¥1,234.50');
  });

  it('币种可配（USD / EUR）', () => {
    expect(formatCurrency(1234.5, 'zh', 'USD')).toBe('$1,234.50');
    expect(formatCurrency(1234.5, 'zh', 'EUR')).toBe('€1,234.50');
  });

  it('null / undefined / 非数值 → —', () => {
    expect(formatCurrency(null)).toBe('—');
    expect(formatCurrency(undefined)).toBe('—');
  });
});

describe('formatNumber（通用千分位）', () => {
  it('整数千分位，zh / en 口径一致', () => {
    expect(formatNumber(1234567)).toBe('1,234,567');
    expect(formatNumber(1234567, 'en')).toBe('1,234,567');
  });

  it('可传 Intl 选项（如两位小数）', () => {
    expect(formatNumber(1234.5, 'zh', { minimumFractionDigits: 2 })).toBe('1,234.50');
  });

  it('null / undefined → —', () => {
    expect(formatNumber(null)).toBe('—');
    expect(formatNumber(undefined)).toBe('—');
  });
});

describe('formatDateTime（unix 秒/毫秒 → 本地时间）', () => {
  const TS_SEC = 1700000000; // 2023-11-15 06:13:20 本地时区
  const TS_MS = TS_SEC * 1000;

  it('秒与毫秒同值（<1e11 视为秒）', () => {
    expect(formatDateTime(TS_SEC)).toBe(formatDateTime(TS_MS));
  });

  it('zh 与 en 分别用各自 locale 的日期格式', () => {
    // 不钉死具体时区文本，只断言两种 locale 产出不同且都非空
    const zh = formatDateTime(TS_SEC, 'zh');
    const en = formatDateTime(TS_SEC, 'en');
    expect(zh).not.toBe('—');
    expect(en).not.toBe('—');
    expect(zh).not.toBe(en);
  });

  it('支持 Intl 选项（hour12:false）', () => {
    const out = formatDateTime(TS_SEC, 'zh', { hour12: false });
    expect(out).toMatch(/^\d{4}\/\d{1,2}\/\d{1,2}/);
  });

  it('空值 / 非法值 → —', () => {
    expect(formatDateTime(null)).toBe('—');
    expect(formatDateTime(undefined)).toBe('—');
    expect(formatDateTime(0)).toBe('—');
    expect(formatDateTime(-1)).toBe('—');
    expect(formatDateTime(Number.NaN)).toBe('—');
  });
});

describe('toCsv 转义（RFC 4180）', () => {  it('裸 CR 进引号分支（否则一行会被拆成两行）', () => {
    const csv = toCsv([{ a: 'x\ry', b: '2' }]);
    // 单元格必须被引号包住；不加引号时 CSV 里就是 "x" + CR + "y,2"
    expect(csv).toBe('a,b\n"x\ry",2');
  });

  it('Windows CRLF 同样进引号分支', () => {
    const csv = toCsv([{ a: '第一行\r\n第二行', b: '2' }]);
    expect(csv).toBe('a,b\n"第一行\r\n第二行",2');
  });

  it('正例对照：普通值与逗号/引号/换行的既有口径不变', () => {
    expect(toCsv([{ a: 'plain', b: 1 }])).toBe('a,b\nplain,1');
    expect(toCsv([{ a: 'has,comma' }])).toBe('a\n"has,comma"');
    expect(toCsv([{ a: 'say "hi"' }])).toBe('a\n"say ""hi"""');
    expect(toCsv([{ a: 'line\nbreak' }])).toBe('a\n"line\nbreak"');
    expect(toCsv([{ a: null, b: undefined }])).toBe('a,b\n,');
  });
});

beforeEach(() => {
  // 这些用例模拟接口已经返回有效倍率。
  setQuotaPerYuan(200);
});

describe('formatSize', () => {
  it('renders B / KB / MB with trimmed trailing zero', () => {
    expect(formatSize(0)).toBe('0 B');
    expect(formatSize(1024)).toBe('1 KB');
    expect(formatSize(1536)).toBe('1.5 KB');
    expect(formatSize(1048576)).toBe('1 MB');
  });
});

describe('modelBadgeColor', () => {
  it('is deterministic per name and stays an hsl color', () => {
    expect(modelBadgeColor('gpt-4o')).toBe(modelBadgeColor('gpt-4o'));
    expect(modelBadgeColor('gpt-4o')).toMatch(/^hsl\(\d+ 65% 45%\)$/);
  });
});
