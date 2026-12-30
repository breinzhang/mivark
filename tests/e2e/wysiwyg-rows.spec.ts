import { expect, test, type Page } from '@playwright/test';

const markdown = [
  '# 项目计划',
  '',
  '**Alpha Bravo Charlie**',
  '',
  '- 需求分析',
  '- **原型设计**',
  '- 开发实现',
  '',
  '1. 第一版',
  '2. 第二版',
  '',
  '- [x] 编写测试',
  '- [ ] 回归验证',
  '',
  '发布说明',
  '',
].join('\n');
test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('region', { name: '欢迎使用 Mivark' })).toBeVisible();
  await page.waitForFunction(() => '__mivark' in window);
  await page.evaluate((text) => {
    const api = (window as unknown as { __mivark: { openText(name: string, text: string): void } })
      .__mivark;
    api.openText('项目计划.md', text);
  }, markdown);
  await expect(page.locator('.ProseMirror h1')).toBeVisible({ timeout: 15000 });
});
const handle = (page: Page) => page.locator('.mivark-block-edit');
const menu = (page: Page) => page.locator('.mivark-slash-menu');
async function openRow(page: Page, label: string, capture = false) {
  await page.locator('.ProseMirror').getByText(label, { exact: true }).hover();
  if (capture) await shot(page, 'list-handle');
  await handle(page).click();
  await expect(menu(page).locator('li').first()).toHaveText('清除所有格式');
  await expect(menu(page).getByText('清除所有格式')).toHaveCount(1);
}
async function shot(page: Page, name: string) {
  await test.info().attach(name, {
    body: await page.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  });
}
test('list row menu changes only the requested row and clears block and inline formats', async ({
  page,
}) => {
  const root = page.locator('.ProseMirror');
  await openRow(page, '原型设计', true);
  await shot(page, 'row-menu');
  await menu(page).getByText('任务列表', { exact: true }).click();
  await expect(root.getByRole('checkbox', { name: '原型设计' })).toBeVisible();
  await openRow(page, '原型设计');
  await menu(page).getByText('标题 2', { exact: true }).click();
  await expect(root.locator('h2 strong')).toHaveText('原型设计');
  await openRow(page, '原型设计');
  await menu(page).locator('li').first().click();
  await expect(root.locator(':scope > p').filter({ hasText: '原型设计' })).toHaveText('原型设计');
  await expect(root.locator('strong')).toHaveText('Alpha Bravo Charlie');
  await expect(root.locator('ul li p')).toHaveText([
    '需求分析',
    '开发实现',
    '编写测试',
    '回归验证',
  ]);
  await shot(page, 'cleared-row');
});
test('selection toolbar clears only selected characters', async ({ page }) => {
  const root = page.locator('.ProseMirror');
  const word = root.locator('strong').first();
  const box = await word.evaluate((el) => {
    const range = document.createRange();
    range.setStart(el.firstChild!, 6);
    range.setEnd(el.firstChild!, 11);
    const r = range.getBoundingClientRect();
    return { x: r.left, y: r.top + r.height / 2, right: r.right };
  });
  await page.mouse.move(box.x, box.y);
  await page.mouse.down();
  await page.mouse.move(box.right, box.y, { steps: 8 });
  await page.mouse.up();
  const clear = page.locator('.milkdown-toolbar').getByRole('button', { name: '清除所有格式' });
  await expect(clear).toBeVisible();
  await clear.hover();
  await shot(page, 'selection-toolbar');
  await clear.click();
  await expect(root.locator('p').first().locator('strong')).toHaveText(['Alpha', 'Charlie']);
  await expect(root.locator('p').first()).toHaveText('Alpha Bravo Charlie');
  await shot(page, 'cleared-selection');
});
test('list rows align, drag from the handle and undo', async ({ page }) => {
  const root = page.locator('.ProseMirror');
  const rows = root.locator('li p');
  await expect(rows).toHaveCount(7);
  const metrics = await root.locator('li').evaluateAll((items) =>
    items.map((el) => {
      const box = el.getBoundingClientRect();
      return {
        top: box.top,
        left:
          el.querySelector('input')?.getBoundingClientRect().left ??
          box.left + parseFloat(getComputedStyle(el, '::before').left),
        text: el.querySelector('p')!.getBoundingClientRect().left,
      };
    }),
  );
  expect(
    Math.max(...metrics.map((m) => m.left)) - Math.min(...metrics.map((m) => m.left)),
  ).toBeLessThan(1);
  expect(metrics[0]!.text).toBeLessThan(metrics[3]!.text);
  expect(metrics[3]!.text).toBeLessThan(metrics[5]!.text);
  await shot(page, 'list-spacing');
  const spacing = (i: number) => metrics[i + 1]!.top - metrics[i]!.top;
  expect(spacing(5)).toBeCloseTo(spacing(3), 0);
  expect(spacing(5)).toBeCloseTo(spacing(0), 0);
  await rows.nth(5).hover();
  const source = (await handle(page).boundingBox())!;
  const target = (await rows.last().boundingBox())!;
  await page.mouse.move(source.x + 10, source.y + 10);
  await page.mouse.down();
  await page.mouse.move(source.x + 10, target.y + target.height - 3, { steps: 10 });
  await expect(page.locator('.mivark-block-drop')).toBeVisible();
  await shot(page, 'drag-guide');
  await page.mouse.up();
  await expect(rows.last()).toHaveText('编写测试');
  await expect(root.getByRole('checkbox', { name: '编写测试' })).toBeChecked();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as { __mivark: { docState(): { canonicalText: string } } }
          ).__mivark.docState().canonicalText,
      ),
    )
    .toMatch(/\[ \] 回归验证\s+[-*+] \[x\] 编写测试/);
  await shot(page, 'reordered');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(rows.last()).toHaveText('回归验证');
});

test('converting one ordered row leaves its sibling numbered and slash commands unchanged', async ({
  page,
}) => {
  const root = page.locator('.ProseMirror');
  await openRow(page, '第二版');
  await menu(page).getByText('无序列表', { exact: true }).click();
  await expect(root.locator('ol li p')).toHaveText('第一版');
  await expect(root.locator('ul li p').filter({ hasText: '第二版' })).toBeVisible();
  await root.getByText('发布说明').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' /');
  await expect(menu(page).locator('li').first()).toHaveText('标题 1');
  await expect(menu(page).getByText('清除所有格式')).toHaveCount(0);
});
