import type { BrowserContext, Page } from '@playwright/test';
import type {
  FolderReplaceSummary,
  FolderReplaceTarget,
  FolderSearchHit,
  WorkspaceAction,
} from '../../../src/shared/ipc';
import type { PreviewResult, SyncConfigView } from '../../../src/features/sync/syncApi';
import type {
  FileKind,
  TextFileKind,
  UpdateConfig,
  UpdateConfigSnapshot,
  UpdateState,
} from '../../../src/shared/types';

export interface MockFile {
  kind: FileKind | null;
  text: string; // Document content, including ASCII PDF fixtures.
}

export interface MockUpdaterSpec {
  initialState?: UpdateState;
  checkResult?: UpdateState;
  installError?: string;
  sessionSaveError?: string;
}

export interface MockSyncSpec {
  config?: Partial<SyncConfigView>;
  rules?: Record<string, string>;
  previews?: Record<string, PreviewResult>;
}

export interface MockSpec {
  files: Record<string, MockFile>;
  shareOpenerDisk?: boolean;
  allowPdfAssets?: boolean;
  markdownFilePick?: string;
  updater?: MockUpdaterSpec;
  sync?: MockSyncSpec;
}

/**
 * Install an in-memory IpcBackend into the page BEFORE app modules load.
 * Mirrors the Rust command surface: open_document, save_text_document with token
 * conflict detection, dialogs, etc. Also counts network attempts so security
 * assertions (no remote fetches) can be made.
 */
export async function installMockIpc(page: Page | BrowserContext, spec: MockSpec): Promise<void> {
  await page.addInitScript((options) => {
    const {
      files: seedFiles,
      shareOpenerDisk,
      allowPdfAssets,
      markdownFilePick,
      updater,
      sync: seedSync,
    } = options;
    const openerFiles = shareOpenerDisk ? window.opener?.__MIVARK_MOCK_FILES__ : undefined;
    const files: Record<string, MockFile> = openerFiles ?? seedFiles;
    const emptyDirs = new Set<string>();
    let startupCheckStarted = false;
    const idleUpdateState: UpdateState = {
      status: 'idle',
      version: null,
      downloadedBytes: 0,
      totalBytes: null,
      percent: null,
      notes: null,
      error: null,
    };
    let currentUpdateState = updater?.initialState ?? idleUpdateState;
    let updateConfig: UpdateConfigSnapshot | null = null;
    let revision = 0;
    let nextInstallId = 0;
    let pendingInstall: { id: number; finish(error?: string): void } | null = null;
    const updateConfigKey = 'mivark.test.updater-config';
    const notifyUpdate = (state: UpdateState) => {
      currentUpdateState = { ...state, revision: ++revision };
      const bridge = (
        window as unknown as { __mivark?: { setUpdateState(state: UpdateState): void } }
      ).__mivark;
      bridge?.setUpdateState(currentUpdateState);
      return currentUpdateState;
    };
    const sha = (s: string): string => {
      let h = 0x811c9dc5;
      for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
      }
      return `fnv-${h.toString(16)}-${s.length}`;
    };
    const ident = (path: string) => {
      const f = files[path] ?? { kind: 'markdown', text: '' };
      return {
        path,
        displayName: path.split('/').pop() ?? path,
        kind: f.kind,
        fileToken: sha(f.text),
        sizeBytes: f.text.length,
        modifiedAtMs: 1,
      };
    };
    const err = (code: string, message: string, recoverable = false) => ({
      code,
      message,
      recoverable,
    });
    // Derive directory structure from file paths (implied dirs).
    const kindOf = (p: string): string | null => {
      const name = p.split('/').pop()?.toLowerCase() ?? '';
      const dot = name.lastIndexOf('.');
      const ext = dot > 0 ? name.slice(dot + 1) : '';
      if (['md', 'markdown', 'mdown'].includes(ext)) return 'markdown';
      if (ext === 'json') return 'json';
      if (ext === 'pdf') return 'pdf';
      if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'].includes(ext)) return 'image';
      if (files[p]?.kind === 'text') return 'text';
      return null;
    };
    const isAlwaysHidden = (name: string) => name === '.DS_Store';
    const splitFilterTokens = (input: string): string[] => {
      const tokens: string[] = [];
      let start = 0;
      let paren = 0;
      let bracket = 0;
      let brace = 0;
      let inSlash = false;
      let escaped = false;
      for (let i = 0; i < input.length; i++) {
        const ch = input[i]!;
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === '\\') {
          escaped = true;
          continue;
        }
        if (inSlash) {
          if (ch === '/' && bracket === 0) inSlash = false;
          else if (ch === '[') bracket++;
          else if (ch === ']' && bracket > 0) bracket--;
          continue;
        }
        if (ch === '/' && !input.slice(start, i).trim()) {
          inSlash = true;
        } else if (ch === '(' && bracket === 0) paren++;
        else if (ch === ')' && bracket === 0 && paren > 0) paren--;
        else if (ch === '[') bracket++;
        else if (ch === ']' && bracket > 0) bracket--;
        else if (ch === '{' && bracket === 0) brace++;
        else if (ch === '}' && bracket === 0 && brace > 0) brace--;
        else if (ch === ',' && paren === 0 && bracket === 0 && brace === 0) {
          const token = input.slice(start, i).trim();
          if (token) tokens.push(token);
          start = i + 1;
        }
      }
      const tail = input.slice(start).trim();
      if (tail) tokens.push(tail);
      return tokens;
    };
    const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const hasRegexEscape = (token: string): boolean => {
      for (let i = 0; i + 1 < token.length; i++) {
        if (token[i] !== '\\') continue;
        const next = token[i + 1]!;
        if ('.+*?^$()[]{}|'.includes(next)) return true;
        if ('dDwWsSbB'.includes(next)) {
          const after = token[i + 2];
          if (!after || !/[A-Za-z0-9_]/.test(after)) return true;
        }
        i++;
      }
      return false;
    };
    const compileFilter = (input: string, useRegex: boolean): RegExp[] | null => {
      const trimmed = input.trim();
      if (!trimmed) return null;
      const compiled: RegExp[] = [];
      for (const token of splitFilterTokens(trimmed)) {
        if (token.startsWith('/') && token.length >= 2) {
          const inner = token.endsWith('/i')
            ? token.slice(1, -2)
            : token.endsWith('/')
              ? token.slice(1, -1)
              : null;
          if (inner) {
            compiled.push(new RegExp(inner.replaceAll('\\/', '/'), 'i'));
            continue;
          }
        }
        const hasRegex =
          token.includes('.*') ||
          token.includes('.+') ||
          /[\^$()[\]{}+|]/.test(token) ||
          hasRegexEscape(token);
        const isGlob = (token.includes('*') || token.includes('?')) && !hasRegex;
        if (isGlob) {
          const norm = token
            .replaceAll('\\', '/')
            .replace(/^\.\//, '')
            .replace(/^\/+/, '')
            .replace(/\/+$/, '');
          let body = '';
          for (let i = 0; i < norm.length; i++) {
            if (norm[i] === '*') {
              if (norm[i + 1] === '*') {
                if (norm[i + 2] === '/') {
                  body += '(?:.*/)?';
                  i += 2;
                } else {
                  body += '.*';
                  i += 1;
                }
              } else {
                body += '[^/]*';
              }
            } else if (norm[i] === '?') {
              body += '[^/]';
            } else {
              body += escapeRegex(norm[i]!);
            }
          }
          compiled.push(
            new RegExp(norm.includes('/') ? `^${body}(?:/.*)?$` : `(?:^|/)${body}(?:/.*)?$`, 'i'),
          );
        } else if (hasRegex || (useRegex && !token.includes('\\'))) {
          compiled.push(new RegExp(token, 'i'));
        } else {
          const norm = token
            .replaceAll('\\', '/')
            .replace(/^\.\//, '')
            .replace(/^\/+/, '')
            .replace(/\/+$/, '');
          if (!norm) continue;
          const escaped = escapeRegex(norm);
          compiled.push(
            new RegExp(norm.includes('/') ? `^${escaped}(?:/|$)` : `(?:^|/)${escaped}(?:/|$)`, 'i'),
          );
        }
      }
      return compiled.length ? compiled : null;
    };
    const matchesFilters = (
      relativePath: string,
      include: RegExp[] | null,
      exclude: RegExp[] | null,
    ) => {
      if (include && !include.some((re) => re.test(relativePath))) return false;
      if (exclude && exclude.some((re) => re.test(relativePath))) return false;
      return true;
    };
    const buildQueryRegex = (query: string, useRegex: boolean) =>
      new RegExp(useRegex ? query : escapeRegex(query), 'gi');
    const splitLinesWithEndings = (text: string): Array<[string, string]> => {
      const out: Array<[string, string]> = [];
      let start = 0;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '\r') {
          const end = text[i + 1] === '\n' ? i + 2 : i + 1;
          out.push([text.slice(start, i), text.slice(i, end)]);
          start = end;
          i = end - 1;
        } else if (ch === '\n') {
          out.push([text.slice(start, i), '\n']);
          start = i + 1;
        }
      }
      if (start < text.length) out.push([text.slice(start), '']);
      return out;
    };
    const analyzeTextMeta = (raw: string) => {
      const hasBom = raw.startsWith('\uFEFF');
      const body = hasBom ? raw.slice(1) : raw;
      const hasCrlf = body.includes('\r\n');
      const stripped = body.replaceAll('\r\n', '');
      const hasBareLf = stripped.includes('\n');
      const hasBareCr = stripped.includes('\r');
      return {
        hasBom,
        body,
        eol: (hasCrlf ? 'crlf' : 'lf') as 'lf' | 'crlf',
        mixedEol: (hasCrlf && hasBareLf) || hasBareCr,
      };
    };
    const expandReplacement = (
      match: RegExpExecArray,
      replacement: string,
      useRegex: boolean,
    ): string => {
      if (!useRegex) return replacement;
      return replacement.replace(
        /\$(?:\$|&|\{([A-Za-z0-9_]+)\}|(\d+))/g,
        (token, braced: string | undefined, digits: string | undefined) => {
          if (token === '$$') return '$';
          if (token === '$&') return match[0] ?? '';
          if (braced !== undefined) {
            if (/^\d+$/.test(braced)) {
              const idx = Number(braced);
              return idx < match.length ? (match[idx] ?? '') : '';
            }
            return match.groups?.[braced] ?? '';
          }
          const idx = Number(digits);
          return idx < match.length ? (match[idx] ?? '') : '';
        },
      );
    };

    const listDir = (dir: string, showHiddenFiles = true) => {
      const dirs = new Set<string>();
      const filesIn = new Map<string, MockFile>();
      const prefix = dir.endsWith('/') ? dir : `${dir}/`;
      for (const [p, f] of Object.entries(files)) {
        if (!p.startsWith(prefix)) continue;
        const rel = p.slice(prefix.length);
        const segs = rel.split('/');
        if (segs.length > 1) {
          dirs.add(`${prefix}${segs[0]}`);
        } else {
          filesIn.set(p, f);
        }
      }
      for (const d of emptyDirs) {
        if (!d.startsWith(prefix)) continue;
        const rel = d.slice(prefix.length);
        const first = rel.split('/')[0];
        if (first) dirs.add(`${prefix}${first}`);
      }
      const entries = [
        ...[...dirs].sort().map((d) => ({
          name: d.split('/').pop() ?? d,
          path: d,
          isDir: true,
          fileKind: null,
          sizeBytes: 0,
        })),
        ...[...filesIn.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([p, f]) => ({
            name: p.split('/').pop() ?? p,
            path: p,
            isDir: false,
            fileKind: kindOf(p),
            sizeBytes: f.text.length,
          })),
      ];
      return {
        path: dir,
        entries: entries.filter(
          (entry) =>
            !isAlwaysHidden(entry.name) && (showHiddenFiles || !entry.name.startsWith('.')),
        ),
        truncated: false,
      };
    };
    const attempts: string[] = [];
    const fixedRules = [
      '.DS_Store',
      'Thumbs.db',
      'desktop.ini',
      '._*',
      '.mivark-sync-tmp-*',
      '.mivark-tmp-*',
    ];
    const defaultIgnoreTemplate = `# Mivark sync ignore rules (gitignore syntax)\n.git/\nnode_modules/\n${fixedRules.join('\n')}\n`;
    const syncConfig: SyncConfigView = {
      schema: 1,
      defaultSourceId: seedSync?.config?.defaultSourceId ?? null,
      sources: [...(seedSync?.config?.sources ?? [])],
      projects: [...(seedSync?.config?.projects ?? [])],
      limits: seedSync?.config?.limits ?? { maxFileBytes: 268435456, concurrency: 4 },
    };
    const syncRules: Record<string, string> = { ...(seedSync?.rules ?? {}) };
    const syncPreviews: Record<string, PreviewResult> = { ...(seedSync?.previews ?? {}) };
    const emptyPreview: PreviewResult = { fileCount: 0, totalBytes: 0, ignoredPaths: [] };
    const computeSyncPreview = (root: string): PreviewResult => {
      const seeded = syncPreviews[root];
      if (!seeded) return emptyPreview;
      const text = syncRules[root] ?? defaultIgnoreTemplate;
      const custom = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#') && !fixedRules.includes(line));
      return {
        ...seeded,
        ignoredPaths: [
          ...new Set([...seeded.ignoredPaths, ...custom.filter((l) => !l.startsWith('!'))]),
        ],
      };
    };
    const calls = {
      register_asset: 0,
      release_document_assets: 0,
      save_text_document: 0,
      confirm_close: 0,
      save_unsaved_session: 0,
      check_for_update: 0,
      install_update: 0,
    };
    let nextScan = 0;
    const scans = new Map<string, string>();
    const backend = {
      begin_quick_open: async ({ root }: { root: string }) => {
        const id = String(++nextScan);
        scans.set(id, root);
        return id;
      },
      scan_quick_open: async ({
        id,
        showHiddenFiles,
      }: {
        id: string;
        showHiddenFiles: boolean;
      }) => {
        const root = scans.get(id);
        if (!root) return null;
        scans.delete(id);
        const prefix = root.endsWith('/') ? root : root + '/';
        return {
          files: Object.keys(files).flatMap((path) => {
            const relativePath = path.slice(prefix.length);
            const parts = relativePath.split('/');
            return path.startsWith(prefix) &&
              !parts.some(isAlwaysHidden) &&
              (showHiddenFiles || !parts.at(-1)?.startsWith('.')) &&
              !parts.slice(0, -1).some((part) => part.startsWith('.'))
              ? [{ path, relativePath }]
              : [];
          }),
          truncated: false,
          skipped: 0,
        };
      },
      cancel_quick_open: async ({ id }: { id: string }) => {
        scans.delete(id);
      },
      begin_folder_search: async ({ root }: { root: string }) => {
        const id = String(++nextScan);
        scans.set(id, root);
        return id;
      },
      scan_folder_search: async ({
        id,
        query,
        showHiddenFiles,
        useRegex = false,
        include = '',
        exclude = '',
        results,
      }: {
        id: string;
        query: string;
        showHiddenFiles: boolean;
        useRegex?: boolean;
        include?: string;
        exclude?: string;
        results: { onmessage(hits: FolderSearchHit[]): void };
      }) => {
        const root = scans.get(id);
        if (!root) return null;
        scans.delete(id);
        let matcher: RegExp;
        let includeRe: RegExp[] | null;
        let excludeRe: RegExp[] | null;
        try {
          matcher = buildQueryRegex(query, useRegex);
          includeRe = compileFilter(include, useRegex);
          excludeRe = compileFilter(exclude, useRegex);
        } catch (error) {
          return Promise.reject(
            err('INVALID_PATH', error instanceof Error ? error.message : String(error), true),
          );
        }
        const prefix = root + '/';
        for (const [path, file] of Object.entries(files)) {
          if (!path.startsWith(prefix) || file.kind === 'pdf' || file.kind === 'image') continue;
          const relativePath = path.slice(prefix.length);
          const parts = relativePath.split('/');
          if (
            parts.some(isAlwaysHidden) ||
            (!showHiddenFiles && parts.at(-1)?.startsWith('.')) ||
            parts.slice(0, -1).some((part) => part.startsWith('.')) ||
            !matchesFilters(relativePath, includeRe, excludeRe)
          )
            continue;
          const hits = splitLinesWithEndings(file.text).flatMap(([line], index) => {
            const matches: FolderSearchHit[] = [];
            matcher.lastIndex = 0;
            let match = matcher.exec(line);
            while (match) {
              if (match[0].length === 0) {
                matcher.lastIndex++;
              } else {
                const column = match.index;
                const end = column + match[0].length;
                matches.push({
                  path,
                  relativePath,
                  line: index + 1,
                  column,
                  before: line.slice(0, column),
                  matched: match[0],
                  after: line.slice(end),
                });
              }
              match = matcher.exec(line);
            }
            return matches;
          });
          if (hits.length) results.onmessage(hits);
        }
        return { truncated: false };
      },
      cancel_folder_search: async ({ id }: { id: string }) => {
        scans.delete(id);
      },
      replace_folder_search: async ({
        root,
        query,
        replacement,
        showHiddenFiles,
        useRegex = false,
        include = '',
        exclude = '',
        target,
        dirtyPaths = [],
      }: {
        root: string;
        query: string;
        replacement: string;
        showHiddenFiles: boolean;
        useRegex?: boolean;
        include?: string;
        exclude?: string;
        target?: FolderReplaceTarget;
        dirtyPaths?: string[];
      }): Promise<FolderReplaceSummary> => {
        let matcher: RegExp;
        let includeRe: RegExp[] | null;
        let excludeRe: RegExp[] | null;
        try {
          matcher = buildQueryRegex(query, useRegex);
          includeRe = compileFilter(include, useRegex);
          excludeRe = compileFilter(exclude, useRegex);
        } catch (error) {
          return Promise.reject(
            err('INVALID_PATH', error instanceof Error ? error.message : String(error), true),
          );
        }
        const prefix = root.endsWith('/') ? root : `${root}/`;
        if (target) {
          const file = files[target.path];
          if (!file || !target.path.startsWith(prefix)) {
            return Promise.reject(err('NOT_AUTHORIZED', target.path));
          }
          const meta = analyzeTextMeta(file.text);
          const lines = splitLinesWithEndings(meta.body);
          const pair = lines[target.line - 1];
          if (!pair) return Promise.reject(err('EXTERNAL_MODIFICATION', 'match changed', true));
          const [line] = pair;
          matcher.lastIndex = 0;
          let replacedLine: string | null = null;
          let match = matcher.exec(line);
          while (match) {
            if (match[0].length === 0) {
              matcher.lastIndex++;
            } else if (match.index === target.column && match[0] === target.matched) {
              const value = expandReplacement(match, replacement, useRegex);
              replacedLine =
                line.slice(0, match.index) + value + line.slice(match.index + match[0].length);
              break;
            }
            match = matcher.exec(line);
          }
          if (replacedLine === null) {
            return Promise.reject(err('EXTERNAL_MODIFICATION', 'match changed', true));
          }
          const newBody = lines
            .map(
              ([content, ending], idx) =>
                (idx === target.line - 1 ? replacedLine : content) + ending,
            )
            .join('');
          const rawNext = (meta.hasBom ? '\uFEFF' : '') + newBody;
          file.text = rawNext;
          const nextMeta = analyzeTextMeta(rawNext);
          return {
            replacedCount: 1,
            fileCount: 1,
            files: [
              {
                path: target.path,
                identity: { ...ident(target.path), kind: file.kind ?? 'text' },
                text: nextMeta.body,
                eol: nextMeta.eol,
                hasBom: nextMeta.hasBom,
                mixedEol: nextMeta.mixedEol,
                replacements: 1,
              },
            ],
          };
        }
        const dirtySet = new Set(dirtyPaths);
        const planned: Array<{
          path: string;
          file: MockFile;
          rawNext: string;
          replacements: number;
        }> = [];
        for (const [path, file] of Object.entries(files)) {
          if (!path.startsWith(prefix) || file.kind === 'pdf' || file.kind === 'image') continue;
          const relativePath = path.slice(prefix.length);
          const parts = relativePath.split('/');
          if (
            parts.some(isAlwaysHidden) ||
            (!showHiddenFiles && parts.at(-1)?.startsWith('.')) ||
            parts.slice(0, -1).some((part) => part.startsWith('.')) ||
            !matchesFilters(relativePath, includeRe, excludeRe)
          )
            continue;
          const meta = analyzeTextMeta(file.text);
          const lines = splitLinesWithEndings(meta.body);
          let fileReplacements = 0;
          const newBody = lines
            .map(([line, ending]) => {
              matcher.lastIndex = 0;
              let out = '';
              let lastEnd = 0;
              let lineReplaced = false;
              let match = matcher.exec(line);
              while (match) {
                if (match[0].length === 0) {
                  matcher.lastIndex++;
                } else {
                  out += line.slice(lastEnd, match.index);
                  out += expandReplacement(match, replacement, useRegex);
                  lastEnd = match.index + match[0].length;
                  fileReplacements++;
                  lineReplaced = true;
                }
                match = matcher.exec(line);
              }
              return (lineReplaced ? out + line.slice(lastEnd) : line) + ending;
            })
            .join('');
          if (fileReplacements === 0) continue;
          if (dirtySet.has(path)) {
            return Promise.reject(
              err('EXTERNAL_MODIFICATION', 'Save changes to the affected documents first', true),
            );
          }
          planned.push({
            path,
            file,
            rawNext: (meta.hasBom ? '\uFEFF' : '') + newBody,
            replacements: fileReplacements,
          });
        }
        let replacedCount = 0;
        const updatedFiles: FolderReplaceSummary['files'] = [];
        for (const item of planned) {
          item.file.text = item.rawNext;
          const nextMeta = analyzeTextMeta(item.rawNext);
          replacedCount += item.replacements;
          updatedFiles.push({
            path: item.path,
            identity: { ...ident(item.path), kind: item.file.kind ?? 'text' },
            text: nextMeta.body,
            eol: nextMeta.eol,
            hasBom: nextMeta.hasBom,
            mixedEol: nextMeta.mixedEol,
            replacements: item.replacements,
          });
        }
        return {
          replacedCount,
          fileCount: updatedFiles.length,
          files: updatedFiles,
        };
      },
      pick_markdown_file: () => Promise.resolve(markdownFilePick ?? null),
      list_system_fonts: () => Promise.resolve(['Arial', 'Menlo']),
      path_is_directory: ({ path }: { path: string }) => {
        const prefix = path.endsWith('/') ? path : `${path}/`;
        const isDir =
          path === '/proj' ||
          emptyDirs.has(path) ||
          Object.keys(files).some((p) => p.startsWith(prefix)) ||
          [...emptyDirs].some((d) => d.startsWith(prefix));
        return Promise.resolve(isDir);
      },
      read_pdf: ({ path }: { path: string }) =>
        Promise.resolve(new TextEncoder().encode(files[path]?.text).buffer),
      open_folder_window: () => Promise.resolve(),
      take_pending_folder: () => Promise.resolve(null),
      authorize_paths: ({ paths }: { paths: string[] }) => Promise.resolve(paths),
      take_pending_open_paths: () => Promise.resolve([]),
      confirm_close: () => {
        calls.confirm_close++;
        return Promise.resolve();
      },
      save_unsaved_session: ({ snapshot }: { snapshot: { tabs?: unknown[] } }) => {
        calls.save_unsaved_session++;
        if (updater?.sessionSaveError) return Promise.reject(updater.sessionSaveError);
        try {
          if (snapshot?.tabs?.length) {
            localStorage.setItem('mivark.unsavedSession', JSON.stringify(snapshot));
          } else {
            localStorage.removeItem('mivark.unsavedSession');
          }
        } catch {
          /* ignore */
        }
        return Promise.resolve();
      },
      forget_unsaved_tab: ({ id }: { id: string }) => {
        const key = 'mivark.unsavedSession';
        const snapshot = JSON.parse(localStorage.getItem(key) ?? 'null');
        if (snapshot) {
          snapshot.tabs = snapshot.tabs.filter((tab: { tabId: string }) => tab.tabId !== id);
          if (snapshot.tabs.length) localStorage.setItem(key, JSON.stringify(snapshot));
          else localStorage.removeItem(key);
        }
        return Promise.resolve();
      },
      load_unsaved_session: () => {
        try {
          return Promise.resolve(
            JSON.parse(localStorage.getItem('mivark.unsavedSession') ?? 'null'),
          );
        } catch {
          return Promise.resolve(null);
        }
      },
      pick_folder: () => Promise.resolve('/proj'),
      list_directory: ({ path, showHiddenFiles }: { path: string; showHiddenFiles?: boolean }) =>
        Promise.resolve(listDir(path, showHiddenFiles)),
      workspace_file_action: ({ action }: { action: WorkspaceAction }) => {
        const isDir = (candidate: string) => {
          if (files[candidate]) return false;
          if (candidate === '/proj' || emptyDirs.has(candidate)) return true;
          const prefix = candidate.endsWith('/') ? candidate : `${candidate}/`;
          return (
            Object.keys(files).some((p) => p.startsWith(prefix)) ||
            [...emptyDirs].some((d) => d.startsWith(prefix))
          );
        };
        const exists = (candidate: string) => Boolean(files[candidate]) || isDir(candidate);
        const uniquePath = (parent: string, base: string, ext = '') => {
          let candidate = `${parent}/${base}${ext}`;
          for (let number = 2; exists(candidate); number++) {
            candidate = `${parent}/${base} ${number}${ext}`;
          }
          return candidate;
        };

        if (action.kind === 'create') {
          if (!isDir(action.parent)) return Promise.reject(err('INVALID_PATH', 'notFolder'));
          if (action.entry === 'directory') {
            const path = uniquePath(action.parent, '新建文件夹');
            emptyDirs.add(path);
            return Promise.resolve(path);
          }
          if (action.entry === 'file') {
            const path = uniquePath(action.parent, 'untitle', '');
            files[path] = { kind: 'text', text: '' };
            return Promise.resolve(path);
          }
          const extension = action.entry === 'json' ? '.json' : '.md';
          const path = uniquePath(action.parent, '未命名', extension);
          files[path] = { kind: action.entry, text: action.entry === 'json' ? '{}\n' : '' };
          return Promise.resolve(path);
        }
        if (action.kind === 'rename') {
          const path = `${action.path.slice(0, action.path.lastIndexOf('/'))}/${action.name}`;
          if (files[action.path]) {
            if (exists(path)) return Promise.reject(err('PATH_EXISTS', path));
            const moved = files[action.path]!;
            const nextKind = kindOf(path) as FileKind | null;
            files[path] = {
              ...moved,
              kind:
                nextKind ?? (moved.kind === 'image' || moved.kind === 'pdf' ? moved.kind : 'text'),
            };
            delete files[action.path];
            return Promise.resolve(path);
          }
          if (isDir(action.path)) {
            if (exists(path)) return Promise.reject(err('PATH_EXISTS', path));
            const prefix = `${action.path}/`;
            const affectedFiles = Object.keys(files).filter((p) => p.startsWith(prefix));
            const affectedDirs = [...emptyDirs].filter(
              (d) => d === action.path || d.startsWith(prefix),
            );
            for (const source of affectedFiles) {
              files[path + source.slice(action.path.length)] = files[source]!;
              delete files[source];
            }
            for (const source of affectedDirs) {
              emptyDirs.delete(source);
              emptyDirs.add(path + source.slice(action.path.length));
            }
            return Promise.resolve(path);
          }
        }
        if (action.kind === 'transfer') {
          if (!isDir(action.parent)) return Promise.reject(err('INVALID_PATH', 'notFolder'));
          if (action.parent === action.path || action.parent.startsWith(`${action.path}/`)) {
            return Promise.reject(err('INVALID_PATH', 'transferIntoSelfDenied'));
          }
          const name = action.path.split('/').at(-1) ?? '';
          const dot = !isDir(action.path) ? name.lastIndexOf('.') : -1;
          const base = dot > 0 ? name.slice(0, dot) : name;
          const ext = dot > 0 ? name.slice(dot) : '';
          const destination = action.cut
            ? `${action.parent}/${name}`
            : uniquePath(action.parent, base, ext);
          if (action.cut && exists(destination)) {
            return Promise.reject(err('PATH_EXISTS', destination));
          }
          if (files[action.path]) {
            files[destination] = { ...files[action.path]! };
            if (action.cut) {
              delete files[action.path];
              const sourceParent = action.path.slice(0, action.path.lastIndexOf('/'));
              if (sourceParent && sourceParent !== '/proj') emptyDirs.add(sourceParent);
            }
            return Promise.resolve(destination);
          }
          if (isDir(action.path)) {
            const prefix = `${action.path}/`;
            const affectedFiles = Object.keys(files).filter((p) => p.startsWith(prefix));
            const affectedDirs = [...emptyDirs].filter(
              (d) => d === action.path || d.startsWith(prefix),
            );
            for (const source of affectedFiles) {
              files[destination + source.slice(action.path.length)] = { ...files[source]! };
              if (action.cut) delete files[source];
            }
            for (const source of affectedDirs) {
              if (action.cut) emptyDirs.delete(source);
              emptyDirs.add(destination + source.slice(action.path.length));
            }
            if (affectedFiles.length === 0 && affectedDirs.length === 0) {
              emptyDirs.add(destination);
            }
            return Promise.resolve(destination);
          }
        }
        if (action.kind === 'trash') {
          if (files[action.path]) {
            delete files[action.path];
            const sourceParent = action.path.slice(0, action.path.lastIndexOf('/'));
            if (sourceParent && sourceParent !== '/proj') emptyDirs.add(sourceParent);
            return Promise.resolve(null);
          }
          if (isDir(action.path)) {
            const prefix = `${action.path}/`;
            for (const key of Object.keys(files)) {
              if (key.startsWith(prefix)) delete files[key];
            }
            for (const dirPath of [...emptyDirs]) {
              if (dirPath === action.path || dirPath.startsWith(prefix)) emptyDirs.delete(dirPath);
            }
            return Promise.resolve(null);
          }
        }
        return Promise.reject(err('UNKNOWN', 'unsupported workspace action in e2e'));
      },
      pick_open_files: () => Promise.resolve(Object.keys(files)),
      pick_save_destination: ({ defaultName }: { defaultName: string }) =>
        Promise.resolve(`/tmp/saved/${defaultName}`),
      open_document: ({ path }: { path: string }) => {
        const f = files[path];
        if (!f) return Promise.reject(err('NOT_FOUND', path));
        if (f.kind === null) return Promise.reject(err('UNSUPPORTED_TYPE', path));
        const isText = f.kind !== 'image' && f.kind !== 'pdf';
        return Promise.resolve({
          identity: ident(path),
          kind: f.kind,
          eol: isText ? (f.text.includes('\r\n') ? 'crlf' : 'lf') : null,
          hasBom: isText ? false : null,
          mixedEol: isText ? false : null,
          text: f.text,
          paged: false,
        });
      },
      read_file_page: () => Promise.reject(err('UNKNOWN', 'paged unused in e2e')),
      save_text_document: ({
        path,
        expectedToken,
        text,
        eol,
      }: {
        path: string;
        expectedToken: string;
        text: string;
        eol: 'lf' | 'crlf';
      }) => {
        calls.save_text_document++;
        const f = files[path];
        if (!f) return Promise.reject(err('NOT_FOUND', path));
        if (sha(f.text) !== expectedToken) {
          return Promise.reject(err('EXTERNAL_MODIFICATION', 'conflict', true));
        }
        f.text = eol === 'crlf' ? text.replaceAll('\n', '\r\n') : text;
        return Promise.resolve({ identity: ident(path) });
      },
      save_text_document_as: ({
        path,
        kind,
        text,
        overwritePolicy,
      }: {
        path: string;
        kind: TextFileKind;
        text: string;
        overwritePolicy: { kind: 'failIfExists' } | { kind: 'overwrite'; expectedToken: string };
      }) => {
        const existing = files[path];
        const targetToken = existing ? sha(existing.text) : null;
        if (
          overwritePolicy.kind === 'failIfExists'
            ? existing
            : overwritePolicy.expectedToken !== targetToken
        ) {
          return Promise.resolve({ kind: 'conflict', targetToken });
        }
        files[path] = { kind, text };
        return Promise.resolve({ kind: 'saved', identity: ident(path) });
      },
      sync_document_watches: () => Promise.resolve([]),
      stat_document: ({ path }: { path: string }) => {
        const f = files[path];
        if (!f) return Promise.reject(err('NOT_FOUND', path));
        return Promise.resolve(ident(path));
      },
      resolve_relative_target: ({
        documentPath,
        reference,
      }: {
        documentPath: string;
        reference: string;
      }) => {
        // POSIX-flavored mirror of the Rust command: strip fragment/query,
        // percent-decode, join with the document's directory.
        const clean = (reference.split('#')[0] ?? '').split('?')[0] ?? '';
        if (!clean) return Promise.resolve(null);
        const decoded = clean.replace(/%([0-9a-fA-F]{2})/g, (_, h) =>
          String.fromCharCode(parseInt(h, 16)),
        );
        if (/^file:\/\//i.test(clean)) {
          const url = new URL(clean);
          const path = decodeURIComponent(url.pathname);
          return Promise.resolve(url.hostname ? '//' + url.hostname + path : path);
        }
        if (/^[a-z]:[\\/]/i.test(decoded)) return Promise.resolve(decoded.replaceAll('\\', '/'));
        if (decoded.startsWith('/')) return Promise.resolve(decoded);
        const stack = documentPath.split('/').slice(0, -1);
        for (const seg of decoded.split('/')) {
          if (!seg || seg === '.') continue;
          if (seg === '..') stack.pop();
          else stack.push(seg);
        }
        return Promise.resolve(stack.join('/'));
      },
      bind_document_root: () => Promise.resolve(),
      register_asset: ({ reference }: { reference: string }) => {
        calls.register_asset++;
        const lower = (reference ?? '').toLowerCase();
        if (/^(https?:|data:|blob:|javascript:)/.test(lower)) {
          return Promise.reject(err('ASSET_TYPE_DENIED', 'remote blocked'));
        }
        if (reference.includes('..')) {
          return Promise.reject(err('ASSET_OUTSIDE_ROOT', 'traversal'));
        }
        return Promise.resolve({
          // Unique per call (F04): a re-resolution against a new root must be
          // observable as a NEW asset id in the rewritten img src.
          assetId: `asset-${calls.register_asset}-${sha(reference)}`,
          mime: 'image/png',
          sizeBytes: 8,
        });
      },
      release_document_assets: () => {
        calls.release_document_assets++;
        return Promise.resolve();
      },
      open_external_url: ({ url }: { url: string }) => {
        attempts.push(`url:${url}`);
        return Promise.resolve();
      },
      open_external_file: ({ path }: { path: string }) => {
        attempts.push(`file:${path}`);
        return Promise.resolve();
      },
      sync_get_config: async () => structuredClone(syncConfig),
      sync_status: async ({ root }: { root: string }) => ({
        jobId: null,
        root,
        sourceId: syncConfig.defaultSourceId ?? '',
        state: 'idle',
        progress: { done: 0, total: 0, bytes: 0 },
        lastRun: null,
        lastError: null,
        rerun: false,
      }),
      sync_read_rules: async ({ root }: { root: string }) => {
        const exists = Object.hasOwn(syncRules, root);
        return {
          text: exists ? syncRules[root]! : defaultIgnoreTemplate,
          exists,
          fixed: [...fixedRules],
        };
      },
      sync_save_rules: async ({
        root,
        expected,
        text,
      }: {
        root: string;
        expected: string | null;
        text: string;
      }) => {
        const exists = Object.hasOwn(syncRules, root);
        const current = exists ? syncRules[root]! : null;
        if (current !== expected) {
          return Promise.reject(err('EXTERNAL_MODIFICATION', 'rules changed', true));
        }
        if (text.split(/\r?\n/).some((line) => line.endsWith('\\'))) {
          return Promise.reject(err('INVALID_PATH', 'invalid pattern', true));
        }
        const newline = text.includes('\r\n') ? '\r\n' : '\n';
        let next = text;
        for (const rule of fixedRules) {
          if (!next.split(/\r?\n/).includes(rule)) {
            if (next && !next.endsWith('\n')) next += newline;
            next += rule + newline;
          }
        }
        syncRules[root] = next;
        return { text: next, exists: true, fixed: [...fixedRules] };
      },
      sync_preview: async ({ root }: { root: string }) => structuredClone(computeSyncPreview(root)),
      sync_test_source: async () => ({
        ok: false,
        steps: [],
        capabilities: { userMetadata: false, conditionalWrite: false, recursiveList: false },
      }),
      sync_save_source: async ({ source }: { source: object }) => ({ ...source, hasSecret: false }),
      sync_set_project: async (binding: {
        root: string;
        enabled: boolean;
        remoteName: string;
        autoIntervalSec: number;
      }) => {
        const index = syncConfig.projects.findIndex((p) => p.root === binding.root);
        if (index >= 0) syncConfig.projects[index] = binding;
        else syncConfig.projects.push(binding);
        return binding;
      },
      sync_run: async () => '',
      sync_delete_source: async () => undefined,
      sync_set_default_source: async () => undefined,
      sync_project_opened: async () => undefined,
      sync_confirm: async () => undefined,
      sync_pending_confirms: async () => [],
      sync_cancel: async () => undefined,
      sync_reveal_backups: async () => undefined,
      get_update_state: () => Promise.resolve(currentUpdateState),
      initialize_update_config: ({ legacyAutoCheck }: { legacyAutoCheck?: boolean }) => {
        const prior = localStorage.getItem(updateConfigKey);
        updateConfig = {
          ...(prior
            ? JSON.parse(prior)
            : {
                schema: 1,
                source: 'npmMirror',
                customRegistry: null,
                autoCheck: legacyAutoCheck ?? true,
              }),
          revision: ++revision,
        };
        localStorage.setItem(updateConfigKey, JSON.stringify(updateConfig));
        return Promise.resolve(updateConfig);
      },
      get_update_config: () => Promise.resolve(updateConfig),
      set_update_config: ({
        config,
        expectedRevision,
      }: {
        config: UpdateConfig;
        expectedRevision: number;
      }) => {
        const previous = updateConfig;
        if (!previous) return Promise.reject('Update settings are still initializing.');
        if (previous.revision !== expectedRevision)
          return Promise.reject('Update settings changed in another window.');
        updateConfig = { ...config, revision: ++revision };
        localStorage.setItem(updateConfigKey, JSON.stringify(updateConfig));
        if (
          !config.autoCheck ||
          previous.source !== config.source ||
          previous.customRegistry !== config.customRegistry
        ) {
          startupCheckStarted = false;
          notifyUpdate({ ...idleUpdateState, channel: currentUpdateState.channel });
        }
        if (config.autoCheck && (!previous.autoCheck || previous.source !== config.source)) {
          void backend.check_for_update();
        }
        return Promise.resolve(updateConfig);
      },
      check_for_update: (args?: { manual?: boolean }) => {
        const manual = args?.manual ?? false;
        if (!manual) {
          if (startupCheckStarted) return Promise.resolve(currentUpdateState);
          startupCheckStarted = true;
        }
        calls.check_for_update++;
        if (updater?.checkResult) {
          notifyUpdate(updater.checkResult);
        }
        return Promise.resolve(currentUpdateState);
      },
      install_update: ({ candidateId, version }: { candidateId: number; version: string }) => {
        const installed = currentUpdateState;
        if (
          installed.status !== 'ready' ||
          installed.candidateId !== candidateId ||
          installed.version !== version
        ) {
          return Promise.reject('The displayed update has expired.');
        }
        const id = ++nextInstallId;
        return new Promise<void>((resolve, reject) => {
          pendingInstall = {
            id,
            finish(error) {
              pendingInstall = null;
              const failure = error ?? updater?.installError;
              if (failure) {
                notifyUpdate({
                  ...installed,
                  status: 'ready',
                  installationId: null,
                  error: failure,
                });
                reject(failure);
                return;
              }
              calls.install_update++;
              notifyUpdate({ ...installed, status: 'installing', installationId: id });
              resolve();
            },
          };
          notifyUpdate({ ...installed, status: 'preparing', installationId: id });
        });
      },
      confirm_update_window: ({
        installationId,
        error,
      }: {
        installationId: number;
        error?: string;
      }) => {
        if (pendingInstall?.id === installationId) pendingInstall.finish(error);
        return Promise.resolve();
      },
    };
    (window as unknown as Record<string, unknown>).__MIVARK_MOCK_IPC__ = backend;
    (window as unknown as Record<string, unknown>).__MIVARK_SET_UPDATE_STATE__ = notifyUpdate;
    (window as unknown as Record<string, unknown>).__MIVARK_MOCK_FILES__ = files;
    (window as unknown as Record<string, unknown>).__MIVARK_ATTEMPTS__ = attempts;
    (window as unknown as Record<string, unknown>).__MIVARK_CALLS__ = calls;
    const fetchLocal = window.fetch.bind(window);
    // Allow only bundled PDF assets in opted-in tests. Continue blocking external access.
    window.fetch = (...args) => {
      if (allowPdfAssets && typeof args[0] === 'string') {
        const target = new URL(args[0], location.href);
        if (
          target.origin === location.origin &&
          /^\/(?:node_modules\/pdfjs-dist|pdf-assets)\/(?:cmaps|standard_fonts|iccs|wasm)\//.test(
            target.pathname,
          )
        ) {
          return fetchLocal(...args);
        }
      }
      attempts.push(`fetch:${String(args[0])}`);
      return Promise.reject(new TypeError('network disabled in e2e'));
    };
  }, spec);
}

/** Read the mock's recorded external-access attempts. */
export async function readAttempts(page: Page): Promise<string[]> {
  return page.evaluate(
    () => (window as unknown as Record<string, string[]>).__MIVARK_ATTEMPTS__ ?? [],
  );
}

export async function readMockFile(page: Page, path: string): Promise<MockFile | undefined> {
  return page.evaluate(
    (file) =>
      (window as unknown as { __MIVARK_MOCK_FILES__: Record<string, MockFile> })
        .__MIVARK_MOCK_FILES__[file],
    path,
  );
}

/** Mutate a mock file on disk (simulating an external process). */
export async function externalWrite(page: Page, path: string, text: string): Promise<void> {
  await page.evaluate(
    ([p, t]: string[]) => {
      const target = p ?? '';
      const files = (
        window as unknown as { __MIVARK_MOCK_FILES__: Record<string, { text: string }> }
      ).__MIVARK_MOCK_FILES__;
      const entry = files[target];
      if (entry && typeof t === 'string') entry.text = t;
    },
    [path, text],
  );
}
