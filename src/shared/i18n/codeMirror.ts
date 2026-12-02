import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { EditorView, ViewPlugin } from '@codemirror/view';
import { subscribeLocale, t } from './locale';
import type { MessageKey } from './messages';

export function localizedCodeMirror(label?: MessageKey): Extension {
  const locale = new Compartment();
  const labels = () => [
    EditorState.phrases.of({
      'Fold line': t('foldLine'),
      'Unfold line': t('unfoldLine'),
      'folded code': t('foldedCode'),
      unfold: t('unfold'),
      'Folded lines': t('foldedLines'),
      'Unfolded lines': t('unfoldedLines'),
      to: t('linesTo'),
      'Go to line': t('goToLine'),
      go: t('go'),
      'No matches': t('noMatches'),
      '$ matches': t('cmMatches'),
      'replaced match on line $': t('replaceMatchOnLine'),
      'replaced $ matches': t('replacedMatches'),
      'current match': t('currentMatch'),
      'on line': t('matchOnLine'),
      'Control character': t('controlCharacter'),
      close: t('close'),
    }),
    label ? EditorView.contentAttributes.of({ 'aria-label': t(label) }) : [],
  ];
  return [
    locale.of(labels()),
    ViewPlugin.define((view) => ({
      destroy: subscribeLocale(() => view.dispatch({ effects: locale.reconfigure(labels()) })),
    })),
  ];
}
