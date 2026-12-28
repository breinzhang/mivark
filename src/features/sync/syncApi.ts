import { pathName } from '../../shared/fileActions';
import { invoke } from '../../shared/ipc';

export type SourceKind = 's3' | 'webdav' | 'gdrive';
export type S3Preset = 'aws' | 'cloudflareR2' | 'custom';
export type WebdavPreset = 'generic' | 'nutstore' | 'nextcloud';

export interface S3Settings {
  preset: S3Preset;
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  pathStyle: boolean;
}

export interface WebdavSettings {
  preset: WebdavPreset;
  endpoint: string;
  username: string;
  allowInsecureHttp: boolean;
  disableDepthInfinity: boolean;
  maxRequestsPerMinute: number | null;
}

export interface GdriveSettings {
  accountEmail: string | null;
}

export interface ProbedCapabilities {
  userMetadata: boolean;
  conditionalWrite: boolean;
  recursiveList: boolean;
}

export interface SourceConfig {
  id: string;
  name: string;
  kind: SourceKind;
  root: string;
  s3: S3Settings | null;
  webdav: WebdavSettings | null;
  gdrive: GdriveSettings | null;
  capabilities: ProbedCapabilities | null;
}

export interface SourceView extends SourceConfig {
  hasSecret: boolean;
}
export type SourceInput = SourceConfig;

export interface ProjectBinding {
  root: string;
  remoteName: string;
  enabled: boolean;
  autoIntervalSec: number;
}

export interface SyncLimits {
  maxFileBytes: number;
  concurrency: number;
}

export interface SyncConfigView {
  schema: number;
  defaultSourceId: string | null;
  sources: SourceView[];
  projects: ProjectBinding[];
  limits: SyncLimits;
}

export type SyncState =
  'idle' | 'scanning' | 'transferring' | 'awaitingConfirm' | 'error' | 'authRequired';

export interface SyncProgress {
  done: number;
  total: number;
  bytes: number;
}

export type SyncSkipReason =
  | 'caseConflict'
  | 'tooLarge'
  | 'invalidName'
  | 'localChanged'
  | 'remoteChanged'
  | 'cancelled'
  | 'unreadable';

export interface SyncSkipped {
  path: string;
  reason: SyncSkipReason;
}

export interface SyncOverwritten {
  path: string;
  winner: 'local' | 'remote';
  /** Absent when the overwritten copy was too large to keep. */
  backupRelPath: string | null;
}

export interface SyncRunSummary {
  finishedAtMs: number;
  uploaded: number;
  downloaded: number;
  deletedLocal: number;
  deletedRemote: number;
  skipped: SyncSkipped[];
  overwritten: SyncOverwritten[];
  errors: SyncError[];
  retryNextRun: boolean;
}

export interface SyncError {
  path: string;
  message: string;
}

export interface SyncConfirmRequest {
  jobId: string;
  root: string;
  sourceId: string;
  deleteLocal: string[];
  deleteRemote: string[];
}

/** What `mivark://sync-status` carries; `lastError` and `lastRun` are left out when absent. */
export interface SyncStatusEvent {
  jobId: string | null;
  root: string;
  sourceId: string;
  state: SyncState;
  progress: SyncProgress;
  lastError?: string;
  lastRun?: SyncRunSummary;
}

export interface ProjectSyncStatus {
  jobId: string | null;
  root: string;
  sourceId: string;
  state: SyncState;
  progress: SyncProgress;
  lastError: string | null;
  rerun: boolean;
  lastRun: SyncRunSummary | null;
}

export interface TestStep {
  name: string;
  ok: boolean;
  message: string;
}

export interface TestReport {
  ok: boolean;
  steps: TestStep[];
  capabilities: ProbedCapabilities;
}

export interface RuleSettings {
  text: string;
  exists: boolean;
  fixed: string[];
}

export interface PreviewResult {
  fileCount: number;
  totalBytes: number;
  /** At most 200, the ones the rules leave out. */
  ignoredPaths: string[];
}

export type SyncMode = 'twoWay' | 'uploadOnly' | 'downloadOnly';

/** The events the sync service sends to every window. */
export const SYNC_CONFIG_EVENT = 'mivark://sync-config';
export const SYNC_STATUS_EVENT = 'mivark://sync-status';
export const SYNC_CONFIRM_EVENT = 'mivark://sync-confirm';

export const syncApi = {
  getConfig: () => invoke('sync_get_config'),
  saveSource: (source: SourceInput, secret: string | null) =>
    invoke('sync_save_source', { source, secret }),
  deleteSource: (id: string) => invoke('sync_delete_source', { id }),
  setDefaultSource: (id: string | null) => invoke('sync_set_default_source', { id }),
  testSource: (source: SourceInput, secret: string | null) =>
    invoke('sync_test_source', { source, secret }),
  setProject: (root: string, enabled: boolean, remoteName: string, autoIntervalSec: number) =>
    invoke('sync_set_project', { root, enabled, remoteName, autoIntervalSec }),
  toggleProject: async (root: string, enabled: boolean, binding: ProjectBinding | undefined) => {
    if (enabled) await invoke('authorize_paths', { paths: [root] });
    return syncApi.setProject(
      root,
      enabled,
      binding?.remoteName ?? pathName(root),
      binding?.autoIntervalSec ?? 300,
    );
  },
  projectOpened: (root: string) => invoke('sync_project_opened', { root }),
  run: (root: string, sourceId: string | null, mode: SyncMode) =>
    invoke('sync_run', { root, sourceId, mode }),
  cancel: (jobId: string) => invoke('sync_cancel', { jobId }),
  confirm: (jobId: string, accept: boolean) => invoke('sync_confirm', { jobId, accept }),
  pendingConfirms: () => invoke('sync_pending_confirms'),
  status: (root: string) => invoke('sync_status', { root }),
  readRules: async (root: string) => {
    await invoke('authorize_paths', { paths: [root] });
    return invoke('sync_read_rules', { root });
  },
  saveRules: (root: string, expected: string | null, text: string) =>
    invoke('sync_save_rules', { root, expected, text }),
  preview: async (root: string) => {
    await invoke('authorize_paths', { paths: [root] });
    return invoke('sync_preview', { root });
  },
  revealBackups: (root: string, backupRelPath: string | null = null) =>
    invoke('sync_reveal_backups', { root, backupRelPath }),
} as const;
