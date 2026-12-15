import { describe, expect, it } from 'vitest';
import { extractTrailingMarkdownReference } from '../../src/features/markdown/richFileLinks';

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
    expect(extractTrailingMarkdownReference('![]()')).toEqual({
      isImage: true,
      start: 0,
      raw: '![]()',
      label: '',
      inner: '',
    });
  });
});
