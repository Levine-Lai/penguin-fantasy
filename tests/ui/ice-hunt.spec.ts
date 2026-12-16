import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

const snapshot = JSON.parse(readFileSync(new URL('../../app/static-fpl-data.json', import.meta.url), 'utf8'));
const deadline = snapshot.history.deadlines.find((event: { gw: number }) => event.gw === 15).deadlineTime;
const entryId = snapshot.league.teams[0].entryId;

for (const width of [320, 375, 390, 768, 1440]) {
  test(`${width}px GW15 hunt can be edited until the DDL`, async ({ page }) => {
    const closesAt = Date.parse(deadline);
    await page.setViewportSize({ width, height: 900 });
    await page.clock.setFixedTime(closesAt - 86400000);
    await page.addInitScript(id => localStorage.setItem('penguin-fantasy:player-id:v1', String(id)), entryId);
    let position: string | null = null;
    const arena = { gw: 15, open: true, deadline };
    const history = { ...snapshot.history, snapshots: [...snapshot.history.snapshots, {
      gw: 15, ready: true, deadlineTime: deadline, deadlineHasPassed: true, teams: [
        { entryId, captainName: '原选队长', scoringCaptainName: '替补队长', usedViceCaptain: true, captainPoints: 10, captainStatus: 'finished' },
        { entryId: -1, captainName: '同分队长', captainPoints: 6, captainStatus: 'finished' },
      ],
      iceHuntScores: { gk: 0, def: 6 },
    }] };
    await page.route('https://penguin-fantasy.pages.dev/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/ice-hunt' && route.request().method() === 'POST') {
        position = route.request().postDataJSON().position;
        if (position === 'def') return route.fulfill({ status: 503, json: { error: 'temporary outage' } });
      }
      const json = path === '/api/league' ? snapshot.league : path === '/api/history' ? history
        : path === '/api/player/session' ? { token: 'test-only' }
        : path === '/api/ice-hunt' ? { position, eligible: true, deadline }
        : path === '/api/ice-hunt/results' ? { choices: [
          { position: 'def', entryId, teamName: '选择 Pau 的队伍' },
          { position: 'def', entryId: -1, teamName: '超长队伍名ABCDEFGHIJKLMNOPQRSTUVWXYZ' },
          { position: 'def', entryId: -2, teamName: '等待队长的队伍' },
        ] }
        : path === '/api/duels/mine' ? { entryId, gw: 15, arena, remaining: 5, submitted: false }
        : { arena, members: snapshot.league.teams, results: [], duels: [], announcements: [] };
      await route.fulfill({ json });
    });
    await page.goto('/');
    const panel = page.getByRole('region', { name: '冰海狩猎时刻', exact: true });
    for (const code of ['GK', 'DEF', 'MID', 'FWD']) {
      await expect(panel.getByRole('radio', { name: new RegExp(code) })).toBeVisible();
    }
    await expect(panel.getByText('截止前可反复修改', { exact: false })).toBeVisible();
    const rewards = panel.getByRole('list', { name: '加血规则' });
    await expect(rewards.getByRole('listitem')).toHaveText([/1–2 分.*\+1 血/, /3–5 分.*\+2 血/, /6–10 分.*\+3 血/, /≥11 分.*\+4 血/]);
    const save = panel.getByRole('button', { name: '保存选择' });
    await panel.getByRole('radio', { name: /门将/ }).check();
    await save.click();
    await expect(panel.getByRole('status')).toHaveText('已保存 · 门将');
    await panel.getByRole('radio', { name: /后卫/ }).check();
    await save.click();
    await expect(panel.getByRole('status')).toHaveText('已保存 · 后卫');
    expect(await panel.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      return Array.from(element.querySelectorAll('label, li')).every(label => {
        const cell = label.getBoundingClientRect();
        return cell.left >= bounds.left && cell.right <= bounds.right && label.scrollWidth <= label.clientWidth;
      });
    })).toBe(true);
    await panel.screenshot({ path: `test-results/ice-hunt-${width}.png` });

    await page.clock.setFixedTime(closesAt);
    await page.reload();
    await expect(panel.getByRole('status')).toHaveText('最终选择 · 后卫');
    await expect(panel.getByRole('radio')).toHaveCount(0);
    const pau = panel.getByRole('button', { name: 'Pau · 选择名单' });
    await expect(pau).toContainText('阿斯顿维拉 · 6 分');
    await expect(panel.getByRole('button', { name: 'Roefs · 选择名单' })).toContainText('桑德兰 · 0 分');
    await expect(panel.getByRole('button', { name: 'Mount · 选择名单' })).toContainText('曼联 · — 分');
    const roster = panel.getByRole('region', { name: 'Pau 的选择名单' });
    await expect(roster).toHaveCount(0);
    await pau.click();
    const rows = roster.getByRole('listitem');
    await expect(rows).toHaveCount(3);
    await expect(rows.first()).toContainText('C 原选队长');
    await expect(rows.first()).toContainText('V 替补队长');
    await expect(rows.first()).toContainText('预计 +2 血');
    await expect(rows.nth(1)).toContainText('预计 0 血');
    await expect(rows.nth(2)).toContainText('待计分');
    expect(await rows.nth(1).evaluate(row => row.scrollWidth <= row.clientWidth)).toBe(true);
    await expect.poll(() => panel.locator('button img').evaluateAll(imgs =>
      imgs.length === 4 && imgs.every(img => img instanceof HTMLImageElement && img.naturalWidth > 0)
    )).toBe(true);
    await panel.screenshot({ path: `test-results/ice-hunt-reveal-${width}.png` });
    await expect(save).toHaveCount(0);
    const nextDeadline = snapshot.history.deadlines.find((event: { gw: number }) => event.gw === 16).deadlineTime;
    const opensAt = Date.parse(nextDeadline) - 12 * 3600000;
    await page.clock.setFixedTime(opensAt - 1);
    await page.reload();
    await expect(panel.getByRole('button', { name: 'Pau · 选择名单' })).toBeVisible();
    await page.clock.setFixedTime(opensAt);
    await page.reload();
    await expect(panel).toHaveCount(0);
  });
}
