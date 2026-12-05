// @vitest-environment node
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { isCharx, readCardFromCharx } from './charx';

const enc = new TextEncoder();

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

interface ZipFile {
  name: string;
  data: Uint8Array;
  /** true=deflate(8)，false=store(0) */
  deflate: boolean;
}

/** 构造一个最小合法 zip（无压缩注释/extra），用于测试解析器。 */
function makeZip(files: ZipFile[]): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const payload = f.deflate ? new Uint8Array(deflateRawSync(f.data)) : f.data;
    const method = f.deflate ? 8 : 0;

    const local = new Uint8Array(30 + nameBytes.length + payload.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(8, method, true);
    lv.setUint32(14, 0, true); // crc（读路径不校验，填 0）
    lv.setUint32(18, payload.length, true);
    lv.setUint32(22, f.data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(payload, 30 + nameBytes.length);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(10, method, true);
    cv.setUint32(16, 0, true); // crc
    cv.setUint32(20, payload.length, true);
    cv.setUint32(24, f.data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true); // local header offset
    central.set(nameBytes, 46);

    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }

  const cd = concat(centrals);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cd.length, true);
  ev.setUint32(16, offset, true);

  return concat([...locals, cd, eocd]);
}

const CARD = { spec: 'chara_card_v2', data: { name: '林墨', description: '测试角色' } };
const CARD_JSON = JSON.stringify(CARD);

describe('isCharx', () => {
  it('识别 .charx 扩展名（大小写不敏感）', () => {
    expect(isCharx('foo.charx', '')).toBe(true);
    expect(isCharx('FOO.CHARX', 'application/octet-stream')).toBe(true);
  });
  it('识别 zip MIME', () => {
    expect(isCharx('foo.bin', 'application/zip')).toBe(true);
    expect(isCharx('foo.bin', 'application/x-zip-compressed')).toBe(true);
  });
  it('普通文件不误判', () => {
    expect(isCharx('foo.png', 'image/png')).toBe(false);
    expect(isCharx('foo.json', 'application/json')).toBe(false);
  });
});

describe('readCardFromCharx', () => {
  it('store(0) 压缩的 card.json 能解出 JSON', async () => {
    const zip = makeZip([{ name: 'card.json', data: enc.encode(CARD_JSON), deflate: false }]);
    expect(await readCardFromCharx(zip)).toEqual(CARD);
  });

  it('deflate(8) 压缩的 card.json 能解出 JSON', async () => {
    const zip = makeZip([{ name: 'card.json', data: enc.encode(CARD_JSON), deflate: true }]);
    expect(await readCardFromCharx(zip)).toEqual(CARD);
  });

  it('带资产与目录前缀时仍能找到 card.json（大小写不敏感）', async () => {
    const zip = makeZip([
      { name: 'assets/main.png', data: new Uint8Array([1, 2, 3]), deflate: false },
      { name: 'Card.JSON', data: enc.encode(CARD_JSON), deflate: true },
    ]);
    expect(await readCardFromCharx(zip)).toEqual(CARD);
  });

  it('无 card.json → null', async () => {
    const zip = makeZip([{ name: 'readme.txt', data: enc.encode('hi'), deflate: false }]);
    expect(await readCardFromCharx(zip)).toBeNull();
  });

  it('坏 zip（签名正确但截断）→ null 且不抛', async () => {
    const zip = makeZip([{ name: 'card.json', data: enc.encode(CARD_JSON), deflate: true }]);
    const truncated = zip.subarray(0, 10);
    await expect(readCardFromCharx(truncated)).resolves.toBeNull();
  });

  it('非 zip 输入 → null', async () => {
    expect(await readCardFromCharx(enc.encode('not a zip at all'))).toBeNull();
    expect(await readCardFromCharx(new Uint8Array(0))).toBeNull();
  });

  it('card.json 内容不是合法 JSON → null', async () => {
    const zip = makeZip([{ name: 'card.json', data: enc.encode('{ not json'), deflate: false }]);
    expect(await readCardFromCharx(zip)).toBeNull();
  });

  it('deflate 数据损坏 → null 且不抛', async () => {
    const zip = makeZip([{ name: 'card.json', data: enc.encode(CARD_JSON), deflate: true }]);
    // 把 card.json 的压缩数据整段填 0xFF（保留签名与中央目录），使 inflate 失败
    const corrupted = zip.slice();
    for (let i = 40; i < 40 + 16; i++) corrupted[i] = 0xff;
    await expect(readCardFromCharx(corrupted)).resolves.toBeNull();
  });
});
