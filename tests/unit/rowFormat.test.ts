import { Schema } from '@milkdown/kit/prose/model';
import { EditorState, TextSelection } from '@milkdown/kit/prose/state';
import { expect, it } from 'vitest';
import { clearSelectedMarks, formatRow } from '../../src/features/markdown/rowFormat';

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    text: { group: 'inline' },
    paragraph: { group: 'block', content: 'inline*' },
    heading: { group: 'block', content: 'inline*', attrs: { level: { default: 1 } } },
    bullet_list: { group: 'block', content: 'list_item+' },
    ordered_list: { group: 'block', content: 'list_item+' },
    list_item: { content: 'block+', attrs: { checked: { default: null } } },
  },
  marks: { strong: {}, em: {} },
});
const marks = [schema.mark('strong'), schema.mark('em')];
const line = (text: string) => schema.node('paragraph', null, schema.text(text, marks));
const item = (text: string) => schema.node('list_item', null, line(text));
it('removes all marks only inside the selected range', () => {
  const doc = schema.node('doc', null, line('abc'));
  const state = EditorState.create({ doc, selection: TextSelection.create(doc, 2, 3) });
  const next = clearSelectedMarks(state);
  expect(next.doc.textContent).toBe('abc');
  expect(next.doc.nodeAt(1)?.marks).toEqual(marks);
  expect(next.doc.nodeAt(2)?.marks).toEqual([]);
  expect(next.doc.nodeAt(3)?.marks).toEqual(marks);
});
it('clears a task in the middle without dropping its nested list or changing siblings', () => {
  const nested = schema.node('bullet_list', null, item('child'));
  const task = schema.node('list_item', { checked: true }, [line('task'), nested]);
  const first = item('first'),
    last = item('last');
  const doc = schema.node('doc', null, schema.node('bullet_list', null, [first, task, last]));
  const state = EditorState.create({
    doc,
    selection: TextSelection.create(doc, first.nodeSize + 3),
  });
  const result = formatRow(state, 'clear-format')!;
  result.doc.check();
  expect(result.doc.childCount).toBe(4);
  expect(result.doc.child(0).firstChild).toEqual(first);
  expect(result.doc.child(1)).toEqual(schema.node('paragraph', null, schema.text('task')));
  expect(result.doc.child(2)).toEqual(nested);
  expect(result.doc.child(3).firstChild).toEqual(last);
  expect(result.selection.$from.parent.textContent).toBe('task');
});
