import { describe, expect, it, vi } from 'vitest';
import { RichMarkdownAdapter, settleTrailingBlock } from '../../src/features/markdown/richAdapter';

/**
 * F01 regression: a SUCCESSFUL serialization to '' (user deleted everything
 * in WYSIWYG) must be returned as-is. The old `lastSerialized || body`
 * truthiness check fell back to the mount body and resurrected deleted
 * content on flush/save/mode switch. The real Milkdown round-trip is covered
 * by Playwright e2e; these pins hold the adapter's fallback semantics.
 */

interface AdapterInternals {
  body: string;
  lastSerialized: string | null;
  crepe: { getMarkdown: () => string } | null;
}

function internals(adapter: RichMarkdownAdapter): AdapterInternals {
  return adapter as unknown as AdapterInternals;
}

describe('RichMarkdownAdapter export fallback (F01)', () => {
  it('serializing to an empty document returns the empty string, not the mount body', () => {
    const adapter = new RichMarkdownAdapter();
    const internalsOf = internals(adapter);
    internalsOf.body = 'Original\n';
    internalsOf.crepe = { getMarkdown: () => '' }; // real PM doc is empty
    expect(adapter.exportMarkdownBody()).toBe('');
  });

  it('a serialization failure keeps the last successful value (here: empty)', () => {
    const adapter = new RichMarkdownAdapter();
    const internalsOf = internals(adapter);
    internalsOf.body = 'Original\n';
    internalsOf.lastSerialized = ''; // last success was an empty document
    internalsOf.crepe = null; // disposed / not mounted: no new serialization
    expect(adapter.exportMarkdownBody()).toBe('');
  });

  it('never-serialized adapter (mount in progress) falls back to the mount baseline', () => {
    const adapter = new RichMarkdownAdapter();
    const internalsOf = internals(adapter);
    internalsOf.body = 'Original\n';
    internalsOf.lastSerialized = null;
    internalsOf.crepe = null;
    expect(adapter.exportMarkdownBody()).toBe('Original\n');
  });
});

describe('settleTrailingBlock', () => {
  it('inserts the trailing node out of history when the document ends in a non-text block', () => {
    const trailingNode = { type: 'paragraph' };
    const setMeta = vi.fn().mockReturnValue('settled-tr');
    const insert = vi.fn().mockReturnValue({ setMeta });
    const dispatch = vi.fn();
    const lastChild = { type: { name: 'code_block' } };
    const state = { doc: { lastChild, content: { size: 42 } }, tr: { insert } };

    const settled = settleTrailingBlock({ state, dispatch } as never, {
      shouldAppend: (last) => last?.type.name !== 'paragraph',
      getNode: () => trailingNode as never,
    });

    expect(settled).toBe(true);
    expect(insert).toHaveBeenCalledWith(42, trailingNode);
    expect(setMeta).toHaveBeenCalledWith('addToHistory', false);
    expect(dispatch).toHaveBeenCalledWith('settled-tr');
  });

  it('does nothing when the trailing plugin does not need an appended node', () => {
    const dispatch = vi.fn();
    const state = {
      doc: { lastChild: { type: { name: 'paragraph' } }, content: { size: 12 } },
      tr: { insert: vi.fn() },
    };

    const settled = settleTrailingBlock({ state, dispatch } as never, {
      shouldAppend: () => false,
      getNode: () => ({ type: 'paragraph' }) as never,
    });

    expect(settled).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });
});
