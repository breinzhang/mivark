import { describe, expect, it } from 'vitest';
import {
  docFromOpenResult,
  fileKindForPath,
  isDirty,
  normalizeToLf,
} from '../../src/documents/model';
import { encodeLfToEol } from '../../src/shared/eol';

describe('normalizeToLf', () => {
  it('collapses crlf and bare cr', () => {
    expect(normalizeToLf('a\r\nb\rc\nd')).toBe('a\nb\nc\nd');
  });
});

describe('fileKindForPath', () => {
  it('maps extensions to kinds', () => {
    expect(fileKindForPath('/x/a.md')).toBe('markdown');
    expect(fileKindForPath('/x/a.markdown')).toBe('markdown');
    expect(fileKindForPath('/x/a.JSON')).toBe('json');
    expect(fileKindForPath('/x/a.svg')).toBe('image');
    expect(fileKindForPath('/x/a.exe')).toBeNull();
    expect(fileKindForPath('noext')).toBeNull();
  });
});

describe('docFromOpenResult', () => {
  it('marks opened markdown clean and preserves eol metadata', () => {
    const doc = docFromOpenResult('d1', {
      identity: {
        path: '/a.md',
        displayName: 'a.md',
        kind: 'markdown',
        fileToken: 'tok',
        sizeBytes: 3,
        modifiedAtMs: 1,
      },
      kind: 'markdown',
      eol: 'crlf',
      hasBom: true,
      mixedEol: false,
      text: 'a\r\nb',
      paged: false,
    });
    expect(doc.canonicalText).toBe('a\nb');
    expect(doc.eol).toBe('crlf');
    expect(doc.hasBom).toBe(true);
    expect(isDirty(doc)).toBe(false);
  });

  it('keeps json raw text untouched', () => {
    const doc = docFromOpenResult('d2', {
      identity: {
        path: '/a.json',
        displayName: 'a.json',
        kind: 'json',
        fileToken: 'tok',
        sizeBytes: 3,
        modifiedAtMs: 1,
      },
      kind: 'json',
      eol: null,
      hasBom: null,
      mixedEol: null,
      text: '{"a":1}\n',
      paged: false,
    });
    expect(doc.rawText).toBe('{"a":1}\n');
  });
});

describe('encodeLfToEol', () => {
  it('restores CRLF and BOM on save', () => {
    expect(encodeLfToEol('a\nb', 'crlf', false)).toBe('a\r\nb');
    const bom = encodeLfToEol('x', 'lf', true);
    expect(bom.codePointAt(0)).toBe(0xfeff);
  });
});
