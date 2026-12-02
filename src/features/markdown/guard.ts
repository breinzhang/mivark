import type { Translator } from '../../shared/i18n/messages';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { Root, RootContent, Table } from 'mdast';
import type { GuardReason, RichEditGuardResult } from '../../shared/types';

/**
 * Rich-edit fidelity guard (02-ARCHITECTURE.md §4.2, 04-INTERFACES §3.1).
 *
 * ADR-0002: the deny rules are judged by Milkdown itself, not by a text
 * pre-scan. The adapter mounts the document and the structural round-trip
 * comparison decides eligibility:
 *  - fenced code blocks round-trip verbatim for ANY language (mermaid, mdx,
 *    jsx, tsx, math…): the language attr is preserved, highlighting is
 *    cosmetic;
 *  - `$$…$$` / `$…$` math round-trips through Crepe's Latex feature;
 *  - raw HTML round-trips through the adapter's inert html_block/html_inline
 *    passthrough nodes (never rendered/evaluated, only shown as raw text);
 *  - anything Milkdown actually damages (unknown nodes, mangled syntax,
 *    dropped `meta` info strings) fails the structural comparison and WYSIWYG
 *    is denied — no silent loss.
 * Frontmatter is split off and preserved verbatim, never given to Milkdown.
 */

const parser = unified().use(remarkParse).use(remarkGfm);

/** Resource budget, independent of syntax fidelity and the 1 MiB byte limit. */
export const MAX_RICH_NONEMPTY_LINES = 4000;

export function exceedsRichStructureBudget(body: string): boolean {
  let lines = 0;
  let hasContent = false;
  for (let i = 0; i < body.length; i++) {
    const code = body.charCodeAt(i);
    if (code === 10) {
      if (hasContent && ++lines > MAX_RICH_NONEMPTY_LINES) return true;
      hasContent = false;
    } else if (code !== 32 && code !== 9 && code !== 13) {
      hasContent = true;
    }
  }
  return lines + Number(hasContent) > MAX_RICH_NONEMPTY_LINES;
}

export interface FrontmatterSplit {
  headerRaw: string;
  body: string;
}

/**
 * Split a leading `---` YAML frontmatter block. Only matches at byte 0 with a
 * closing `---` fence; anything ambiguous stays in the body untouched.
 */
export function splitFrontmatter(full: string): FrontmatterSplit {
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(full);
  if (!m || m.index !== 0) return { headerRaw: '', body: full };
  const headerRaw = m[1] !== undefined ? full.slice(0, m[0].length) : '';
  return { headerRaw, body: full.slice(headerRaw.length) };
}

// ---------- structural AST comparison ----------

type MdastNode = Root | RootContent;

function normText(v: string | undefined | null): string {
  return (v ?? '').replace(/\s+/g, ' ').trim();
}

function propsOf(node: MdastNode): Record<string, unknown> {
  const n = node as unknown as Record<string, unknown>;
  switch (node.type) {
    case 'text':
      return { value: normText(n.value as string) };
    case 'inlineCode':
      return { value: (n.value as string).trim() };
    case 'code':
      return {
        value: (n.value as string).replace(/\n$/, ''),
        lang: n.lang ?? null,
        meta: n.meta ?? null,
      };
    // Raw HTML: compared by exact value (only trailing block newlines are
    // insignificant — remark-stringify re-adds the final newline).
    case 'html':
      return { value: (n.value as string).replace(/\n+$/, '') };
    case 'link':
    case 'linkReference':
    case 'image':
      return { url: n.url ?? '', title: n.title ?? null };
    case 'heading':
      return { depth: n.depth };
    case 'listItem':
      return { checked: n.checked ?? null };
    case 'list':
      return { ordered: !!n.ordered, start: n.ordered ? (n.start ?? null) : null };
    case 'table':
      return { align: (n.align as Array<string | null> | undefined)?.map((a) => a ?? null) ?? [] };
    case 'break':
      return {};
    case 'definition':
      return { identifier: normText(n.identifier as string), url: n.url ?? '' };
    case 'footnoteDefinition':
      return { identifier: normText(n.identifier as string) };
    default:
      return {};
  }
}

/**
 * Structural mdast equality. Positions are ignored; whitespace inside text is
 * collapsed. Raw HTML is compared by exact value (trailing newlines aside):
 * the adapter represents html nodes as inert passthrough atoms, so any change
 * to the raw markup must fail the round-trip.
 */
export function structuralEqual(a: MdastNode, b: MdastNode, path = 'root'): string | null {
  // Milkdown rectangularizes ragged GFM rows. Compare every original cell
  // and alignment, allowing only empty padding; never ignore cell contents.
  if (a.type === 'table' && b.type === 'table') {
    const rectangular = (table: Table) => {
      const width = table.children.reduce(
        (max, row) => Math.max(max, row.children.length),
        table.align?.length ?? 0,
      );
      return {
        ...table,
        align: Array.from({ length: width }, (_, i) => table.align?.[i] ?? null),
        children: table.children.map((row) => ({
          ...row,
          children: Array.from(
            { length: width },
            (_, i) => row.children[i] ?? { type: 'tableCell' as const, children: [] },
          ),
        })),
      };
    };
    a = rectangular(a);
    b = rectangular(b);
  }
  if (a.type !== b.type) return `${path}: type ${a.type} != ${b.type}`;
  const pa = propsOf(a);
  const pb = propsOf(b);
  const valuesEqual = (x: unknown, y: unknown): boolean => {
    if (Array.isArray(x) && Array.isArray(y)) {
      return x.length === y.length && x.every((v, i) => valuesEqual(v, y[i]));
    }
    return x === y;
  };
  for (const key of new Set([...Object.keys(pa), ...Object.keys(pb)])) {
    if (!valuesEqual(pa[key], pb[key])) {
      return `${path}.${key}: ${JSON.stringify(pa[key])} != ${JSON.stringify(pb[key])}`;
    }
  }
  const ca = ((a as { children?: MdastNode[] }).children ?? []) as MdastNode[];
  const cb = ((b as { children?: MdastNode[] }).children ?? []) as MdastNode[];
  if (ca.length !== cb.length) return `${path}: children ${ca.length} != ${cb.length}`;
  for (let i = 0; i < ca.length; i++) {
    const diff = structuralEqual(ca[i] as MdastNode, cb[i] as MdastNode, `${path}.${a.type}[${i}]`);
    if (diff) return diff;
  }
  return null;
}

export function parseToAst(markdown: string): Root {
  return parser.parse(markdown) as Root;
}

export interface AssessOptions {
  /** Milkdown's serialized body — enables the round-trip comparison. */
  serializedBody?: string;
}

/**
 * Full rich-edit eligibility assessment for a whole Markdown file.
 * Pure and synchronous; the adapter calls it with `serializedBody` right
 * after mounting Milkdown to detect serialization damage.
 */
export function assessRichEditEligibility(
  fullMarkdown: string,
  options: AssessOptions = {},
): RichEditGuardResult {
  const { headerRaw, body } = splitFrontmatter(fullMarkdown);
  const reasons: GuardReason[] = [];

  if (new TextEncoder().encode(fullMarkdown).byteLength > 1024 * 1024) {
    reasons.push({ key: 'richGuardSize' });
  }
  if (exceedsRichStructureBudget(body)) {
    reasons.push({ key: 'richGuardComplexity', params: { limit: MAX_RICH_NONEMPTY_LINES } });
  }
  // Frontmatter is preserved verbatim and never re-serialized, so its mere
  // presence does not block WYSIWYG (T-005). Syntax-level verdicts come from
  // the mounted round-trip comparison below (ADR-0002).

  const allowed = reasons.length === 0;
  let semanticEquivalent = true;

  if (allowed && options.serializedBody !== undefined) {
    try {
      const diff = structuralEqual(parseToAst(body), parseToAst(options.serializedBody));
      semanticEquivalent = diff === null;
      if (diff !== null) reasons.push({ key: 'richGuardMismatch', params: { difference: diff } });
    } catch (e) {
      semanticEquivalent = false;
      reasons.push({ key: 'richGuardParseFailed', params: { error: String(e) } });
    }
  }

  return {
    allowed: reasons.length === 0,
    reasons,
    markdownBody: body,
    headerRaw,
    semanticEquivalent,
  };
}

export function describeGuardReasons(reasons: readonly GuardReason[], t: Translator): string[] {
  return reasons.map(({ key, params }) => t(key, params));
}
