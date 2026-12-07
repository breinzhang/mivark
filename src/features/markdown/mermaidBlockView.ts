// Per-code-block identity for mermaid previews (round-7 I01).
//
// The Crepe code-block component's renderPreview(language, content,
// applyPreview) callback carries NO node identity: every code-block node view
// is built from ONE shared config object, and the component hands out a fresh
// applyPreview closure per text/language change that still writes into the
// same preview ref. A pending async render could therefore only "prove"
// freshness by searching the whole document for its content — and with two
// blocks holding identical diagram text, the stale render of a block that
// switched away from mermaid was still accepted because its TWIN kept the
// content alive.
//
// This module re-registers the code_block node view. It is used AFTER crepe's
// CodeMirror feature, and milkdown resolves node views through
// Object.fromEntries(nodeViewCtx) — the last entry per node id wins — so this
// factory replaces crepe's. Each constructed block receives:
//
// - its own MermaidPreviewBlockToken (identity + generation), and
// - a per-instance config clone whose renderPreview dispatches per language:
//   mermaid runs the token pipeline, every other language delegates to the
//   base preview chain (crepe's Latex feature lives there) under the same
//   generation gate — the block lifecycle context the upstream component
//   does not provide.
//
// The node view also forwards document search decorations into CodeMirror.
import type { LanguageDescription, LanguageSupport } from '@codemirror/language';
import type { DecorationSet } from '@codemirror/view';
import {
  CodeMirrorBlock,
  codeBlockConfig,
  type CodeBlockConfig,
} from '@milkdown/kit/component/code-block';
import { codeBlockSchema } from '@milkdown/kit/preset/commonmark';
import type { Decoration } from '@milkdown/kit/prose/view';
import { $view } from '@milkdown/kit/utils';
import { THEME_CHANGE_EVENT } from '../../shared/themes';
import {
  createMermaidPreviewBlockToken,
  invalidateMermaidPreview,
  isMermaidLanguage,
  mermaidRenderPreview,
  type CodeBlockPreviewApplier,
  type MermaidPreviewBlockToken,
} from './mermaid';
import { richText as t } from './richLocale';
import { codeSearchMarks, codeSearchMarksFrom, setCodeSearchMarks } from './richSearch';

function unwatchTheme(token: MermaidPreviewBlockToken): void {
  if (!token.themeListener) return;
  document.removeEventListener(THEME_CHANGE_EVENT, token.themeListener);
  token.themeListener = undefined;
}

/**
 * Mirrors @milkdown/components' LanguageLoader, which the package does not
 * export (same alias map, same support short-circuit, same load semantics).
 */
class LanguageLoaderMirror {
  private readonly map: Record<string, LanguageDescription> = {};

  constructor(private readonly languages: LanguageDescription[]) {
    for (const language of languages) {
      for (const alias of language.alias) this.map[alias] = language;
    }
  }

  getAll(): Array<{ name: string; alias: readonly string[] }> {
    return this.languages.map((language) => ({
      name: language.name,
      alias: language.alias,
    }));
  }

  load(languageName: string): Promise<LanguageSupport | undefined> {
    const language = this.map[languageName.toLowerCase()];
    if (!language) return Promise.resolve(undefined);
    if (language.support) return Promise.resolve(language.support);
    return language.load();
  }
}

/**
 * Bind a preview token to a per-block config clone (testable wiring).
 *
 * Dispatch per call (round-8 J01): mermaid goes through the per-block token
 * pipeline; EVERY other language delegates to the base preview chain — the
 * crepe Latex feature renders block math (`language === 'latex'`) there and
 * must keep working. The delegation call itself supersedes this block's
 * earlier mermaid requests (generation bump, so a pending old diagram can
 * never write over the formula), and a base chain that applies asynchronously
 * lands through the same instance+generation gate.
 */
export function bindPreviewToken(
  base: CodeBlockConfig,
  token: MermaidPreviewBlockToken,
): CodeBlockConfig {
  return {
    ...base,
    renderPreview: (language, content, applyPreview) => {
      unwatchTheme(token);
      if (isMermaidLanguage(language)) {
        // Use the same generation gate for content edits and theme changes.
        const refresh = () => mermaidRenderPreview(language, content, applyPreview, token);
        if (token.alive && content.trim()) {
          token.themeListener = refresh;
          document.addEventListener(THEME_CHANGE_EVENT, refresh);
        }
        return refresh();
      }
      invalidateMermaidPreview(token);
      const request = token.generation;
      const gatedApply: CodeBlockPreviewApplier = (value) => {
        if (token.alive && token.generation === request) applyPreview(value);
      };
      return base.renderPreview(language, content, gatedApply);
    },
  };
}

/** Exported for unit tests (destroy→token wiring). */
export class MermaidPreviewCodeBlock extends CodeMirrorBlock {
  private readonly search: { marks: DecorationSet };

  constructor(
    node: ConstructorParameters<typeof CodeMirrorBlock>[0],
    view: ConstructorParameters<typeof CodeMirrorBlock>[1],
    getPos: ConstructorParameters<typeof CodeMirrorBlock>[2],
    // LanguageLoader is structurally identical to LanguageLoaderMirror but
    // nominal (private members), hence the cast in the factory below.
    loader: ConstructorParameters<typeof CodeMirrorBlock>[3],
    config: CodeBlockConfig,
    watchConfig: ConstructorParameters<typeof CodeMirrorBlock>[5],
    private readonly previewToken: MermaidPreviewBlockToken,
    decorations: readonly Decoration[] = [],
  ) {
    const search = { marks: codeSearchMarksFrom(decorations) };
    // Milkdown mounts and tears down CodeMirror as the block enters and leaves
    // the viewport. Each new instance starts with the latest search ranges.
    const searchExtension = codeSearchMarks.init(() => search.marks);
    config.extensions = [...config.extensions, searchExtension];
    super(
      node,
      view,
      getPos,
      loader,
      config,
      watchConfig &&
        ((watcher) =>
          watchConfig((next) =>
            watcher({ ...next, extensions: [...next.extensions, searchExtension] }),
          )),
    );
    this.search = search;
  }

  update(
    node: ConstructorParameters<typeof CodeMirrorBlock>[0],
    decorations: readonly Decoration[] = [],
  ) {
    if (!super.update(node)) return false;
    const marks = codeSearchMarksFrom(decorations);
    if (marks !== this.search.marks) {
      this.search.marks = marks;
      // A stashed editor can leave the document while its CodeMirror is still mounted.
      if (this.cm && this.dom.contains(this.cm.dom)) {
        this.cm.dispatch({ effects: setCodeSearchMarks.of(marks) });
      }
    }
    return true;
  }

  destroy(): void {
    // Block deleted or editor disposed: late renders of this block must never
    // revive a preview (H03 deletion case; the token never becomes alive
    // again — a re-created block gets a NEW token).
    this.previewToken.alive = false;
    unwatchTheme(this.previewToken);
    invalidateMermaidPreview(this.previewToken);
    super.destroy();
  }
}

/**
 * Override for crepe's codeBlockView (registered later → wins). Mirrors
 * crepe's factory — same config slice, same watcher hookup — but constructs
 * blocks with per-instance token-bound renderPreview configs.
 */
export const mermaidPreviewCodeBlockView = $view(codeBlockSchema.node, (ctx) => {
  const configSlice = ctx.use(codeBlockConfig.key);
  const loader = new LanguageLoaderMirror(
    configSlice.get().languages,
  ) as unknown as ConstructorParameters<typeof CodeMirrorBlock>[3];
  return (node, view, getPos, decorations) => {
    // Large documents can contain thousands of fences. Mounting a nested
    // CodeMirror/Vue instance for each fence consumes gigabytes. ProseMirror
    // can edit these code nodes directly without a nested editor.
    if (view.state.doc.content.size > 256 * 1024) {
      const dom = document.createElement('div');
      dom.className = 'light-code-block';
      const label = document.createElement('span');
      label.contentEditable = 'false';
      label.textContent = String(node.attrs.language ?? '');
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      pre.appendChild(code);
      dom.append(label, pre);
      return {
        dom,
        contentDOM: code,
        update(next) {
          if (next.type !== node.type) return false;
          label.textContent = String(next.attrs.language ?? '');
          return true;
        },
        ignoreMutation: (mutation) =>
          mutation.type !== 'selection' && label.contains(mutation.target),
      };
    }
    const token = createMermaidPreviewBlockToken();
    const config = configSlice.get();
    const startsEmpty =
      isMermaidLanguage(String(node.attrs.language ?? '')) && !node.textContent.trim();
    const previewConfig = startsEmpty ? { ...config, previewOnlyByDefault: false } : config;
    return new MermaidPreviewCodeBlock(
      node,
      view,
      getPos,
      loader,
      {
        ...bindPreviewToken(previewConfig, token),
        get previewLabel() {
          return t('preview');
        },
        get previewLoading() {
          return t('diagramLoading');
        },
        get searchPlaceholder() {
          return t('searchCodeLanguage');
        },
        get noResultText() {
          return t('noCodeLanguages');
        },
        get copyText() {
          return t('copyStandard');
        },
      },
      (watcher) => configSlice.on(watcher),
      token,
      decorations,
    );
  };
});
