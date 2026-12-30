// Shared CodeMirror 6 theme for the source editor and JSON raw viewer.
// CSS variables let the editor change palette without reconfiguring its state.
import { EditorView } from '@codemirror/view';
import { defaultHighlightStyle, HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';

export const mivarkCmTheme = EditorView.theme({
  '&': { color: 'var(--fg)', backgroundColor: 'var(--bg)' },
  '.cm-panels-bottom:has(.cm-vim-panel)': {
    backgroundColor: 'var(--bg)',
    color: 'var(--fg)',
    borderTop: '1px solid var(--border)',
  },
  '.cm-vim-panel': {
    fontFamily: 'var(--document-code-font)',
    fontSize: '12px',
    lineHeight: '24px',
  },
  '.cm-vim-panel input': { color: 'inherit' },
  '.cm-content': { caretColor: 'var(--fg)', lineHeight: '1.6', padding: '12px 0' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--fg)', borderLeftWidth: '1.8px' },
  '.cm-activeLine': { backgroundColor: 'var(--cm-active-line)' },
  '.cm-gutters': {
    minWidth: 'var(--editor-gutter-min-width, 0px)',
    backgroundColor: 'var(--bg)',
    color: 'var(--fg-muted)',
    border: 'none',
    borderRight: '1px solid var(--border)',
    paddingRight: '4px',
  },
  '.cm-lineNumbers': { flexGrow: '1' },
  '.cm-lineNumbers .cm-gutterElement': {
    padding: '0 8px 0 12px',
    fontVariantNumeric: 'tabular-nums',
  },
  '.cm-activeLineGutter': { backgroundColor: 'var(--cm-active-line)', color: 'var(--fg)' },
  '.cm-selectionBackground': { backgroundColor: 'var(--cm-selection)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
    backgroundColor: 'var(--cm-selection)',
  },
  '.cm-searchMatch': { backgroundColor: 'var(--cm-search-match)' },
  '.cm-searchMatch-selected': { backgroundColor: 'var(--cm-search-match-selected)' },
});

const syntaxTags = [
  { tag: t.heading, token: 'syntax-heading', fontWeight: '600' },
  {
    tag: [
      t.keyword,
      t.modifier,
      t.controlKeyword,
      t.operatorKeyword,
      t.definitionKeyword,
      t.moduleKeyword,
    ],
    token: 'syntax-keyword',
  },
  { tag: [t.string, t.special(t.string)], token: 'syntax-string' },
  { tag: [t.number, t.bool, t.null, t.atom, t.escape], token: 'syntax-number' },
  { tag: [t.typeName, t.className, t.standard(t.typeName)], token: 'syntax-type' },
  { tag: [t.propertyName], token: 'syntax-property' },
  { tag: [t.function(t.variableName), t.labelName], token: 'syntax-type' },
  { tag: [t.tagName], token: 'syntax-keyword' },
  { tag: [t.attributeName], token: 'syntax-property' },
  { tag: [t.attributeValue], token: 'syntax-string' },
  { tag: [t.monospace], token: 'syntax-property' },
  { tag: [t.contentSeparator], token: 'fg-muted' },
  { tag: [t.link, t.url], token: 'accent', textDecoration: 'underline' },
  {
    tag: [t.comment, t.lineComment, t.blockComment],
    token: 'fg-muted',
    fontStyle: 'italic',
  },
  { tag: [t.meta, t.documentMeta], token: 'fg-muted' },
  { tag: [t.emphasis], fontStyle: 'italic' },
  { tag: [t.strong], fontWeight: '700' },
  { tag: [t.strikethrough], textDecoration: 'line-through' },
  { tag: [t.invalid], token: 'danger' },
];

export const mivarkHighlightStyle = HighlightStyle.define(
  syntaxTags.map(({ token, ...style }) => (token ? { ...style, color: `var(--${token})` } : style)),
);

export const richCodeHighlighting = [
  // CodeMirror's fallback highlighter is skipped when another is installed.
  // Keep its original styles alongside classes colored by the additional theme palettes.
  syntaxHighlighting(defaultHighlightStyle),
  syntaxHighlighting(
    HighlightStyle.define(
      syntaxTags.flatMap(({ tag, token }) => (token ? [{ tag, class: `mivark-${token}` }] : [])),
    ),
  ),
];

/** One extension array: theme + syntax highlighting for both editors. */
export const mivarkCodeMirror = [mivarkCmTheme, syntaxHighlighting(mivarkHighlightStyle)];
