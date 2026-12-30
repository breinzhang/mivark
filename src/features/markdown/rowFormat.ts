import type { EditorState } from '@milkdown/kit/prose/state';
import { TextSelection } from '@milkdown/kit/prose/state';
import { Fragment } from '@milkdown/kit/prose/model';

export const clearFormatPath =
  '<path fill="none" stroke="currentColor" d="m4 15 10-11a2 2 0 0 1 3 0l4 4a2 2 0 0 1 0 3L12 21H8l-4-4a2 2 0 0 1 0-2ZM9 10l8 6M12 21h10"/>';

export function clearSelectedMarks(state: EditorState) {
  const { from, to } = state.selection;
  return state.tr.removeMark(from, to).setStoredMarks([]);
}

export function formatRow(state: EditorState, key: string) {
  const { $from } = state.selection;
  const { schema, tr } = state;

  const item = $from.node(-1);
  const inList = item.type.name === 'list_item';
  const ordered = key === 'ordered-list';
  const task = key === 'task-list';
  const listFormat = ordered || task || key === 'bullet-list';
  const clear = key === 'clear-format';
  const heading = /^h[1-5]$/.test(key);
  if (!clear && !listFormat && !(inList && (heading || key === 'quote'))) return null;
  const pos = $from.before();
  if (clear) tr.removeMark($from.start(), $from.end());
  const line = tr.doc.nodeAt(pos)!;
  const paragraph = schema.nodes.paragraph!.create(null, line.content);
  let replacement = paragraph;
  if (heading)
    replacement = schema.nodes.heading!.create({ level: Number(key.slice(1)) }, line.content);
  if (key === 'quote') replacement = schema.nodes.blockquote!.create(null, paragraph);
  let blocks = inList
    ? item.content.replaceChild($from.index(-1), replacement)
    : Fragment.from(replacement);
  const lineOffset = inList ? pos - $from.start(-1) : 0;
  const list = inList ? $from.node(-2) : null;
  if (listFormat) {
    const type = ordered ? schema.nodes.ordered_list! : schema.nodes.bullet_list!;
    const attrs = {
      ...(inList ? item.attrs : { spread: false }),
      listType: ordered ? 'ordered' : 'bullet',
      label: ordered ? '1.' : '•',
      checked: task ? (item.attrs.checked ?? false) : null,
    };
    const next = schema.nodes.list_item!.create(attrs, blocks);
    if (list?.type === type) {
      tr.replaceWith($from.before(-1), $from.after(-1), next);
      return tr.setSelection(TextSelection.create(tr.doc, pos + 1));
    }
    blocks = Fragment.from(type.create({ spread: false }, next));
  }

  let start = pos;
  if (list) {
    start = $from.before(-2);
    const before = list.cut(0, $from.before(-1) - $from.start(-2));
    const after = list.cut($from.after(-1) - $from.start(-2));
    const prefix = before.childCount ? Fragment.from(before) : Fragment.empty;
    const suffix = after.childCount ? Fragment.from(after) : Fragment.empty;
    tr.replaceWith(start, $from.after(-2), prefix.append(blocks).append(suffix));
    start += prefix.size;
  } else {
    tr.replaceWith(start, $from.after(), blocks);
  }
  return tr
    .setSelection(TextSelection.near(tr.doc.resolve(start + (listFormat ? 2 : 0) + lineOffset)))
    .setStoredMarks([]);
}
