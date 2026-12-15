export type FrontmatterValue =
  | { kind: 'scalar'; value: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'block'; value: string };

export interface FrontmatterEntry {
  key: string;
  value: FrontmatterValue;
}

export interface FrontmatterData {
  entries: FrontmatterEntry[];
  raw: string;
}

function unescapeDoubleQuoted(inner: string): string {
  return inner.replace(/\\([\\"/bfnrt ])/g, (_, ch: string) => {
    if (ch === 'n') return '\n';
    if (ch === 'r') return '\r';
    if (ch === 't') return '\t';
    if (ch === 'b') return '\b';
    if (ch === 'f') return '\f';
    return ch;
  });
}

function unquoteYaml(input: string): string {
  const trimmed = input.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return unescapeDoubleQuoted(trimmed.slice(1, -1));
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function stripInlineComment(value: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\') {
        i++;
        continue;
      }
      if (quote === "'" && ch === "'" && value[i + 1] === "'") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(value[i - 1]!))) {
      return value.slice(0, i).trimEnd();
    }
  }
  return value.trimEnd();
}

function findClosingQuote(text: string, start: number, quote: '"' | "'"): number {
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === '"' && ch === '\\') {
      i++;
      continue;
    }
    if (quote === "'" && ch === "'" && text[i + 1] === "'") {
      i++;
      continue;
    }
    if (ch === quote) return i;
  }
  return -1;
}

function hasTrailingEscapedLineBreak(line: string): boolean {
  let slashes = 0;
  for (let i = line.length - 1; i >= 0 && line[i] === '\\'; i--) slashes++;
  return slashes % 2 === 1;
}

function foldQuotedLines(lines: string[], quote: '"' | "'"): string {
  let out = '';
  let pendingNewlines = 0;
  let escapedBreak = false;

  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index]!;
    const isFirst = index === 0;
    const isLast = index === lines.length - 1;
    let segment = isFirst ? rawLine : rawLine.trimStart();
    if (!isLast) segment = segment.trimEnd();

    if (!isFirst && segment.length === 0) {
      if (!escapedBreak) pendingNewlines++;
      escapedBreak = false;
      continue;
    }

    if (!isFirst) {
      if (escapedBreak) {
        escapedBreak = false;
      } else if (pendingNewlines > 0) {
        out += '\n'.repeat(pendingNewlines);
        pendingNewlines = 0;
      } else {
        out += ' ';
      }
    }

    if (quote === '"' && !isLast && hasTrailingEscapedLineBreak(segment)) {
      out += segment.slice(0, -1);
      escapedBreak = true;
    } else {
      out += segment;
    }
  }

  return quote === '"' ? unescapeDoubleQuoted(out) : out.replace(/''/g, "'");
}

function readQuotedScalar(
  rest: string,
  innerLines: string[],
  startIndex: number,
): { value: FrontmatterValue; nextIndex: number; ok: boolean } {
  const quote = rest[0] as '"' | "'";
  const firstClose = findClosingQuote(rest, 1, quote);
  if (firstClose !== -1) {
    const trailing = stripInlineComment(rest.slice(firstClose + 1)).trim();
    if (trailing.length > 0) {
      return { value: { kind: 'scalar', value: '' }, nextIndex: startIndex, ok: false };
    }
    const inner = rest.slice(1, firstClose);
    const decoded = quote === '"' ? unescapeDoubleQuoted(inner) : inner.replace(/''/g, "'");
    return {
      value: decoded.includes('\n')
        ? { kind: 'block', value: decoded }
        : { kind: 'scalar', value: decoded },
      nextIndex: startIndex,
      ok: true,
    };
  }

  const collected = [rest.slice(1)];
  let i = startIndex;
  while (i < innerLines.length) {
    const line = innerLines[i]!;
    const close = findClosingQuote(line, 0, quote);
    i++;
    if (close !== -1) {
      const trailing = stripInlineComment(line.slice(close + 1)).trim();
      if (trailing.length > 0) {
        return { value: { kind: 'scalar', value: '' }, nextIndex: i, ok: false };
      }
      collected.push(line.slice(0, close));
      const decoded = foldQuotedLines(collected, quote);
      return {
        value: decoded.includes('\n')
          ? { kind: 'block', value: decoded }
          : { kind: 'scalar', value: decoded },
        nextIndex: i,
        ok: true,
      };
    }
    collected.push(line);
  }

  return { value: { kind: 'scalar', value: '' }, nextIndex: i, ok: false };
}

function advanceFlowState(
  line: string,
  state: { quote: '"' | "'" | null; depth: number },
): { stripped: string; invalid: boolean } {
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (state.quote) {
      if (state.quote === '"' && ch === '\\') {
        i++;
        continue;
      }
      if (state.quote === "'" && ch === "'" && line[i + 1] === "'") {
        i++;
        continue;
      }
      if (ch === state.quote) state.quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      state.quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]!))) {
      return { stripped: line.slice(0, i).trimEnd(), invalid: false };
    } else if (ch === '[' || ch === '{') {
      state.depth++;
    } else if (ch === ']' || ch === '}') {
      state.depth--;
      if (state.depth < 0) return { stripped: line, invalid: true };
      if (state.depth === 0) {
        const trailing = stripInlineComment(line.slice(i + 1)).trim();
        return { stripped: line.slice(0, i + 1), invalid: trailing.length > 0 };
      }
    }
  }
  return { stripped: line.trimEnd(), invalid: false };
}

function parseFlowList(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote) {
      current += ch;
      if (quote === '"' && ch === '\\' && i + 1 < inner.length) {
        current += inner[++i]!;
      } else if (quote === "'" && ch === "'" && inner[i + 1] === "'") {
        current += inner[++i]!;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === '[' || ch === '{') {
      depth++;
      current += ch;
    } else if (ch === ']' || ch === '}') {
      if (depth > 0) depth--;
      current += ch;
    } else if (ch === ',' && depth === 0) {
      items.push(unquoteYaml(current));
      current = '';
    } else {
      current += ch;
    }
  }
  if (quote !== null || depth !== 0) return null;
  if (current.trim().length > 0) {
    items.push(unquoteYaml(current));
  }
  return items;
}

function readFlowCollection(
  rest: string,
  innerLines: string[],
  startIndex: number,
): { value: FrontmatterValue; nextIndex: number; ok: boolean } {
  const state: { quote: '"' | "'" | null; depth: number } = { quote: null, depth: 0 };
  const first = advanceFlowState(rest, state);
  if (first.invalid) {
    return { value: { kind: 'scalar', value: '' }, nextIndex: startIndex, ok: false };
  }

  const collected = [first.stripped];
  let i = startIndex;
  while ((state.depth > 0 || state.quote !== null) && i < innerLines.length) {
    const next = advanceFlowState(innerLines[i]!, state);
    i++;
    if (next.invalid) {
      return { value: { kind: 'scalar', value: '' }, nextIndex: i, ok: false };
    }
    collected.push(next.stripped);
  }

  if (state.depth !== 0 || state.quote !== null) {
    return { value: { kind: 'scalar', value: '' }, nextIndex: i, ok: false };
  }

  const combined = collected.join('\n').trim();
  if (combined.startsWith('[')) {
    const flowList = parseFlowList(combined);
    if (flowList !== null) {
      return { value: { kind: 'list', items: flowList }, nextIndex: i, ok: true };
    }
  }
  return {
    value: combined.includes('\n')
      ? { kind: 'block', value: combined }
      : { kind: 'scalar', value: combined },
    nextIndex: i,
    ok: true,
  };
}

function readPlainScalar(
  rest: string,
  innerLines: string[],
  startIndex: number,
): { value: FrontmatterValue; nextIndex: number } {
  const continuation: string[] = [];
  const pendingBlanks: string[] = [];
  let i = startIndex;
  let lastConsumed = startIndex;

  while (i < innerLines.length) {
    const next = innerLines[i]!;
    if (next.trim().length === 0) {
      pendingBlanks.push('');
      i++;
      continue;
    }
    if (/^\s*#/.test(next)) {
      i++;
      continue;
    }
    if (/^[ \t]+/.test(next)) {
      if (pendingBlanks.length > 0) {
        for (const blank of pendingBlanks) continuation.push(blank);
        pendingBlanks.length = 0;
      }
      continuation.push(stripInlineComment(next).trim());
      i++;
      lastConsumed = i;
      continue;
    }
    break;
  }

  if (continuation.length === 0) {
    return { value: { kind: 'scalar', value: unquoteYaml(rest) }, nextIndex: startIndex };
  }

  const out: string[] = [];
  let paragraph: string[] = [rest];
  const flush = () => {
    if (paragraph.length > 0) {
      out.push(paragraph.join(' '));
      paragraph = [];
    }
  };
  for (const line of continuation) {
    if (line.length === 0) {
      flush();
      out.push('');
    } else {
      paragraph.push(line);
    }
  }
  flush();
  const joined = out.join('\n').trim();
  return {
    value: joined.includes('\n')
      ? { kind: 'block', value: joined }
      : { kind: 'scalar', value: joined },
    nextIndex: lastConsumed,
  };
}

function parseBlockScalarHeader(
  rest: string,
): { folded: boolean; chomp: 'clip' | 'strip' | 'keep'; indent?: number } | null {
  const match = /^([|>])(?:([+-])([1-9])?|([1-9])([+-])?)?$/.exec(rest);
  if (!match) return null;
  const indicator = match[1]!;
  const chompChar = match[2] ?? match[5];
  const indentText = match[3] ?? match[4];
  const chomp = chompChar === '-' ? 'strip' : chompChar === '+' ? 'keep' : 'clip';
  const indent = indentText ? Number(indentText) : undefined;
  return { folded: indicator === '>', chomp, indent };
}

function dedent(lines: string[], explicitIndent?: number): string[] {
  let minIndent: number;
  if (explicitIndent !== undefined && explicitIndent > 0) {
    minIndent = explicitIndent;
  } else {
    minIndent = Infinity;
    for (const line of lines) {
      if (line.trim().length === 0) continue;
      let indent = 0;
      while (indent < line.length && (line[indent] === ' ' || line[indent] === '\t')) {
        indent++;
      }
      if (indent < minIndent) {
        minIndent = indent;
        if (minIndent === 0) break;
      }
    }
    if (!Number.isFinite(minIndent)) minIndent = 0;
  }
  if (minIndent === 0) return lines.slice();
  return lines.map((line) => {
    let cut = 0;
    while (cut < minIndent && cut < line.length && (line[cut] === ' ' || line[cut] === '\t')) {
      cut++;
    }
    return line.slice(cut);
  });
}

function foldBlockScalar(lines: string[], chomp: 'clip' | 'strip' | 'keep'): string {
  const out: string[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) {
      out.push(paragraph.join(' '));
      paragraph = [];
    }
  };
  for (const line of lines) {
    if (!line.trim()) {
      flush();
      out.push('');
    } else if (/^[ \t]/.test(line)) {
      flush();
      out.push(line);
    } else {
      paragraph.push(line.trim());
    }
  }
  flush();
  const joined = out.join('\n');
  if (chomp === 'keep') return joined;
  return joined.replace(/\n+$/, '');
}

function matchTopLevelKey(line: string): { key: string; rest: string } | null {
  if (!line || /^[ \t#-]/.test(line)) return null;
  const quoted = /^(?:"((?:[^"\\]|\\.)+)"|'((?:[^']|'')+)')\s*:(?:\s*(.*))?$/.exec(line);
  if (quoted) {
    const rawKey = quoted[1] !== undefined ? `"${quoted[1]}"` : `'${quoted[2]!}'`;
    return { key: unquoteYaml(rawKey), rest: quoted[3] ?? '' };
  }
  const plain = /^([^:\s][^:]*?)\s*:(?:\s+(.*)|\s*)$/.exec(line);
  if (!plain) return null;
  return { key: plain[1]!.trim(), rest: plain[2] ?? '' };
}

export function parseFrontmatter(headerRaw: string): FrontmatterData | null {
  if (!headerRaw) return null;
  const normalized = headerRaw.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length < 2 || !/^---[ \t]*$/.test(lines[0]!)) return null;
  let end = lines.length - 1;
  if (lines[end] === '') end--;
  if (end < 1 || !/^---[ \t]*$/.test(lines[end]!)) return null;

  const innerLines = lines.slice(1, end);
  const raw = innerLines.join('\n').trim();
  if (!raw) return { entries: [], raw: '' };

  const entries: FrontmatterEntry[] = [];
  let hasUnparsed = false;

  for (let i = 0; i < innerLines.length;) {
    const line = innerLines[i]!;
    if (!line.trim() || /^\s*#/.test(line)) {
      i++;
      continue;
    }

    const matched = matchTopLevelKey(line);
    if (!matched) {
      hasUnparsed = true;
      break;
    }

    const { key } = matched;
    const rawRest = matched.rest.trimStart();
    const rest = stripInlineComment(rawRest).trim();
    i++;

    const blockHeader = parseBlockScalarHeader(rest);
    if (blockHeader) {
      const blockLines: string[] = [];
      while (i < innerLines.length) {
        const next = innerLines[i]!;
        if (next.trim() === '' || /^[ \t]+/.test(next)) {
          blockLines.push(next);
          i++;
        } else {
          break;
        }
      }
      const dedented = dedent(blockLines, blockHeader.indent);
      const value = blockHeader.folded
        ? foldBlockScalar(dedented, blockHeader.chomp)
        : blockHeader.chomp === 'keep'
          ? dedented.join('\n')
          : dedented.join('\n').replace(/\n+$/, '');
      entries.push({ key, value: { kind: 'block', value } });
      continue;
    }

    if (rawRest.startsWith('"') || rawRest.startsWith("'")) {
      const quoted = readQuotedScalar(rawRest, innerLines, i);
      if (!quoted.ok) {
        hasUnparsed = true;
        break;
      }
      entries.push({ key, value: quoted.value });
      i = quoted.nextIndex;
      continue;
    }

    if (rawRest.startsWith('[') || rawRest.startsWith('{')) {
      const flow = readFlowCollection(rawRest, innerLines, i);
      if (!flow.ok) {
        hasUnparsed = true;
        break;
      }
      entries.push({ key, value: flow.value });
      i = flow.nextIndex;
      continue;
    }

    if (rest.length > 0) {
      const plain = readPlainScalar(rest, innerLines, i);
      entries.push({ key, value: plain.value });
      i = plain.nextIndex;
      continue;
    }

    const childLines: string[] = [];
    while (i < innerLines.length) {
      const next = innerLines[i]!;
      if (next.trim() === '' || /^\s*#/.test(next)) {
        childLines.push(next);
        i++;
        continue;
      }
      if (/^[ \t]+/.test(next) || /^-(?:\s+|$)/.test(next)) {
        childLines.push(next);
        i++;
        continue;
      }
      break;
    }

    const meaningful = childLines.filter((item) => item.trim().length > 0 && !/^\s*#/.test(item));
    if (meaningful.length === 0) {
      entries.push({ key, value: { kind: 'scalar', value: '' } });
      continue;
    }

    const listMatch = meaningful.every((item) => /^[ \t]*-(?:\s+(.*)|[ \t]*)$/.test(item));
    if (listMatch) {
      const items = meaningful.map((item) => {
        const m = /^[ \t]*-(?:\s+(.*)|[ \t]*)$/.exec(item);
        return unquoteYaml(stripInlineComment(m?.[1] ?? ''));
      });
      entries.push({ key, value: { kind: 'list', items } });
    } else {
      const value = dedent(childLines).join('\n').trim();
      entries.push({ key, value: { kind: 'block', value } });
    }
  }

  if (hasUnparsed) {
    return { entries: [], raw };
  }
  return { entries, raw };
}
