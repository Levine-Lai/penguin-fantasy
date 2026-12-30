import { test, expect, type Locator } from '@playwright/test';
import { readFileSync } from 'node:fs';

const snapshot = JSON.parse(readFileSync(new URL('../../app/static-fpl-data.json', import.meta.url), 'utf8'));

async function expectDialogWithinViewport(dialog: Locator) {
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return bounds.left >= 12 && bounds.right <= innerWidth - 12
      && bounds.top >= 12 && bounds.bottom <= innerHeight - 12
      && element.scrollWidth <= element.clientWidth + 1;
  })).toBe(true);
}

for (const [width, height] of [[320, 568], [390, 844], [568, 320], [1440, 900]]) {
  test(`${width}x${height}: player login and demo dialogs fit their viewport`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.clock.setFixedTime(new Date('2026-11-04T04:00:00Z'));
    const arena = { gw: 10, open: false, deadline: '2026-11-07T02:30:00Z' };
    await page.route('https://penguin-fantasy.pages.dev/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      const data = path === '/api/league' ? snapshot.league
        : path === '/api/history' ? snapshot.history
        : path === '/api/community' ? { arena, members: snapshot.league.teams, results: [], announcements: [], duels: [] }
        : {};
      await route.fulfill({ json: data });
    });
    await page.goto('/');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    const login = page.getByRole('dialog', { name: '登录企鹅杯' });
    await expectDialogWithinViewport(login);
    await login.getByRole('textbox').fill('0');
    await login.getByRole('button', { name: '下一步' }).click();
    await expect(login.getByRole('alert')).toBeVisible();
    await expectDialogWithinViewport(login);
    await login.screenshot({ path: `test-results/login-dialog-${width}-${height}.png` });
    await login.getByRole('textbox').fill(String(snapshot.league.teams[0].entryId));
    await login.getByRole('button', { name: '下一步' }).click();
    const confirmLogin = page.getByRole('dialog', { name: '再次确认 FPL ID' });
    await expectDialogWithinViewport(confirmLogin);
    await confirmLogin.getByRole('button', { name: '关闭登录对话框' }).click();
    await expect(confirmLogin).toBeHidden();

    await page.goto('/test/');
    await page.getByRole('button', { name: /发起挑战/ }).click();
    const chooser = page.getByRole('dialog', { name: '发起决斗申请' });
    await expectDialogWithinViewport(chooser);
    if (height <= 568) {
      expect(await chooser.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
    }
    await chooser.getByRole('radio').first().check();
    await chooser.getByRole('button', { name: '确认发起挑战' }).click();
    const review = page.getByRole('dialog', { name: '确认挑战对象' });
    await expectDialogWithinViewport(review);
    await review.screenshot({ path: `test-results/demo-confirm-${width}-${height}.png` });
    await review.getByRole('button', { name: '返回重选' }).click();
    await expect(chooser).toBeVisible();
  });
}
