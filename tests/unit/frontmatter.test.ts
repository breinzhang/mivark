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

  it('parses multiline quoted, plain, flow, and indented block YAML fields without dropping lines', () => {
    const raw = [
      '---',
      'plain: First line of summary',
      '  second line continues',
      'paragraphs: First paragraph',
      '',
      '  second paragraph',
      'quoted: "Line one',
      '  line two"',
      "single: 'Alpha ''A''",
      "  Beta'",
      'flowList: [',
      '  alpha, # first',
      '  "beta, two",',
      ']',
      'flowMap: {',
      '  env: prod,',
      '  retries: 3',
      '}',
      'indentedBlock: |2-',
      '    kept indent',
      '  base line',
      'foldedKeep: >2+',
      '  first part',
      '  second part',
      '---',
      '',
    ].join('\n');

    const parsed = parseFrontmatter(raw);
    expect(parsed?.entries).toEqual([
      {
        key: 'plain',
        value: { kind: 'scalar', value: 'First line of summary second line continues' },
      },
      {
        key: 'paragraphs',
        value: { kind: 'block', value: 'First paragraph\n\nsecond paragraph' },
      },
      { key: 'quoted', value: { kind: 'scalar', value: 'Line one line two' } },
      { key: 'single', value: { kind: 'scalar', value: "Alpha 'A' Beta" } },
      { key: 'flowList', value: { kind: 'list', items: ['alpha', 'beta, two'] } },
      {
        key: 'flowMap',
        value: { kind: 'block', value: '{\n  env: prod,\n  retries: 3\n}' },
      },
      {
        key: 'indentedBlock',
        value: { kind: 'block', value: '  kept indent\nbase line' },
      },
      {
        key: 'foldedKeep',
        value: { kind: 'block', value: 'first part second part' },
      },
    ]);
  });

  it('falls back to complete raw YAML instead of silently dropping unparsed lines', () => {
    const raw = ['---', 'title: Valid', '? complex key', ': complex value', '---', ''].join('\n');
    expect(parseFrontmatter(raw)).toEqual({
      entries: [],
      raw: 'title: Valid\n? complex key\n: complex value',
    });
  });

  it('parses ~600 KB multiline YAML without overflowing the call stack', () => {
    const lineCount = 130_000;
    const blockLines = Array.from({ length: lineCount }, () => '  abcd').join('\n');
    const markdown = `---\npayload: |\n${blockLines}\n---\n\n# Large Heading\n`;
    expect(markdown.length).toBeGreaterThan(600_000);

    const prepared = prepareMarkdown(markdown);
    expect(prepared.frontmatter?.entries).toHaveLength(1);
    expect(prepared.frontmatter?.entries[0]?.key).toBe('payload');
    expect(prepared.headings).toEqual([
      { id: 'large-heading', title: 'Large Heading', level: 1, line: lineCount + 5 },
    ]);
  });
});

describe('prepareMarkdown frontmatter handling', () => {
  it('does not swallow body content after an empty YAML frontmatter when a thematic break follows', () => {
    const markdown = [
      '---',
      '---',
      '',
      '# First Heading',
      '',
      '---',
      '',
      '## Second Heading',
      '',
    ].join('\n');
    const prepared = prepareMarkdown(markdown);
    expect(prepared.frontmatter).toEqual({ entries: [], raw: '' });
    expect(prepared.tree.children.map((node) => node.type)).toEqual([
      'heading',
      'thematicBreak',
      'heading',
    ]);
    expect(prepared.headings).toEqual([
      { id: 'first-heading', title: 'First Heading', level: 1, line: 4 },
      { id: 'second-heading', title: 'Second Heading', level: 2, line: 8 },
    ]);
  });

  it('recovers multi-level Windows backslash relative links and preserves Markdown punctuation escapes', () => {
    const markdown = [
      '[Two Up](..\\..\\other\\doc.md#sec)',
      '',
      '[Three Up](..\\..\\..\\a\\_b\\-c\\target.md)',
      '',
      '[Nested](sub\\deep\\doc.md)',
      '',
      '![Diagram](..\\..\\assets\\pic.png)',
      '',
      '[Guide](docs/release\\_notes.md)',
      '',
      '![Icon](assets/icon\\-dark.png)',
      '',
      '[Ref][doc-ref]',
      '',
      '[Escaped](foo\\(1\\).md)',
      '',
      '[doc-ref]: ..\\..\\ref\\note.md',
      '',
    ].join('\n');

    const prepared = prepareMarkdown(markdown);
    const urls: string[] = [];
    const walk = (node: { type: string; url?: string; children?: unknown[] }) => {
      if (
        (node.type === 'link' || node.type === 'image' || node.type === 'definition') &&
        node.url
      ) {
        urls.push(`${node.type}:${node.url}`);
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children)
          walk(child as { type: string; url?: string; children?: unknown[] });
      }
    };
    walk(prepared.tree as unknown as { type: string; url?: string; children?: unknown[] });

    expect(urls).toEqual([
      'link:../../other/doc.md#sec',
      'link:../../../a/_b/-c/target.md',
      'link:sub/deep/doc.md',
      'image:../../assets/pic.png',
      'link:docs/release_notes.md',
      'image:assets/icon-dark.png',
      'link:foo(1).md',
      'definition:../../ref/note.md',
    ]);
  });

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
