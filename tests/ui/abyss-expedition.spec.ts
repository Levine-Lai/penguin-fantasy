import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';

const snapshot = JSON.parse(readFileSync(new URL('../../app/static-fpl-data.json', import.meta.url), 'utf8'));
const deadline = '2026-12-29T18:00:00.000Z';
const opensAt = '2026-12-29T06:00:00.000Z';
const members = snapshot.league.teams as { entryId: number; teamName: string }[];

for (const width of [320, 375, 390, 768, 1440]) {
  test(`${width}px expedition eligibility, registration and finalized group results`, async ({ page }, info) => {
    const identity = members[0].entryId, eligible = width !== 768;
    let closed = false;
    let group: string | null = null;
    await page.setViewportSize({ width, height: 950 });
    await page.clock.setFixedTime(new Date(opensAt));
    await page.addInitScript(id => localStorage.setItem('penguin-fantasy:player-id:v1', String(id)), identity);
    await page.route('https://penguin-fantasy.pages.dev/api/**', async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const arena = { gw: 18, deadline, opensAt, open: !closed, selectionReady: closed };
      const selection = { groups: { arctic: [members[1].entryId], equator: [members[2].entryId], antarctic: [identity] }, overflow: [] };
      if (path === '/api/abyss-expedition' && request.method() === 'POST') {
        group = request.postDataJSON().group;
        await route.fulfill({ json: { eligible, group } });
        return;
      }
      const result = { ...snapshot.history, snapshots: [...snapshot.history.snapshots, {
        gw: 18, ready: true, finished: true, officialFinalized: true, deadlineHasPassed: true, deadlineTime: deadline,
        teams: members.slice(0, 3).map(({ entryId }, i) => ({ entryId, captainName: '队长', captainPoints: 14 - i, captainPickRate: 10 })),
        abyssResult: { standings: [{ group: 'antarctic', points: 14 }, { group: 'arctic', points: 13 }, { group: 'equator', points: 12 }],
          life: { [identity]: 2 } },
      }] };
      const json = path === '/api/league' ? snapshot.league
        : path === '/api/history' ? closed ? result : snapshot.history
        : path === '/api/abyss-expedition/mine' ? { eligible, group }
        : path === '/api/abyss-expedition' ? { opensAt, closesAt: deadline, selection }
        : path === '/api/player/session' ? { token: 'test-only' }
        : path === '/api/duels/mine' ? { entryId: identity, arena, gw: 18, remaining: 5, eliminated: eligible, submitted: false }
        : { arena, members, results: [], announcements: [], duels: [] };
      await route.fulfill({ json });
    });
    await page.goto('/');
    const panel = page.getByRole('region', { name: 'GW18 · 深渊最后曙光' });
    await expect(panel).toBeVisible();
    if (eligible) {
      await panel.getByRole('radio', { name: '北极组' }).check();
      await panel.getByRole('button', { name: '报名', exact: true }).click();
      await expect(panel.getByRole('status')).toHaveText('已报名北极组');
      await panel.getByRole('radio', { name: '赤道组' }).check();
      await panel.getByRole('button', { name: '更换小组' }).click();
      await expect(panel.getByRole('status')).toHaveText('已报名赤道组');
    } else {
      await expect(panel.getByText('本轮队长低分、决斗失败免扣血。')).toBeVisible();
      await expect(panel.getByRole('radio')).toHaveCount(0);
    }
    if (width === 320) await panel.screenshot({ path: info.outputPath('signup.png') });

    closed = true;
    await page.clock.setFixedTime(new Date('2026-12-31T01:00:00Z'));
    await page.reload();
    await expect(panel.getByRole('region').first()).toHaveAccessibleName('南极组');
    await expect(panel.getByRole('region', { name: '南极组' })).toContainText('14 分');
    await expect(panel.getByRole('status')).toHaveText('你的分组：南极组 · 复活（2 血）');
    await expect(panel.getByRole('radio')).toHaveCount(0);
    expect(await panel.evaluate(element => {
      const inner = element.getBoundingClientRect();
      return [...element.querySelectorAll('h2,h3,li')].every(row => {
        const box = row.getBoundingClientRect();
        return box.left >= inner.left && box.right <= inner.right && row.scrollWidth <= row.clientWidth;
      }) && document.documentElement.scrollWidth <= inner.width + inner.left * 2 + 1;
    })).toBe(true);
    if (width === 320 || width === 1440) await panel.screenshot({ path: info.outputPath('results.png') });
  });
}
