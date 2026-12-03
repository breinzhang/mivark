import { StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView } from '@codemirror/view';
import { foldedRanges, unfoldEffect } from '@codemirror/language';
import {
  JSON_VISUAL_LIMITS,
  type JsonDiagnostic,
  type JsonErrorLocation,
} from '../../shared/types';
import { createJsonClient, type JsonClient } from './jsonClient';

const setDiagnostic = StateEffect.define<JsonDiagnostic | null>();
const diagnosticField = StateField.define<JsonDiagnostic | null>({
  create: () => null,
  update: (previous, transaction) => {
    for (const effect of transaction.effects) {
      if (effect.is(setDiagnostic)) return effect.value;
    }
    return transaction.docChanged ? null : previous;
  },
  provide: (field) =>
    EditorView.decorations.compute([field], (state) => {
      const location = state.field(field)?.location;
      if (!location) return Decoration.none;
      const { from, to } = location;
      const line = state.doc.lineAt(from);
      const ranges = [Decoration.line({ class: 'cm-json-error-line' }).range(line.from)];
      const end = Math.min(line.to, to);
      if (end > from)
        ranges.push(Decoration.mark({ class: 'cm-json-error-token' }).range(from, end));
      return Decoration.set(ranges);
    }),
});

export function rawDiagnosticsExtension(statusId: string): Extension {
  return [
    diagnosticField,
    EditorView.contentAttributes.compute([diagnosticField], (state): Record<string, string> =>
      state.field(diagnosticField) ? { 'aria-invalid': 'true', 'aria-describedby': statusId } : {},
    ),
  ];
}

export function jumpToJsonError(view: EditorView, { from }: JsonErrorLocation): void {
  const effects = [EditorView.scrollIntoView(from, { y: 'center' })];
  foldedRanges(view.state).between(from, from, (start, end) => {
    effects.push(unfoldEffect.of({ from: start, to: end }));
  });
  view.dispatch({ selection: { anchor: from }, effects });
  view.focus();
}

export function jumpToCurrentJsonError(view: EditorView): void {
  const location = view.state.field(diagnosticField)?.location;
  if (location) jumpToJsonError(view, location);
}

const VALIDATION_DELAY = 300;

export function installRawDiagnostics(
  view: EditorView,
  publish: (diagnostic: JsonDiagnostic | null) => void,
): { schedule: () => void; dispose: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let client: JsonClient | undefined;
  let closed = false;
  let running = false;
  let queued = false;

  const run = async () => {
    if (running) {
      queued = true;
      return;
    }
    const text = view.state.doc;
    if (text.length > JSON_VISUAL_LIMITS.parseMaxBytes) return;
    running = true;
    try {
      client ??= createJsonClient();
      const diagnostic = await client.validate(text.toString());
      if (closed || view.state.doc !== text) return;
      view.dispatch({ effects: setDiagnostic.of(diagnostic) });
      publish(diagnostic);
    } catch {
      // Editing and saving can continue if the diagnostic worker is unavailable.
    } finally {
      running = false;
      if (queued && !closed) {
        queued = false;
        void run();
      }
    }
  };
  const schedule = () => {
    publish(null);
    queued = false;
    clearTimeout(timer);
    timer = setTimeout(() => void run(), VALIDATION_DELAY);
  };

  view.dispatch({ effects: setDiagnostic.of(null) });
  schedule();
  return {
    schedule,
    dispose: () => {
      closed = true;
      clearTimeout(timer);
      client?.dispose();
    },
  };
}
