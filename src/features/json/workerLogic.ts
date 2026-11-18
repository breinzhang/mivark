// Pure JSON-tree logic shared by the worker and the test suite.
// Parsing happens inside the worker; this module never touches the DOM.
import { JSON_TREE_LIMITS, type JsonTreeNode } from '../../shared/types';

export interface ParsedOk {
  ok: true;
  rootType: string;
  precisionLoss: boolean;
}
export interface ParsedErr {
  ok: false;
  error: string;
  offset?: number;
}

/** Extract a JSON error offset from a V8-style parse error message. */
export function parseErrorOffset(error: unknown, text: string): number | undefined {
  const msg = error instanceof Error ? error.message : String(error);
  const m = /position (\d+)/.exec(msg);
  if (m?.[1]) {
    const pos = Number(m[1]);
    if (Number.isFinite(pos) && pos >= 0 && pos <= text.length) return pos;
  }
  const lineCol = /line (\d+) column (\d+)/.exec(msg);
  if (lineCol?.[1] && lineCol[2]) {
    const lines = text.split('\n');
    let offset = 0;
    const line = Number(lineCol[1]) - 1;
    for (let i = 0; i < line && i < lines.length; i++) {
      offset += (lines[i]?.length ?? 0) + 1;
    }
    return offset + (Number(lineCol[2]) - 1);
  }
  return undefined;
}

/** Detect integer literals beyond Number.MAX_SAFE_INTEGER in the raw text. */
export function hasBigNumbers(text: string): boolean {
  // Integers with >=16 digits, not part of a longer token or string content heuristics.
  return /(^|[^0-9.eE])(\d{16,})/.test(text);
}

export interface ParsedValue extends ParsedOk {
  value: unknown;
}

/** Single-pass parse that returns the value (worker keeps it) plus metadata. */
export function tryParseJson(text: string): ParsedValue | ParsedErr {
  try {
    const value: unknown = JSON.parse(text);
    const rootType = describeType(value);
    return { ok: true, rootType, precisionLoss: hasBigNumbers(text), value };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      offset: parseErrorOffset(e, text),
    };
  }
}

export function parseJsonText(text: string): ParsedOk | ParsedErr {
  const result = tryParseJson(text);
  if (result.ok)
    return { ok: true, rootType: result.rootType, precisionLoss: result.precisionLoss };
  return result;
}

export function describeType(
  value: unknown,
): 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null' {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  switch (typeof value) {
    case 'object':
      return 'object';
    case 'string':
      return 'string';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    default:
      return 'null';
  }
}

function escapePointerToken(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

function unescapePointerToken(token: string): string {
  return token.replace(/~1/g, '/').replace(/~0/g, '~');
}

/** RFC 6901 pointer -> path tokens. Empty string = root. */
export function pointerTokens(pointer: string): string[] {
  if (pointer === '') return [];
  if (!pointer.startsWith('/')) throw new Error(`非法 JSON Pointer: ${pointer}`);
  return pointer.slice(1).split('/').map(unescapePointerToken);
}

function previewOf(value: unknown): string {
  let preview: string;
  try {
    preview = JSON.stringify(value) ?? String(value);
  } catch {
    preview = String(value);
  }
  if (preview.length > JSON_TREE_LIMITS.previewLength) {
    preview = `${preview.slice(0, JSON_TREE_LIMITS.previewLength)}…`;
  }
  return preview;
}

function precisionWarn(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value);
}

export interface ChildrenResult {
  nodes: JsonTreeNode[];
  total: number;
}

/**
 * Return one page of children for the node at `pointer`.
 * Iterative pointer walk — deep documents can never overflow the stack.
 */
export function getChildren(
  value: unknown,
  pointer: string,
  offset: number,
  limit: number,
): ChildrenResult {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 0) {
    throw new Error('非法分页参数');
  }
  const effectiveLimit = Math.min(limit, JSON_TREE_LIMITS.childPageLimit);
  const tokens = pointerTokens(pointer);
  if (tokens.length > JSON_TREE_LIMITS.maxDepth) {
    throw new Error('超出安全深度');
  }
  let node: unknown = value;
  for (const token of tokens) {
    if (node === null || typeof node !== 'object') {
      throw new Error(`指针指向标量: ${pointer}`);
    }
    if (Array.isArray(node)) {
      const index = Number(token);
      if (!Number.isInteger(index) || index < 0 || index >= node.length) {
        throw new Error(`数组索引越界: ${pointer}`);
      }
      node = node[index];
    } else {
      const record = node as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(record, token)) {
        throw new Error(`对象键不存在: ${pointer}`);
      }
      node = record[token];
    }
  }

  // A scalar root (null/number/string/boolean) is one visible node, not an
  // empty tree (N12).
  if (tokens.length === 0 && (node === null || typeof node !== 'object')) {
    const type = describeType(node);
    return {
      nodes: [
        {
          pointer: '',
          key: '',
          type,
          preview: previewOf(node),
          hasChildren: false,
          childCount: 0,
        },
      ],
      total: 1,
    };
  }

  let total: number;
  const page: Array<[string, unknown]> = [];
  if (Array.isArray(node)) {
    total = node.length;
    const end = Math.min(total, offset + effectiveLimit);
    for (let i = offset; i < end; i++) page.push([String(i), node[i]]);
  } else if (node !== null && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    const keys = Object.keys(record);
    total = keys.length;
    for (const key of keys.slice(offset, offset + effectiveLimit)) page.push([key, record[key]]);
  } else {
    return { nodes: [], total: 0 };
  }

  const nodes: JsonTreeNode[] = page.map(([key, child]) => {
    const type = describeType(child);
    const hasChildren = type === 'object' || type === 'array';
    const childCount = Array.isArray(child)
      ? child.length
      : hasChildren
        ? Object.keys(child as object).length
        : 0;
    return {
      pointer: `${pointer}/${escapePointerToken(key)}`,
      key,
      type,
      preview: hasChildren
        ? type === 'array'
          ? `Array(${childCount})`
          : `Object(${childCount})`
        : previewOf(child),
      hasChildren,
      childCount,
      ...(precisionWarn(child) ? { precisionWarning: true } : {}),
    };
  });
  return { nodes, total };
}
