// Pure JSON browsing logic shared by the worker and the test suite.
// Parsing happens inside the worker; this module never touches the DOM.
import {
  JSON_VISUAL_LIMITS,
  type JsonEntry,
  type JsonPage,
  type JsonValueType,
} from '../../shared/types';

interface ParsedErr {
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

export function tryParseJson(text: string): { ok: true; value: unknown } | ParsedErr {
  try {
    const value: unknown = JSON.parse(text);
    return { ok: true, value };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      offset: parseErrorOffset(e, text),
    };
  }
}

function describeType(value: unknown): JsonValueType {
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

function unescapePointerToken(token: string): string {
  return token.replace(/~1/g, '/').replace(/~0/g, '~');
}

/** RFC 6901 pointer -> path tokens. Empty string = root. */
export function pointerTokens(pointer: string): string[] {
  if (pointer === '') return [];
  if (!pointer.startsWith('/')) throw new Error(`非法 JSON Pointer: ${pointer}`);
  return pointer.slice(1).split('/').map(unescapePointerToken);
}

function describeEntry(key: string, value: unknown): JsonEntry {
  const type = describeType(value);
  const hasChildren = type === 'array' || type === 'object';
  const childCount = Array.isArray(value)
    ? value.length
    : hasChildren
      ? Object.keys(value as object).length
      : 0;
  const text = hasChildren ? '' : String(value);
  const { previewLength } = JSON_VISUAL_LIMITS;
  return {
    key,
    type,
    hasChildren,
    childCount,
    preview: text.length > previewLength ? `${text.slice(0, previewLength)}…` : text,
    ...(typeof value === 'number' &&
    (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))
      ? { precisionWarning: true }
      : {}),
  };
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
): JsonPage {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 0) {
    throw new Error('非法分页参数');
  }
  const effectiveLimit = Math.min(limit, JSON_VISUAL_LIMITS.childPageLimit);
  const tokens = pointerTokens(pointer);
  if (tokens.length > JSON_VISUAL_LIMITS.maxDepth) {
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

  const kind = describeType(node);
  if (tokens.length === 0 && (node === null || typeof node !== 'object')) {
    return {
      kind,
      nodes: offset === 0 && effectiveLimit > 0 ? [describeEntry('', node)] : [],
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
    return { kind, nodes: [], total: 0 };
  }

  const nodes = page.map(([key, child]) => describeEntry(key, child));
  return { kind, nodes, total };
}
