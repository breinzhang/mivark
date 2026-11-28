// SourceMarkdownAdapter over CodeMirror 6 (04-INTERFACES §3).
import {
  Annotation,
  Compartment,
  EditorState,
  StateEffect,
  type Extension,
} from '@codemirror/state';
import { EditorView, keymap, drawSelection, highlightActiveLine } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import {
  closeCodeMirrorSearch,
  codeMirrorSearch,
  openCodeMirrorSearch,
} from '../search/codeMirrorSearch';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { languages } from '@codemirror/language-data';
import { bracketMatching, foldGutter, foldKeymap, indentOnInput } from '@codemirror/language';
import { mivarkCodeMirror } from '../../shared/cmTheme';
import { selectableLineNumbers } from '../../shared/cmLineNumbers';

export interface SourceViewState {
  anchor?: number;
  scrollTop?: number;
}

const ExternalText = Annotation.define<boolean>();

export interface SourceMarkdownAdapterLike {
  mount(el: HTMLElement, text: string, viewState?: SourceViewState, reuseState?: EditorState): void;
  onTransaction(cb: (text: string) => void): () => void;
  /** Synchronously pull the final doc text (before save/mode switch). */
  flush(): string;
  getViewState(): SourceViewState;
  /** The live EditorState (undo history), for caching across mode switches. */
  exportState(): EditorState | null;
  focus(): void;
  openSearch(replace: boolean): void;
  closeSearch(): void;
  dispose(): void;
  setLineNumbers(on: boolean): void;
  isDirtySinceMount(): boolean;
}

export class SourceMarkdownAdapter implements SourceMarkdownAdapterLike {
  private view: EditorView | null = null;
  private cbs: Array<(text: string) => void> = [];
  private el: HTMLElement | null = null;
  private initialText = '';
  private lineNumbersOn = true;
  private readonly lineNumComp = new Compartment();
  private lastViewState: SourceViewState = {};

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
      this.lineNumComp.of(this.lineNumbersOn ? selectableLineNumbers : []),
      highlightActiveLine(),
      highlightSelectionMatches(),
      bracketMatching(),
      indentOnInput(),
      history(),
      drawSelection(),
      EditorView.lineWrapping,
      ...mivarkCodeMirror,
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
        if (update.geometryChanged || update.docChanged || update.selectionSet) {
          this.lastViewState = this.readViewState();
        }
      }),
    ];
    let state: EditorState;
    if (reuseState && reuseState.doc.toString() === text) {
      // Keep the undo history across mode/tab switches (R13). The extensions
      // are rebound via a full reconfigure so listeners point at THIS adapter
      // instance; history/selection live in StateFields and survive it.
      state = reuseState.update({ effects: StateEffect.reconfigure.of(extensions) }).state;
    } else {
      state = EditorState.create({ doc: text, extensions });
    }
    this.view = new EditorView({
      state,
      parent: host,
    });
    if (viewState?.scrollTop) {
      this.view.scrollDOM.scrollTop = viewState.scrollTop;
    }
    if (typeof viewState?.anchor === 'number') {
      const pos = Math.min(viewState.anchor, this.view.state.doc.length);
      this.view.dispatch({
        selection: { anchor: pos },
        annotations: [ExternalText.of(true)],
        effects: EditorView.scrollIntoView(pos, { y: 'center' }),
      });
    }
  }

  private readViewState(): SourceViewState {
    if (!this.view) return {};
    return {
      anchor: this.view.state.selection.main.head,
      scrollTop: this.view.scrollDOM.scrollTop,
    };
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

  getViewState(): SourceViewState {
    return this.view ? this.readViewState() : this.lastViewState;
  }

  exportState(): EditorState | null {
    if (!this.view) return null;
    this.closeSearch();
    return this.view.state;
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

  setLineNumbers(on: boolean): void {
    this.lineNumbersOn = on;
    this.view?.dispatch({
      effects: this.lineNumComp.reconfigure(on ? selectableLineNumbers : []),
    });
  }

  isDirtySinceMount(): boolean {
    return this.view ? this.view.state.doc.toString() !== this.initialText : false;
  }

  dispose(): void {
    if (this.view) {
      this.lastViewState = this.readViewState();
      this.view.destroy();
      this.view = null;
    }
    if (this.el) {
      this.el.innerHTML = '';
      this.el = null;
    }
    this.cbs = [];
  }
}

export function createSourceMarkdownAdapter(): SourceMarkdownAdapterLike {
  return new SourceMarkdownAdapter();
}
