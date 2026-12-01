// RichMarkdownAdapter over Milkdown Crepe (04-INTERFACES §3).
// Isolates all Milkdown/ProseMirror specifics from app code.
import { Crepe } from '@milkdown/crepe';
import { editorViewCtx, prosePluginsCtx } from '@milkdown/kit/core';
import { syncHeadingIdPlugin } from '@milkdown/kit/preset/commonmark';
import { uploadConfig } from '@milkdown/kit/plugin/upload';
import { imageBlockSchema } from '@milkdown/kit/component/image-block';
import { embedImage } from './embeddedImage';
import { listener } from '@milkdown/kit/plugin/listener';
import { mivarkHeadingIds, mivarkHeadingView } from './headingView';
import { Plugin, PluginKey } from '@milkdown/kit/prose/state';
import { installRichSearch, richSearchPlugin } from './richSearch';
import type { RichEditGuardResult } from '../../shared/types';
import { richCodeHighlighting } from '../../shared/cmTheme';
import { assessRichEditEligibility } from './guard';
import {
  observeRelativeImages,
  resetResolvedImages,
  rewriteRelativeImages,
  type ImageResolver,
} from './richImages';
import {
  listMarkerSelectionPlugin,
  mivarkListItemView,
  mivarkOrderedListView,
} from './listItemView';
import { mermaidPreviewCodeBlockView } from './mermaidBlockView';
import { configureSlashMenu, mivarkSlashMenu, type SlashMenuHandle } from './slashMenu';
import type { StashableRichEditor } from './richStash';
import { blockEditPlugin } from './blockEdit';

const svgIcon = (paths: string): string =>
  `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
/** Code-block preview toggle (rendered through DOMPurify by the component). */
const PREVIEW_EDIT_ICON = svgIcon(
  '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
);
const PREVIEW_ONLY_ICON = svgIcon(
  '<path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12Z"/><circle cx="12" cy="12" r="3"/>',
);

function selectionGesturePlugin(host: HTMLElement): Plugin {
  return new Plugin({
    view(view) {
      const start = (event: PointerEvent) => {
        if (event.isPrimary && event.button === 0) host.dataset.selectingText = '';
      };
      const end = () => delete host.dataset.selectingText;
      view.dom.addEventListener('pointerdown', start);
      window.addEventListener('pointerup', end, true);
      window.addEventListener('pointercancel', end, true);
      window.addEventListener('blur', end);
      return {
        destroy() {
          view.dom.removeEventListener('pointerdown', start);
          window.removeEventListener('pointerup', end, true);
          window.removeEventListener('pointercancel', end, true);
          window.removeEventListener('blur', end);
          end();
        },
      };
    },
  });
}

interface RichMountOptions {
  resolveImage?: ImageResolver;
  assetRootRevision?: number;
  onImageError?: (message: string) => void;
}

export interface RichMarkdownAdapterLike extends StashableRichEditor {
  mount(
    el: HTMLElement,
    fullMarkdown: string,
    opts?: RichMountOptions,
  ): Promise<RichEditGuardResult>;
  /**
   * Synchronous real-edit signal (RR01): fires inside the ProseMirror
   * transaction pipeline for every doc-changing transaction after mount —
   * unlike markdownUpdated there is NO debounce, so flush/cleanup can never
   * be beaten by the listener plugin's 200 ms window.
   */
  onSyncDocChange(cb: () => void): () => void;
  /** Record the exact full text the store last accepted from this editor (RR02). */
  markSynced(fullText: string): void;
  exportMarkdownBody(): string;
  /** Frontmatter kept verbatim outside the Milkdown document. */
  getHeaderRaw(): string;
  focus(): void;
  attachSearch(pane: HTMLElement, scroller: HTMLElement): (() => void) | undefined;
  /** Detach the DOM but keep the Crepe instance alive (stash, R13). */
  detach(): void;
  /**
   * Re-resolve relative images when the asset root moved to `revision`
   * (RR09/F04). The adapter remembers the revision its URLs were resolved
   * against, so an unchanged revision is a no-op — no redundant requests on
   * every remount — and a change that happened while this editor was STASHED
   * (no React effect runs detached) is still caught after reattach.
   */
  syncAssetRootRevision(revision: number): void;
  dispose(): void;
}

export class RichMarkdownAdapter implements RichMarkdownAdapterLike {
  private crepe: Crepe | null = null;
  private host: HTMLElement | null = null;
  private syncChangeCbs: Array<() => void> = [];
  private body = '';
  /**
   * Last SUCCESSFUL serialization (F01): null = never serialized (mount in
   * progress) → fall back to the mount baseline; '' = the user really
   * deleted everything → must be returned as-is, never treated as "no value".
   */
  private lastSerialized: string | null = null;
  private disposed = false;
  /** Frontmatter split off at mount; re-combined on flush/export. */
  private headerRaw = '';
  /**
   * Exact full text the canonical store last held FROM THIS EDITOR (RR02).
   * Initialized to the mount text (no edits → resume bypasses serialization
   * drift); every push to the store updates it via markSynced. Stash resume
   * matches against THIS snapshot only — matching the original mount text
   * again after edits would resurrect content the user deleted in source mode.
   */
  private syncedFull = '';
  private offImageObserver: (() => void) | null = null;
  private imageResolver: ImageResolver | null = null;
  /** Asset-root revision the current resolved image URLs were bound to (F04). */
  private resolvedAssetRevision = 0;
  /** Slash menu of the live Crepe instance (set during editor.create(), H01). */
  private slashMenu: SlashMenuHandle | null = null;
  /**
   * Milkdown fires markdownUpdated during initial parsing; that is an
   * internal update and must never be reported as a user edit
   * (02-ARCHITECTURE.md §4.1 "未发生真实用户更改时……不得覆盖 canonicalText").
   */
  private suppressChange = true;

  async mount(
    el: HTMLElement,
    fullMarkdown: string,
    opts?: RichMountOptions,
  ): Promise<RichEditGuardResult> {
    const guard = assessRichEditEligibility(fullMarkdown);
    if (!guard.allowed) return guard;
    this.body = guard.markdownBody;
    this.headerRaw = guard.headerRaw;
    this.syncedFull = fullMarkdown;
    this.imageResolver = opts?.resolveImage ?? null;
    // Images resolve at mount against the root bound at THIS revision (F04);
    // syncAssetRootRevision later catches a move that happened while mount()
    // was awaiting.
    this.resolvedAssetRevision = opts?.assetRootRevision ?? 0;

    const host = document.createElement('div');
    host.className = 'mivark-rich-editor';
    el.appendChild(host);
    this.host = host;

    const uploadImage = (file: File) =>
      embedImage(file).catch((error: Error) => {
        opts?.onImageError?.(error.message);
        return '';
      });
    const crepe = new Crepe({
      root: host,
      defaultValue: this.body,
      features: {
        [Crepe.Feature.LinkTooltip]: true,
        // The block handle opens Mivark's command menu. Crepe's BlockEdit
        // would register a second menu for the same slash keystroke.
        [Crepe.Feature.BlockEdit]: false,
        [Crepe.Feature.Placeholder]: true,
        [Crepe.Feature.Toolbar]: true,
        [Crepe.Feature.Table]: true,
        [Crepe.Feature.ImageBlock]: true,
        // CodeMirror + Latex stay on their defaultFeatures=true: fenced code
        // blocks of any language, $…$/$$…$$ math and raw HTML (inert text
        // atoms, preset-commonmark htmlSchema) all round-trip losslessly
        // (ADR-0002).
      },
      featureConfigs: {
        [Crepe.Feature.Toolbar]: {
          boldLabel: '加粗',
          italicLabel: '斜体',
          codeLabel: '行内代码',
          linkLabel: '链接',
          strikethroughLabel: '删除线',
          latexLabel: '行内公式',
        },
        [Crepe.Feature.ImageBlock]: { onUpload: uploadImage },
        [Crepe.Feature.Placeholder]: {
          text: '输入 Markdown,或键入 / 唤起指令菜单…',
          mode: 'doc' as const,
        },
        // Mermaid WYSIWYG (ADR-0004): mermaid code blocks render a live
        // diagram preview; previewOnlyByDefault only affects blocks that HAVE
        // a preview, plain code blocks are untouched. Output passes the
        // component's SVG-aware DOMPurify sanitizer before insertion.
        // (previewToggleIcon/previewToggleText — the feature rebuilds
        // previewToggleButton from these two and ignores a direct one.)
        // renderPreview itself is wired per block by mermaidPreviewCodeBlockView
        // (used below): each block's preview renders through its own identity
        // token, so a render that waited in the queue applies only while its
        // block is still current (H03 + round-7 I01).
        [Crepe.Feature.CodeMirror]: {
          extensions: richCodeHighlighting,
          previewOnlyByDefault: true,
          previewToggleIcon: (previewOnlyMode) =>
            previewOnlyMode ? PREVIEW_EDIT_ICON : PREVIEW_ONLY_ICON,
          previewToggleText: (previewOnlyMode) => (previewOnlyMode ? '编辑' : '隐藏代码'),
          previewLabel: '预览',
          previewLoading: '图表渲染中…',
          searchPlaceholder: '搜索语言…',
          noResultText: '无匹配语言',
          copyText: '复制',
        },
      },
    });

    // Slash command menu (/code → code block, /mermaid → diagram, …).
    // The provider popup lives inside `host` (never view.dom — ProseMirror
    // reconciles its own children strictly).
    crepe.editor.use(mivarkSlashMenu);
    // Must be used AFTER the Crepe constructor registered its features:
    // milkdown resolves node views last-entry-wins, so this replaces crepe's
    // code-block view with the token-bound variant (round-7 I01).
    crepe.editor.use(mermaidPreviewCodeBlockView);
    crepe.editor.use(mivarkListItemView).use(mivarkOrderedListView);
    // We use the synchronous transaction tap below, not Crepe.on(). Its
    // unused listener plugin serializes the whole document once at startup.
    await crepe.editor.remove([syncHeadingIdPlugin, listener]);
    if (this.disposed) return guard;
    crepe.editor.use(mivarkHeadingView).use(mivarkHeadingIds);

    // Synchronous doc-change tap (RR01): a plugin view's update runs inside
    // the dispatch of every doc-changing transaction. `suppressChange` stays
    // true until create() + the round-trip check finished, so the initial
    // parse and our own setup transactions never count as user edits.
    crepe.editor.config((ctx) => {
      ctx.update(uploadConfig.key, (config) => ({
        ...config,
        uploader: async (files) => {
          const images = Array.from(files).filter((file) => file.type.startsWith('image/'));
          const sources = await Promise.all(images.map(uploadImage));
          const type = imageBlockSchema.type(ctx);
          return sources.filter(Boolean).map((src) => type.create({ src }));
        },
      }));
      configureSlashMenu(ctx, host, (handle) => {
        if (!this.disposed) this.slashMenu = handle;
      });
      ctx.update(prosePluginsCtx, (plugins) => [
        ...plugins,
        richSearchPlugin(),
        listMarkerSelectionPlugin(),
        selectionGesturePlugin(host),
        blockEditPlugin(
          host,
          () => host.closest('[data-block-edit-buttons="true"]') !== null,
          () => this.slashMenu?.openForBlock(),
        ),
        new Plugin({
          key: new PluginKey('MIVARK_SYNC_DOC_CHANGE'),
          view: () => ({
            update: (view, prevState) => {
              if (this.suppressChange) return;
              if (view.state.doc.eq(prevState.doc)) return;
              for (const cb of this.syncChangeCbs) cb();
            },
          }),
        }),
      ]);
    });

    await crepe.create();
    if (this.disposed) {
      // dispose() ran while create() awaited: this.crepe was still null there,
      // so the editor (and its slash-menu window listener) must be torn down
      // here or it leaks as a live side effect (H01 family).
      void crepe.destroy();
      return guard;
    }
    this.crepe = crepe;
    this.suppressChange = false;

    // Round-trip check: serialize what Milkdown actually built and compare
    // structures with the original body. Any damage reverts eligibility.
    const serialized = crepe.getMarkdown();
    this.lastSerialized = serialized;
    const check = assessRichEditEligibility(fullMarkdown, { serializedBody: serialized });
    if (!check.allowed || !check.semanticEquivalent) {
      this.dispose();
      return check;
    }
    // Baseline for change detection is what Milkdown ACTUALLY built, so any
    // further internal transaction re-serializing to the same text is an
    // echo, not a user edit (N9 — the adapter is subscribed immediately).
    this.body = serialized;
    // Resolve relative image references through the controlled mdasset
    // protocol (R09; DOM-level rewrite, PM state keeps the original src).
    if (opts?.resolveImage) {
      this.offImageObserver = observeRelativeImages(host, opts.resolveImage);
    }
    return check;
  }

  /**
   * Re-attach a stashed adapter (R13): the Crepe instance stayed alive with
   * its DOM detached, so undo history/selection/scroll are intact and no
   * re-parse happens.
   */
  reattach(el: HTMLElement): void {
    if (this.disposed || !this.host) return;
    el.appendChild(this.host);
    this.slashMenu?.resume();
  }

  matchesFullText(text: string): boolean {
    // Safe to resume only when the document still holds exactly the text we
    // last synced to it (RR02). The un-edited mount text is simply the
    // initial value of that snapshot — an edited-then-source-reverted
    // document no longer matches and gets a fresh editor instead of
    // resurrecting deleted WYSIWYG content.
    return text === this.syncedFull;
  }

  markSynced(fullText: string): void {
    this.syncedFull = fullText;
  }

  onSyncDocChange(cb: () => void): () => void {
    this.syncChangeCbs.push(cb);
    return () => {
      this.syncChangeCbs = this.syncChangeCbs.filter((x) => x !== cb);
    };
  }

  exportMarkdownBody(): string {
    if (this.crepe) {
      try {
        this.lastSerialized = this.crepe.getMarkdown();
      } catch {
        /* keep last good serialization */
      }
    }
    // F01: '' is a legitimate result (user deleted everything) and must be
    // returned directly — a truthiness check here resurrects deleted content
    // as the pre-edit body. Only "never serialized" falls back.
    return this.lastSerialized ?? this.body;
  }

  getHeaderRaw(): string {
    return this.headerRaw;
  }

  attachSearch(pane: HTMLElement, scroller: HTMLElement): (() => void) | undefined {
    return this.crepe?.editor.action((ctx) =>
      installRichSearch(pane, scroller, ctx.get(editorViewCtx), (refresh) =>
        this.onSyncDocChange(refresh),
      ),
    );
  }

  focus(): void {
    this.host?.querySelector<HTMLElement>('.ProseMirror, [contenteditable="true"]')?.focus();
  }

  detach(): void {
    this.host?.remove();
    // H01: the editor (and its slash menu) stays alive in the stash — park
    // the menu so it cannot see keys, run commands or re-show while detached.
    this.slashMenu?.pause();
  }

  syncAssetRootRevision(revision: number): void {
    if (this.resolvedAssetRevision === revision) return;
    this.resolvedAssetRevision = revision;
    if (!this.host || !this.imageResolver) return;
    // Restore the literal relative srcs so the observer treats every image
    // as unresolved again, then re-resolve against the NEW bound root
    // (RR09: the rewritten mdasset URLs point at the old directory).
    resetResolvedImages(this.host);
    rewriteRelativeImages(this.host, this.imageResolver);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.syncChangeCbs = [];
    this.slashMenu = null; // crepe.destroy() below removes its window listener
    this.offImageObserver?.();
    this.offImageObserver = null;
    const crepe = this.crepe;
    this.crepe = null;
    this.host?.remove();
    this.host = null;
    if (crepe) {
      try {
        void crepe.destroy();
      } catch {
        /* already destroyed */
      }
    }
  }
}

export function createRichMarkdownAdapter(): RichMarkdownAdapterLike {
  return new RichMarkdownAdapter();
}
