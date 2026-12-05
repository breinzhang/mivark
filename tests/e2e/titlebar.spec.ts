import { expect, test, type Page } from '@playwright/test';
import { installMockIpc } from './helpers/mock-ipc';

const scratchNotes = '# Notes\n\nHello **Mivark**.\n';

async function openDocument(page: Page, path: string) {
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate(
    (target) =>
      (
        window as unknown as { __mivark: { openPaths: (paths: string[]) => Promise<void> } }
      ).__mivark.openPaths([target]),
    path,
  );
}

test.beforeEach(async ({ page }) => {
  await installMockIpc(page, {
    files: {
      '/proj/readme.md': { kind: 'markdown', text: scratchNotes },
      '/proj/notes/guide.md': { kind: 'markdown', text: '# Guide\n' },
      '/proj/config.json': { kind: 'json', text: '{\n  "name": "mivark"\n}\n' },
    },
  });
});

test('Windows titlebar stays single-line without overflow or overlap across desktop and narrow viewports', async ({
  page,
}) => {
  await page.goto('/?chrome=windows');
  const titlebar = page.getByTestId('titlebar');
  await expect(titlebar).toBeVisible();
  await openDocument(page, '/proj/readme.md');
  await expect(titlebar.locator('.titlebar-title-text')).toHaveText('readme.md');

  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 640, height: 480 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    const metrics = await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>('[data-testid="titlebar"]')!;
      const barRect = bar.getBoundingClientRect();
      const triggers = [...bar.querySelectorAll<HTMLElement>('.app-menubar-trigger')].map((el) =>
        el.getBoundingClientRect(),
      );
      const controls = [...bar.querySelectorAll<HTMLElement>('.window-control')].map((el) =>
        el.getBoundingClientRect(),
      );
      const titleEl = bar.querySelector<HTMLElement>('.titlebar-title');
      const titleRect =
        titleEl && getComputedStyle(titleEl).display !== 'none'
          ? titleEl.getBoundingClientRect()
          : null;
      return {
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
        barHeight: barRect.height,
        triggers,
        controls,
        titleRect,
        viewportWidth: window.innerWidth,
      };
    });

    expect(metrics.docOverflow).toBeLessThanOrEqual(0);
    expect(Math.abs(metrics.barHeight - 36)).toBeLessThan(1.5);
    const lastTrigger = metrics.triggers.at(-1)!;
    const firstControl = metrics.controls[0]!;
    expect(lastTrigger.right).toBeLessThanOrEqual(firstControl.left + 0.5);
    if (viewport.width <= 560) {
      expect(metrics.titleRect).toBeNull();
    } else if (metrics.titleRect) {
      expect(metrics.titleRect.left).toBeGreaterThanOrEqual(lastTrigger.right - 0.5);
      expect(metrics.titleRect.right).toBeLessThanOrEqual(firstControl.left + 0.5);
    }
    for (const rect of [...metrics.triggers, ...metrics.controls]) {
      expect(rect.top).toBeGreaterThanOrEqual(0);
      expect(rect.bottom).toBeLessThanOrEqual(37);
      expect(rect.right).toBeLessThanOrEqual(metrics.viewportWidth + 0.5);
    }
  }
});

test('macOS overlay titlebar reserves traffic-light space and omits embedded menubar', async ({
  page,
}) => {
  await page.goto('/?chrome=macos');
  const titlebar = page.getByTestId('titlebar');
  await expect(titlebar).toHaveClass(/titlebar-mac/);
  await expect(titlebar.getByRole('menubar')).toHaveCount(0);
  await expect(titlebar.locator('.titlebar-title-text')).toHaveText('Mivark');
  const spaceWidth = await titlebar
    .locator('.titlebar-mac-traffic-space')
    .evaluate((el) => el.getBoundingClientRect().width);
  expect(spaceWidth).toBe(78);

  await openDocument(page, '/proj/readme.md');
  await expect(titlebar.locator('.titlebar-title-text')).toHaveText('readme.md — Mivark');
  await page.getByTestId('mode-source').click();
  await page.locator('.cm-content').click();
  await page.keyboard.type('Edited ');
  await expect(titlebar.locator('.titlebar-dirty-dot')).toBeVisible();
});

test('menubar enforces single Tab stop, arrow-key preview switching, submenu safe triangle, and pointer switching', async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      'mivark.recentFiles',
      JSON.stringify([
        { path: '/proj/readme.md', directory: false },
        { path: '/proj/notes/guide.md', directory: false },
      ]),
    );
  });
  await page.goto('/?chrome=windows');

  const menubar = page.getByTestId('titlebar').getByRole('menubar', { name: '应用菜单' });
  const appTrigger = menubar.getByRole('menuitem', { name: 'Mivark' });
  const fileTrigger = menubar.getByRole('menuitem', { name: '文件' });
  const editTrigger = menubar.getByRole('menuitem', { name: '编辑' });
  const viewTrigger = menubar.getByRole('menuitem', { name: '显示' });

  // Only one root trigger is in the Tab order.
  expect(await appTrigger.getAttribute('tabindex')).toBe('0');
  expect(await fileTrigger.getAttribute('tabindex')).toBe('-1');
  expect(await editTrigger.getAttribute('tabindex')).toBe('-1');
  expect(await viewTrigger.getAttribute('tabindex')).toBe('-1');

  // Hovering a closed menubar does nothing.
  await editTrigger.hover();
  await expect(editTrigger).toHaveAttribute('aria-expanded', 'false');

  // Keyboard focus previews the active trigger; ArrowRight switches preview cleanly.
  await appTrigger.focus();
  await expect(appTrigger).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('ArrowRight');
  await expect(fileTrigger).toBeFocused();
  await expect(fileTrigger).toHaveAttribute('aria-expanded', 'true');
  await expect(appTrigger).toHaveAttribute('aria-expanded', 'false');

  const menuItem = (name: string) =>
    menubar.locator('.app-menu-item').filter({
      has: page.locator('.app-menu-label', { hasText: new RegExp(`^${name}$`) }),
    });

  // ArrowDown enters the File menu; move to Recent Files submenu and open with ArrowRight.
  await page.keyboard.press('ArrowDown');
  await expect(menuItem('打开文件…')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const recentTrigger = menuItem('最近打开的文件');
  await expect(recentTrigger).toBeFocused();
  await page.keyboard.press('ArrowRight');
  const recentReadme = menuItem('readme.md');
  await expect(recentReadme).toBeFocused();

  // Escape closes only the submenu first, then closes the File menu.
  await page.keyboard.press('Escape');
  await expect(recentTrigger).toBeFocused();
  await expect(fileTrigger).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(fileTrigger).toBeFocused();
  await expect(fileTrigger).toHaveAttribute('aria-expanded', 'false');

  // Re-open with pointer and hover across root triggers to switch instantly.
  await fileTrigger.click();
  await expect(fileTrigger).toHaveAttribute('aria-expanded', 'true');
  await editTrigger.hover();
  await expect(editTrigger).toHaveAttribute('aria-expanded', 'true');
  await expect(fileTrigger).toHaveAttribute('aria-expanded', 'false');

  // Hover back to File -> open Recent Files -> move diagonally across sibling to readme.md.
  await fileTrigger.hover();
  await expect(fileTrigger).toHaveAttribute('aria-expanded', 'true');
  await recentTrigger.hover();
  await expect(recentReadme).toBeVisible();

  const triggerBox = (await recentTrigger.boundingBox())!;
  const targetBox = (await recentReadme.boundingBox())!;
  await page.mouse.move(triggerBox.x + triggerBox.width / 2, triggerBox.y + triggerBox.height / 2);
  await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, {
    steps: 10,
  });
  await expect(recentReadme).toBeVisible();
  await recentReadme.click();

  await expect(page.getByTestId('titlebar').locator('.titlebar-title-text')).toHaveText(
    'readme.md',
  );
});

test('titlebar and menu popovers stay visually synchronized across all themes', async ({
  page,
}) => {
  await page.goto('/?chrome=windows');

  const themesToCheck = [
    { label: 'Mivark 浅色', id: 'light' },
    { label: 'Mivark 深色', id: 'dark' },
    { label: 'Catppuccin Mocha', id: 'catppuccin-mocha' },
    { label: 'Solarized Light', id: 'solarized-light' },
    { label: 'Nord', id: 'nord' },
    { label: 'Dracula', id: 'dracula' },
  ];

  const statusTrigger = page.getByTestId('status-bar').getByRole('button', { name: '切换主题' });
  const statusGroup = page.getByTestId('status-bar').getByRole('radiogroup', { name: '切换主题' });
  const titlebar = page.getByTestId('titlebar');
  const fileTrigger = titlebar.getByRole('menuitem', { name: '文件' });

  for (const theme of themesToCheck) {
    await statusTrigger.click();
    await statusGroup.getByRole('radio', { name: theme.label, exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme.id);

    const colors = await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>('[data-testid="titlebar"]')!;
      const status = document.querySelector<HTMLElement>('[data-testid="status-bar"]')!;
      return {
        titleBg: getComputedStyle(bar).backgroundColor,
        statusBg: getComputedStyle(status).backgroundColor,
        titleBorder: getComputedStyle(bar).borderBottomColor,
        statusBorder: getComputedStyle(status).borderTopColor,
      };
    });
    expect(colors.titleBg).toBe(colors.statusBg);
    expect(colors.titleBorder).toBe(colors.statusBorder);

    await fileTrigger.click();
    const triggerBox = (await fileTrigger.boundingBox())!;
    const menuList = titlebar.locator('.app-menu-popover:popover-open > .app-menu-list');
    await expect(menuList).toBeVisible();
    const menuBox = (await menuList.boundingBox())!;
    expect(menuBox.y).toBeGreaterThanOrEqual(triggerBox.y + triggerBox.height - 4);
    expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(1280);
    await page.keyboard.press('Escape');
  }
});
