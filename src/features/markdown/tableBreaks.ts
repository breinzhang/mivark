import { NodeSelection, Plugin, TextSelection } from '@milkdown/kit/prose/state';
import { $nodeSchema } from '@milkdown/kit/utils';
import { transformTableBreaks } from './markdownPlugins';

const tableBreak = 'mivarkTableBreak';

export function remarkRichTableBreaks() {
  return (tree: unknown) => transformTableBreaks(tree, tableBreak);
}

export const richTableBreak = $nodeSchema(tableBreak, () => ({
  inline: true,
  group: 'inline',
  selectable: false,
  parseDOM: [{ tag: 'br[data-table-break]', priority: 100 }],
  toDOM: () => ['br', { 'data-table-break': '' }],
  parseMarkdown: {
    match: (node) => node.type === tableBreak,
    runner: (state, _node, type) => {
      state.addNode(type);
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === tableBreak,
    runner: (state) => {
      state.addNode('html', undefined, '<br>');
    },
  },
}));

export function tableEnter() {
  return new Plugin({
    props: {
      handleDOMEvents: {
        keydown(view, event) {
          if (
            event.key !== 'Enter' ||
            event.metaKey ||
            event.ctrlKey ||
            event.altKey ||
            event.isComposing ||
            view.composing ||
            !view.editable
          )
            return false;
          const { state } = view;
          const { selection } = state;
          const { $from, $to } = selection;
          const selectedParagraph =
            selection instanceof NodeSelection && selection.node.type.name === 'paragraph';
          if (!selectedParagraph && !$from.sameParent($to)) return false;
          const cellDepth = selectedParagraph ? $from.depth : $from.depth - 1;
          const role = cellDepth > 0 && $from.node(cellDepth).type.spec.tableRole;
          if (role !== 'cell' && role !== 'header_cell') return false;
          event.preventDefault();
          const transaction = state.tr;
          if (selectedParagraph)
            transaction.setSelection(TextSelection.create(state.doc, selection.to - 1));
          view.dispatch(
            transaction
              .replaceSelectionWith(state.schema.nodes[tableBreak]!.create(), false)
              .scrollIntoView(),
          );
          return true;
        },
      },
    },
  });
}
