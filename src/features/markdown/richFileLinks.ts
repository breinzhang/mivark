import { parserCtx } from '@milkdown/kit/core';
import type { Ctx } from '@milkdown/kit/ctx';
import { InputRule, inputRules } from '@milkdown/kit/prose/inputrules';
import { Plugin } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import { absolutePath, pathName } from '../../shared/fileActions';
import { invoke } from '../../shared/ipc';
import { parseToAst } from './guard';
import { fileLinkReference, isWindowsPath, showLinkError } from './fileLinks';

export function markdownLinkInput(ctx: Ctx) {
  return inputRules({
    rules: [
      new InputRule(
        /[^\n]*\]\([^\n]+\)$/,
        (state, match, from, to) => {
          const input = match[0]!;
          const block = parseToAst(input).children.at(-1);
          if (block?.type !== 'paragraph') return null;
          const link = block.children.at(-1);
          const start = link?.position?.start.offset;
          if (
            link?.type !== 'link' ||
            start === undefined ||
            link.position?.end.offset !== input.length
          )
            return null;
          const parsed = ctx.get(parserCtx)(input.slice(start));
          const content = parsed?.firstChild?.content;
          if (!content?.size) return null;
          return state.tr
            .replaceWith(from + start, to, content)
            .removeStoredMark(state.schema.marks.link!);
        },
        { inCodeMark: false },
      ),
    ],
  });
}

export function normalizeLinkEditorInput(target: Element) {
  const input = target.closest('.link-edit')?.querySelector<HTMLInputElement>('.input-area');
  const href = input?.value.trim();
  if (!input || !href) return;
  const windows = isWindowsPath(href);
  const normalized = windows
    ? absolutePath(href).replaceAll('\\', '/')
    : href
        .replace(/^file:\/\/\/(?=[a-z]:\/)/i, '')
        .replace(/^file:\/\/(?=\/)/i, '')
        .replace(/^file:(?=\/\/)/i, '');
  const escaped = windows && href.includes('\\') ? normalized.replaceAll('#', '%23') : normalized;
  const reference = escaped.replace(/^([a-z]):(?=\/)/i, '$1%3A');
  if (reference === href) return;
  input.value = reference;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

export function windowsPathPaste() {
  return new Plugin({
    props: {
      handleDOMEvents: {
        paste(view, event) {
          const clipboard = event.clipboardData;
          const text = clipboard
            ?.getData('text/plain')
            .trim()
            .replace(/^"(.+)"$/, '$1');
          if (
            !text ||
            !isWindowsPath(text) ||
            /[\r\n]/.test(text) ||
            clipboard?.files.length ||
            !view.state.selection.$from.parent.type.allowsMarkType(view.state.schema.marks.link!) ||
            view.state.selection.$from.marks().some((mark) => mark.type.spec.code)
          )
            return false;
          event.preventDefault();
          insertLink(view, text, fileLinkReference(text));
          return true;
        },
      },
    },
  });
}

function insertLink(view: EditorView, label: string, href: string) {
  const { state } = view;
  const mark = state.schema.marks.link!.create({ href });
  view.dispatch(
    state.tr
      .replaceSelectionWith(state.schema.text(label, [mark]), false)
      .removeStoredMark(mark.type)
      .scrollIntoView(),
  );
}

export async function pickFileLink(view: EditorView) {
  const { doc, selection } = view.state;
  try {
    const path = await invoke('pick_markdown_file');
    if (
      !path ||
      view.isDestroyed ||
      !view.dom.isConnected ||
      view.state.doc !== doc ||
      !view.state.selection.eq(selection)
    )
      return;
    insertLink(
      view,
      pathName(isWindowsPath(path) ? path.replaceAll('\\', '/') : path),
      fileLinkReference(path),
    );
    view.focus();
  } catch (error) {
    showLinkError(error);
  }
}
