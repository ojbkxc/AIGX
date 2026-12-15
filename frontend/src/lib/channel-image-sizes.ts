export const IMAGE_SIZES = [
  '256x256', '512x512', '1024x1024', '1024x1536', '1536x1024', '1024x1792', '1792x1024',
] as const;

export type ImageSize = typeof IMAGE_SIZES[number];
export const isImageSize = (value: unknown): value is ImageSize => IMAGE_SIZES.some((size) => size === value);

export interface ChannelImageSizeDeclaration {
  upstream_model: string;
  sizes: ImageSize[];
}

export function formatChannelImageSizes(rows?: ChannelImageSizeDeclaration[]): string {
  return (rows ?? []).map(({ upstream_model, sizes }) => `${upstream_model} = ${sizes.join(', ')}`).join('\n');
}

/** Blank explicitly clears; malformed input never results in a write. */
export function parseChannelImageSizes(raw: string): ChannelImageSizeDeclaration[] | null {
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length > 16) return null;
  const names = new Set<string>();
  const rows: ChannelImageSizeDeclaration[] = [];
  for (const line of lines) {
    const [name, values, extra] = line.split('=').map((field) => field.trim());
    if (!name || !values || extra !== undefined || !/^[A-Za-z0-9._:/@-]{1,255}$/.test(name)
      || !/[A-Za-z0-9]/.test(name) || names.has(name)) return null;
    const sizes = values.split(',').map((value) => value.trim());
    if (!sizes.every(isImageSize) || new Set(sizes).size !== sizes.length) return null;
    rows.push({ upstream_model: name, sizes });
    names.add(name);
  }
  return rows;
}
