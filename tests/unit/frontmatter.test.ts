import { describe, expect, it } from 'vitest';
import { parseFrontmatter } from '../../src/features/markdown/frontmatter';
import { prepareMarkdown } from '../../src/features/markdown/prepareMarkdown';

describe('parseFrontmatter', () => {
  it('parses scalars, flow arrays, block lists, comments, and block scalars', () => {
    const raw = [
      '---',
      '# header comment',
      'title: "Fixture doc"',
      "author: 'Jane ''J'' Doe' # inline comment",
      'tags:',
      '  - alpha',
      '  - beta',
      'keywords: [one, "two, three", four]',
      'summary: |',
      '  First line',
      '  Second line',
      'count: 3',
      '---',
      '',
    ].join('\n');

    const parsed = parseFrontmatter(raw);
    expect(parsed?.entries).toEqual([
      { key: 'title', value: { kind: 'scalar', value: 'Fixture doc' } },
      { key: 'author', value: { kind: 'scalar', value: "Jane 'J' Doe" } },
      { key: 'tags', value: { kind: 'list', items: ['alpha', 'beta'] } },
      { key: 'keywords', value: { kind: 'list', items: ['one', 'two, three', 'four'] } },
      { key: 'summary', value: { kind: 'block', value: 'First line\nSecond line' } },
      { key: 'count', value: { kind: 'scalar', value: '3' } },
    ]);
  });

  it('handles empty frontmatter and unparseable fallback', () => {
    expect(parseFrontmatter('')).toBeNull();
    expect(parseFrontmatter('---\n---\n')).toEqual({ entries: [], raw: '' });
    expect(parseFrontmatter('---\nnot a key value line\n---\n')).toEqual({
      entries: [],
      raw: 'not a key value line',
    });
  });
});

describe('prepareMarkdown frontmatter handling', () => {
  it('strips YAML frontmatter from the body AST and preserves source heading line numbers', () => {
    const markdown = [
      '---',
      'title: "Release Notes"',
      'tags:',
      '  - desktop',
      '  - markdown',
      '---',
      '',
      '# Overview',
      '',
      'Body text.',
      '',
      '---',
      '',
      '## Details',
      '',
    ].join('\n');

    const prepared = prepareMarkdown(markdown);
    expect(prepared.frontmatter?.entries).toEqual([
      { key: 'title', value: { kind: 'scalar', value: 'Release Notes' } },
      { key: 'tags', value: { kind: 'list', items: ['desktop', 'markdown'] } },
    ]);
    expect(prepared.tree.children.map((node) => node.type)).toEqual([
      'heading',
      'paragraph',
      'thematicBreak',
      'heading',
    ]);
    expect(prepared.headings).toEqual([
      { id: 'overview', title: 'Overview', level: 1, line: 8 },
      { id: 'details', title: 'Details', level: 2, line: 14 },
    ]);
  });
});
