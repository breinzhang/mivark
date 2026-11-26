import { beforeEach, describe, expect, it, vi } from 'vitest';

// Controlled mermaid: the preview-wiring tests drive render timing manually.
const renderMock = vi.fn();
vi.mock('mermaid', () => ({
  default: {
    initialize: vi.fn(),
    render: (...args: unknown[]) => renderMock(...(args as [string, string, HTMLElement])),
  },
}));

import {
  MermaidPreviewCodeBlock,
  bindPreviewToken,
  mermaidPreviewCodeBlockView,
} from '../../src/features/markdown/mermaidBlockView';
import { createMermaidPreviewBlockToken as createPreviewToken } from '../../src/features/markdown/mermaid';
import type { CodeBlockConfig } from '@milkdown/kit/component/code-block';

const createMermaidPreviewBlockToken = () => createPreviewToken(0);
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const baseConfig = {
  extensions: [],
  languages: [],
  expandIcon: '',
  searchIcon: '',
  clearSearchIcon: '',
  searchPlaceholder: '',
  noResultText: '',
  copyText: '',
  copyIcon: '',
  onCopy: () => undefined,
  renderLanguage: (language: string) => language,
  renderPreview: () => null,
  previewToggleButton: () => '',
  previewLabel: 'preview-label',
  previewLoading: 'loading',
} satisfies CodeBlockConfig;

beforeEach(() => {
  renderMock.mockReset();
});

describe('bindPreviewToken (per-block renderPreview wiring)', () => {
  it('keeps the base config intact and binds the clone to the token', async () => {
    const d = deferred<{ svg: string }>();
    renderMock.mockReturnValue(d.promise);
    const token = createMermaidPreviewBlockToken();
    const config = bindPreviewToken(baseConfig, token);
    expect(config.previewLabel).toBe('preview-label');
    expect(baseConfig.renderPreview()).toBe(null); // untouched

    const applied: unknown[] = [];
    // First request queues an async render…
    expect(config.renderPreview('mermaid', 'flowchart TD\n A-->B', (v) => applied.push(v))).toBe(
      undefined,
    );
    // …then the block switches language: the pending result must be dropped.
    expect(config.renderPreview('javascript', 'flowchart TD\n A-->B', vi.fn())).toBe(null);
    d.resolve({ svg: '<svg>stale</svg>' });
    await tick();
    await tick();
    expect(applied).toEqual([]);
  });

  it('the fresh request of the same block still applies', async () => {
    const d = deferred<{ svg: string }>();
    renderMock.mockReturnValue(d.promise);
    const token = createMermaidPreviewBlockToken();
    const config = bindPreviewToken(baseConfig, token);
    const applied: unknown[] = [];
    config.renderPreview('mermaid', 'flowchart TD\n A-->B', (v) => applied.push(v));
    d.resolve({ svg: '<svg>ok</svg>' });
    await tick();
    await tick();
    expect(applied).toEqual(['<svg>ok</svg>']);
  });

  // Round-8 J01: the wrapper must not discard the base preview chain — the
  // crepe Latex feature renders block math (language 'latex') there.
  describe('non-mermaid languages delegate to the base chain (round-8 J01)', () => {
    /** Base chain shaped like crepe's Latex feature: latex → katex, else null. */
    const latexBase = (overrides?: Partial<Record<string, unknown>>) => {
      const renderPreview = vi.fn((language: string, content: string) => {
        if (language.toLowerCase() === 'latex' && content.length > 0) {
          return '<span class="katex">x squared</span>';
        }
        return null;
      });
      return { base: { ...baseConfig, ...overrides, renderPreview }, renderPreview };
    };

    it('LaTeX block math still renders through the base preview', () => {
      const { base, renderPreview } = latexBase();
      const config = bindPreviewToken(base, createMermaidPreviewBlockToken());
      expect(config.renderPreview('LaTeX', 'x^2', vi.fn())).toBe(
        '<span class="katex">x squared</span>',
      );
      expect(renderPreview).toHaveBeenCalledTimes(1);
    });

    it('plain languages delegate and keep returning null (no new previews)', () => {
      const { base, renderPreview } = latexBase();
      const config = bindPreviewToken(base, createMermaidPreviewBlockToken());
      expect(config.renderPreview('javascript', 'const x = 1;', vi.fn())).toBe(null);
      expect(renderPreview).toHaveBeenCalledWith(
        'javascript',
        'const x = 1;',
        expect.any(Function),
      );
    });

    it('switching mermaid→LaTeX keeps the formula and drops the pending old diagram', async () => {
      const d = deferred<{ svg: string }>();
      renderMock.mockReturnValue(d.promise);
      const { base } = latexBase();
      const token = createMermaidPreviewBlockToken();
      const config = bindPreviewToken(base, token);
      const applied: unknown[] = [];
      expect(config.renderPreview('mermaid', 'flowchart TD\n A-->B', (v) => applied.push(v))).toBe(
        undefined,
      );
      // While the diagram render waits in the queue the block becomes LaTeX:
      // the formula shows synchronously (sync return, not via the applier),
      // and the late svg must never overwrite it.
      expect(config.renderPreview('LaTeX', 'x^2', (v) => applied.push(v))).toBe(
        '<span class="katex">x squared</span>',
      );
      d.resolve({ svg: '<svg>stale diagram</svg>' });
      await tick();
      await tick();
      expect(applied).toEqual([]);
    });

    /** Base chain that defers latex applies into a capturable holder. */
    const asyncLatexBase = () => {
      const holder: { landBaseApply?: (value: string) => void } = {};
      const base = {
        ...baseConfig,
        renderPreview: (
          language: string,
          _content: string,
          applyPreview: (value: string) => void,
        ) => {
          if (language.toLowerCase() === 'latex') {
            // Base chain applies asynchronously (returns undefined, writes later).
            holder.landBaseApply = (value) => applyPreview(value);
            return undefined;
          }
          return null;
        },
      };
      return { base, holder };
    };

    it('an asynchronous base apply is gated by the same instance+generation', async () => {
      // Round-9 K01: the stale callback must be CAPTURED before the newer
      // request overwrites the holder, then invoked explicitly — otherwise the
      // stale path is never exercised and `applied === []` passes even with
      // the generation gate removed.
      const { base, holder } = asyncLatexBase();
      const token = createMermaidPreviewBlockToken();
      const config = bindPreviewToken(base, token);
      const staleApplied: unknown[] = [];
      expect(config.renderPreview('LaTeX', 'x^2', (v) => staleApplied.push(v))).toBe(undefined);
      const staleApply = holder.landBaseApply;
      expect(staleApply).toBeTypeOf('function');
      // A newer request of the same block supersedes the pending base apply.
      const freshReceiver = vi.fn();
      config.renderPreview('LaTeX', 'y^3', freshReceiver);
      staleApply?.('<span class="katex">stale</span>');
      await tick();
      expect(staleApplied).toEqual([]); // stale base result dropped
      // The CURRENT request still lands — the gate rejects stale callbacks,
      // it must not drop everything.
      holder.landBaseApply?.('<span class="katex">fresh</span>');
      expect(freshReceiver).toHaveBeenCalledWith('<span class="katex">fresh</span>');
      expect(staleApplied).toEqual([]);
    });

    it('an asynchronous base apply never lands after the block is destroyed', async () => {
      const { base, holder } = asyncLatexBase();
      const token = createMermaidPreviewBlockToken();
      const config = bindPreviewToken(base, token);
      const applied: unknown[] = [];
      expect(config.renderPreview('LaTeX', 'x^2', (v) => applied.push(v))).toBe(undefined);
      token.alive = false; // destroy() invalidated the token
      holder.landBaseApply?.('<span class="katex">late</span>');
      await tick();
      expect(applied).toEqual([]); // destroyed block rejects late applies
    });

    it('switching LaTeX→mermaid hands the block back to the token pipeline', async () => {
      const d = deferred<{ svg: string }>();
      renderMock.mockReturnValue(d.promise);
      const { base, renderPreview } = latexBase();
      const token = createMermaidPreviewBlockToken();
      const config = bindPreviewToken(base, token);
      expect(config.renderPreview('LaTeX', 'x^2', vi.fn())).toBe(
        '<span class="katex">x squared</span>',
      );
      const applied: unknown[] = [];
      expect(config.renderPreview('mermaid', 'flowchart TD\n A-->B', (v) => applied.push(v))).toBe(
        undefined,
      );
      d.resolve({ svg: '<svg>ok</svg>' });
      await tick();
      await tick();
      // Mermaid never reaches the base chain; the pipeline applies its result.
      expect(renderPreview).toHaveBeenCalledTimes(1); // only the LaTeX call
      expect(applied).toEqual(['<svg>ok</svg>']);
    });
  });
});

describe('MermaidPreviewCodeBlock (node view lifecycle)', () => {
  const makeBlock = (token = createMermaidPreviewBlockToken()) => {
    const node = {
      textContent: 'flowchart TD\n A-->B',
      attrs: { language: 'mermaid' },
    } as unknown as ConstructorParameters<typeof MermaidPreviewCodeBlock>[0];
    const view = {} as ConstructorParameters<typeof MermaidPreviewCodeBlock>[1];
    const loader = {
      getAll: () => [] as Array<{ name: string; alias: readonly string[] }>,
      load: () => Promise.resolve(undefined),
    } as unknown as ConstructorParameters<typeof MermaidPreviewCodeBlock>[3];
    const block = new MermaidPreviewCodeBlock(
      node,
      view,
      () => 0,
      loader,
      bindPreviewToken(baseConfig, token),
      undefined,
      token,
    );
    return { block, token };
  };

  it('constructs the upstream node view (placeholder rendered, no preview yet)', () => {
    const { block } = makeBlock();
    expect(block.dom.querySelector('.milkdown-code-block-placeholder code')?.textContent).toBe(
      'flowchart TD\n A-->B',
    );
  });

  it('destroy() permanently invalidates the block preview token (I01/H03)', () => {
    const { block, token } = makeBlock();
    expect(token.alive).toBe(true);
    block.destroy();
    expect(token.alive).toBe(false);
  });
});

describe('mermaidPreviewCodeBlockView (extension shape)', () => {
  it('is a milkdown plugin overriding the code_block node view', () => {
    // Registered after crepe's CodeMirror feature in richAdapter.mount;
    // nodeViewCtx resolves last-entry-wins, so this factory is the one used.
    expect(typeof mermaidPreviewCodeBlockView).toBe('function');
  });
});
