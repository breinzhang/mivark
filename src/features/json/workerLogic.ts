import { createTranslator, defaultLocale, type Translator } from '../../shared/i18n/messages';
// Pure JSON browsing logic shared by the worker and the test suite.
// Parsing happens inside the worker; this module never touches the DOM.
import { parser } from '@lezer/json';
import {
  JSON_VISUAL_LIMITS,
  type JsonDiagnostic,
  type JsonErrorLocation,
  type JsonEntry,
  type JsonPage,
  type JsonValueType,
} from '../../shared/types';

interface ParsedErr {
  ok: false;
  diagnostic: JsonDiagnostic;
}

/** Use the grammar's first error range, which is independent of the JS engine's message. */
function firstErrorLocation(text: string): JsonErrorLocation | undefined {
  const cursor = parser.parse(text).cursor();
  do {
    if (!cursor.type.isError) continue;
    const { from, to } = cursor;
    let line = 1;
    let lineStart = 0;
    for (const match of text.matchAll(/\r\n?|\n/g)) {
      const lineBreakEnd = match.index + match[0].length;
      if (lineBreakEnd > from) break;
      line++;
      lineStart = lineBreakEnd;
    }
    let column = 1;
    for (let pos = lineStart; pos < from; column++) {
      pos += (text.codePointAt(pos) ?? 0) > 0xffff ? 2 : 1;
    }
    return { from, to, line, column };
  } while (cursor.next());
  return undefined;
}

export function tryParseJson(text: string): { ok: true; value: unknown } | ParsedErr {
  try {
    const value: unknown = JSON.parse(text);
    return { ok: true, value };
  } catch (e) {
    return {
      ok: false,
      diagnostic: {
        error: e instanceof Error ? e.message : String(e),
        location: firstErrorLocation(text),
      },
    };
  }
}

type JsonNode = NonNullable<ReturnType<typeof parser.parse>['topNode']['firstChild']>;
type JsonDocument = { text: string; root: JsonNode };

const defaultTranslation = createTranslator(defaultLocale);

export function parseJsonDocument(
  text: string,
  t: Translator = defaultTranslation,
): { ok: true; document: JsonDocument } | ParsedErr {
  const result = tryParseJson(text);
  if (!result.ok) return result;
  const root = parser.parse(text).topNode.firstChild;
  if (!root) return { ok: false, diagnostic: { error: t('emptyJson') } };
  return { ok: true, document: { text, root } };
}

function nodeType(node: JsonNode): JsonValueType {
  switch (node.name) {
    case 'Object':
      return 'object';
    case 'Array':
      return 'array';
    case 'String':
      return 'string';
    case 'Number':
      return 'number';
    case 'True':
    case 'False':
      return 'boolean';
    default:
      return 'null';
  }
}

function firstMember(node: JsonNode): JsonNode | null {
  if (node.name !== 'Object' && node.name !== 'Array') return null;
  const first = node.firstChild?.nextSibling ?? null;
  return first?.nextSibling ? first : null;
}

function nextMember(node: JsonNode): JsonNode | null {
  const separator = node.nextSibling;
  return separator?.name === ',' ? separator.nextSibling : null;
}

function memberValue(node: JsonNode): JsonNode {
  return node.name === 'Property' ? node.lastChild! : node;
}

function propertyName(text: string, node: JsonNode): string {
  return JSON.parse(text.slice(node.from, node.to)) as string;
}

function countNewField(text: string, keyNode: JsonNode | null, baseName: string): number {
  if (!keyNode) return 0;
  const token = text.slice(keyNode.from, keyNode.to);
  if (!token.startsWith(`"${baseName}`) && !token.includes('\\')) return 0;
  const key = propertyName(text, keyNode);
  if (key === baseName) return 1;
  if (!key.startsWith(baseName)) return 0;
  const suffix = key.slice(baseName.length);
  if (!/^ [1-9]\d*$/.test(suffix)) return 0;
  const number = Number(suffix);
  return Number.isSafeInteger(number) ? number : 0;
}

function nextFieldName(used: Set<number>, baseName: string): string {
  let next = 1;
  while (used.has(next)) next++;
  return next === 1 ? baseName : `${baseName} ${next}`;
}

function summarizeMembers(text: string, node: JsonNode, baseName: string) {
  let total = 0;
  const object = node.name === 'Object';
  const used = new Set<number>();
  for (let member = firstMember(node); member; member = nextMember(member)) {
    total++;
    if (object) {
      const fieldNumber = countNewField(text, member.getChild('PropertyName'), baseName);
      if (fieldNumber) used.add(fieldNumber);
    }
  }
  return { total, nextKey: object ? nextFieldName(used, baseName) : undefined };
}

function describeEntry(
  text: string,
  member: JsonNode,
  index: number,
  baseName: string,
  root = false,
): JsonEntry {
  const value = memberValue(member);
  const type = nodeType(value);
  const hasChildren = type === 'object' || type === 'array';
  const summary = hasChildren ? summarizeMembers(text, value, baseName) : null;
  const display: string = hasChildren
    ? ''
    : type === 'string'
      ? propertyName(text, value)
      : text.slice(value.from, value.to);
  const limit = JSON_VISUAL_LIMITS.previewLength;
  const preview = display.length > limit ? `${display.slice(0, limit)}…` : display;
  const keyNode = member.getChild('PropertyName');
  const key = root ? '' : keyNode ? propertyName(text, keyNode) : String(index);
  const next = member.nextSibling;
  const previous = member.prevSibling;
  const remove = root
    ? undefined
    : next?.name === ','
      ? { from: member.from, to: next.to }
      : previous?.name === ','
        ? { from: previous.from, to: member.to }
        : { from: member.from, to: member.to };
  return {
    key,
    type,
    preview,
    hasChildren,
    childCount: summary?.total ?? 0,
    from: value.from,
    to: value.to,
    remove,
    keyRange: keyNode ? { from: keyNode.from, to: keyNode.to } : undefined,
    nextKey: summary?.nextKey,
    editValue: !hasChildren && display.length <= 512 * 1024 ? display : undefined,
  };
}

/** Index paths distinguish duplicate fields while preserving the original key and number tokens. */
export function getChildren(
  document: JsonDocument,
  branch: string,
  offset: number,
  limit: number,
  t: Translator = defaultTranslation,
): JsonPage {
  const baseName = t('newFieldName');
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 0) {
    throw new Error(t('invalidPagination'));
  }
  const indices = branch === '' ? [] : branch.split('/').slice(1).map(Number);
  if (indices.length > JSON_VISUAL_LIMITS.maxDepth) throw new Error(t('jsonDepthExceeded'));
  let node = document.root;
  for (const index of indices) {
    let child = firstMember(node);
    for (let i = 0; child && i < index; i++) child = nextMember(child);
    if (!child || !Number.isSafeInteger(index) || index < 0) throw new Error(t('jsonFieldMissing'));
    node = memberValue(child);
  }

  const kind = nodeType(node);
  const from = node.from;
  const to = node.to;
  const count = Math.min(limit, JSON_VISUAL_LIMITS.childPageLimit);
  if (kind !== 'array' && kind !== 'object') {
    return {
      kind,
      from,
      to,
      nodes:
        branch === '' && offset === 0 && count > 0
          ? [describeEntry(document.text, node, 0, baseName, true)]
          : [],
      total: branch === '' ? 1 : 0,
    };
  }
  const nodes: JsonEntry[] = [];
  let total = 0;
  const used = new Set<number>();
  for (let member = firstMember(node); member; member = nextMember(member), total++) {
    if (kind === 'object') {
      const fieldNumber = countNewField(document.text, member.getChild('PropertyName'), baseName);
      if (fieldNumber) used.add(fieldNumber);
    }
    if (total >= offset && nodes.length < count) {
      nodes.push(describeEntry(document.text, member, total, baseName));
    }
  }
  return {
    kind,
    from,
    to,
    nodes,
    total,
    nextKey: kind === 'object' ? nextFieldName(used, baseName) : undefined,
  };
}

const FORMAT_MAX_BYTES = 32 * 1024 * 1024;

/** Format whitespace only. JSON.parse/stringify would round numbers and drop duplicate keys. */
export function formatJson(text: string, t: Translator = defaultTranslation): string {
  if (text.length > FORMAT_MAX_BYTES || new TextEncoder().encode(text).length > FORMAT_MAX_BYTES) {
    throw new Error(t('jsonFormatTooLarge'));
  }
  const result = tryParseJson(text);
  if (!result.ok) throw new Error(t('jsonParseFailed', { error: result.diagnostic.error }));
  let formatted = '';
  let depth = 0;
  let previous = '';
  parser
    .parse(text)
    .cursor()
    .iterate((node) => {
      if (['JsonText', 'Array', 'Object', 'Property'].includes(node.name)) return;
      const token = text.slice(node.from, node.to);
      const opened = previous === '{' || previous === '[';
      const closing = token === '}' || token === ']';
      if (closing) depth--;
      if ((opened && !closing) || (closing && !opened) || previous === ',') {
        const indent = depth * 2;
        if (formatted.length + indent + token.length > FORMAT_MAX_BYTES) {
          throw new Error(t('jsonFormattedTooLarge'));
        }
        formatted += '\n' + ' '.repeat(indent);
      }
      if (previous === ':') formatted += ' ';
      formatted += token;
      if (token === '{' || token === '[') depth++;
      previous = token;
    });
  formatted += '\n';
  if (new TextEncoder().encode(formatted).length > FORMAT_MAX_BYTES) {
    throw new Error(t('jsonFormattedTooLarge'));
  }
  return formatted;
}
