import { expect, it } from 'vitest';
import { formatChannelImageSizes, parseChannelImageSizes } from './channel-image-sizes';

it('preserves the exact upstream model spelling and sizes', () => {
  const rows = parseChannelImageSizes('provider/Exact-V1 = 1024x1024, 1536x1024');
  expect(rows).toEqual([{ upstream_model: 'provider/Exact-V1', sizes: ['1024x1024', '1536x1024'] }]);
  expect(formatChannelImageSizes(rows ?? undefined)).toBe('provider/Exact-V1 = 1024x1024, 1536x1024');
  expect(parseChannelImageSizes('\n   ')).toEqual([]);
});

it.each(['*=1024x1024', 'x=auto', 'x=', 'x=1024X1024', 'x=1024x1024,1024x1024',
  'x=1024x1024\nx=1536x1024', 'x=1024x1024=512x512', 'x=512x512,',
  Array.from({ length: 17 }, (_, i) => `model-${i}=512x512`).join('\n'),
])('rejects invalid declarations without converting them to an empty write: %s', (text) => {
  expect(parseChannelImageSizes(text)).toBeNull();
});
