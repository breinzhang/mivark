import { describe, expect, it } from 'vitest';
import {
  getChildren,
  parseErrorOffset,
  parseJsonDocument,
  formatJson,
  tryParseJson,
} from '../../src/features/json/workerLogic';
import { JSON_VISUAL_LIMITS } from '../../src/shared/types';

describe('tryParseJson', () => {
  it('parses valid JSON', () => {
    const r = tryParseJson('{"a":[1,2]}');
    expect(r).toEqual({ ok: true, value: { a: [1, 2] } });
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
});

function parse(text: string) {
  const result = parseJsonDocument(text);
  if (!result.ok) throw new Error(result.error);
  return result.document;
}

describe('getChildren', () => {
  const doc = parse(
    '{"obj":{"x":1,"y":[10,20,30]},"arr":[5,{"k":"v"}],"s":"str","n":3.25,"b":true,"z":null}',
  );

  it('returns a single value for scalar roots', () => {
    for (const [value, type] of [
      [null, 'null'],
      [42, 'number'],
      ['text', 'string'],
      [true, 'boolean'],
    ] as const) {
      const { kind, nodes, total } = getChildren(
        parse(JSON.stringify(value)),
        '',
        0,
        JSON_VISUAL_LIMITS.childPageLimit,
      );
      expect(kind).toBe(type);
      expect(total).toBe(1);
      expect(nodes).toHaveLength(1);
      expect(nodes[0]?.type).toBe(type);
      expect(nodes[0]?.hasChildren).toBe(false);
    }
  });

  it('pages object fields with readable value previews', () => {
    const { nodes, total } = getChildren(doc, '', 0, JSON_VISUAL_LIMITS.childPageLimit);
    expect(total).toBe(6);
    const obj = nodes.find((n) => n.key === 'obj');
    expect(obj?.type).toBe('object');
    expect(obj?.hasChildren).toBe(true);
    const s = nodes.find((n) => n.key === 's');
    expect(s?.preview).toBe('str');
  });

  it('respects limit <= 200 and offset paging', () => {
    const big = { items: Array.from({ length: 500 }, (_, i) => i) };
    const page1 = getChildren(parse(JSON.stringify(big)), '/0', 0, 200);
    expect(page1.nodes).toHaveLength(200);
    expect(page1.total).toBe(500);
    expect(page1.nodes[0]?.key).toBe('0');
    const page2 = getChildren(parse(JSON.stringify(big)), '/0', 200, 200);
    expect(page2.nodes[0]?.key).toBe('200');
  });

  it('caps limit at 200 even when larger', () => {
    const big = { items: Array.from({ length: 500 }, (_, i) => i) };
    expect(getChildren(parse(JSON.stringify(big)), '/0', 0, 9999).nodes).toHaveLength(200);
  });

  it('walks nested index paths and preserves escaped keys', () => {
    const weird = parse('{"a/b":{"c~d":"found"}}');
    const r = getChildren(weird, '/0', 0, 10);
    expect(r.nodes[0]?.key).toBe('c~d');
    const deep = getChildren(weird, '/0/0', 0, 10);
    expect(deep.nodes).toHaveLength(0);
  });

  it('throws on out-of-range indices', () => {
    expect(() => getChildren(doc, '/1/99', 0, 10)).toThrow();
    expect(() => getChildren(doc, '/99', 0, 10)).toThrow();
    expect(() => getChildren(doc, '/2/0', 0, 10)).toThrow();
  });

  it('preserves duplicate fields and exact numeric tokens', () => {
    const doc = parse('{"n":9007199254740993,"n":1e400}');
    const { nodes } = getChildren(doc, '', 0, 10);
    expect(nodes.map(({ key, preview }) => [key, preview])).toEqual([
      ['n', '9007199254740993'],
      ['n', '1e400'],
    ]);
    const [first, last] = nodes;
    expect(doc.text.slice(first!.from, first!.to)).toBe('9007199254740993');
    expect(doc.text.slice(first!.remove!.from, first!.remove!.to)).toBe('"n":9007199254740993,');
    expect(doc.text.slice(last!.remove!.from, last!.remove!.to)).toBe(',"n":1e400');
  });

  it('enforces the safe-depth cap on pointer walks', () => {
    let node: unknown = { leaf: true };
    for (let i = 0; i < 150; i++) {
      node = { n: node };
    }
    const deepPointer = `/${'0/'.repeat(101)}0`;
    expect(() => getChildren(parse(JSON.stringify(node)), deepPointer, 0, 5)).toThrow(/深度/);
    // 100 levels stay within the guard.
    const okPointer = `/${'0/'.repeat(99)}0`;
    expect(() => getChildren(parse(JSON.stringify(node)), okPointer, 0, 5)).not.toThrow();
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

it('returns only the requested page of a large array', () => {
  const values = parse('[' + '0,'.repeat(49999) + '0]');
  const result = getChildren(values, '', 49990, 200);
  expect(result.total).toBe(50000);
  expect(result.nodes).toHaveLength(10);
  expect(result.nodes[0]?.key).toBe('49990');
});

it('rejects invalid pagination bounds', () => {
  const doc = parse('[]');
  for (const value of [-1, NaN, Infinity, 1.5]) {
    expect(() => getChildren(doc, '', value, 1)).toThrow();
    expect(() => getChildren(doc, '', 0, value)).toThrow();
  }
});

it('formats whitespace without re-encoding JSON tokens', () => {
  const raw = String.raw`{"n":9007199254740993,"n":1e400,"s":"\u0061","a":[[],{},true]}`;
  const formatted = formatJson(raw);
  expect(formatted).toBe(
    [
      '{',
      '  "n": 9007199254740993,',
      '  "n": 1e400,',
      String.raw`  "s": "\u0061",`,
      '  "a": [',
      '    [],',
      '    {},',
      '    true',
      '  ]',
      '}',
      '',
    ].join('\n'),
  );
  expect(formatJson(formatted)).toBe(formatted);
});
