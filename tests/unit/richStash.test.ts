import { beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_STASHED_RICH_EDITORS,
  dropStashedRichEditor,
  stashRichEditor,
  takeStashedRichEditor,
  type StashableRichEditor,
} from '../../src/features/markdown/richStash';
import { useAppStore } from '../../src/documents/store';

/**
 * R13 remaining gap: the WYSIWYG editor is stashed alive (DOM detached) on
 * unmount and re-attached on the next mount when the text still matches, so
 * ProseMirror undo history survives mode/tab switches.
 */

function makeFake(fullText: string) {
  return {
    fullText,
    detached: false,
    reattached: false,
    disposed: false,
    matchesFullText(t: string) {
      return t === this.fullText;
    },
    detach() {
      this.detached = true;
    },
    reattach() {
      this.reattached = true;
    },
    exportMarkdownBody() {
      return this.fullText;
    },
    dispose() {
      this.disposed = true;
    },
  };
}

beforeEach(() => {
  // Empty the stash between tests through the public surface.
  for (const id of ['d1', 'd2', 'doc-a']) dropStashedRichEditor(id);
});

describe('rich editor stash', () => {
  it('stash detaches and take returns the same editor when text matches', () => {
    const fake = makeFake('# same\n');
    stashRichEditor('d1', fake as unknown as StashableRichEditor);
    expect(fake.detached).toBe(true);
    expect(fake.disposed).toBe(false);

    const back = takeStashedRichEditor('d1', '# same\n');
    expect(back).toBe(fake as unknown as StashableRichEditor);
    expect(fake.disposed).toBe(false);
    // Taking removes it from the stash: a second take finds nothing.
    expect(takeStashedRichEditor('d1', '# same\n')).toBeNull();
  });

  it('take with drifted text disposes the stashed editor and returns null', () => {
    const fake = makeFake('# original\n');
    stashRichEditor('d1', fake as unknown as StashableRichEditor);
    expect(takeStashedRichEditor('d1', '# edited elsewhere\n')).toBeNull();
    expect(fake.disposed).toBe(true);
  });

  it('staking a second editor for the same doc disposes the first', () => {
    const a = makeFake('a');
    const b = makeFake('b');
    stashRichEditor('d2', a as unknown as StashableRichEditor);
    stashRichEditor('d2', b as unknown as StashableRichEditor);
    expect(a.disposed).toBe(true);
    expect(takeStashedRichEditor('d2', 'b')).toBe(b as unknown as StashableRichEditor);
  });

  it('dropStashedRichEditor disposes a live stash', () => {
    const fake = makeFake('x');
    stashRichEditor('d2', fake as unknown as StashableRichEditor);
    dropStashedRichEditor('d2');
    expect(fake.disposed).toBe(true);
    // dropping an empty stash is a no-op
    expect(() => dropStashedRichEditor('d2')).not.toThrow();
  });

  it('store.closeDoc drops the stashed rich editor (R13 wiring)', () => {
    const id = useAppStore.getState().openTextDoc('a.md', 'body text');
    const fake = makeFake('body text');
    stashRichEditor(id, fake as unknown as StashableRichEditor);
    useAppStore.getState().closeDoc(id);
    expect(fake.disposed).toBe(true);
    expect(takeStashedRichEditor(id, 'body text')).toBeNull();
  });
});

it('bounds detached editors and disposes the least recently stashed instance', () => {
  const editors = Array.from({ length: MAX_STASHED_RICH_EDITORS + 1 }, () => makeFake('text'));
  editors.forEach((editor, index) => stashRichEditor(`bounded-${index}`, editor));
  expect(editors[0]?.disposed).toBe(true);
  expect(takeStashedRichEditor('bounded-0', 'text')).toBeNull();
  for (let i = 1; i < editors.length; i++) {
    expect(editors[i]?.disposed).toBe(false);
    dropStashedRichEditor(`bounded-${i}`);
    expect(editors[i]?.disposed).toBe(true);
  }
});
