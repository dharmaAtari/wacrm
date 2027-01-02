import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isSubmitEnter } from './keyboard';

const press = (key: string, isComposing = false, keyCode = 13) => ({
  key,
  keyCode,
  nativeEvent: { isComposing },
});

describe('isSubmitEnter', () => {
  it('accepts a plain Enter', () => {
    expect(isSubmitEnter(press('Enter'))).toBe(true);
  });

  it('ignores Enter while an input method is composing', () => {
    expect(isSubmitEnter(press('Enter', true))).toBe(false);
  });

  it("ignores Safari's composition Enter (keyCode 229)", () => {
    expect(isSubmitEnter(press('Enter', false, 229))).toBe(false);
  });

  it('ignores other keys', () => {
    expect(isSubmitEnter(press('a', false, 65))).toBe(false);
  });
});

describe('Enter handlers in src/', () => {
  it('all go through isSubmitEnter', () => {
    const root = join(process.cwd(), 'src');
    const offenders = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.tsx') && !file.endsWith('.test.tsx'))
      // The one exception opens a file picker from a focused div: nothing is
      // typed there, so nothing can be composing.
      .filter((file) => !file.endsWith('import-modal.tsx'))
      .filter((file) =>
        /\.key\s*[!=]==?\s*["']Enter["']/.test(readFileSync(join(root, file), 'utf8'))
      );
    expect(offenders).toEqual([]);
  });
});
