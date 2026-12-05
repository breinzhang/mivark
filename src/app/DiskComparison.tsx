import { defaultKeymap } from '@codemirror/commands';
import { MergeView } from '@codemirror/merge';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { useId, useLayoutEffect, useRef } from 'react';
import { mivarkCmTheme } from '../shared/cmTheme';
import { useTranslation } from '../shared/i18n/react';

const comparisonTheme = EditorView.theme({
  '&': { fontSize: '0.8125rem' },
  '.cm-scroller': { fontFamily: 'var(--mono)' },
  '&.cm-merge-a .cm-changedLine': { backgroundColor: 'var(--danger-soft)' },
  '&.cm-merge-b .cm-changedLine': {
    backgroundColor: 'color-mix(in oklab, var(--syntax-string) 13%, transparent)',
  },
  '&.cm-merge-a .cm-changedText': {
    background: 'color-mix(in oklab, var(--danger) 25%, transparent)',
  },
  '&.cm-merge-b .cm-changedText': {
    background: 'color-mix(in oklab, var(--syntax-string) 27%, transparent)',
  },
});

const comparisonExtensions = [
  mivarkCmTheme,
  comparisonTheme,
  keymap.of(defaultKeymap),
  lineNumbers(),
  EditorView.lineWrapping,
  EditorState.readOnly.of(true),
  EditorView.editable.of(false),
];

function side(text: string, label: string) {
  return {
    doc: text,
    extensions: [
      comparisonExtensions,
      EditorView.contentAttributes.of({ 'aria-labelledby': label, tabindex: '0' }),
    ],
  };
}

export default function DiskComparison({
  localText,
  diskText,
}: {
  localText: string;
  diskText: string;
}) {
  const t = useTranslation();
  const localLabel = useId();
  const diskLabel = useId();
  const host = useRef<HTMLDivElement>(null);
  const scrollTop = useRef(0);

  useLayoutEffect(() => {
    if (!host.current) return;
    const comparison = new MergeView({
      a: side(localText, localLabel),
      b: side(diskText, diskLabel),
      parent: host.current,
      diffConfig: { scanLimit: 2_000, timeout: 80 },
    });
    comparison.dom.scrollTop = scrollTop.current;
    return () => {
      scrollTop.current = comparison.dom.scrollTop;
      comparison.destroy();
    };
  }, [localText, diskText, localLabel, diskLabel]);

  return (
    <div className="disk-conflict-comparison">
      <div className="disk-conflict-comparison-labels">
        <span id={localLabel}>{t('diskConflictLocalVersion')}</span>
        <span id={diskLabel}>{t('diskConflictDiskVersion')}</span>
      </div>
      <div ref={host} />
    </div>
  );
}
