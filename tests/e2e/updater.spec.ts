import { expect, test } from '@playwright/test';
import { installMockIpc } from './helpers/mock-ipc';
import type { UpdateState } from '../../src/shared/types';

type Harness = {
  __mivark: {
    openPaths(paths: string[]): Promise<void>;
    runMenuAction(action: string): Promise<void>;
    setPref(patch: Record<string, unknown>): void;
    setUpdateState(next: UpdateState): void;
  };
  __MIVARK_CALLS__: {
    check_for_update: number;
    install_update: number;
    save_unsaved_session: number;
  };
};

test('auto-checks update, shows progress bar, replaces it with install button, and triggers install', async ({
  page,
}) => {
  await installMockIpc(page, {
    files: {
      '/docs/notes.md': {
        kind: 'markdown',
        text: '# Release Notes\n\nReady for update testing.\n',
      },
    },
    updater: {
      checkResult: {
        status: 'downloading',
        version: '0.1.7',
        downloadedBytes: 0,
        totalBytes: null,
        percent: null,
        notes: 'Updater release',
        error: null,
      },
    },
  });

  await page.goto('/');
  await page.waitForFunction(() => !!(window as unknown as Harness).__mivark);

  await expect(page.getByTestId('update-downloading')).toBeVisible();
  await expect(page.getByTestId('update-downloading')).toContainText('正在下载 v0.1.7');
  await expect(page.getByTestId('update-progress')).not.toHaveAttribute('value', /.+/);
  await expect(page.getByTestId('update-percent')).toHaveCount(0);

  const checkCalls = await page.evaluate(
    () => (window as unknown as Harness).__MIVARK_CALLS__.check_for_update,
  );
  expect(checkCalls).toBe(1);

  await page.evaluate(() => {
    (window as unknown as Harness).__mivark.setUpdateState({
      status: 'downloading',
      version: '0.1.7',
      downloadedBytes: 3600,
      totalBytes: 10000,
      percent: 36,
      notes: 'Updater release',
      error: null,
    });
  });

  await expect(page.getByTestId('update-progress')).toHaveAttribute('value', '36');
  await expect(page.getByTestId('update-percent')).toHaveText('36%');

  const statusBarOverflow = await page.evaluate(() => {
    const bar = document.querySelector('[data-testid="status-bar"]') as HTMLElement;
    return bar.scrollWidth <= bar.clientWidth;
  });
  expect(statusBarOverflow).toBe(true);

  await page.evaluate(() => {
    (window as unknown as Harness).__mivark.setUpdateState({
      status: 'ready',
      version: '0.1.7',
      downloadedBytes: 10000,
      totalBytes: 10000,
      percent: 100,
      notes: 'Updater release',
      error: null,
    });
  });

  await expect(page.getByTestId('update-downloading')).toHaveCount(0);
  await expect(page.getByTestId('update-progress')).toHaveCount(0);

  const installBtn = page.getByTestId('update-install-button');
  await expect(installBtn).toBeVisible();
  await expect(installBtn).toBeEnabled();
  await expect(installBtn).toContainText('更新到 v0.1.7');

  await installBtn.click();
  await expect(installBtn).toBeDisabled();
  await expect(installBtn).toContainText('正在更新…');

  const calls = await page.evaluate(() => (window as unknown as Harness).__MIVARK_CALLS__);
  expect(calls.save_unsaved_session).toBe(1);
  expect(calls.install_update).toBe(1);
});

test('the software update setting stops an automatic download and persists across launches', async ({
  page,
}) => {
  await installMockIpc(page, {
    files: {},
    updater: {
      checkResult: {
        status: 'downloading',
        version: '0.1.8',
        downloadedBytes: 0,
        totalBytes: null,
        percent: null,
        notes: null,
        error: null,
      },
    },
  });
  const openSettings = () =>
    page.evaluate(() => (window as unknown as Harness).__mivark.runMenuAction('settings'));
  const toggle = page
    .getByRole('group', { name: '软件更新' })
    .getByRole('switch', { name: '自动检查并下载更新' });
  const download = page.getByTestId('update-downloading');

  await page.goto('/');
  await expect(download).toBeVisible();
  await openSettings();
  await expect(toggle).toBeChecked();
  await toggle.press('Space');
  await expect(toggle).not.toBeChecked();
  await expect(download).toHaveCount(0);

  await page.reload();
  await page.waitForFunction(() => '__mivark' in window);
  await openSettings();
  await expect(toggle).not.toBeChecked();
  const calls = () =>
    page.evaluate(() => (window as unknown as Harness).__MIVARK_CALLS__.check_for_update);
  expect(await calls()).toBe(0);
  await toggle.press('Space');
  await expect(toggle).toBeChecked();
  await expect(download).toBeVisible();
  expect(await calls()).toBe(1);
});

test('status bar update UI fits desktop and 390x844 mobile viewports without overflow across themes', async ({
  page,
}) => {
  await installMockIpc(page, {
    files: {
      '/docs/notes.md': {
        kind: 'markdown',
        text: '# Hello Mivark\n\nChecking responsive status bar.\n',
      },
    },
  });

  await page.setViewportSize({ width: 1180, height: 780 });
  await page.goto('/');
  await page.waitForFunction(() => !!(window as unknown as Harness).__mivark);
  await page.evaluate(() => (window as unknown as Harness).__mivark.openPaths(['/docs/notes.md']));
  await expect(page.getByTestId('tab')).toHaveCount(1);

  const assertFits = async () => {
    const metrics = await page.evaluate(() => {
      const bar = document.querySelector('[data-testid="status-bar"]') as HTMLElement;
      const docOverflow = document.documentElement.scrollWidth <= window.innerWidth;
      const barOverflow = bar.scrollWidth <= bar.clientWidth;
      const left = bar.querySelector('.status-left')?.getBoundingClientRect();
      const right = bar.querySelector('.status-right')?.getBoundingClientRect();
      const noCollision = left && right ? left.right <= right.left + 1 : true;
      return { docOverflow, barOverflow, noCollision };
    });
    expect(metrics).toEqual({ docOverflow: true, barOverflow: true, noCollision: true });
  };

  for (const theme of ['light', 'dark']) {
    await page.evaluate(
      (t) => (window as unknown as Harness).__mivark.setPref({ theme: t }),
      theme,
    );
    await page.evaluate(() => {
      (window as unknown as Harness).__mivark.setUpdateState({
        status: 'downloading',
        version: '0.1.7',
        downloadedBytes: 6400,
        totalBytes: 10000,
        percent: 64,
        notes: null,
        error: null,
      });
    });
    await expect(page.getByTestId('update-progress')).toBeVisible();
    await assertFits();

    await page.evaluate(() => {
      (window as unknown as Harness).__mivark.setUpdateState({
        status: 'ready',
        version: '0.1.7',
        downloadedBytes: 10000,
        totalBytes: 10000,
        percent: 100,
        notes: null,
        error: null,
      });
    });
    await expect(page.getByTestId('update-install-button')).toBeVisible();
    await assertFits();
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    (window as unknown as Harness).__mivark.setUpdateState({
      status: 'downloading',
      version: '0.1.7',
      downloadedBytes: 6400,
      totalBytes: 10000,
      percent: 64,
      notes: null,
      error: null,
    });
  });
  await expect(page.getByTestId('update-progress')).toBeVisible();
  await assertFits();

  await page.evaluate(() => {
    (window as unknown as Harness).__mivark.setUpdateState({
      status: 'ready',
      version: '0.1.7',
      downloadedBytes: 10000,
      totalBytes: 10000,
      percent: 100,
      notes: null,
      error: null,
    });
  });
  await expect(page.getByTestId('update-install-button')).toBeVisible();
  await assertFits();
});
