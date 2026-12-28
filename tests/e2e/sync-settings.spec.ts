import { expect, test } from '@playwright/test';
import { installMockIpc } from './helpers/mock-ipc';

const FIXED = [
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
  '._*',
  '.mivark-sync-tmp-*',
  '.mivark-tmp-*',
];

const NOTES = '/Users/demo/notes';
const WORK = '/Users/demo/work-docs';
const ARCHIVE = '/Users/demo/notes/archive';

test('opens settings tab from StatusBar gear, starts folders collapsed, and edits rules per folder', async ({
  page,
}) => {
  await installMockIpc(page, {
    files: {},
    sync: {
      config: {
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
              bucket: 'notes-vault',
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
          { root: ARCHIVE, remoteName: 'archive', enabled: false, autoIntervalSec: 300 },
        ],
      },
      rules: {
        [NOTES]: `# notes\n.git/\n*.log\n!important.log\n${FIXED.join('\n')}\n`,
        [WORK]: `# work\nnode_modules/\ndist/\n${FIXED.join('\n')}\n`,
      },
      previews: {
        [NOTES]: { fileCount: 142, totalBytes: 1843200, ignoredPaths: ['.git', 'tmp.log'] },
        [WORK]: { fileCount: 58, totalBytes: 420000, ignoredPaths: ['node_modules', 'dist'] },
      },
    },
  });

  await page.addInitScript(
    (projects) => {
      localStorage.setItem('mivark.projects', JSON.stringify(projects));
    },
    [NOTES, WORK, ARCHIVE],
  );

  await page.goto('/');
  await page.waitForFunction(() => '__mivark' in window);

  const gear = page.getByTestId('status-settings-button');
  await expect(gear).toBeVisible();
  await gear.click();

  const settings = page.getByTestId('settings-page');
  await expect(settings).toBeVisible();
  await expect(page.getByTestId('tab-settings')).toBeVisible();

  await settings.getByRole('button', { name: /^同步/ }).click();
  const cards = settings.locator('.sync-folder-card');
  await expect(cards).toHaveCount(3);

  const notesCard = cards.nth(0);
  const workCard = cards.nth(1);
  const archiveCard = cards.nth(2);

  // All folders start collapsed.
  for (const card of [notesCard, workCard, archiveCard]) {
    await expect(card.locator('.sync-folder-trigger')).toHaveAttribute('aria-expanded', 'false');
    await expect(card.locator('.sync-folder-panel')).toBeHidden();
  }
  await expect(archiveCard.getByRole('note')).toContainText(NOTES);

  // Clicking the switch toggles sync without expanding the folder panel.
  const archiveSwitch = archiveCard.getByRole('switch');
  await expect(archiveSwitch).not.toBeChecked();
  await archiveSwitch.click();
  await expect(archiveSwitch).toBeChecked();
  await expect(archiveCard.locator('.sync-folder-trigger')).toHaveAttribute(
    'aria-expanded',
    'false',
  );

  // Clicking each folder name expands its independent rules downward.
  await notesCard.locator('.sync-folder-trigger').click();
  await workCard.locator('.sync-folder-trigger').click();
  await expect(notesCard.getByText('!important.log')).toBeVisible();
  await expect(workCard.getByText('dist/')).toBeVisible();

  await notesCard.getByRole('button', { name: '预览同步范围' }).click();
  await expect(notesCard.locator('.sync-preview-box')).toContainText('142 个文件');

  await notesCard.getByRole('textbox', { name: '同步排除规则' }).fill('drafts/');
  await notesCard.getByRole('button', { name: '添加规则' }).click();
  await expect(notesCard.locator('.sync-rule-pattern', { hasText: 'drafts/' })).toBeVisible();
  await expect(notesCard.locator('.sync-preview-box')).toContainText('drafts/');
  await expect(workCard.getByText('drafts/')).toHaveCount(0);

  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 800 });
    const scroller = settings.locator('.settings-main');
    const overflow = await scroller.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    expect(overflow).toBe(false);
  }

  // Closing and reopening Settings resets folder cards to collapsed.
  await page.getByTestId('tab-settings').getByRole('button', { name: '关闭 设置' }).click();
  await expect(settings).toHaveCount(0);
  await gear.click();
  await expect(notesCard.locator('.sync-folder-trigger')).toHaveAttribute('aria-expanded', 'false');
});
