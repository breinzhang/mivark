import type { TextLocation } from '../../documents/model';
import { revealTextLocation } from '../search/folderSearchNavigation';
import { localizedCodeMirror } from '../../shared/i18n/codeMirror';
import { captureEditorScroll } from '../../documents/editorRegistry';
// SourceMarkdownAdapter over CodeMirror 6 (04-INTERFACES §3).
import { CodeMirror, vim } from '@replit/codemirror-vim';
import { Facet, Compartment, EditorState, StateEffect, type Extension } from '@codemirror/state';
import {
  EditorView,
  keymap,
  drawSelection,
  highlightActiveLine,
  rectangularSelection,
} from '@codemirror/view';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  isolateHistory,
  selectLine,
} from '@codemirror/commands';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import {
  closeCodeMirrorSearch,
  codeMirrorSearch,
  openCodeMirrorSearch,
  restoreCodeMirrorSearch,
} from '../search/codeMirrorSearch';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { languages } from '@codemirror/language-data';
import {
  bracketMatching,
  foldedRanges,
  foldGutter,
  foldKeymap,
  indentOnInput,
  unfoldEffect,
} from '@codemirror/language';
import type { MarkdownHeading, MarkdownHeadingTarget } from './headings';
import { mivarkCodeMirror } from '../../shared/cmTheme';
import { selectableLineNumbers } from '../../shared/cmLineNumbers';

const vimSave = Facet.define<() => void>();
CodeMirror.commands.save = (cm: CodeMirror) => cm.cm6.state.facet(vimSave)[0]?.();

export interface SourceViewState {
  anchor?: number;
  scrollSnapshot?: StateEffect<unknown>;
}

export interface SourceMarkdownAdapterLike extends MarkdownHeadingTarget {
  mount(el: HTMLElement, text: string, viewState?: SourceViewState, reuseState?: EditorState): void;
  onTransaction(cb: (text: string) => void): () => void;
  /** Synchronously pull the final doc text (before save/mode switch). */
  flush(): string;
  insertImage(reference: string, alt: string): boolean;
  getViewState(): SourceViewState;
  /** The live EditorState (undo history), for caching across mode switches. */
  exportState(): EditorState | null;
  focus(): void;
  revealLocation(location: TextLocation): boolean;
  openSearch(replace: boolean): void;
  closeSearch(): void;
  dispose(): void;
  setVim(on: boolean, save: () => void): void;
  setLineNumbers(on: boolean): void;
  isDirtySinceMount(): boolean;
}

export class SourceMarkdownAdapter implements SourceMarkdownAdapterLike {
  constructor(private readonly sourceMode: boolean) {}

  private view: EditorView | null = null;
  private captureScroll?: () => StateEffect<unknown> | undefined;
  private cbs: Array<(text: string) => void> = [];
  private el: HTMLElement | null = null;
  private initialText = '';
  private lineNumbersOn = true;
  private readonly vimComp = new Compartment();
  private readonly lineNumComp = new Compartment();

  mount(
    el: HTMLElement,
    text: string,
    viewState?: SourceViewState,
    reuseState?: EditorState,
  ): void {
    this.el = el;
    this.initialText = text;
    const host = document.createElement('div');
    host.className = 'mivark-source-editor';
    el.appendChild(host);

    const extensions: Extension[] = [
      this.vimComp.of([]),
      this.lineNumComp.of(this.lineNumbersOn ? selectableLineNumbers : []),
      highlightActiveLine(),
      highlightSelectionMatches(),
      bracketMatching(),
      indentOnInput(),
      history(),
      drawSelection(),
      this.sourceMode
        ? [
            EditorState.allowMultipleSelections.of(true),
            EditorView.clickAddsSelectionRange.of(
              (event) => event.altKey && !event.shiftKey && event.button === 0,
            ),
            rectangularSelection({
              eventFilter: (event) => event.altKey && event.shiftKey && event.button === 0,
            }),
            keymap.of([{ key: 'Mod-l', run: selectLine }]),
          ]
        : [],
      EditorView.lineWrapping,
      mivarkCodeMirror,
      localizedCodeMirror('sourceEditor'),
      codeMirrorSearch,
      foldGutter({ openText: '▾', closedText: '▸' }),
      markdown({ base: markdownLanguage, codeLanguages: languages }),
      keymap.of([
        ...defaultKeymap,
        ...historyKeymap,
        ...searchKeymap,
        ...foldKeymap,
        indentWithTab,
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          const doc = update.state.doc.toString();
          for (const cb of this.cbs) cb(doc);
        }
      }),
    ];
    const reuse = reuseState?.doc.toString() === text;
    const anchor = viewState?.anchor;
    const selection = anchor === undefined ? undefined : { anchor: Math.min(anchor, text.length) };
    // Reconfigure the same state to retain undo history and selection when the text matches.
    const state = reuse
      ? reuseState.update({
          selection: this.sourceMode ? undefined : reuseState.selection.asSingle(),
          effects: StateEffect.reconfigure.of(extensions),
        }).state
      : EditorState.create({ doc: text, extensions, selection });
    const scrollTo = reuse
      ? viewState?.scrollSnapshot
      : selection && EditorView.scrollIntoView(selection.anchor, { y: 'center' });
    this.view = new EditorView({
      state: restoreCodeMirrorSearch(state),
      parent: host,
      scrollTo,
    });
    this.captureScroll = captureEditorScroll(this.view, scrollTo);
  }

  onTransaction(cb: (text: string) => void): () => void {
    this.cbs.push(cb);
    return () => {
      this.cbs = this.cbs.filter((x) => x !== cb);
    };
  }

  flush(): string {
    return this.view ? this.view.state.doc.toString() : this.initialText;
  }

  insertImage(reference: string, alt: string): boolean {
    const view = this.view;
    if (!view) return false;
    const pos = view.state.selection.main.to;
    const escapedAlt = alt.replace(/&/g, '&amp;').replace(/[\\[\]]/g, '\\$&');
    const line = view.state.doc.lineAt(pos);
    const after = pos === line.from && line.length > 0 ? '\n\n' : '';
    const insert = `![${escapedAlt}](${reference})${after}`;
    view.dispatch({
      changes: { from: pos, insert },
      selection: { anchor: pos + insert.length },
      annotations: isolateHistory.of('full'),
      scrollIntoView: true,
    });
    view.focus();
    return true;
  }

  getViewState(): SourceViewState {
    if (!this.view) return {};
    return {
      anchor: this.view.state.selection.main.head,
      scrollSnapshot: this.captureScroll?.(),
    };
  }

  exportState(): EditorState | null {
    return this.view?.state ?? null;
  }

  openSearch(replace: boolean): void {
    if (this.view) openCodeMirrorSearch(this.view, replace);
  }

  closeSearch(): void {
    if (this.view) closeCodeMirrorSearch(this.view);
  }

  focus(): void {
    this.view?.focus();
  }

  setVim(on: boolean, save: () => void): void {
    if (!this.sourceMode || !this.view) return;
    this.view.dispatch({
      effects: this.vimComp.reconfigure(on ? [vim({ status: true }), vimSave.of(save)] : []),
    });
  }

  setLineNumbers(on: boolean): void {
    this.lineNumbersOn = on;
    this.view?.dispatch({
      effects: this.lineNumComp.reconfigure(on ? selectableLineNumbers : []),
    });
  }

  revealLocation(location: TextLocation): boolean {
    return !!this.view && revealTextLocation(this.view, location);
  }

  jumpToHeading(heading: MarkdownHeading, focus: boolean): boolean {
    const view = this.view;
    if (!view || heading.line > view.state.doc.lines) return false;
    const pos = view.state.doc.line(heading.line).from;
    const unfold: StateEffect<unknown>[] = [];
    foldedRanges(view.state).between(pos, pos, (from, to) => {
      if (from <= pos && pos < to) unfold.push(unfoldEffect.of({ from, to }));
    });
    view.dispatch({
      selection: { anchor: pos },
      effects: [...unfold, EditorView.scrollIntoView(pos, { y: 'center' })],
    });
    if (focus) view.focus();
    return true;
  }

  isDirtySinceMount(): boolean {
    return this.view ? this.view.state.doc.toString() !== this.initialText : false;
  }

  dispose(): void {
    if (this.view) {
      this.view.destroy();
      this.view = null;
    }
    this.captureScroll = undefined;
    if (this.el) {
      this.el.innerHTML = '';
      this.el = null;
    }
    this.cbs = [];
  }
}

export function createSourceMarkdownAdapter(sourceMode: boolean): SourceMarkdownAdapterLike {
  return new SourceMarkdownAdapter(sourceMode);
}
