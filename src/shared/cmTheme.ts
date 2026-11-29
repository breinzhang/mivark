// Shared CodeMirror 6 theme for the source editor and JSON raw viewer.
// All colors resolve from CSS variables defined in app.css (light/dark), so a
// single theme serves both modes — switching never reconfigures the editor.
import { EditorView } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';

export const mivarkCmTheme = EditorView.theme({
  '&': { color: 'var(--fg)', backgroundColor: 'var(--bg)' },
  '.cm-content': { caretColor: 'var(--fg)', lineHeight: '1.6', padding: '12px 0' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--fg)', borderLeftWidth: '1.8px' },
  '.cm-activeLine': { backgroundColor: 'var(--cm-active-line)' },
  '.cm-gutters': {
    backgroundColor: 'var(--bg)',
    color: 'var(--fg-muted)',
    border: 'none',
    borderRight: '1px solid var(--border)',
    paddingRight: '4px',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    padding: '0 8px 0 12px',
    fontVariantNumeric: 'tabular-nums',
  },
  '.cm-activeLineGutter': { backgroundColor: 'var(--cm-active-line)', color: 'var(--fg)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
    backgroundColor: 'var(--cm-selection)',
  },
  '.cm-searchMatch': { backgroundColor: 'var(--cm-search-match)' },
  '.cm-searchMatch-selected': { backgroundColor: 'var(--cm-search-match-selected)' },
});

export const mivarkHighlightStyle = HighlightStyle.define([
  { tag: t.heading, color: 'var(--syntax-heading)', fontWeight: '600' },
  {
    tag: [
      t.keyword,
      t.modifier,
      t.controlKeyword,
      t.operatorKeyword,
      t.definitionKeyword,
      t.moduleKeyword,
    ],
    color: 'var(--syntax-keyword)',
  },
  { tag: [t.string, t.special(t.string)], color: 'var(--syntax-string)' },
  { tag: [t.number, t.bool, t.null, t.atom, t.escape], color: 'var(--syntax-number)' },
  { tag: [t.typeName, t.className, t.standard(t.typeName)], color: 'var(--syntax-type)' },
  { tag: [t.propertyName], color: 'var(--syntax-property)' },
  { tag: [t.function(t.variableName), t.labelName], color: 'var(--syntax-type)' },
  { tag: [t.tagName], color: 'var(--syntax-keyword)' },
  { tag: [t.attributeName], color: 'var(--syntax-property)' },
  { tag: [t.attributeValue], color: 'var(--syntax-string)' },
  { tag: [t.monospace], color: 'var(--syntax-property)' },
  { tag: [t.contentSeparator], color: 'var(--fg-muted)' },
  { tag: [t.link, t.url], color: 'var(--accent)', textDecoration: 'underline' },
  {
    tag: [t.comment, t.lineComment, t.blockComment],
    color: 'var(--fg-muted)',
    fontStyle: 'italic',
  },
  { tag: [t.meta, t.documentMeta], color: 'var(--fg-muted)' },
  { tag: [t.emphasis], fontStyle: 'italic' },
  { tag: [t.strong], fontWeight: '700' },
  { tag: [t.strikethrough], textDecoration: 'line-through' },
  { tag: [t.invalid], color: 'var(--danger)' },
]);

/** One extension array: theme + syntax highlighting for both editors. */
export const mivarkCodeMirror = [
  mivarkCmTheme,
  syntaxHighlighting(mivarkHighlightStyle),
  EditorState.phrases.of({
    'No matches': '没有匹配项',
    '$ matches': '$ 处匹配',
  }),
];
