/**
 * SillyTavern CHARX 角色卡读取（纯浏览器，不引重型库）。
 *
 * CHARX 本质是一个 zip 容器：`card.json`（v2/v3 角色卡）+ 头像/立绘等资产。
 * 本期只取 `card.json`，**不解压资产**（资产无 UI 与消费管线，见 ST-PARITY-SPEC §8）。
 *
 * 解压策略：优先浏览器原生 `DecompressionStream('deflate-raw')`，配一个手写的最小
 * ZIP 中央目录解析器（零依赖，风格对齐 `png-card.ts`）。仅支持 store(0)/deflate(8)
 * 两种压缩方法；不支持时不引 fflate，返回 null，调用方提示改用 PNG/JSON。
 *
 * 防御：非 zip 签名 / 找不到 EOCD / 无 `card.json` / 解压失败 / 坏 JSON →
 * 一律返回 null，**绝不 throw**、**绝不造空卡**。
 */

const ZIP_LOCAL_SIG = 0x04034b50;
const ZIP_CENTRAL_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
/** EOCD 最小 22 字节；注释最长 65535，故从尾部最多回扫 22+65535。 */
const EOCD_MAX_SCAN = 22 + 0xffff;

/** `.charx` 扩展名或 zip MIME 视为 CHARX。 */
export function isCharx(fileName: string, mime: string): boolean {
  if (/\.charx$/i.test(fileName)) return true;
  return mime === 'application/zip' || mime === 'application/x-zip-compressed';
}

interface ZipEntry {
  name: string;
  method: number;
  compSize: number;
  localOffset: number;
}

function hasZipSignature(buf: Uint8Array): boolean {
  // 任意 zip 的本地文件头/中央目录头签名都以 'PK' 开头（PK\x03\x04 最常见）。
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b;
}

/** 从尾部找 End of Central Directory，返回其偏移；找不到返回 -1。 */
function findEocd(view: DataView, len: number): number {
  const start = Math.max(0, len - EOCD_MAX_SCAN);
  for (let off = len - 22; off >= start; off--) {
    if (view.getUint32(off, true) === ZIP_EOCD_SIG) return off;
  }
  return -1;
}

/** 遍历中央目录，返回条目列表（只读名称/方法/压缩大小/本地头偏移）。 */
function readCentralDirectory(view: DataView, len: number): ZipEntry[] {
  const eocd = findEocd(view, len);
  if (eocd < 0) return [];
  const total = view.getUint16(eocd + 10, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (!total || cdOffset >= len) return [];

  const decoder = new TextDecoder('utf-8');
  const entries: ZipEntry[] = [];
  let off = cdOffset;
  for (let i = 0; i < total; i++) {
    if (off + 46 > len) break; // 越界即停，不读越界
    if (view.getUint32(off, true) !== ZIP_CENTRAL_SIG) break;
    const method = view.getUint16(off + 10, true);
    const compSize = view.getUint32(off + 20, true);
    const nameLen = view.getUint16(off + 28, true);
    const extraLen = view.getUint16(off + 30, true);
    const commentLen = view.getUint16(off + 32, true);
    const localOffset = view.getUint32(off + 42, true);
    if (off + 46 + nameLen > len) break;
    const name = decoder.decode(view.buffer.slice(view.byteOffset + off + 46, view.byteOffset + off + 46 + nameLen));
    entries.push({ name, method, compSize, localOffset });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** 取某条目在本地文件头之后的压缩数据（不校验 CRC，长度越界即停）。 */
function extractCompressed(view: DataView, buf: Uint8Array, entry: ZipEntry): Uint8Array | null {
  const off = entry.localOffset;
  if (off + 30 > buf.length) return null;
  if (view.getUint32(off, true) !== ZIP_LOCAL_SIG) return null;
  const nameLen = view.getUint16(off + 26, true);
  const extraLen = view.getUint16(off + 28, true);
  const dataStart = off + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compSize;
  if (entry.compSize <= 0 || dataEnd > buf.length) return null;
  return buf.subarray(dataStart, dataEnd);
}

/** deflate-raw 解压；环境不支持 DecompressionStream 时抛错由上层兜底。 */
async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream unsupported');
  }
  const source = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(data.slice()); // slice() 保证 ArrayBuffer 背衬，匹配 BufferSource
      controller.close();
    },
  });
  const decompressed = source.pipeThrough(new DecompressionStream('deflate-raw'));
  const out = await new Response(decompressed).arrayBuffer();
  return new Uint8Array(out);
}

/** 名称的 basename（兼容 `folder/card.json` 这类带目录的容器）。 */
function basename(name: string): string {
  const slash = name.lastIndexOf('/');
  return (slash >= 0 ? name.slice(slash + 1) : name).toLowerCase();
}

/**
 * 从 CHARX(zip) 字节读卡：定位 `card.json`（大小写不敏感）→ 解压 → JSON.parse。
 * 非 zip / 无 card.json / 不支持的压缩方法 / 解压失败 / 坏 JSON → null（不 throw）。
 */
export async function readCardFromCharx(buf: Uint8Array): Promise<unknown | null> {
  try {
    if (!hasZipSignature(buf)) return null;
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const entry = readCentralDirectory(view, buf.length).find((e) => basename(e.name) === 'card.json');
    if (!entry) return null;

    const compressed = extractCompressed(view, buf, entry);
    if (!compressed) return null;

    let jsonBytes: Uint8Array;
    if (entry.method === 0) {
      jsonBytes = compressed; // store：原样
    } else if (entry.method === 8) {
      jsonBytes = await inflateRaw(compressed); // deflate
    } else {
      return null; // 其它压缩方法（bzip2/lzma…）不支持
    }

    const json = new TextDecoder('utf-8').decode(jsonBytes);
    return JSON.parse(json) as unknown;
  } catch {
    return null;
  }
}
