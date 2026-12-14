import { describe, expect, it } from 'vitest';
import { archivableImagePrompt, canArchiveImage, limitImageHistory, type LocalImageEntry } from './image-local-history';

function row(id: number, size = 1, type = 'image/png'): LocalImageEntry {
  return { id: String(id), createdAt: id, blob: new Blob([new Uint8Array(size)], { type }) };
}

describe('local image history admission and limits', () => {
  it('bounds the amount of binary data and the number of newest records', () => {
    expect(limitImageHistory(Array.from({ length: 7 }, (_, i) => row(i))).map((entry) => entry.id)).toEqual(['0', '1', '2', '3', '4']);
    const mib = 1024 * 1024;
    expect(canArchiveImage(row(1, 4 * mib).blob)).toBe(true);
    expect(canArchiveImage(row(1, 4 * mib + 1).blob)).toBe(false);
    expect(limitImageHistory(Array.from({ length: 4 }, (_, i) => row(i, 4 * mib))).map((entry) => entry.id)).toEqual(['0', '1', '2']);
  });

  it('does not serialize URLs or unrecognized metadata with a raster entry', () => {
    const valid = row(1);
    expect(limitImageHistory([
      { ...valid, providerUrl: 'https://provider.invalid/signed', key: 'never-store' },
      { id: '2', createdAt: 2, url: 'https://provider.invalid/signed' },
      row(3, 1, 'image/svg+xml'),
      { ...row(4), createdAt: Number.MAX_SAFE_INTEGER },
      { ...row(5), prompt: 'https://provider.invalid/assets?signature=secret' },
    ])).toEqual([valid, row(5)]);
  });

  it('allows an ordinary prompt but rejects current credentials and accidental links or bearer syntax', () => {
    expect(archivableImagePrompt('  一间雨夜亮着灯的书店  ')).toBe('一间雨夜亮着灯的书店');
    for (const prompt of [
      'fixture-key 这是测试', 'session-fixture 藏在正文', 'fetch https://photo.invalid/x?sig=secret',
      'Bearer xyz987654', 'token: forgotten-secret', 'sk-synthetic_1234', 'at //photo.invalid/file?sig=secret',
    ]) expect(archivableImagePrompt(prompt, ['fixture-key', 'session-fixture'])).toBeUndefined();
  });
});
