import { clearFormatPath, clearSelectedMarks } from './rowFormat';
import { subscribeLocale } from '../../shared/i18n/locale';
import type { MessageKey } from '../../shared/i18n/messages';
import { localizedCodeMirror } from '../../shared/i18n/codeMirror';
import { richText as t } from './richLocale';
// RichMarkdownAdapter over Milkdown Crepe (04-INTERFACES §3).
// Isolates all Milkdown/ProseMirror specifics from app code.
import { Crepe } from '@milkdown/crepe';
import {
  commandsCtx,
  editorCtx,
  EditorStatus,
  editorViewCtx,
  prosePluginsCtx,
  remarkStringifyOptionsCtx,
  remarkPluginsCtx,
} from '@milkdown/kit/core';
import {
  blockquoteSchema,
  isMarkSelectedCommand,
  linkSchema,
  syncHeadingIdPlugin,
} from '@milkdown/kit/preset/commonmark';
import { closeHistory } from '@milkdown/kit/prose/history';
import { lift, wrapIn } from '@milkdown/kit/prose/commands';
import { uploadConfig } from '@milkdown/kit/plugin/upload';
import { trailingConfig, type TrailingConfigOptions } from '@milkdown/kit/plugin/trailing';
import type { EditorView } from '@milkdown/kit/prose/view';
import { imageBlockConfig, imageBlockSchema } from '@milkdown/kit/component/image-block';
import { inlineImageConfig } from '@milkdown/kit/component/image-inline';
import { linkTooltipConfig } from '@milkdown/kit/component/link-tooltip';
import { embedImage } from './embeddedImage';
import { listener } from '@milkdown/kit/plugin/listener';
import { mivarkHeadingIds, mivarkHeadingView } from './headingView';
import type { MarkdownHeading, MarkdownHeadingTarget } from './headings';
import { Plugin, PluginKey, TextSelection } from '@milkdown/kit/prose/state';
import { $remark } from '@milkdown/kit/utils';
import { installRichSearch, richSearchPlugin } from './richSearch';
import type { RichEditGuardResult } from '../../shared/types';
import { richCodeHighlighting } from '../../shared/cmTheme';
import { dismissCodeMirrorSelection } from '../search/codeMirrorSearch';
import { assessRichEditEligibility } from './guard';
import {
  observeRelativeImages,
  resetResolvedImages,
  rewriteRelativeImages,
  type ImageResolver,
} from './richImages';
import {
  listGutterSelectionPlugin,
  mivarkListItemSchema,
  mivarkListItemView,
  mivarkOrderedListView,
} from './listItemView';
import { mermaidPreviewCodeBlockView } from './mermaidBlockView';
import { configureSlashMenu, mivarkSlashMenu, type SlashMenuHandle } from './slashMenu';
import type { StashableRichEditor } from './richStash';
import { blockEditPlugin } from './blockEdit';
import { followMarkdownLink, linkKind, showLinkError } from './fileLinks';
import { markdownLinkInput, normalizeLinkEditorInput, windowsPathPaste } from './richFileLinks';
import { remarkWindowsBackslashLinks } from './markdownPlugins';
import { remarkRichTableBreaks, richTableBreak, tableEnter } from './tableBreaks';
import {
  mivarkUnderline,
  mivarkUnderlineStringifyHandler,
  toggleUnderlineCommand,
  underlineKeymap,
  underlineSchema,
} from './underline';

const svgIcon = (paths: string): string =>
  `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
/** Code-block preview toggle (rendered through DOMPurify by the component). */
const PREVIEW_EDIT_ICON = svgIcon(
  '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
);
const PREVIEW_ONLY_ICON = svgIcon(
  '<path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12Z"/><circle cx="12" cy="12" r="3"/>',
);
const UNDERLINE_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path d="M12 17c3.31 0 6-2.69 6-6V3h-2.5v8c0 1.93-1.57 3.5-3.5 3.5S8.5 12.93 8.5 11V3H6v8c0 3.31 2.69 6 6 6Zm-7 2v2h14v-2H5Z"/></svg>';
const QUOTE_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path d="M7.17 17C7.68 17 8.15 16.71 8.37 16.26L9.79 13.42C9.93 13.14 10 12.84 10 12.53V8C10 7.45 9.55 7 9 7H5C4.45 7 4 7.45 4 8V12C4 12.55 4.45 13 5 13H7L5.97 15.06C5.52 15.95 6.17 17 7.17 17ZM17.17 17C17.68 17 18.15 16.71 18.37 16.26L19.79 13.42C19.93 13.14 20 12.84 20 12.53V8C20 7.45 19.55 7 19 7H15C14.45 7 14 7.45 14 8V12C14 12.55 14.45 13 15 13H17L15.97 15.06C15.52 15.95 16.17 17 17.17 17Z"/></svg>';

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

const LINK_TOOLTIP_LABELS: Array<[string, MessageKey]> = [
  ['.link-preview > .link-icon', 'copyLink'],
  ['.link-preview > .link-edit-button', 'editLink'],
  ['.link-preview > .link-remove-button', 'removeLink'],
  ['.link-edit > .button.confirm', 'confirmLink'],
];

function linkTooltipEnhancerPlugin(host: HTMLElement, documentId: string): Plugin {
  return new Plugin({
    view() {
      const decorate = () => {
        for (const [selector, key] of LINK_TOOLTIP_LABELS) {
          const label = t(key);
          for (const el of host.querySelectorAll<HTMLElement>(selector)) {
            if (el.getAttribute('role') !== 'button') el.setAttribute('role', 'button');
            if (el.tabIndex !== 0) el.tabIndex = 0;
            if (el.getAttribute('aria-label') !== label) el.setAttribute('aria-label', label);
            if (el.getAttribute('title') !== label) el.setAttribute('title', label);
          }
        }
        for (const link of host.querySelectorAll<HTMLAnchorElement>(
          '.link-preview > .link-display',
        )) {
          const reference = link.textContent ?? '';
          const label = linkKind(reference) === 'local' ? reference : t('openLink');
          if (link.title !== label) link.title = label;
          if (linkKind(reference) === 'local' && link.getAttribute('href') !== '#')
            link.setAttribute('href', '#');
        }
      };
      decorate();
      const offLocale = subscribeLocale(decorate);
      const observer = new MutationObserver(decorate);
      observer.observe(host, { childList: true, subtree: true });

      const onButtonKey = (event: KeyboardEvent) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const target = event.target instanceof HTMLElement ? event.target : null;
        const btn = target?.closest<HTMLElement>('.link-preview > .button, .link-edit > .button');
        if (!btn) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.type !== (event.key === 'Enter' ? 'keydown' : 'keyup')) return;
        // Crepe's icon controls activate on pointerdown.
        btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
      };

      const onClick = (event: MouseEvent) => {
        const target = event.target instanceof HTMLElement ? event.target : null;
        const preview = target?.closest<HTMLAnchorElement>('.milkdown-link-preview .link-display');
        const editor = target?.closest<HTMLAnchorElement>('.ProseMirror a');
        const href = preview?.textContent ?? editor?.dataset.fileReference;
        if (editor?.dataset.fileReference || preview) event.preventDefault();
        if (!href || event.type === 'auxclick' || (!preview && !event.metaKey && !event.ctrlKey))
          return;
        void followMarkdownLink(documentId, href).catch(showLinkError);
      };

      const onLinkConfirm = (event: Event) => {
        const target = event.target;
        if (!(target instanceof Element)) return;
        if (
          (event instanceof KeyboardEvent &&
            event.key === 'Enter' &&
            !event.isComposing &&
            target.matches('.link-edit .input-area')) ||
          (event.type === 'pointerdown' && target.closest('.link-edit .button.confirm'))
        )
          normalizeLinkEditorInput(target);
      };

      host.addEventListener('keydown', onLinkConfirm, true);
      host.addEventListener('pointerdown', onLinkConfirm, true);
      host.addEventListener('keydown', onButtonKey);
      host.addEventListener('keyup', onButtonKey);
      host.addEventListener('click', onClick);
      host.addEventListener('auxclick', onClick);
      return {
        destroy() {
          offLocale();
          observer.disconnect();
          host.removeEventListener('keydown', onLinkConfirm, true);
          host.removeEventListener('pointerdown', onLinkConfirm, true);
          host.removeEventListener('keydown', onButtonKey);
          host.removeEventListener('keyup', onButtonKey);
          host.removeEventListener('click', onClick);
          host.removeEventListener('auxclick', onClick);
        },
      };
    },
  });
}

const trailingTypingArea = $remark('mivark-trailing-typing-area', (ctx) => () => (tree) => {
  // Limit the extra typing area to document loading. Paste parses fragments.
  if (ctx.get(editorCtx).status !== EditorStatus.OnCreate) return;
  // CommonMark folds a standalone <br /> into an empty paragraph before this
  // plugin runs. Give the serializer a typing area to trim after that paragraph.
  const last = tree.children.at(-1);
  if (last?.type === 'paragraph' && last.children.length === 0) {
    tree.children.push({ type: 'paragraph', children: [] });
  }
});

interface RichMountOptions {
  documentId?: string;
  resolveImage?: ImageResolver;
  assetRootRevision?: number;
  onImageError?: (message: string) => void;
}

export interface RichMarkdownAdapterLike extends StashableRichEditor, MarkdownHeadingTarget {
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
  insertImage(reference: string, alt: string): boolean;
  focus(): void;
  setHeadings(headings: readonly MarkdownHeading[]): void;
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
          get boldLabel() {
            return t('bold');
          },
          get italicLabel() {
            return t('italic');
          },
          get codeLabel() {
            return t('inlineCode');
          },
          get linkLabel() {
            return t('link');
          },
          get strikethroughLabel() {
            return t('strikethrough');
          },
          buildToolbar: (builder) => {
            const formatting = builder.getGroup('formatting').group.items;
            const fn = builder.getGroup('function').group.items;
            const byKey = new Map([...formatting, ...fn].map((item) => [item.key, item]));
            const isInBlockquote = (
              view: {
                state: {
                  selection: { $from: { depth: number; node: (d: number) => { type: unknown } } };
                };
              },
              type: unknown,
            ) => {
              const { $from } = view.state.selection;
              for (let d = $from.depth; d > 0; d--) {
                if ($from.node(d).type === type) return true;
              }
              return false;
            };
            builder.clear();
            const unified = builder.addGroup('formatting', 'Formatting');
            for (const key of ['bold', 'italic', 'strikethrough']) {
              const item = byKey.get(key);
              if (item) unified.addItem(key, item);
            }
            unified.addItem('underline', {
              icon: UNDERLINE_ICON,
              label: t('underline'),
              keymap: {
                slice: underlineKeymap.key as never,
                entry: 'ToggleUnderline',
              },
              active: (ctx) =>
                ctx.get(commandsCtx).call(isMarkSelectedCommand.key, underlineSchema.type(ctx)),
              onRun: (ctx) => {
                ctx.get(commandsCtx).call(toggleUnderlineCommand.key);
              },
            });
            const codeItem = byKey.get('code');
            if (codeItem) unified.addItem('code', codeItem);
            unified.addItem('blockquote', {
              icon: QUOTE_ICON,
              label: t('quote'),
              active: (ctx) => isInBlockquote(ctx.get(editorViewCtx), blockquoteSchema.type(ctx)),
              onRun: (ctx) => {
                const view = ctx.get(editorViewCtx);
                const type = blockquoteSchema.type(ctx);
                if (isInBlockquote(view, type)) {
                  lift(view.state, view.dispatch);
                } else {
                  wrapIn(type)(view.state, view.dispatch);
                }
                view.focus();
              },
            });
            const linkItem = byKey.get('link');
            if (linkItem) unified.addItem('link', linkItem);
            unified.addItem('clear-format', {
              icon: svgIcon(clearFormatPath),
              label: t('clearFormat'),
              active: () => false,
              onRun: (ctx) => {
                const view = ctx.get(editorViewCtx);
                view.dispatch(clearSelectedMarks(view.state));
                view.focus();
              },
            });
          },
        },
        [Crepe.Feature.ImageBlock]: { onUpload: uploadImage },
        [Crepe.Feature.Placeholder]: {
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
          extensions: [...richCodeHighlighting, localizedCodeMirror(), dismissCodeMirrorSelection],
          previewOnlyByDefault: true,
          previewToggleIcon: (previewOnlyMode) =>
            previewOnlyMode ? PREVIEW_EDIT_ICON : PREVIEW_ONLY_ICON,
          previewToggleText: (previewOnlyMode) => (previewOnlyMode ? t('edit') : t('hideCode')),
        },
      },
    });

    // Slash command menu (/code → code block, /mermaid → diagram, …).
    // The provider popup lives inside `host` (never view.dom — ProseMirror
    // reconciles its own children strictly).
    crepe.editor.use(mivarkUnderline).use(richTableBreak);
    crepe.editor.use([trailingTypingArea.plugin, trailingTypingArea.options]);
    crepe.editor.use(mivarkSlashMenu);
    // Must be used AFTER the Crepe constructor registered its features:
    // milkdown resolves node views last-entry-wins, so this replaces crepe's
    // code-block view with the token-bound variant (round-7 I01).
    crepe.editor.use(mermaidPreviewCodeBlockView);
    crepe.editor.use(mivarkListItemSchema).use(mivarkListItemView).use(mivarkOrderedListView);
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
      // Crepe bundles this slice in its main entry point. Resolve it by name.
      ctx.update<{ text: string; mode: 'doc' | 'block' }, 'placeholderConfigCtx'>(
        'placeholderConfigCtx',
        (config) => ({
          ...config,
          get text() {
            return t('markdownPlaceholder');
          },
        }),
      );
      ctx.update(remarkPluginsCtx, (plugins) => [
        { plugin: remarkWindowsBackslashLinks, options: {} },
        { plugin: remarkRichTableBreaks, options: {} },
        ...plugins,
      ]);
      ctx.update(linkSchema.key, (getSchema) => (schemaCtx) => {
        const schema = getSchema(schemaCtx);
        return {
          ...schema,
          inclusive: false,
          toDOM(mark, inline) {
            const href = mark.attrs.href as string;
            if (linkKind(href) === 'local') {
              return [
                'a',
                {
                  ...mark.attrs,
                  href: '#',
                  'data-file-reference': href,
                },
                0,
              ];
            }
            return schema.toDOM!(mark, inline);
          },
          parseDOM: [
            {
              tag: 'a[data-file-reference]',
              getAttrs: (dom) => ({
                href: (dom as HTMLElement).dataset.fileReference,
                title: (dom as HTMLElement).getAttribute('title'),
              }),
            },
            ...(schema.parseDOM ?? []),
          ],
        };
      });
      ctx.update(linkTooltipConfig.key, (config) => ({
        ...config,
        get inputPlaceholder() {
          return t('pasteLink');
        },
      }));
      ctx.update(inlineImageConfig.key, (config) => ({
        ...config,
        get uploadButton() {
          return t('upload');
        },
        get uploadPlaceholderText() {
          return t('pasteImageLink');
        },
      }));
      ctx.update(imageBlockConfig.key, (config) => ({
        ...config,
        get uploadButton() {
          return t('uploadFile');
        },
        get uploadPlaceholderText() {
          return t('pasteImageLink');
        },
        get captionPlaceholderText() {
          return t('imageCaption');
        },
        get confirmButton() {
          return t('confirm');
        },
      }));
      // Crepe uses numeric image alt text for its resize ratio. Preserve
      // descriptive alt text in the same schema for portable Markdown.
      ctx.update(imageBlockSchema.key, (getSchema) => (schemaCtx) => {
        const schema = getSchema(schemaCtx);
        return {
          ...schema,
          attrs: { ...schema.attrs, alt: { default: null } },
          parseMarkdown: {
            ...schema.parseMarkdown,
            runner: (state, node, type) => {
              const alt = typeof node.alt === 'string' ? node.alt : '';
              const ratio = Number(alt);
              const numeric = ratio > 0 && Number.isFinite(ratio);
              state.addNode(type, {
                src: node.url,
                caption: node.title ?? '',
                ratio: numeric ? ratio : 1,
                alt: numeric ? null : alt,
              });
            },
          },
          toMarkdown: {
            ...schema.toMarkdown,
            runner: (state, node) => {
              state.openNode('paragraph');
              state.addNode('image', undefined, undefined, {
                title: node.attrs.caption,
                url: node.attrs.src,
                alt: node.attrs.alt ?? Number(node.attrs.ratio).toFixed(2),
              });
              state.closeNode();
            },
          },
        };
      });
      ctx.update(remarkStringifyOptionsCtx, (options) => ({
        ...options,
        handlers: {
          ...options.handlers,
          mivarkUnderline: mivarkUnderlineStringifyHandler as never,
        },
      }));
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
        new Plugin({
          view: (view) => ({
            // Update placeholder decorations without changing the document.
            destroy: subscribeLocale(() => view.updateState(view.state)),
          }),
        }),
        listGutterSelectionPlugin(),
        selectionGesturePlugin(host),
        tableEnter(),
        windowsPathPaste(ctx),
        markdownLinkInput(ctx),
        linkTooltipEnhancerPlugin(host, opts?.documentId ?? ''),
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
    crepe.editor.action((ctx) => {
      if (!ctx.isInjected(trailingConfig.key)) return;
      settleTrailingBlock(ctx.get(editorViewCtx), ctx.get(trailingConfig.key));
    });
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

  insertImage(reference: string, alt: string): boolean {
    return (
      this.crepe?.editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const { state } = view;
        const { $to } = state.selection;
        const pos = $to.depth ? $to.after(1) : $to.pos;
        const image = imageBlockSchema.type(ctx).create({ src: reference, alt });
        const transaction = closeHistory(state.tr.insert(pos, image));
        if (!transaction.docChanged) return false;
        view.dispatch(transaction.scrollIntoView());
        view.focus();
        return true;
      }) ?? false
    );
  }

  setHeadings(headings: readonly MarkdownHeading[]): void {
    this.crepe?.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      // The rich fidelity guard keeps the body structure and heading order.
      // Use that ordering even when inline formatting has been normalized.
      view.dom.querySelectorAll<HTMLElement>('[data-mivark-heading]').forEach((target, index) => {
        const heading = headings[index];
        const id = heading && target.localName === `h${heading.level}` ? heading.id : undefined;
        if (id === undefined) delete target.dataset.markdownHeadingId;
        else if (target.dataset.markdownHeadingId !== id) target.dataset.markdownHeadingId = id;
      });
    });
  }

  jumpToHeading(heading: MarkdownHeading, focus: boolean): boolean {
    return (
      this.crepe?.editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const target = view.dom.querySelector<HTMLElement>(
          `[data-markdown-heading-id="${CSS.escape(heading.id)}"]`,
        );
        if (!target) return false;
        const pos = view.posAtDOM(target, 0);
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
        target.scrollIntoView({ block: 'center' });
        if (focus) view.focus();
        return true;
      }) ?? false
    );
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

/**
 * Settle Milkdown's trailing-paragraph plugin during mount (while change
 * tracking is suppressed) so the first read-only transaction — such as search
 * highlight decorations — does not append a trailing paragraph later and
 * falsely mark an unedited document dirty.
 */
export function settleTrailingBlock(
  view: Pick<EditorView, 'state' | 'dispatch'>,
  config: Partial<TrailingConfigOptions>,
): boolean {
  const { state } = view;
  if (!config.shouldAppend?.(state.doc.lastChild, state)) return false;
  const node = config.getNode?.(state);
  if (!node) return false;
  view.dispatch(state.tr.insert(state.doc.content.size, node).setMeta('addToHistory', false));
  return true;
}

export function createRichMarkdownAdapter(): RichMarkdownAdapterLike {
  return new RichMarkdownAdapter();
}
