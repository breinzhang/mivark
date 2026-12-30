import { clearFormatPath, formatRow } from './rowFormat';
import { pickFileLink } from './richFileLinks';
import { subscribeLocale, t } from '../../shared/i18n/locale';
// Typora-style slash command menu (user goal 2026-11-04): typing "/" at the
// start of a paragraph/heading pops a floating filterable menu ("/code"
// inserts a code block, "/mermaid" a diagram block, ...). Built directly on
// @milkdown/plugin-slash (slashFactory + SlashProvider) and the
// preset-commonmark/gfm command surface — the same mechanism Crepe's own AI
// menu uses, but as dependency-free vanilla DOM (no Vue island).
import type { Ctx } from '@milkdown/kit/ctx';
import { commandsCtx, editorViewCtx } from '@milkdown/kit/core';
import {
  blockquoteSchema,
  bulletListSchema,
  codeBlockSchema,
  headingSchema,
  hrSchema,
  listItemSchema,
  orderedListSchema,
  selectTextNearPosCommand,
  setBlockTypeCommand,
  wrapInBlockTypeCommand,
  addBlockTypeCommand,
} from '@milkdown/kit/preset/commonmark';
import { createTable } from '@milkdown/kit/preset/gfm';
import { imageBlockSchema } from '@milkdown/kit/component/image-block';
import { slashFactory, SlashProvider } from '@milkdown/kit/plugin/slash';
import type { EditorView } from '@milkdown/kit/prose/view';
import type { Node as PMNode } from '@milkdown/kit/prose/model';
import { TextSelection, type EditorState } from '@milkdown/kit/prose/state';

export interface SlashMenuItem {
  key: string;
  label: string;
  /** Extra match terms beyond the label (latin aliases: code, mermaid, h1…). */
  keywords: string[];
  icon: string;
  onRun: (ctx: Ctx) => void;
}

/** Pure filter — unit-testable without an editor. */
export function filterSlashItems(items: SlashMenuItem[], query: string): SlashMenuItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  return items.filter(
    (item) =>
      item.label.toLowerCase().includes(q) ||
      item.keywords.some((k) => k.toLowerCase().startsWith(q)),
  );
}

const icon = (paths: string): string =>
  `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

const ICONS = {
  h1: icon('<path d="M4 6v12M12 6v12M4 12h8M17 11l3-2v9"/>'),
  h2: icon('<path d="M4 6v12M12 6v12M4 12h8M16 10a2 2 0 0 1 4 0c0 1.5-4 3-4 5h4"/>'),
  h3: icon('<path d="M4 6v12M12 6v12M4 12h8M16 9a2 2 0 1 1 4 1c0 1.5-4 1.7-4 4h4"/>'),
  h4: icon('<path d="M4 6v12M12 6v12M4 12h8M19 18V9l-3 6h4"/>'),
  h5: icon('<path d="M4 6v12M12 6v12M4 12h8M20 9h-4v4h2.5a2 2 0 1 1 0 4H16"/>'),
  quote: icon('<path d="M3 21c3-1 5-4 5-8V5H3v6h5M14 21c3-1 5-4 5-8V5h-5v6h5"/>'),
  code: icon('<polyline points="8 6 3 12 8 18"/><polyline points="16 6 21 12 16 18"/>'),
  mermaid: icon(
    '<rect x="3" y="4" width="7" height="5" rx="1"/><rect x="14" y="4" width="7" height="5" rx="1"/><rect x="8.5" y="15" width="7" height="5" rx="1"/><path d="M6.5 9v3h11V9M12 12v3"/>',
  ),
  math: icon('<path d="M18 5H8l6 7-6 7h10"/>'),
  bullet: icon(
    '<line x1="9" y1="6" x2="20" y2="6"/><line x1="9" y1="12" x2="20" y2="12"/><line x1="9" y1="18" x2="20" y2="18"/><circle cx="4.5" cy="6" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="18" r="1"/>',
  ),
  ordered: icon(
    '<line x1="10" y1="6" x2="20" y2="6"/><line x1="10" y1="12" x2="20" y2="12"/><line x1="10" y1="18" x2="20" y2="18"/><path d="M4 5h1v3M4 11.5h2l-2 3h2"/>',
  ),
  task: icon(
    '<rect x="3" y="5" width="6" height="6" rx="1"/><path d="m4.5 8 1 1 2-2.5M12 8h8M12 6v4"/><path d="M4 17h16"/>',
  ),
  table: icon(
    '<rect x="3" y="4" width="18" height="16" rx="1"/><line x1="3" y1="10" x2="21" y2="10"/><line x1="3" y1="15" x2="21" y2="15"/><line x1="9" y1="4" x2="9" y2="20"/>',
  ),
  divider: icon(
    '<line x1="4" y1="12" x2="20" y2="12"/><circle cx="7" cy="7" r="1"/><circle cx="17" cy="17" r="1"/>',
  ),
  image: icon(
    '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 15-4.5-4.5L7 20"/>',
  ),
};

/** The default slash menu catalog. */
export function defaultSlashItems(): SlashMenuItem[] {
  const headingIcons = {
    1: ICONS.h1,
    2: ICONS.h2,
    3: ICONS.h3,
    4: ICONS.h4,
    5: ICONS.h5,
  };
  const heading = (level: 1 | 2 | 3 | 4 | 5): SlashMenuItem => ({
    key: `h${level}`,
    label: t('heading', { level }),
    keywords: [`h${level}`, `heading${level}`, 'biaoti'],
    icon: headingIcons[level],
    onRun: (ctx) => {
      const commands = ctx.get(commandsCtx);
      commands.call(setBlockTypeCommand.key, {
        nodeType: headingSchema.type(ctx),
        attrs: { level },
      });
    },
  });
  return [
    heading(1),
    heading(2),
    heading(3),
    heading(4),
    heading(5),
    {
      key: 'quote',
      label: t('quoteBlock'),
      keywords: ['quote', 'blockquote', 'yin yong', 'yinYong'],
      icon: ICONS.quote,
      onRun: (ctx) => {
        const commands = ctx.get(commandsCtx);
        commands.call(wrapInBlockTypeCommand.key, { nodeType: blockquoteSchema.type(ctx) });
      },
    },
    {
      key: 'code',
      label: t('codeBlock'),
      keywords: ['code', 'codeblock', 'daima'],
      icon: ICONS.code,
      onRun: (ctx) => {
        const commands = ctx.get(commandsCtx);
        commands.call(setBlockTypeCommand.key, { nodeType: codeBlockSchema.type(ctx) });
      },
    },
    {
      key: 'mermaid',
      label: t('mermaidDiagram'),
      keywords: ['mermaid', 'diagram', 'chart', 'tubiao'],
      icon: ICONS.mermaid,
      onRun: (ctx) => {
        const commands = ctx.get(commandsCtx);
        commands.call(setBlockTypeCommand.key, {
          nodeType: codeBlockSchema.type(ctx),
          attrs: { language: 'mermaid' },
        });
      },
    },
    {
      key: 'math',
      label: t('mathBlock'),
      keywords: ['math', 'latex', 'gongshi'],
      icon: ICONS.math,
      // 'LaTeX'-labeled code blocks are rendered as math by the Crepe Latex
      // feature (same convention as Crepe's own Math slash item).
      onRun: (ctx) => {
        const commands = ctx.get(commandsCtx);
        commands.call(setBlockTypeCommand.key, {
          nodeType: codeBlockSchema.type(ctx),
          attrs: { language: 'LaTeX' },
        });
      },
    },
    {
      key: 'bullet-list',
      label: t('bulletList'),
      keywords: ['bullet', 'list', 'ul', 'liebiao'],
      icon: ICONS.bullet,
      onRun: (ctx) => {
        const commands = ctx.get(commandsCtx);
        commands.call(wrapInBlockTypeCommand.key, { nodeType: bulletListSchema.type(ctx) });
      },
    },
    {
      key: 'ordered-list',
      label: t('numberedList'),
      keywords: ['ordered', 'ol', 'numbered', 'youxu'],
      icon: ICONS.ordered,
      onRun: (ctx) => {
        const commands = ctx.get(commandsCtx);
        commands.call(wrapInBlockTypeCommand.key, { nodeType: orderedListSchema.type(ctx) });
      },
    },
    {
      key: 'task-list',
      label: t('taskList'),
      keywords: ['task', 'todo', 'checkbox', 'renwu'],
      icon: ICONS.task,
      onRun: (ctx) => {
        const commands = ctx.get(commandsCtx);
        commands.call(wrapInBlockTypeCommand.key, {
          nodeType: listItemSchema.type(ctx),
          attrs: { checked: false },
        });
      },
    },
    {
      key: 'table',
      label: t('table'),
      keywords: ['table', 'biaoge'],
      icon: ICONS.table,
      onRun: (ctx) => {
        const commands = ctx.get(commandsCtx);
        const view = ctx.get(editorViewCtx);
        const { from } = view.state.selection;
        commands.call(addBlockTypeCommand.key, { nodeType: createTable(ctx, 3, 3) });
        commands.call(selectTextNearPosCommand.key, { pos: from });
      },
    },
    {
      key: 'divider',
      label: t('divider'),
      keywords: ['hr', 'divider', 'fengexian'],
      icon: ICONS.divider,
      onRun: (ctx) => {
        const commands = ctx.get(commandsCtx);
        commands.call(addBlockTypeCommand.key, { nodeType: hrSchema.type(ctx) });
      },
    },
    {
      key: 'image',
      label: t('image'),
      keywords: ['image', 'img', 'picture', 'tupian'],
      icon: ICONS.image,
      onRun: (ctx) => {
        const commands = ctx.get(commandsCtx);
        commands.call(addBlockTypeCommand.key, { nodeType: imageBlockSchema.type(ctx) });
      },
    },
    {
      key: 'file',
      label: t('insertFileLink'),
      keywords: ['file', 'link', 'reference', 'wenjian', 'yinyong'],
      icon: icon('<path d="M7 3h7l4 4v14H7zM14 3v5h4M10 12h5m-5 4h5"/>'),
      onRun: (ctx) => void pickFileLink(ctx.get(editorViewCtx)),
    },
  ];
}

function ancestorsOfType(state: EditorState, names: ReadonlySet<string>): boolean {
  for (let d = state.selection.$from.depth; d > 0; d--) {
    if (names.has(state.selection.$from.node(d).type.name)) return true;
  }
  return false;
}

/**
 * A '/' triggers the menu when it sits at block start or after whitespace or
 * a CJK character/punctuation (zh input rarely uses spaces), but never inside
 * an ASCII word — typing URLs or paths stays undisturbed.
 */
function isSlashBoundary(ch: string): boolean {
  // charAt returns '' one before the start — that IS the block start.
  if (!ch) return true;
  return /[\s\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]/.test(ch);
}

function isSelectionAtEnd(state: EditorState): boolean {
  const { $head } = state.selection;
  if (!(state.selection instanceof TextSelection)) return false;
  return $head.parentOffset === $head.parent.content.size;
}

/** The slash plugin tuple — register with `editor.use(mivarkSlashMenu)`. */
export const mivarkSlashMenu = slashFactory('MIVARK_SLASH');

/**
 * Lifecycle handle the adapter uses to park a cached (stashed) editor's menu
 * (H01): a stashed editor keeps its ProseMirror view alive with the DOM
 * detached, so its menu must stop listening, hide, and drop pending provider
 * updates until the editor is reattached.
 */
export interface SlashMenuHandle {
  openForBlock(): void;
  pause(): void;
  resume(): void;
}

class MivarkSlashView implements SlashMenuHandle {
  private readonly content: HTMLElement;
  private readonly provider: SlashProvider;
  private readonly view: EditorView;
  private items: SlashMenuItem[];
  private readonly offLocale: () => void;
  private filtered: SlashMenuItem[] = [];
  private hover = 0;
  private lastPointer: { x: number; y: number } | null = null;
  private visible = false;
  private filter = '';
  private blockMenu: { doc: PMNode; pos: number } | null = null;
  /** Stashed editor: keys and transactions from other views must be ignored. */
  private paused = false;
  /**
   * H01: the menu may only act for THIS editor while it is the live, focused
   * one — a cached/stashed editor (DOM detached) or a destroyed view must
   * never swallow keys or dispatch background transactions.
   */
  private isViewActive(): boolean {
    return (
      !this.paused && !this.view.isDestroyed && this.view.dom.isConnected && this.view.hasFocus()
    );
  }
  private isBlockMenuActive(): boolean {
    const { doc, selection } = this.view.state;
    return (
      this.blockMenu?.doc === doc &&
      selection.empty &&
      this.blockMenu.pos === selection.from &&
      this.view.dom.closest('[data-block-edit-buttons="true"]') !== null
    );
  }

  private readonly hideBlockMenu = (): void => {
    if (this.blockMenu) this.provider.hide();
  };
  private readonly dismissBlockMenu = (event: PointerEvent): void => {
    if (this.blockMenu && !event.composedPath().includes(this.content)) this.provider.hide();
  };
  private readonly onKeydown = (e: KeyboardEvent): void => {
    if (!this.visible || this.paused || e.isComposing) return;
    if (!this.isViewActive()) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.provider.hide();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      this.moveSelection(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      this.moveSelection(-1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      this.run(this.hover);
    }
  };

  constructor(
    private readonly ctx: Ctx,
    view: EditorView,
    root: HTMLElement,
    onCreate?: (handle: SlashMenuHandle) => void,
  ) {
    this.items = defaultSlashItems();
    this.offLocale = subscribeLocale(() => {
      this.items = defaultSlashItems();
      if (this.content.dataset.show === 'true') this.render();
    });
    this.view = view;
    const content = document.createElement('div');
    content.className = 'mivark-slash-menu';
    content.dataset.show = 'false';
    content.addEventListener('pointerleave', () => {
      this.lastPointer = null;
    });
    this.content = content;
    // shouldShow needs provider.getContent, but the provider does not exist
    // until after the constructor — late-bind through this ref.
    let providerRef: SlashProvider | null = null;
    this.provider = new SlashProvider({
      content,
      debounce: 20,
      // Outside view.dom: ProseMirror reconciles its own children strictly.
      root,
      shouldShow: (view2: EditorView): boolean => {
        if (this.blockMenu) return this.isViewActive() && this.isBlockMenuActive();
        if (
          ancestorsOfType(
            view2.state,
            new Set(['code_block', 'bullet_list', 'ordered_list', 'list_item']),
          )
        )
          return false;
        const text = providerRef?.getContent(view2, (node: PMNode) =>
          ['paragraph', 'heading'].includes(node.type.name),
        );
        if (text === undefined || text === null) return false;
        if (!isSelectionAtEnd(view2.state)) return false;
        // Typora/Obsidian-style trigger: the LAST '/' before the cursor must
        // sit at block start or right after whitespace, and the command word
        // must still be a single whitespace-free token.
        const slashIdx = text.lastIndexOf('/');
        if (slashIdx < 0) return false;
        if (!isSlashBoundary(text.charAt(slashIdx - 1))) return false;
        const filter = text.slice(slashIdx + 1);
        if (/\s/.test(filter)) return false;
        this.filter = filter;
        return true;
      },
    });
    providerRef = this.provider;
    this.provider.onShow = () => {
      this.visible = true;
      this.render();
    };
    this.provider.onHide = () => {
      this.visible = false;
      this.hover = 0;
      this.lastPointer = null;
      this.blockMenu = null;
      delete this.content.dataset.blockMenu;
      this.content.dataset.show = 'false';
    };
    window.addEventListener('keydown', this.onKeydown, { capture: true });
    window.addEventListener('pointerdown', this.dismissBlockMenu, true);
    this.view.dom.addEventListener('blur', this.hideBlockMenu);
    onCreate?.(this);
    this.update(view);
  }

  openForBlock = (): void => {
    const { doc, selection } = this.view.state;
    this.blockMenu = { doc, pos: selection.from };
    this.content.dataset.blockMenu = '';
    this.filter = '';
    this.hover = 0;
    this.update(this.view);
  };

  update = (view: EditorView): void => {
    if (this.paused) return; // no provider updates from a stashed editor (H01)
    this.provider.update(view);
  };

  pause = (): void => {
    this.paused = true;
    // provider.destroy() cancels the pending debounced update; hide() makes
    // sure a stale popup does not survive into the next mount (H01).
    this.provider.destroy();
    this.provider.hide();
  };

  resume = (): void => {
    this.paused = false; // re-shows naturally on the next editor transaction
  };

  destroy = (): void => {
    this.offLocale();
    window.removeEventListener('keydown', this.onKeydown, {
      capture: true,
    } as EventListenerOptions);
    this.view.dom.removeEventListener('blur', this.hideBlockMenu);
    window.removeEventListener('pointerdown', this.dismissBlockMenu, true);
    this.provider.destroy();
    this.content.remove();
  };

  private render(): void {
    if (this.blockMenu) {
      const clear: SlashMenuItem = {
        key: 'clear-format',
        label: t('clearFormat'),
        keywords: [],
        icon: icon(clearFormatPath),
        onRun: () => {
          const tr = formatRow(this.view.state, 'clear-format');
          if (tr) this.view.dispatch(tr);
        },
      };
      this.filtered = [clear, ...this.items];
    } else {
      this.filtered = filterSlashItems(this.items, this.filter);
    }
    this.hover = Math.min(this.hover, Math.max(this.filtered.length - 1, 0));
    this.content.replaceChildren();
    if (this.filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'mivark-slash-empty';
      empty.textContent = t('noCommands', { filter: this.filter });
      this.content.appendChild(empty);
    } else {
      const list = document.createElement('ul');
      this.filtered.forEach((item, index) => {
        const li = document.createElement('li');
        li.dataset.index = String(index);
        if (index === this.hover) li.classList.add('hover');
        const iconEl = document.createElement('span');
        iconEl.className = 'mivark-slash-icon';
        iconEl.innerHTML = item.icon;
        const label = document.createElement('span');
        label.textContent = item.label;
        li.append(iconEl, label);
        li.addEventListener('mousedown', (e) => {
          // Keep the editor focus: no blur between click and command run.
          e.preventDefault();
        });
        li.addEventListener('pointerup', () => this.run(index));
        li.addEventListener('pointermove', ({ clientX, clientY }) => {
          // Scrolling can retarget a stationary pointer. Only movement should
          // take over the keyboard selection.
          if (this.lastPointer?.x === clientX && this.lastPointer.y === clientY) return;
          this.lastPointer = { x: clientX, y: clientY };
          if (this.hover === index) return;
          this.hover = index;
          this.paintSelection();
        });
        list.appendChild(li);
      });
      this.content.appendChild(list);
    }
    this.content.dataset.show = 'true';
  }

  private moveSelection(delta: number): void {
    if (!this.filtered.length) return;
    this.hover = Math.min(Math.max(0, this.hover + delta), this.filtered.length - 1);
    this.paintSelection();
    const item = this.content.querySelector<HTMLElement>(`li[data-index="${this.hover}"]`);
    if (!item) return;
    const menu = this.content.getBoundingClientRect();
    const row = item.getBoundingClientRect();
    if (row.top < menu.top) this.content.scrollTop += row.top - menu.top;
    else if (row.bottom > menu.bottom) this.content.scrollTop += row.bottom - menu.bottom;
  }

  private paintSelection(): void {
    for (const li of Array.from(this.content.querySelectorAll('li'))) {
      li.classList.toggle('hover', Number(li.dataset.index) === this.hover);
    }
  }

  /**
   * Delete ONLY the "/command" text (from the trigger slash through the
   * cursor), leaving any text the user wrote before it intact — unlike the
   * whole-block clear Crepe's own menu does, this makes mid-paragraph "/code"
   * safe. Returns false when no deletable slash range exists (stale state).
   */
  private clearSlashText(): boolean {
    const { state } = this.view;
    if (!(state.selection instanceof TextSelection)) return false;
    const { $head, to } = state.selection;
    const text = $head.parent.textBetween(0, $head.parentOffset, undefined, '￼');
    const slashIdx = text.lastIndexOf('/');
    if (slashIdx < 0) return false;
    if (!isSlashBoundary(text.charAt(slashIdx - 1))) return false;
    const from = $head.start() + slashIdx;
    if (from >= to) return false;
    this.view.dispatch(state.tr.delete(from, to));
    return true;
  }

  private run(index: number): void {
    const item = this.filtered[index];
    if (!item) return;
    const fromBlock = this.blockMenu !== null;
    const validBlock = fromBlock && this.isBlockMenuActive();
    this.provider.hide();
    // H01: never act for a stashed/unfocused editor — the old code dispatched
    // clearSlashText + the command into a background (cached) editor, silently
    // mutating a document the user was not looking at.
    if (!this.isViewActive()) return;
    // A command needs the original block or a deletable "/command" range.
    if (fromBlock ? !validBlock : !this.clearSlashText()) return;
    const tr =
      fromBlock && item.key !== 'clear-format' ? formatRow(this.view.state, item.key) : null;
    if (tr) this.view.dispatch(tr);
    else item.onRun(this.ctx);
  }
}

/**
 * Wire the slash menu spec: call inside `editor.config()` BEFORE `create()`.
 * `root` is the adapter host element (never `view.dom`). `onCreate` receives
 * the view's lifecycle handle once the plugin instantiates it (during
 * `editor.create()`), so the adapter can pause/resume it across stash.
 */
export function configureSlashMenu(
  ctx: Ctx,
  root: HTMLElement,
  onCreate?: (handle: SlashMenuHandle) => void,
): void {
  ctx.set(mivarkSlashMenu.key, {
    view: (view: EditorView) => new MivarkSlashView(ctx, view, root, onCreate),
  });
}
