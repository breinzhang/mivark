import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { SyncSettings } from '../../src/features/sync/SyncSettings';
import { useSyncStore } from '../../src/features/sync/syncStore';
import { useAppStore } from '../../src/documents/store';
import { setIpcBackend, type IpcBackend } from '../../src/shared/ipc';
import { t } from '../../src/shared/i18n/locale';
import type { SyncConfigView } from '../../src/features/sync/syncApi';

const FIXED = [
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
  '._*',
  '.mivark-sync-tmp-*',
  '.mivark-tmp-*',
];

const NOTES = '/proj/notes';
const WORK = '/proj/work-docs';
const SUB = '/proj/notes/sub';

const baseConfig = (): SyncConfigView => ({
  schema: 1,
  defaultSourceId: 'src_000000000001',
  sources: [
    {
      id: 'src_000000000001',
      name: 'Cloudflare R2',
      kind: 's3',
      root: 'mivark',
      s3: {
        preset: 'cloudflareR2',
        endpoint: 'https://demo.r2.cloudflarestorage.com',
        region: 'auto',
        bucket: 'my-notes',
        accessKeyId: 'AKIAEXAMPLE',
        pathStyle: false,
      },
      webdav: null,
      gdrive: null,
      capabilities: null,
      hasSecret: true,
    },
  ],
  projects: [
    { root: NOTES, remoteName: 'notes', enabled: true, autoIntervalSec: 300 },
    { root: WORK, remoteName: 'work-docs', enabled: true, autoIntervalSec: 300 },
    { root: SUB, remoteName: 'sub', enabled: false, autoIntervalSec: 300 },
  ],
  limits: { maxFileBytes: 268435456, concurrency: 4 },
});

const initialAppState = {
  projects: useAppStore.getState().projects,
  workspaceDir: useAppStore.getState().workspaceDir,
};

function installSyncMock(initialRules: Record<string, string>) {
  const rules: Record<string, string> = { ...initialRules };
  const calls = {
    read: [] as string[],
    save: [] as Array<{ root: string; expected: string | null; text: string }>,
    preview: [] as string[],
  };
  let failSaveOnce: { code: string; message: string; recoverable: boolean } | null = null;
  const backend = {
    authorize_paths: async ({ paths }: { paths: string[] }) => paths,
    sync_get_config: async () => baseConfig(),
    sync_set_project: async (binding: SyncConfigView['projects'][number]) => binding,
    sync_read_rules: async ({ root }: { root: string }) => {
      calls.read.push(root);
      const exists = Object.hasOwn(rules, root);
      return {
        text: exists ? rules[root]! : `# default\n.git/\nnode_modules/\n${FIXED.join('\n')}\n`,
        exists,
        fixed: [...FIXED],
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
      calls.save.push({ root, expected, text });
      if (failSaveOnce) {
        const error = failSaveOnce;
        failSaveOnce = null;
        throw error;
      }
      rules[root] = text;
      return { text, exists: true, fixed: [...FIXED] };
    },
    sync_preview: async ({ root }: { root: string }) => {
      calls.preview.push(root);
      return { fileCount: 12, totalBytes: 4096, ignoredPaths: ['.git', 'drafts/'] };
    },
  } as unknown as IpcBackend;

  setIpcBackend(backend);
  return {
    rules,
    calls,
    setFailSaveOnce(error: { code: string; message: string; recoverable: boolean }) {
      failSaveOnce = error;
    },
  };
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  useAppStore.setState({ projects: [NOTES, WORK, SUB], workspaceDir: NOTES });
  useSyncStore.setState({
    config: baseConfig(),
    error: false,
    loading: false,
    rulesProject: null,
    openRuleRoots: {},
  });
});

afterEach(() => {
  cleanup();
  setIpcBackend(null);
  useAppStore.setState(initialAppState);
  useSyncStore.setState({
    config: null,
    error: false,
    loading: false,
    rulesProject: null,
    openRuleRoots: {},
  });
});

it('starts collapsed and expands independent per-folder rules when clicking the folder name', async () => {
  const mock = installSyncMock({
    [NOTES]: `# notes\n*.log\n!important.log\n${FIXED.join('\n')}\n`,
    [WORK]: `# work\ndist/\n${FIXED.join('\n')}\n`,
  });
  const view = render(<SyncSettings />);

  expect(view.queryByRole('combobox', { name: t('projects') })).not.toBeInTheDocument();
  expect(view.queryByRole('textbox', { name: t('syncIgnore') })).not.toBeInTheDocument();
  expect(mock.calls.read).toEqual([]);

  const cards = view.container.querySelectorAll('.sync-folder-card');
  expect(cards).toHaveLength(3);
  const notesCard = within(cards[0] as HTMLElement);
  const workCard = within(cards[1] as HTMLElement);
  const subCard = within(cards[2] as HTMLElement);

  expect(subCard.getByRole('note')).toHaveTextContent(t('syncParentHint', { path: NOTES }));

  const notesTrigger = notesCard.getByRole('button', { name: /notes/ });
  const workTrigger = workCard.getByRole('button', { name: /work-docs/ });
  expect(notesTrigger).toHaveAttribute('aria-expanded', 'false');
  expect(workTrigger).toHaveAttribute('aria-expanded', 'false');

  // Toggling the switch must not expand the folder panel.
  fireEvent.click(subCard.getByRole('switch'));
  expect(subCard.getByRole('button', { name: /sub/ })).toHaveAttribute('aria-expanded', 'false');

  fireEvent.click(notesTrigger);
  fireEvent.click(workTrigger);
  expect(notesTrigger).toHaveAttribute('aria-expanded', 'true');
  expect(workTrigger).toHaveAttribute('aria-expanded', 'true');

  await waitFor(() => {
    expect(notesCard.getByText('!important.log')).toBeVisible();
    expect(workCard.getByText('dist/')).toBeVisible();
  });

  const keepRow = notesCard.getByText('!important.log').closest('li')!;
  expect(keepRow).toHaveAttribute('data-kind', 'include');
  expect(within(keepRow).getByText(t('syncRuleIncludeTag'))).toBeVisible();

  const notesInput = notesCard.getByRole('textbox', { name: t('syncIgnore') });
  fireEvent.change(notesInput, { target: { value: 'drafts/' } });
  fireEvent.click(notesCard.getByRole('button', { name: t('syncRuleAdd') }));

  await waitFor(() => {
    expect(notesCard.getByText('drafts/')).toBeVisible();
  });
  expect(mock.calls.save).toHaveLength(1);
  expect(mock.calls.save[0]?.root).toBe(NOTES);
  expect(workCard.queryByText('drafts/')).not.toBeInTheDocument();
  expect(mock.rules[WORK]).not.toContain('drafts/');

  // Editing and cancelling with Escape stops propagation.
  fireEvent.click(notesCard.getByRole('button', { name: `${t('edit')} *.log` }));
  expect(notesInput).toHaveValue('*.log');
  const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  notesInput.dispatchEvent(escape);
  expect(escape.defaultPrevented).toBe(true);
  await waitFor(() => expect(notesInput).toHaveValue(''));

  // Clicking the folder name again collapses the panel.
  fireEvent.click(notesTrigger);
  expect(notesTrigger).toHaveAttribute('aria-expanded', 'false');
});

it('auto-expands the folder requested via requestRules and clears rulesProject', async () => {
  installSyncMock({
    [WORK]: `secret/\n${FIXED.join('\n')}\n`,
  });
  useSyncStore.getState().requestRules(WORK);
  const view = render(<SyncSettings />);

  await waitFor(() => {
    expect(view.getByText('secret/')).toBeVisible();
  });
  expect(useSyncStore.getState().rulesProject).toBeNull();
});

it('shows reload recovery alert on external modification conflict', async () => {
  const mock = installSyncMock({
    [NOTES]: `*.tmp\n${FIXED.join('\n')}\n`,
  });
  useSyncStore.getState().requestRules(NOTES);
  const view = render(<SyncSettings />);
  await waitFor(() => expect(view.getByText('*.tmp')).toBeVisible());

  mock.setFailSaveOnce({
    code: 'EXTERNAL_MODIFICATION',
    message: 'rules changed',
    recoverable: true,
  });
  fireEvent.click(view.getByRole('button', { name: `${t('delete')} *.tmp` }));

  const alert = await view.findByRole('alert');
  expect(alert).toHaveTextContent(t('syncRulesChanged'));

  mock.rules[NOTES] = `external.bak\n${FIXED.join('\n')}\n`;
  fireEvent.click(within(alert).getByRole('button', { name: t('syncRulesReload') }));
  await waitFor(() => expect(view.getByText('external.bak')).toBeVisible());
});
