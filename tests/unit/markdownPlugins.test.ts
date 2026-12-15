import { prepareMarkdown } from '../../src/features/markdown/prepareMarkdown';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { describe, expect, it } from 'vitest';
import {
  recoverWindowsBackslashUrls,
  remarkEmptyLinePlaceholder,
  remarkUnderline,
  type MdastLikeNode,
} from '../../src/features/markdown/markdownPlugins';

function runPlugins(markdown: string): MdastLikeNode {
  const tree = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .parse(markdown) as unknown as MdastLikeNode;
  remarkUnderline()(tree);
  remarkEmptyLinePlaceholder()(tree);
  return tree;
}

describe('remarkUnderline', () => {
  it('pairs exact bare <u>...</u> tags inside phrasing containers', () => {
    const tree = runPlugins('Hello <u>world **bold**</u>!');
    const paragraph = tree.children![0]!;
    expect(paragraph.children).toHaveLength(3);
    expect(paragraph.children![0]).toMatchObject({ type: 'text', value: 'Hello ' });
    expect(paragraph.children![1]).toMatchObject({
      type: 'mivarkUnderline',
      data: { hName: 'u', hProperties: {} },
      children: [
        { type: 'text', value: 'world ' },
        { type: 'strong', children: [{ type: 'text', value: 'bold' }] },
      ],
    });
    expect(paragraph.children![2]).toMatchObject({ type: 'text', value: '!' });
  });

  it('keeps attributed, unmatched, empty, or other HTML tags inert', () => {
    const tree = runPlugins(
      'Click <u onclick="alert(1)">bad</u>, <u>unclosed, <u></u>, <b>bold</b>, <script>x</script>',
    );
    const paragraph = tree.children![0]!;
    expect(JSON.stringify(paragraph)).not.toContain('mivarkUnderline');
  });

  it('never transforms <u> inside code fences or inline code', () => {
    const tree = runPlugins('`<u>code</u>`\n\n```\n<u>block</u>\n```\n');
    expect(JSON.stringify(tree)).not.toContain('mivarkUnderline');
  });
});

describe('remarkEmptyLinePlaceholder', () => {
  it('folds standalone <br /> placeholders in root, blockquote, listItem, and tableCell', () => {
    const tree = runPlugins('First\n\n<br />\n\n> <br>\n\n- <br/>\n\n| A |\n| - |\n| <br /> |\n');
    const emptyParagraph = tree.children![1]!;
    expect(emptyParagraph).toMatchObject({
      type: 'paragraph',
      data: { hProperties: { className: ['mivark-empty-paragraph'] } },
      children: [{ type: 'break' }],
    });
    const quoteChild = tree.children![2]!.children![0]!;
    expect(quoteChild).toMatchObject({
      type: 'paragraph',
      data: { hProperties: { className: ['mivark-empty-paragraph'] } },
    });
    const listItemChild = tree.children![3]!.children![0]!.children![0]!;
    expect(listItemChild).toMatchObject({
      type: 'paragraph',
      data: { hProperties: { className: ['mivark-empty-paragraph'] } },
    });
    const tableCell = tree.children![4]!.children![1]!.children![0]!;
    expect(tableCell.children).toEqual([]);
  });

  it('preserves inline <br />, code blocks, headings, and Shift+Enter breaks', () => {
    const tree = runPlugins(
      '# <br />\n\nInline <br /> text\n\nHard  \nbreak\n\n```\n<br />\n```\n',
    );
    const heading = tree.children![0]!;
    expect(heading.children![0]).toMatchObject({ type: 'html', value: '<br />' });
    const inlinePara = tree.children![1]!;
    expect(inlinePara.children!.some((c) => c.type === 'html' && c.value === '<br />')).toBe(true);
    const breakPara = tree.children![2]!;
    expect(breakPara.children!.some((c) => c.type === 'break')).toBe(true);
    const code = tree.children![3]!;
    expect(code).toMatchObject({ type: 'code', value: '<br />' });
  });
});

describe('prepareMarkdown link labels', () => {
  it('scans long backslash runs without repeatedly traversing the label', () => {
    const source = `[${'\\'.repeat(64_000)}](..\\docs\\file.md)`;
    const tree = runPlugins(source);
    const start = performance.now();
    recoverWindowsBackslashUrls(source, tree);
    expect(performance.now() - start).toBeLessThan(500);
    expect(tree.children![0]!.children![0]!.url).toBe('../docs/file.md');
  });

  it('preserves link targets after long backslash runs and escaped brackets', () => {
    const { tree } = prepareMarkdown(`[${'\\'.repeat(32_000)}](file.md)`);
    expect(tree.children[0]).toMatchObject({ children: [{ type: 'link', url: 'file.md' }] });

    for (const escaped of ['a\\[b', 'a\\]b']) {
      const prepared = prepareMarkdown(`[${escaped}](..\\docs\\file.md)`);
      expect(prepared.tree.children[0]).toMatchObject({
        children: [{ type: 'link', url: '../docs/file.md' }],
      });
    }
  });
});
