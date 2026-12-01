import { commandsCtx } from '@milkdown/kit/core';
import type { MilkdownPlugin } from '@milkdown/kit/ctx';
import { toggleMark } from '@milkdown/kit/prose/commands';
import { $command, $markAttr, $markSchema, $remark, $useKeymap } from '@milkdown/kit/utils';
import { remarkUnderline, type MdastLikeNode } from './markdownPlugins';

export const remarkUnderlinePlugin = $remark('mivark-underline', () => remarkUnderline);

export const underlineAttr = $markAttr('underline');

export const underlineSchema = $markSchema('underline', (ctx) => ({
  parseDOM: [
    { tag: 'u' },
    {
      style: 'text-decoration',
      getAttrs: (value) =>
        typeof value === 'string' && /\bunderline\b/i.test(value) ? null : false,
    },
  ],
  toDOM: (mark) => ['u', ctx.get(underlineAttr.key)(mark)],
  parseMarkdown: {
    match: (node) => node.type === 'mivarkUnderline',
    runner: (state, node, markType) => {
      state.openMark(markType);
      state.next(node.children);
      state.closeMark(markType);
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === 'underline',
    runner: (state, mark) => {
      state.withMark(mark, 'mivarkUnderline');
    },
  },
}));

export const toggleUnderlineCommand = $command('ToggleUnderline', (ctx) => () => {
  return toggleMark(underlineSchema.type(ctx));
});

export const underlineKeymap = $useKeymap('underlineKeymap', {
  ToggleUnderline: {
    shortcuts: ['Mod-u'],
    command: (ctx) => {
      const commands = ctx.get(commandsCtx);
      return () => commands.call(toggleUnderlineCommand.key);
    },
  },
});

export const mivarkUnderlineStringifyHandler = (
  node: MdastLikeNode,
  _parent: unknown,
  state: {
    enter: (type: string) => () => void;
    createTracker: (info: unknown) => {
      move: (value: string) => string;
      current: () => Record<string, unknown>;
    };
    containerPhrasing: (node: MdastLikeNode, info: Record<string, unknown>) => string;
  },
  info: Record<string, unknown>,
): string => {
  const exit = state.enter('mivarkUnderline');
  const tracker = state.createTracker(info);
  let value = tracker.move('<u>');
  value += tracker.move(
    state.containerPhrasing(node, {
      before: value,
      after: '<',
      ...tracker.current(),
    }),
  );
  value += tracker.move('</u>');
  exit();
  return value;
};

export const mivarkUnderline: MilkdownPlugin[] = [
  remarkUnderlinePlugin.plugin,
  remarkUnderlinePlugin.options,
  underlineAttr,
  underlineSchema.mark,
  underlineSchema.ctx,
  toggleUnderlineCommand,
  underlineKeymap.ctx,
  underlineKeymap.shortcuts,
].flat();
