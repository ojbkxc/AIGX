// @vitest-environment node
import { expect, test } from 'vitest';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';

test('frontend sources, tooling and browser tests stay TypeScript-only', () => {
  const files = readdirSync('.', { withFileTypes: true }).filter(file => file.isFile()).map(file => file.name);
  for (const dir of ['src', 'scripts', 'e2e']) {
    for (const file of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (file.isFile()) files.push(resolve(file.parentPath, file.name));
    }
  }
  expect(files.filter(file => /\.[cm]?jsx?$/i.test(file))).toEqual([]);
});
