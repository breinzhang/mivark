import { describe, expect, it } from 'vitest';
import { fileLinkReference, isWindowsBackslashPath } from '../../src/features/markdown/fileLinks';
import {
  extractTrailingMarkdownReference,
  extractWholeMarkdownReference,
  findMarkdownReferences,
  isInsideOpenMarkdownTargetText,
  normalizeTargetReference,
} from '../../src/features/markdown/richFileLinks';

describe('extractTrailingMarkdownReference', () => {
  it('extracts trailing links and images including spaces, Windows paths, and balanced parentheses', () => {
    expect(extractTrailingMarkdownReference('See [Report](./my report.md)')).toEqual({
      isImage: false,
      start: 4,
      raw: '[Report](./my report.md)',
      label: 'Report',
      inner: './my report.md',
    });

    expect(extractTrailingMarkdownReference('![Diagram](assets/photo (1).png)')).toEqual({
      isImage: true,
      start: 0,
      raw: '![Diagram](assets/photo (1).png)',
      label: 'Diagram',
      inner: 'assets/photo (1).png',
    });

    expect(extractTrailingMarkdownReference('![Diagram](assets/photo (1)')).toBeNull();
    expect(extractTrailingMarkdownReference('[L](docs/intro.md "Step 1)')).toBeNull();
    expect(extractTrailingMarkdownReference('![Img](docs/pic.png "Step 1)')).toBeNull();
    expect(extractTrailingMarkdownReference("[L](docs/intro.md 'Step 1)")).toBeNull();
    expect(extractTrailingMarkdownReference('[L](<docs/my file.md> "Step 1)')).toBeNull();
    expect(extractTrailingMarkdownReference('[L](docs/intro.md "Step 1) Open")')).toEqual({
      isImage: false,
      start: 0,
      raw: '[L](docs/intro.md "Step 1) Open")',
      label: 'L',
      inner: 'docs/intro.md "Step 1) Open"',
    });
    expect(extractTrailingMarkdownReference('![Img](docs/pic.png "Step 1) Open")')).toEqual({
      isImage: true,
      start: 0,
      raw: '![Img](docs/pic.png "Step 1) Open")',
      label: 'Img',
      inner: 'docs/pic.png "Step 1) Open"',
    });
    expect(extractTrailingMarkdownReference('[L](docs/intro.md "A \\"quote\\" 1)")')).toEqual({
      isImage: false,
      start: 0,
      raw: '[L](docs/intro.md "A \\"quote\\" 1)")',
      label: 'L',
      inner: 'docs/intro.md "A \\"quote\\" 1)"',
    });
    expect(extractTrailingMarkdownReference('![]()')).toEqual({
      isImage: true,
      start: 0,
      raw: '![]()',
      label: '',
      inner: '',
    });
  });

  it('handles long backslash runs and escaped brackets in link labels', () => {
    for (const label of ['\\'.repeat(32_000), 'a\\[b', 'a\\]b']) {
      const raw = `[${label}](file.md)`;
      const start = performance.now();
      const whole = extractWholeMarkdownReference(raw);
      const trailing = extractTrailingMarkdownReference(raw);
      expect(performance.now() - start).toBeLessThan(100);
      expect(whole).toMatchObject({ label, inner: 'file.md' });
      expect(trailing).toEqual(whole);
    }
  });

  it('extracts whole Markdown references in linear time without quadratic rescanning on pathological input', () => {
    expect(extractWholeMarkdownReference('[![Logo](assets/logo.png)](guide.md)')).toEqual({
      isImage: false,
      start: 0,
      raw: '[![Logo](assets/logo.png)](guide.md)',
      label: '![Logo](assets/logo.png)',
      inner: 'guide.md',
    });
    expect(extractWholeMarkdownReference('See [Report](./my report.md)')).toBeNull();

    const pathological = '[x]('.repeat(16_000) + 'end)';
    const start = performance.now();
    expect(extractWholeMarkdownReference(pathological)).toBeNull();
    const trailing = extractTrailingMarkdownReference(pathological);
    const elapsedMs = performance.now() - start;

    expect(trailing?.raw).toBe('[x](end)');
    expect(elapsedMs).toBeLessThan(50);
  });
});

describe('findMarkdownReferences', () => {
  it('finds multiple references, nested linked images, quoted titles, and angle destinations', () => {
    expect(
      findMarkdownReferences('See [A](./a.md) and [B](./my report.md) and ![Img](pic.png)'),
    ).toEqual([
      {
        isImage: false,
        start: 4,
        end: 15,
        raw: '[A](./a.md)',
        label: 'A',
        inner: './a.md',
      },
      {
        isImage: false,
        start: 20,
        end: 39,
        raw: '[B](./my report.md)',
        label: 'B',
        inner: './my report.md',
      },
      {
        isImage: true,
        start: 44,
        end: 59,
        raw: '![Img](pic.png)',
        label: 'Img',
        inner: 'pic.png',
      },
    ]);

    expect(findMarkdownReferences('[![Logo](assets/logo.png)](guide.md)')).toEqual([
      {
        isImage: false,
        start: 0,
        end: 36,
        raw: '[![Logo](assets/logo.png)](guide.md)',
        label: '![Logo](assets/logo.png)',
        inner: 'guide.md',
      },
    ]);

    expect(
      findMarkdownReferences(
        '[L](docs/intro.md "Step 1) Open") and [Q](<docs/a(b.md> "A \\"quote\\" 1)")',
      ),
    ).toEqual([
      {
        isImage: false,
        start: 0,
        end: 33,
        raw: '[L](docs/intro.md "Step 1) Open")',
        label: 'L',
        inner: 'docs/intro.md "Step 1) Open"',
      },
      {
        isImage: false,
        start: 38,
        end: 73,
        raw: '[Q](<docs/a(b.md> "A \\"quote\\" 1)")',
        label: 'Q',
        inner: '<docs/a(b.md> "A \\"quote\\" 1)"',
      },
    ]);

    expect(findMarkdownReferences('[L](docs/intro.md "Step 1)')).toEqual([]);
    expect(findMarkdownReferences('[L](<docs/my file.md> "Step 1)')).toEqual([]);

    // Never swallow nested references inside a destination or another link inside a label.
    expect(findMarkdownReferences('[a](./a.md y [b](./b.md))')).toEqual([
      {
        isImage: false,
        start: 13,
        end: 24,
        raw: '[b](./b.md)',
        label: 'b',
        inner: './b.md',
      },
    ]);
    expect(findMarkdownReferences('[a [b](c.md) d](e.md)')).toEqual([
      {
        isImage: false,
        start: 3,
        end: 12,
        raw: '[b](c.md)',
        label: 'b',
        inner: 'c.md',
      },
    ]);
    expect(findMarkdownReferences('[a](./a.md y ![img](pic.png))')).toEqual([
      {
        isImage: true,
        start: 13,
        end: 28,
        raw: '![img](pic.png)',
        label: 'img',
        inner: 'pic.png',
      },
    ]);
  });

  it('stays linear on pathological inputs', () => {
    const cases = [
      '[x]('.repeat(16_000) + 'end)',
      '[x](' + ')'.repeat(16_000),
      '[x](a'.repeat(8_000) + ')'.repeat(8_000),
      '[x](<'.repeat(16_000) + ')'.repeat(16_000),
      '[x](<'.repeat(16_000) + '>)' + ')'.repeat(15_999),
      '[x]('.repeat(16_000) + '"' + ')'.repeat(16_000),
      '[x]('.repeat(16_000) + ' "' + ')'.repeat(16_000),
      '[x](a "'.repeat(8_000) + '")'.repeat(8_000),
      '\\'.repeat(32_000),
      '[L](a.md " ' + '")'.repeat(8_000),
    ];
    for (const input of cases) {
      const start = performance.now();
      findMarkdownReferences(input);
      expect(performance.now() - start).toBeLessThan(100);
    }

    const angleStart = performance.now();
    extractTrailingMarkdownReference('[L](a ' + '>'.repeat(20_000) + ')');
    expect(performance.now() - angleStart).toBeLessThan(50);
  });
});

describe('isInsideOpenMarkdownTargetText', () => {
  it('detects open Markdown link targets including nested parens and escaped brackets', () => {
    expect(isInsideOpenMarkdownTargetText('[doc](./_draft_')).toBe(true);
    expect(isInsideOpenMarkdownTargetText('[doc](./photo (1)_v1_')).toBe(true);
    expect(isInsideOpenMarkdownTargetText('[a\\]b](./_draft_')).toBe(true);
    expect(isInsideOpenMarkdownTargetText('[a](./b) _italic_')).toBe(false);
    expect(isInsideOpenMarkdownTargetText('plain (text _italic_')).toBe(false);
  });
});

describe('normalizeTargetReference vs raw OS fileLinkReference', () => {
  it('preserves existing percent-encoding and fragments for Markdown references', () => {
    expect(normalizeTargetReference('C:/Docs/my%20report.md#intro')).toBe(
      'C:/Docs/my%20report.md#intro',
    );
    expect(normalizeTargetReference('C:/Docs/my%20report.png')).toBe('C:/Docs/my%20report.png');
    expect(normalizeTargetReference('C:/Docs/my report.md#intro')).toBe(
      'C:/Docs/my%20report.md#intro',
    );
    expect(normalizeTargetReference('C:\\Docs\\my%20report.md#intro')).toBe(
      'C:/Docs/my%20report.md#intro',
    );
    expect(normalizeTargetReference('C:\\Docs\\my report.md#intro')).toBe(
      'C:/Docs/my%20report.md#intro',
    );
    expect(normalizeTargetReference('..\\..\\shared\\my report.md#sec')).toBe(
      '../../shared/my%20report.md#sec',
    );
    expect(normalizeTargetReference('C:\\Docs\\test\\(1\\).md')).toBe('C:/Docs/test(1).md');
    expect(normalizeTargetReference('C:\\Docs\\test\\(1\\) copy.md')).toBe(
      'C:/Docs/test(1)%20copy.md',
    );
    expect(normalizeTargetReference('\\\\server\\share\\test\\(1\\) copy.md#top')).toBe(
      'file://server/share/test(1)%20copy.md#top',
    );
    expect(normalizeTargetReference('\\\\server\\share\\readme.md#top')).toBe(
      'file://server/share/readme.md#top',
    );
    expect(normalizeTargetReference('\\\\server\\share\\my%20doc.md#top')).toBe(
      'file://server/share/my%20doc.md#top',
    );
    expect(normalizeTargetReference('\\\\?\\UNC\\server\\share\\readme.md#top')).toBe(
      'file://server/share/readme.md#top',
    );
  });

  it('encodes literal # and % characters when converting raw OS Windows paths', () => {
    expect(fileLinkReference('C:\\Docs\\report #1 100%.md')).toBe(
      'C:/Docs/report%20%231%20100%25.md',
    );
    expect(fileLinkReference('C:\\Docs\\my%20literal#2.md')).toBe('C:/Docs/my%2520literal%232.md');
  });

  it('does not treat CommonMark punctuation escapes in POSIX paths as Windows separators', () => {
    expect(isWindowsBackslashPath('docs/release\\_notes.md')).toBe(false);
    expect(isWindowsBackslashPath('assets/icon\\-dark.png')).toBe(false);
    expect(isWindowsBackslashPath('C:/Docs/release\\_notes.md')).toBe(false);
    expect(isWindowsBackslashPath('..\\..\\shared\\intro.md#sec')).toBe(true);
    expect(isWindowsBackslashPath('sub\\deep\\doc.md')).toBe(true);
    expect(isWindowsBackslashPath('C:\\Docs\\note.md')).toBe(true);
  });
});
