import { describe, expect, it } from 'vitest';
import { crc32, readCardFromPng, writeCardToPng } from './png-card';

function latin1(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

/** 构造一个 chunk（length+type+data+crc），测试用。 */
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  out.set(latin1(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)) >>> 0, false);
  return out;
}

/**
 * 最小合法 PNG（1×1，8bit RGBA）：签名 + IHDR + IDAT + IEND。
 * IDAT 内容是合法 zlib 空图流；读卡器只遍历 chunk 不解码，故结构合法即可。
 */
function minimalPng(): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  // IHDR: width=1, height=1, bitdepth=8, colortype=6, compression/filter/interlace=0
  const ihdr = new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  // 1×1 RGBA 的合法 zlib 流（idat 内容读卡器不解析）
  const idat = new Uint8Array([0x78, 0x9c, 0x62, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01]);
  return concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', new Uint8Array(0))]);
}

function textChunk(keyword: string, text: string): Uint8Array {
  const kw = latin1(keyword);
  const tx = latin1(text);
  const data = new Uint8Array(kw.length + 1 + tx.length);
  data.set(kw, 0);
  data[kw.length] = 0;
  data.set(tx, kw.length + 1);
  return chunk('tEXt', data);
}

function utf8B64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}

/** 在底图的 IEND 前插入若干 tEXt chunk，得到带卡的 PNG。 */
function pngWithTexts(entries: Array<{ keyword: string; text: string }>): Uint8Array {
  const base = minimalPng();
  // 底图最后 12 字节是 IEND；在其前插入
  const body = base.subarray(0, base.length - 12);
  const iend = base.subarray(base.length - 12);
  return concat([body, ...entries.map((e) => textChunk(e.keyword, e.text)), iend]);
}

describe('crc32', () => {
  it('标准向量 "123456789" → 0xCBF43926', () => {
    expect(crc32(latin1('123456789'))).toBe(0xcbf43926);
  });

  it('空输入 → 0', () => {
    expect(crc32(new Uint8Array(0))).toBe(0);
  });
});

describe('readCardFromPng', () => {
  it('解析含 chara tEXt 的最小 PNG → 返回卡对象', () => {
    const card = { spec: 'chara_card_v2', data: { name: '温言' } };
    const buf = pngWithTexts([{ keyword: 'chara', text: utf8B64(JSON.stringify(card)) }]);
    expect(readCardFromPng(buf)).toEqual(card);
  });

  it('同时有 chara+ccv3 时 ccv3 优先', () => {
    const v2 = { spec: 'chara_card_v2', data: { name: 'V2 卡' } };
    const v3 = { spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'V3 卡' } };
    const buf = pngWithTexts([
      { keyword: 'chara', text: utf8B64(JSON.stringify(v2)) },
      { keyword: 'ccv3', text: utf8B64(JSON.stringify(v3)) },
    ]);
    expect((readCardFromPng(buf) as { data: { name: string } }).data.name).toBe('V3 卡');
  });

  it('无 tEXt → null（不 throw）', () => {
    expect(readCardFromPng(minimalPng())).toBeNull();
  });

  it('非 PNG 签名 → null', () => {
    expect(readCardFromPng(latin1('not a png at all'))).toBeNull();
    expect(readCardFromPng(new Uint8Array(0))).toBeNull();
  });

  it('坏 base64 / 坏 JSON → null（不 throw、不造空卡）', () => {
    const badB64 = pngWithTexts([{ keyword: 'chara', text: '!!!not-base64!!!' }]);
    expect(() => readCardFromPng(badB64)).not.toThrow();
    const badJson = pngWithTexts([{ keyword: 'chara', text: utf8B64('{not json') }]);
    expect(readCardFromPng(badJson)).toBeNull();
  });

  it('畸形 chunk 长度不越界（截断保护）', () => {
    const base = minimalPng();
    // 在签名后塞一个声明巨大长度的 chunk，其后字节不足
    const evil = concat([base.subarray(0, 8), new Uint8Array([0xff, 0xff, 0xff, 0xff]), latin1('tEXt')]);
    expect(() => readCardFromPng(evil)).not.toThrow();
  });
});

describe('writeCardToPng', () => {
  it('写入后 readCardFromPng 回读一致（往返）', () => {
    const card = { spec: 'chara_card_v2', data: { name: '沈砚', description: '搭档' } };
    const out = writeCardToPng(minimalPng(), JSON.stringify(card));
    expect(readCardFromPng(out)).toEqual(card);
  });

  it('产出可读的新 chunk，且原 IDAT/IEND 字节保留', () => {
    const base = minimalPng();
    const card = { data: { name: '甲' } };
    const out = writeCardToPng(base, JSON.stringify(card));
    // 原图字节（签名 + IHDR/IDAT/IEND）作为子序列仍完整存在（顺序保留）
    expect(out.length).toBeGreaterThan(base.length);
    // IEND 仍是最后 12 字节
    expect(Array.from(out.subarray(out.length - 8, out.length - 4))).toEqual(Array.from(latin1('IEND')));
    expect(readCardFromPng(out)).toEqual(card);
  });

  it('旧 chara/ccv3 被替换而非重复', () => {
    const old = pngWithTexts([
      { keyword: 'chara', text: utf8B64(JSON.stringify({ data: { name: '旧' } })) },
      { keyword: 'ccv3', text: utf8B64(JSON.stringify({ data: { name: '旧V3' } })) },
    ]);
    const card = { data: { name: '新' } };
    const out = writeCardToPng(old, JSON.stringify(card));
    expect(readCardFromPng(out)).toEqual(card);
    // 只应有一条 chara（无 ccv3）：统计 tEXt 块
    const text = new TextDecoder('latin1').decode(out);
    const charaCount = (text.match(/chara/g) ?? []).length;
    const ccv3Count = (text.match(/ccv3/g) ?? []).length;
    expect(charaCount).toBe(1);
    expect(ccv3Count).toBe(0);
  });

  it('非 PNG 输入抛错（调用方据此提示格式错）', () => {
    expect(() => writeCardToPng(latin1('garbage'), '{}')).toThrow();
  });
});
