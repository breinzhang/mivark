import type { BrowserContext, Page } from '@playwright/test';
import type { WorkspaceAction } from '../../../src/shared/ipc';
import type { UpdateState } from '../../../src/shared/types';

export interface MockFile {
  kind: 'markdown' | 'json' | 'image' | 'pdf';
  text: string; // Document content, including ASCII PDF fixtures.
}

export interface MockUpdaterSpec {
  initialState?: UpdateState;
  checkResult?: UpdateState;
  installError?: string;
}

export interface MockSpec {
  files: Record<string, MockFile>;
  shareOpenerDisk?: boolean;
  allowPdfAssets?: boolean;
  updater?: MockUpdaterSpec;
}

/**
 * Install an in-memory IpcBackend into the page BEFORE app modules load.
 * Mirrors the Rust command surface: open_document, save_text_document with token
 * conflict detection, dialogs, etc. Also counts network attempts so security
 * assertions (no remote fetches) can be made.
 */
export async function installMockIpc(page: Page | BrowserContext, spec: MockSpec): Promise<void> {
  await page.addInitScript(({ files: seedFiles, shareOpenerDisk, allowPdfAssets, updater }) => {
    const openerFiles = shareOpenerDisk ? window.opener?.__MIVARK_MOCK_FILES__ : undefined;
    const files: Record<string, MockFile> = openerFiles ?? seedFiles;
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
      const ext = p.split('.').pop()?.toLowerCase() ?? '';
      if (['md', 'markdown', 'mdown'].includes(ext)) return 'markdown';
      if (ext === 'json') return 'json';
      if (ext === 'pdf') return 'pdf';
      if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'].includes(ext)) return 'image';
      return null;
    };
    const listDir = (dir: string, showHiddenFiles = true) => {
      const dirs = new Set<string>();
      const filesIn = new Map<string, { kind: string; text: string }>();
      for (const [p, f] of Object.entries(files)) {
        if (!p.startsWith(dir.endsWith('/') ? dir : `${dir}/`)) continue;
        const rel = p.slice(dir.length).replace(/^\//, '');
        const segs = rel.split('/');
        if (segs.length > 1) {
          dirs.add(`${dir}/${segs[0]}`);
        } else {
          filesIn.set(p, f);
        }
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
        entries: showHiddenFiles ? entries : entries.filter((entry) => !entry.name.startsWith('.')),
        truncated: false,
      };
    };
    const attempts: string[] = [];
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
      scan_quick_open: async ({ id }: { id: string }) => {
        const root = scans.get(id);
        if (!root) return null;
        scans.delete(id);
        const prefix = root.endsWith('/') ? root : root + '/';
        return {
          files: Object.keys(files).flatMap((path) => {
            const relativePath = path.slice(prefix.length);
            return path.startsWith(prefix) &&
              kindOf(path) &&
              !relativePath.split('/').some((part) => part.startsWith('.'))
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
      list_system_fonts: () => Promise.resolve(['Arial', 'Menlo']),
      path_is_directory: ({ path }: { path: string }) =>
        Promise.resolve(listDir(path).entries.length > 0 || path === '/proj'),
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
        if (action.kind === 'create' && action.entry !== 'directory') {
          const extension = action.entry === 'json' ? 'json' : 'md';
          let path = `${action.parent}/未命名.${extension}`;
          for (let number = 2; files[path]; number++) {
            path = `${action.parent}/未命名 ${number}.${extension}`;
          }
          files[path] = { kind: action.entry, text: action.entry === 'json' ? '{}\n' : '' };
          return Promise.resolve(path);
        }
        if (action.kind === 'rename' && files[action.path]) {
          const path = `${action.path.slice(0, action.path.lastIndexOf('/'))}/${action.name}`;
          if (files[path]) return Promise.reject(err('PATH_EXISTS', path));
          files[path] = files[action.path]!;
          delete files[action.path];
          return Promise.resolve(path);
        }
        if (action.kind === 'transfer' && action.cut) {
          const name = action.path.split('/').at(-1);
          const destination = `${action.parent}/${name}`;
          const affected = Object.keys(files).filter(
            (path) => path === action.path || path.startsWith(action.path + '/'),
          );
          const moves = affected.map(
            (path) => [path, destination + path.slice(action.path.length)] as const,
          );
          if (moves.some(([, path]) => files[path]))
            return Promise.reject(err('PATH_EXISTS', destination));
          for (const [source, target] of moves) {
            files[target] = files[source]!;
            delete files[source];
          }
          return Promise.resolve(destination);
        }
        return Promise.reject(err('UNKNOWN', 'unsupported workspace action in e2e'));
      },
      pick_open_files: () => Promise.resolve(Object.keys(files)),
      pick_save_destination: ({ defaultName }: { defaultName: string }) =>
        Promise.resolve(`/tmp/saved/${defaultName}`),
      open_document: ({ path }: { path: string }) => {
        const f = files[path];
        if (!f) return Promise.reject(err('NOT_FOUND', path));
        return Promise.resolve({
          identity: ident(path),
          kind: f.kind,
          eol: ['markdown', 'json'].includes(f.kind)
            ? f.text.includes('\r\n')
              ? 'crlf'
              : 'lf'
            : null,
          hasBom: f.kind === 'markdown' ? false : null,
          mixedEol: f.kind === 'markdown' ? false : null,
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
        kind: 'markdown' | 'json';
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
      get_update_state: () => Promise.resolve(currentUpdateState),
      check_for_update: (args?: { manual?: boolean }) => {
        const manual = args?.manual ?? false;
        if (!manual) {
          if (startupCheckStarted) return Promise.resolve(currentUpdateState);
          startupCheckStarted = true;
        }
        calls.check_for_update++;
        if (updater?.checkResult) {
          currentUpdateState = updater.checkResult;
        }
        return Promise.resolve(currentUpdateState);
      },
      cancel_automatic_update: () => {
        startupCheckStarted = false;
        if (
          currentUpdateState.status === 'checking' ||
          currentUpdateState.status === 'downloading'
        ) {
          currentUpdateState = idleUpdateState;
        }
        return Promise.resolve(currentUpdateState);
      },
      install_update: () => {
        calls.install_update++;
        if (updater?.installError) {
          return Promise.reject(updater.installError);
        }
        return Promise.resolve();
      },
    };
    (window as unknown as Record<string, unknown>).__MIVARK_MOCK_IPC__ = backend;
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
