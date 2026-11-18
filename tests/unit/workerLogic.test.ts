import { describe, expect, it } from 'vitest';
import {
  getChildren,
  hasBigNumbers,
  parseErrorOffset,
  pointerTokens,
  tryParseJson,
} from '../../src/features/json/workerLogic';
import { JSON_TREE_LIMITS } from '../../src/shared/types';

describe('tryParseJson', () => {
  it('parses valid json with root type', () => {
    const r = tryParseJson('{"a":[1,2]}');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.rootType).toBe('object');
  });

  it('reports errors with offset when available', () => {
    const text = '{"a": 1, "b": [2, 3, }, "c": tru}';
    const r = tryParseJson(text);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBeTruthy();
      // Engines without position info legitimately return undefined — never guess.
      expect(r.offset === undefined || (r.offset > 0 && r.offset <= text.length)).toBe(true);
    }
  });

  it('flags big numbers', () => {
    const bigLiteral = '1234567890123456' + '78';
    const r = tryParseJson(`{"n":${bigLiteral}}`);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.precisionLoss).toBe(true);
    expect(hasBigNumbers('{"n":15}')).toBe(false);
  });
});

describe('pointerTokens', () => {
  it('unescapes ~0 ~1 in the right order', () => {
    expect(pointerTokens('/a~1b/c~0d')).toEqual(['a/b', 'c~d']);
    expect(pointerTokens('')).toEqual([]);
  });
});

describe('getChildren', () => {
  const doc = JSON.parse(
    '{"obj":{"x":1,"y":[10,20,30]},"arr":[5,{"k":"v"}],"s":"str","n":3.25,"b":true,"z":null}',
  );

  it('scalar roots render as one visible node, not an empty tree (N12)', () => {
    for (const [value, type] of [
      [null, 'null'],
      [42, 'number'],
      ['text', 'string'],
      [true, 'boolean'],
    ] as const) {
      const { nodes, total } = getChildren(value, '', 0, JSON_TREE_LIMITS.childPageLimit);
      expect(total).toBe(1);
      expect(nodes).toHaveLength(1);
      expect(nodes[0]?.type).toBe(type);
      expect(nodes[0]?.hasChildren).toBe(false);
    }
  });

  it('pages object children with proper pointers', () => {
    const { nodes, total } = getChildren(doc, '', 0, JSON_TREE_LIMITS.childPageLimit);
    expect(total).toBe(6);
    const obj = nodes.find((n) => n.key === 'obj');
    expect(obj?.pointer).toBe('/obj');
    expect(obj?.type).toBe('object');
    expect(obj?.hasChildren).toBe(true);
    const s = nodes.find((n) => n.key === 's');
    expect(s?.preview).toBe('"str"');
  });

  it('respects limit <= 200 and offset paging', () => {
    const big = { items: Array.from({ length: 500 }, (_, i) => i) };
    const page1 = getChildren(big, '/items', 0, 200);
    expect(page1.nodes).toHaveLength(200);
    expect(page1.total).toBe(500);
    expect(page1.nodes[0]?.pointer).toBe('/items/0');
    const page2 = getChildren(big, '/items', 200, 200);
    expect(page2.nodes[0]?.pointer).toBe('/items/200');
  });

  it('caps limit at 200 even when larger', () => {
    const big = { items: Array.from({ length: 500 }, (_, i) => i) };
    expect(getChildren(big, '/items', 0, 9999).nodes).toHaveLength(200);
  });

  it('walks nested pointers with escapes', () => {
    const weird = { 'a/b': { 'c~d': 'found' } };
    const r = getChildren(weird, '/a~1b', 0, 10);
    expect(r.nodes[0]?.pointer).toBe('/a~1b/c~0d');
    const deep = getChildren(weird, '/a~1b/c~0d', 0, 10);
    expect(deep.nodes).toHaveLength(0);
  });

  it('throws on out-of-range indices / missing keys', () => {
    expect(() => getChildren(doc, '/arr/99', 0, 10)).toThrow();
    expect(() => getChildren(doc, '/nope', 0, 10)).toThrow();
    expect(() => getChildren(doc, '/s/deeper', 0, 10)).toThrow();
  });

  it('flags unsafe integers in previews', () => {
    const r = getChildren({ n: Number('123456789012345678') }, '', 0, 10);
    expect(r.nodes[0]?.precisionWarning).toBe(true);
  });

  it('enforces the safe-depth cap on pointer walks', () => {
    let node: unknown = { leaf: true };
    for (let i = 0; i < 150; i++) {
      node = { n: node };
    }
    const deepPointer = `/${'n/'.repeat(101)}n`;
    expect(() => getChildren(node, deepPointer, 0, 5)).toThrow(/深度/);
    // 100 levels stay within the guard.
    const okPointer = `/${'n/'.repeat(99)}n`;
    expect(() => getChildren(node, okPointer, 0, 5)).not.toThrow();
  });
});

describe('parseErrorOffset', () => {
  it('returns an offset only when the engine provides one (never guesses)', () => {
    const text = '{"a":}';
    try {
      JSON.parse(text);
      expect.unreachable();
    } catch (e) {
      const offset = parseErrorOffset(e, text);
      expect(offset === undefined || (offset > 0 && offset <= text.length + 1)).toBe(true);
    }
  });
});

it('does not visit array elements outside the requested page', () => {
  const values = Array(1000000).fill(0);
  Object.defineProperty(values, 0, {
    get() {
      throw new Error('outside page');
    },
  });
  const result = getChildren(values, '', 999990, 200);
  expect(result.total).toBe(1000000);
  expect(result.nodes).toHaveLength(10);
  expect(result.nodes[0]?.pointer).toBe('/999990');
});

it('counts nested arrays without enumerating their indices', () => {
  const child = new Proxy([1, 2], {
    ownKeys() {
      throw new Error('enumerated');
    },
  });
  expect(getChildren([child], '', 0, 1).nodes[0]?.childCount).toBe(2);
});

it('rejects invalid pagination bounds', () => {
  for (const value of [-1, NaN, Infinity, 1.5]) {
    expect(() => getChildren([], '', value, 1)).toThrow();
    expect(() => getChildren([], '', 0, value)).toThrow();
  }
});
