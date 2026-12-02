/**
 * SillyTavern 角色卡 PNG 读写（纯浏览器，不引重型库）。
 *
 * 卡数据塞在 PNG 的 `tEXt` chunk 里：`keyword\0base64(UTF-8 JSON)`。
 * keyword 是 `chara`(v2) 或 `ccv3`(v3)；**读时 ccv3 优先**，写时只写 `chara`(v2)
 * （lead 拍板：导出只写 chara，不写 ccv3）。
 *
 * 实现三件小事：遍历 chunk、自写 CRC32（多项式 0xEDB88320）、base64/UTF-8 互转。
 * `tEXt` 不压缩，故无需 pako/fflate；`atob/btoa` 只处理 Latin-1，UTF-8 必须经
 * `Uint8Array` 中转。
 *
 * 防御：非 PNG 签名 / 无 tEXt / base64 坏 / JSON parse 失败 → 返回 null，**绝不 throw**
 * 也**绝不造空卡**（空卡导入成功比失败更让人困惑）。
 */

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** CRC32 查表（PNG 标准多项式 0xEDB88320）。 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC32（PNG 标准：多项式 0xEDB88320，初值/异或均 0xFFFFFFFF）。 */
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function latin1Bytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

/** UTF-8 字符串 → 标准 base64（带 `=` padding，字母表 A-Za-z0-9+/）。 */
function utf8ToBase64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

/** 标准 base64 → UTF-8 字符串；坏 base64 抛错由调用方捕获。 */
function base64ToUtf8(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}

/** 拼一个完整 chunk：length + type + data + crc(type+data)。 */
function encodeChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  const typeBytes = latin1Bytes(type);
  out.set(typeBytes, 4);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length)); // CRC over type+data
  view.setUint32(8 + data.length, crc >>> 0, false);
  return out;
}

/** 拼一个 tEXt chunk（keyword\0text）。 */
function makeTextChunk(keyword: string, text: string): Uint8Array {
  const kw = latin1Bytes(keyword);
  const tx = latin1Bytes(text);
  const data = new Uint8Array(kw.length + 1 + tx.length);
  data.set(kw, 0);
  data[kw.length] = 0;
  data.set(tx, kw.length + 1);
  return encodeChunk('tEXt', data);
}

function hasPngSignature(buf: Uint8Array): boolean {
  if (buf.length < 8) return false;
  for (let i = 0; i < 8; i++) if (buf[i] !== PNG_SIGNATURE[i]) return false;
  return true;
}

interface RawChunk {
  type: string;
  /** 原样字节（含 length/type/data/crc），写回时原封不动保留。 */
  raw: Uint8Array;
  /** data 段（不含 length/type/crc）。 */
  data: Uint8Array;
}

/** 遍历 PNG chunk；遇到 IEND 停止。畸形长度不越界（截断保护）。 */
function readChunks(buf: Uint8Array): RawChunk[] {
  const chunks: RawChunk[] = [];
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const decoder = new TextDecoder('latin1');
  let off = 8;
  while (off + 8 <= buf.length) {
    const len = view.getUint32(off, false);
    const end = off + 12 + len;
    if (end > buf.length) break; // 畸形长度：停止，不读越界
    chunks.push({
      type: decoder.decode(buf.subarray(off + 4, off + 8)),
      raw: buf.subarray(off, end),
      data: buf.subarray(off + 8, off + 8 + len),
    });
    off = end;
    if (chunks[chunks.length - 1].type === 'IEND') break;
  }
  return chunks;
}

/**
 * 从 PNG 字节读卡：扫 `tEXt`，`ccv3` 优先于 `chara`；解码 base64→UTF-8→JSON。
 * 非 PNG / 无 tEXt / 坏 base64 / 坏 JSON → null（不 throw、不造空卡）。
 */
export function readCardFromPng(buf: Uint8Array): unknown | null {
  try {
    if (!hasPngSignature(buf)) return null;
    const decoder = new TextDecoder('latin1');
    let ccv3: string | null = null;
    let chara: string | null = null;
    for (const chunk of readChunks(buf)) {
      if (chunk.type !== 'tEXt') continue;
      const nul = chunk.data.indexOf(0);
      if (nul < 0) continue;
      const keyword = decoder.decode(chunk.data.subarray(0, nul)).toLowerCase();
      const text = decoder.decode(chunk.data.subarray(nul + 1));
      if (keyword === 'ccv3') ccv3 = text;
      else if (keyword === 'chara') chara = text;
    }
    const b64 = ccv3 ?? chara;
    if (!b64) return null;
    const json = base64ToUtf8(b64);
    return JSON.parse(json) as unknown;
  } catch {
    return null;
  }
}

/**
 * 把卡 JSON 写进 PNG：删旧 `chara`/`ccv3` tEXt，在 IEND 前插一条新的 `chara`(v2)。
 * 保留原图所有其它 chunk 的原始字节（含各自 CRC），**不改 IHDR/IDAT/IEND 字节**，
 * 只给新 chunk 算 CRC。只写 `chara`（lead 拍板，不写 ccv3）。
 *
 * 传入非 PNG（无签名）时抛错——调用方据此提示格式错。
 */
export function writeCardToPng(imageBuf: Uint8Array, cardJson: string): Uint8Array {
  if (!hasPngSignature(imageBuf)) throw new Error('not a PNG');
  const decoder = new TextDecoder('latin1');
  const chunks = readChunks(imageBuf);
  if (!chunks.length) throw new Error('no chunks');

  // 过滤旧 chara/ccv3 tEXt（避免重复/陈旧）
  const kept = chunks.filter((c) => {
    if (c.type !== 'tEXt') return true;
    const nul = c.data.indexOf(0);
    if (nul < 0) return true;
    const kw = decoder.decode(c.data.subarray(0, nul)).toLowerCase();
    return kw !== 'chara' && kw !== 'ccv3';
  });

  const newChara = makeTextChunk('chara', utf8ToBase64(cardJson));
  const parts: Uint8Array[] = [imageBuf.subarray(0, 8)];
  let inserted = false;
  for (const c of kept) {
    if (c.type === 'IEND' && !inserted) {
      parts.push(newChara);
      inserted = true;
    }
    parts.push(c.raw);
  }
  if (!inserted) {
    // 没有 IEND（畸形图）：追加新块后补一个 IEND 兜底
    parts.push(newChara);
    parts.push(encodeChunk('IEND', new Uint8Array(0)));
  }

  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}
