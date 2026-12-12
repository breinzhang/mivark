import { foldedRanges, unfoldEffect } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import type { TextLocation } from '../../documents/model';
import { useAppStore } from '../../documents/store';
import { t } from '../../shared/i18n/locale';

const handled = new WeakSet<TextLocation>();

export function watchTextNavigation(
  id: string,
  generation: number,
  reveal: (location: TextLocation) => boolean,
) {
  let mounted = true;
  const navigate = () => {
    queueMicrotask(() => {
      if (!mounted) return;
      const state = useAppStore.getState();
      const doc = state.docs.find((entry) => entry.id === id);
      const navigation = doc?.textNavigation;
      const location = navigation?.location;
      if (
        doc?.generation !== generation ||
        state.activeId !== id ||
        !location ||
        handled.has(location) ||
        !navigation.isCurrent()
      )
        return;
      handled.add(location);
      if (!reveal(location)) state.pushToast(t('folderSearchMatchChanged'));
    });
  };
  const unsubscribe = useAppStore.subscribe(navigate);
  navigate();
  return () => {
    mounted = false;
    unsubscribe();
  };
}

export function revealTextLocation(view: EditorView, location: TextLocation) {
  const { doc } = view.state;
  if (location.line > doc.lines) return false;
  const line = doc.line(location.line);
  const start = line.from + location.column;
  const end = start + location.matched.length;
  if (end > line.to || doc.sliceString(start, end) !== location.matched) return false;

  const selection = { anchor: start, head: end };
  const effects = [EditorView.scrollIntoView(start, { y: 'center', x: 'nearest' })];
  foldedRanges(view.state).between(start, end, (from, to) => {
    if (from < end && to > start) effects.push(unfoldEffect.of({ from, to }));
  });
  view.dispatch({ effects, selection });
  view.focus();
  return true;
}
