import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EditMap } from 'micromark-util-edit-map';
import { parseToAst } from '../../src/features/markdown/guard';

type Events = Parameters<EditMap['consume']>[0];
const event = (id: number) => ({ id }) as unknown as Events[number];

/** Original reverse slice/truncate semantics, independent of the new merge. */
function referenceConsume(this: EditMap, events: Events): undefined {
  this.map.sort((a, b) => a[0] - b[0]);
  const spans: Events[] = [];
  for (let i = this.map.length - 1; i >= 0; i--) {
    const [at, remove, add] = this.map[i]!;
    spans.push(events.slice(at + remove), add);
    events.length = at;
  }
  spans.push(events.slice());
  events.length = 0;
  for (const span of spans.reverse()) for (const item of span) events.push(item);
  this.map.length = 0;
  this.index.clear();
}

describe('bounded micromark edit merging', () => {
  it('matches the original algorithm for randomized removals, duplicate indexes and prepends', () => {
    let seed = 12345;
    const random = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % max;
    };
    for (let trial = 0; trial < 500; trial++) {
      const input = Array.from({ length: random(100) + 1 }, (_, i) => event(i));
      const map = new EditMap();
      const reference = new EditMap();
      for (let i = 0; i < 50; i++) {
        const at = random(input.length + 1);
        const remove = random(input.length + 1 - at);
        const add = Array.from({ length: random(4) }, (_, j) => event(1000 + i * 4 + j));
        const method = random(2) ? 'add' : 'addBefore';
        map[method](at, remove, [...add]);
        reference[method](at, remove, [...add]);
      }
      const actual = [...input];
      const expected = [...input];
      map.consume(actual);
      referenceConsume.call(reference, expected);
      expect(actual).toEqual(expected);
      expect(map.map).toHaveLength(0);
      expect(map.index.size).toBe(0);
      map.add(0, 0, [event(-1)]);
      map.consume(actual);
      expect(actual[0]).toEqual(event(-1));
    }
  });

  it('handles large event/addition arrays without argument spreading or per-edit truncation', () => {
    const events = Array.from({ length: 100000 }, (_, i) => event(i));
    const map = new EditMap();
    for (let i = 0; i < events.length; i += 2) map.add(i, 1, []);
    map.add(events.length, 0, [event(-1)]);
    map.consume(events);
    expect(events).toHaveLength(50001);
    expect(events[0]).toEqual(event(1));
    expect(events[49999]).toEqual(event(99999));
    expect(events[50000]).toEqual(event(-1));
  });

  it('merges large same-position insertions without exceeding the argument limit', () => {
    const first = Array.from({ length: 150000 }, (_, i) => event(i));
    const prepend = [event(-1)];
    const append = [event(-2)];
    const map = new EditMap();
    map.add(0, 0, first);
    map.addBefore(0, 0, prepend);
    map.add(0, 0, append);
    const actual: Events = [];
    map.consume(actual);
    expect(actual).toHaveLength(150002);
    expect(actual[0]).toEqual(event(-1));
    expect(actual[1]).toEqual(event(0));
    expect(actual[150000]).toEqual(event(149999));
    expect(actual[150001]).toEqual(event(-2));
  });

  it('produces identical full ASTs for Markdown fixtures and cross-block definitions', () => {
    const texts = [
      'basic',
      'frontmatter',
      'raw-html',
      'extensions',
      'unicode',
      'crlf',
      'bom',
      'relative-images',
    ].map((name) => readFileSync(resolve('tests/fixtures/markdown', `${name}.md`), 'utf8'));
    texts.push(
      '[link][ref]\n\n> - [x] task\n>   continuation\n\n[ref]: https://example.com\n\n| a | b |\n| - | - |\n| ~~x~~ | y |\n\n[^n]: footnote\n\na[^n]\n',
    );
    const optimized = EditMap.prototype.consume;
    try {
      for (const text of texts) {
        EditMap.prototype.consume = optimized;
        const actual = parseToAst(text);
        EditMap.prototype.consume = referenceConsume;
        expect(parseToAst(text)).toEqual(actual);
      }
    } finally {
      EditMap.prototype.consume = optimized;
    }
  });
});
