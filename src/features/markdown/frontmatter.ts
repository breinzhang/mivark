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

function unquoteYaml(input: string): string {
  const trimmed = input.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\([\\"/bfnrt])/g, (_, ch: string) => {
      if (ch === 'n') return '\n';
      if (ch === 'r') return '\r';
      if (ch === 't') return '\t';
      if (ch === 'b') return '\b';
      if (ch === 'f') return '\f';
      return ch;
    });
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
  if (current.trim().length > 0 || items.length > 0) {
    items.push(unquoteYaml(current));
  }
  return items;
}

function dedent(lines: string[]): string[] {
  const indents = lines
    .filter((line) => line.trim().length > 0)
    .map((line) => line.match(/^[ \t]*/)![0].length);
  const minIndent = indents.length ? Math.min(...indents) : 0;
  return lines.map((line) => line.slice(minIndent));
}

function foldBlockScalar(lines: string[]): string {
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
  return out.join('\n').trim();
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
      i++;
      continue;
    }

    const { key } = matched;
    const rest = stripInlineComment(matched.rest).trim();
    i++;

    if (/^[|>][+-]?\d*$/.test(rest)) {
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
      const dedented = dedent(blockLines);
      const value = rest.startsWith('>')
        ? foldBlockScalar(dedented)
        : dedented.join('\n').trimEnd();
      entries.push({ key, value: { kind: 'block', value } });
      continue;
    }

    if (rest.length > 0) {
      const flowList = parseFlowList(rest);
      if (flowList !== null) {
        entries.push({ key, value: { kind: 'list', items: flowList } });
      } else {
        entries.push({ key, value: { kind: 'scalar', value: unquoteYaml(rest) } });
      }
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

  if (hasUnparsed && entries.length === 0) {
    return { entries: [], raw };
  }
  return { entries, raw };
}
