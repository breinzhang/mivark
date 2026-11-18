import { headingIdGenerator, headingSchema } from '@milkdown/kit/preset/commonmark';
import { Plugin, PluginKey } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import { $prose, $view } from '@milkdown/kit/utils';

/** Heading IDs are presentation metadata; updating them must not edit the document. */
export const mivarkHeadingView = $view(headingSchema.node, () => (initial) => {
  let node = initial;
  const dom = document.createElement(`h${node.attrs.level}`);
  dom.dataset.mivarkHeading = '';
  return {
    dom,
    contentDOM: dom,
    update(next) {
      if (next.type !== node.type || next.attrs.level !== node.attrs.level) return false;
      node = next;
      return true;
    },
    ignoreMutation: (mutation) => mutation.type === 'attributes' && mutation.target === dom,
  };
});

/** One traversal and one DOM pass, instead of one whole-document step per heading. */
export const mivarkHeadingIds = $prose((ctx) => {
  const type = headingSchema.type(ctx);
  const generate = ctx.get(headingIdGenerator.key);
  const sync = (view: EditorView) => {
    if (view.composing) return;
    const ids: string[] = [];
    const counts = new Map<string, number>();
    view.state.doc.descendants((node) => {
      if (node.type !== type) return;
      const base = generate(node);
      const count = (counts.get(base) ?? 0) + 1;
      counts.set(base, count);
      ids.push(count === 1 ? base : `${base}-#${count}`);
      return false;
    });
    const headings = view.dom.querySelectorAll<HTMLElement>('[data-mivark-heading]');
    headings.forEach((heading, index) => {
      const id = ids[index] ?? '';
      if (heading.id !== id) heading.id = id;
    });
  };
  return new Plugin({
    key: new PluginKey('MIVARK_HEADING_IDS'),
    view(view) {
      sync(view);
      return {
        update(view, previous) {
          if (!view.state.doc.eq(previous.doc)) sync(view);
        },
      };
    },
  });
});
