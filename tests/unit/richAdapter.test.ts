import { describe, expect, it } from 'vitest';
import { RichMarkdownAdapter } from '../../src/features/markdown/richAdapter';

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
