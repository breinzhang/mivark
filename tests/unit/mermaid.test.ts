import { beforeEach, describe, expect, it, vi } from 'vitest';

// Controlled mermaid: tests drive render timing manually (deferred promises),
// mirroring the round-6 review's targeted async probes (H02/H03).
const renderMock = vi.fn();
vi.mock('mermaid', () => ({
  default: {
    initialize: vi.fn(),
    render: (...args: unknown[]) => renderMock(...(args as [string, string, HTMLElement])),
  },
}));

import {
  createMermaidPreviewBlockToken as createPreviewToken,
  mermaidRenderPreview,
  renderMermaidSvg,
  type CodeBlockPreviewApplier,
} from '../../src/features/markdown/mermaid';

const createMermaidPreviewBlockToken = () => createPreviewToken(0);
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const applier = (): { apply: CodeBlockPreviewApplier; values: unknown[] } => {
  const values: unknown[] = [];
  return { apply: (v) => values.push(v), values };
};

beforeEach(() => {
  renderMock.mockReset();
});

describe('renderMermaidSvg (H02: diagrams never cancel each other)', () => {
  it('two concurrent renders each deliver their own svg', async () => {
    renderMock.mockImplementation(async (_id: string, code: string) => ({
      svg: `<svg>${code}</svg>`,
    }));
    const [a, b] = await Promise.all([
      renderMermaidSvg('flowchart TD\n  A --> B'),
      renderMermaidSvg('flowchart TD\n  C --> D'),
    ]);
    expect(a).toContain('A --> B');
    expect(b).toContain('C --> D');
  });

  it('a queued render is not invalidated by a diagram submitted later', async () => {
    const first = deferred<{ svg: string }>();
    let secondStarted = false;
    renderMock.mockImplementation((_id: string, code: string) => {
      if (code.includes('A --> B')) return first.promise;
      secondStarted = true;
      return Promise.resolve({ svg: '<svg>second</svg>' });
    });
    const p1 = renderMermaidSvg('flowchart TD\n  A --> B');
    const p2 = renderMermaidSvg('flowchart TD\n  C --> D');
    // The global staleness token (H02) would reject p1 here: p2 bumped it.
    first.resolve({ svg: '<svg>first</svg>' });
    await expect(p1).resolves.toBe('<svg>first</svg>');
    // Serialized queue: the second render ran after the first and delivered
    // its own result.
    await expect(p2).resolves.toBe('<svg>second</svg>');
    expect(secondStarted).toBe(true);
  });

  it('removes the staging node even if the renderer fails after appending an SVG', async () => {
    renderMock.mockImplementation(async (_id: string, _code: string, staging: HTMLElement) => {
      expect(staging.isConnected).toBe(true);
      staging.append(document.createElementNS('http://www.w3.org/2000/svg', 'svg'));
      throw new Error('Parse error');
    });
    await expect(renderMermaidSvg('invalid')).rejects.toThrow('Parse error');
    expect(document.querySelector('.mermaid-render-staging')).toBeNull();
  });

  it('a parse error in one diagram does not poison the next render', async () => {
    renderMock.mockImplementation(async (_id: string, code: string) => {
      if (code.includes('broken')) throw new Error('Parse error\nexpecting <EOF>');
      return { svg: `<svg>${code}</svg>` };
    });
    await expect(renderMermaidSvg('broken (((')).rejects.toThrow('Parse error');
    await expect(renderMermaidSvg('flowchart TD\n  A --> B')).resolves.toContain('A --> B');
  });
});

describe('mermaidRenderPreview (H03/I01: late applies are gated per block)', () => {
  it('non-mermaid languages return null (component clears the preview)', () => {
    const { apply, values } = applier();
    expect(
      mermaidRenderPreview('javascript', 'const x = 1;', apply, createMermaidPreviewBlockToken()),
    ).toBe(null);
    expect(values).toEqual([]);
  });

  it('a fresh render applies while its block stays current', async () => {
    const d = deferred<{ svg: string }>();
    renderMock.mockReturnValue(d.promise);
    const { apply, values } = applier();
    mermaidRenderPreview(
      'mermaid',
      'flowchart TD\n  A --> B',
      apply,
      createMermaidPreviewBlockToken(),
    );
    d.resolve({ svg: '<svg>ok</svg>' });
    await tick();
    await tick();
    expect(values).toEqual(['<svg>ok</svg>']);
  });

  it('a render that settled AFTER the language switched away is dropped', async () => {
    const d = deferred<{ svg: string }>();
    renderMock.mockReturnValue(d.promise);
    const { apply, values } = applier();
    const block = createMermaidPreviewBlockToken();
    mermaidRenderPreview('mermaid', 'flowchart TD\n  A --> B', apply, block);
    await tick();
    // While the render is in flight the user switches the block to
    // javascript: the component called renderPreview → null → cleared the
    // preview. The late apply must not write the old diagram back.
    expect(mermaidRenderPreview('javascript', 'flowchart TD\n  A --> B', apply, block)).toBe(null);
    d.resolve({ svg: '<svg>old diagram</svg>' });
    await tick();
    await tick();
    expect(values).toEqual([]);
  });

  it('an error result is also dropped when the block moved on', async () => {
    const d = deferred<{ svg: string }>();
    renderMock.mockReturnValue(d.promise);
    const { apply, values } = applier();
    const block = createMermaidPreviewBlockToken();
    mermaidRenderPreview('mermaid', 'broken (((', apply, block);
    await tick();
    // The block switches away before the parse error settles: the error must
    // not be written back into the cleared preview either.
    expect(mermaidRenderPreview('javascript', 'broken (((', apply, block)).toBe(null);
    d.reject(new Error('Parse error'));
    await tick();
    await tick();
    expect(values).toEqual([]);
  });

  it('concurrent blocks are gated independently: stale one dropped, fresh one applied', async () => {
    const stale = deferred<{ svg: string }>();
    const fresh = deferred<{ svg: string }>();
    renderMock.mockImplementation((_id: string, code: string) =>
      code.includes('A --> B') ? stale.promise : fresh.promise,
    );
    const old = applier();
    const cur = applier();
    const oldBlock = createMermaidPreviewBlockToken();
    const curBlock = createMermaidPreviewBlockToken();
    mermaidRenderPreview('mermaid', 'flowchart TD\n  A --> B', old.apply, oldBlock);
    mermaidRenderPreview('mermaid', 'flowchart TD\n  C --> D', cur.apply, curBlock);
    await tick();
    // The old block switches away while its render is in flight.
    mermaidRenderPreview('javascript', 'flowchart TD\n  A --> B', old.apply, oldBlock);
    stale.resolve({ svg: '<svg>stale</svg>' });
    fresh.resolve({ svg: '<svg>fresh</svg>' });
    await tick();
    await tick();
    await tick();
    expect(old.values).toEqual([]);
    expect(cur.values).toEqual(['<svg>fresh</svg>']);
  });

  // Round-7 I01: identical diagram text in two blocks must never let one
  // block's stale render pass the other block's freshness check. Twin
  // content is legitimate; only block identity validates a pending render.
  describe('twin blocks with identical content (round-7 I01)', () => {
    /** Deferred render per queued task, handed out in call order. */
    const renderers = (count: number) => {
      const deferreds = Array.from({ length: count }, () => deferred<{ svg: string }>());
      let call = 0;
      renderMock.mockImplementation(() => deferreds[call++]!.promise);
      return deferreds;
    };
    const code = 'flowchart TD\n A-->B';

    it("A switching to a plain language drops A's stale render; B still shows", async () => {
      const renders = renderers(2);
      const a = renders[0]!;
      const b = renders[1]!;
      const applierA = applier();
      const applierB = applier();
      const blockA = createMermaidPreviewBlockToken();
      const blockB = createMermaidPreviewBlockToken();
      mermaidRenderPreview('mermaid', code, applierA.apply, blockA);
      mermaidRenderPreview('mermaid', code, applierB.apply, blockB);
      await tick();
      // A's async render is still pending when A becomes a javascript block.
      expect(mermaidRenderPreview('javascript', code, applierA.apply, blockA)).toBe(null);
      a.resolve({ svg: '<svg>stale first block</svg>' });
      b.resolve({ svg: '<svg>twin renders fine</svg>' });
      await tick();
      await tick();
      await tick();
      expect(applierA.values).toEqual([]);
      expect(applierB.values).toEqual(['<svg>twin renders fine</svg>']);
    });

    it("A editing its text drops A's stale render; B is unaffected", async () => {
      const renders = renderers(3);
      const a = renders[0]!;
      const b = renders[1]!;
      const applierA = applier();
      const applierB = applier();
      const blockA = createMermaidPreviewBlockToken();
      const blockB = createMermaidPreviewBlockToken();
      mermaidRenderPreview('mermaid', code, applierA.apply, blockA);
      mermaidRenderPreview('mermaid', code, applierB.apply, blockB);
      await tick();
      // A's content changed while its first render was in flight: the old
      // request is dropped and the NEW one delivers A's edited diagram.
      mermaidRenderPreview('mermaid', 'flowchart TD\n A-->C', applierA.apply, blockA);
      a.resolve({ svg: '<svg>stale old text</svg>' });
      b.resolve({ svg: '<svg>twin renders fine</svg>' });
      renders[2]!.resolve({ svg: '<svg>edited diagram</svg>' });
      await tick();
      await tick();
      await tick();
      await tick();
      expect(applierA.values).toEqual(['<svg>edited diagram</svg>']);
      expect(applierB.values).toEqual(['<svg>twin renders fine</svg>']);
    });

    it("A being deleted (node view destroyed) drops A's stale render; B is unaffected", async () => {
      const renders = renderers(2);
      const a = renders[0]!;
      const b = renders[1]!;
      const applierA = applier();
      const applierB = applier();
      const blockA = createMermaidPreviewBlockToken();
      const blockB = createMermaidPreviewBlockToken();
      mermaidRenderPreview('mermaid', code, applierA.apply, blockA);
      mermaidRenderPreview('mermaid', code, applierB.apply, blockB);
      await tick();
      blockA.alive = false; // mermaidBlockView: destroy() marks the token dead
      a.resolve({ svg: '<svg>stale deleted block</svg>' });
      b.resolve({ svg: '<svg>twin renders fine</svg>' });
      await tick();
      await tick();
      await tick();
      expect(applierA.values).toEqual([]);
      expect(applierB.values).toEqual(['<svg>twin renders fine</svg>']);
    });
  });

  it('A→B→A rapid edits skip the superseded queued request', async () => {
    const first = deferred<{ svg: string }>();
    const last = deferred<{ svg: string }>();
    renderMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
    const { apply, values } = applier();
    const block = createMermaidPreviewBlockToken();
    mermaidRenderPreview('mermaid', 'flowchart TD\n X', apply, block);
    await tick();
    mermaidRenderPreview('mermaid', 'flowchart TD\n Y', apply, block);
    mermaidRenderPreview('mermaid', 'flowchart TD\n X', apply, block);
    first.resolve({ svg: '<svg>old X</svg>' });
    last.resolve({ svg: '<svg>new X</svg>' });
    await tick();
    await tick();
    expect(renderMock).toHaveBeenCalledTimes(2);
    expect(values).toEqual(['<svg>new X</svg>']);
  });

  it('never renders an empty block or a pending draft cleared before the debounce', async () => {
    vi.useFakeTimers();
    try {
      const { apply, values } = applier();
      const block = createPreviewToken();
      mermaidRenderPreview('mermaid', 'flowchart TD\n  A -->', apply, block);
      expect(mermaidRenderPreview('mermaid', ' \n ', apply, block)).toBeNull();
      await vi.advanceTimersByTimeAsync(1000);
      expect(renderMock).not.toHaveBeenCalled();
      expect(values).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
