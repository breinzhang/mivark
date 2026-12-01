import { describe, expect, it } from 'vitest';
import {
  defaultSlashItems,
  filterSlashItems,
  type SlashMenuItem,
} from '../../src/features/markdown/slashMenu';
import { isMermaidLanguage, mermaidErrorHtml } from '../../src/features/markdown/mermaid';

describe('filterSlashItems', () => {
  const items = defaultSlashItems();

  it('empty query returns the full catalog', () => {
    expect(filterSlashItems(items, '').length).toBe(items.length);
    expect(filterSlashItems(items, '   ').length).toBe(items.length);
  });

  it('matches Chinese labels', () => {
    const hit = filterSlashItems(items, '代码');
    expect(hit.map((i) => i.key)).toEqual(['code']);
    expect(filterSlashItems(items, '表格').map((i) => i.key)).toEqual(['table']);
  });

  it('matches latin aliases: /code, /mermaid, /h1, /h4, /h5', () => {
    expect(filterSlashItems(items, 'code').map((i) => i.key)).toEqual(['code']);
    expect(filterSlashItems(items, 'mer').map((i) => i.key)).toEqual(['mermaid']);
    expect(filterSlashItems(items, 'h1').map((i) => i.key)).toEqual(['h1']);
    expect(filterSlashItems(items, 'h4').map((i) => i.key)).toEqual(['h4']);
    expect(filterSlashItems(items, 'h5').map((i) => i.key)).toEqual(['h5']);
    expect(filterSlashItems(items, '标题 4').map((i) => i.key)).toEqual(['h4']);
    expect(filterSlashItems(items, '标题 5').map((i) => i.key)).toEqual(['h5']);
    expect(filterSlashItems(items, 'hr').map((i) => i.key)).toEqual(['divider']);
  });

  it('no match yields an empty list', () => {
    expect(filterSlashItems(items, 'zzzz')).toEqual([]);
  });

  it('catalog has unique keys and every item can run', () => {
    const keys = items.map((i) => i.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const item of items as SlashMenuItem[]) {
      expect(typeof item.onRun).toBe('function');
      expect(item.label.length).toBeGreaterThan(0);
      expect(item.icon).toContain('<svg');
    }
  });
});

describe('isMermaidLanguage', () => {
  it('accepts case/whitespace-insensitive mermaid', () => {
    expect(isMermaidLanguage('mermaid')).toBe(true);
    expect(isMermaidLanguage(' Mermaid ')).toBe(true);
    expect(isMermaidLanguage('MERMAID')).toBe(true);
  });

  it('rejects other languages', () => {
    expect(isMermaidLanguage('js')).toBe(false);
    expect(isMermaidLanguage('')).toBe(false);
    expect(isMermaidLanguage('mermaidjs')).toBe(false);
  });
});

describe('mermaidErrorHtml', () => {
  it('escapes angle brackets from mermaid parse errors', () => {
    const html = mermaidErrorHtml('Parse error on line 2:\n...expecting <EOF>');
    expect(html).toContain('&lt;EOF&gt;');
    expect(html).not.toContain('<EOF>');
    // keeps only the last (most specific) line of the message
    expect(html).toContain('expecting');
    expect(html).not.toContain('Parse error on line 2');
  });
});
