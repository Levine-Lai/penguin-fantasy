import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';

const snapshot = JSON.parse(readFileSync(new URL('../../app/static-fpl-data.json', import.meta.url), 'utf8'));
const deadline = '2026-12-29T18:00:00.000Z';
const opensAt = '2026-12-29T06:00:00.000Z';
const members = snapshot.league.teams as { entryId: number; teamName: string }[];

for (const width of [320, 375, 390, 768, 1440]) {
  test(`${width}px expedition eligibility, registration and finalized group results`, async ({ page }, info) => {
    const identity = members[0].entryId, eligible = width !== 768;
    let closed = false, finalized = false, lateEntry = false, rosterReads = 0;
    let group: string | null = null;
    let changedAt = opensAt;
    await page.setViewportSize({ width, height: 950 });
    await page.clock.install({ time: new Date('2026-12-29T05:55:00Z') });
    await page.addInitScript(id => localStorage.setItem('penguin-fantasy:player-id:v1', String(id)), identity);
    await page.route('https://penguin-fantasy.pages.dev/api/**', async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const arena = { gw: 18, deadline, opensAt, open: !closed, selectionReady: closed };
      const selection = { groups: { arctic: [members[1].entryId], equator: [members[2].entryId], antarctic: [identity] }, overflow: [] };
      if (path === '/api/abyss-expedition' && request.method() === 'POST') {
        group = request.postDataJSON().group;
        changedAt = group === 'arctic' ? '2026-12-29T06:00:04.000Z' : '2026-12-29T06:00:08.000Z';
        await route.fulfill({ json: { eligible, group } });
        return;
      }
      const result = { ...snapshot.history, snapshots: [...snapshot.history.snapshots, {
        gw: 18, ready: true, finished: finalized, officialFinalized: finalized, deadlineHasPassed: true, deadlineTime: deadline,
        teams: members.slice(0, 3).map(({ entryId }, i) => ({
          entryId, captainName: i === 0 ? 'Haaland' : 'Bowen', viceCaptainName: 'Palmer',
          captainStatus: i === 2 && !finalized ? 'not_started' : 'finished',
          captainPoints: i === 2 && !finalized ? 0 : 14 - i, captainPickRate: 10,
        })),
        abyssResult: finalized ? {
          standings: [{ group: 'antarctic', points: 14 }, { group: 'arctic', points: 13 }, { group: 'equator', points: 12 }],
          life: { [identity]: 2 },
        } : undefined,
      }] };
      if (path === '/api/abyss-expedition') {
        rosterReads++;
        await route.fulfill({ json: { opensAt, closesAt: deadline, selection: closed ? selection : null, registrations: [
          { entry_id: members[1].entryId, chosen_group: 'arctic', created_at: opensAt },
          ...(group ? [{ entry_id: identity, chosen_group: group, created_at: changedAt }] : []),
          ...(lateEntry ? [{ entry_id: members[2].entryId, chosen_group: 'equator', created_at: '2026-12-29T06:00:12.000Z' }] : []),
        ] } });
        return;
      }
      const json = path === '/api/league' ? snapshot.league
        : path === '/api/history' ? closed ? result : snapshot.history
        : path === '/api/abyss-expedition/mine' ? { eligible, group }
        : path === '/api/player/session' ? { token: 'test-only' }
        : path === '/api/duels/mine' ? { entryId: identity, arena, gw: 18, remaining: 5, eliminated: eligible, submitted: false }
        : { arena, members, results: [], announcements: [], duels: [] };
      await route.fulfill({ json });
    });
    await page.goto('/');
    const panel = page.getByRole('region', { name: 'GW18 · 深渊最后曙光' });
    await expect(panel).toBeVisible();
    const arctic = panel.getByRole('region', { name: '北极组' });
    const equator = panel.getByRole('region', { name: '赤道组' });
    const antarctic = panel.getByRole('region', { name: '南极组' });
    for (const region of [arctic, equator, antarctic]) await expect(region).toContainText('0 人');
    expect(rosterReads).toBe(0);
    await page.clock.fastForward(5 * 60_000 + 1000);
    await expect(arctic.getByText(members[1].teamName, { exact: true })).toBeVisible();
    await expect(arctic.locator('time')).toHaveText('12/29 14:00:00');
    await expect(panel.getByText('再报 2 人即可凑齐三组')).toBeVisible();
    if (eligible) {
      const arcticRadio = arctic.getByRole('radio', { name: '北极组', exact: true });
      const arcticHeading = arctic.getByRole('heading');
      await expect(arcticRadio).toBeVisible();
      await arcticHeading.click();
      await expect(arcticRadio).toBeChecked();
      await panel.getByRole('button', { name: '报名', exact: true }).click();
      await expect(panel.getByRole('status')).toHaveText('已报名北极组');
      await expect(arctic.locator('time').last()).toHaveAttribute('datetime', changedAt);
      await expect(panel.getByText('再报 1 人即可凑齐三组')).toBeVisible();
      const equatorRadio = equator.getByRole('radio', { name: '赤道组', exact: true });
      await equator.getByText('0 人', { exact: true }).click();
      await expect(equatorRadio).toBeChecked();
      await arctic.getByText(members[1].teamName, { exact: true }).click();
      await expect(equatorRadio).toBeChecked();
      await panel.getByRole('button', { name: '更换小组' }).click();
      await expect(panel.getByRole('status')).toHaveText('已报名赤道组');
      await expect(arctic.getByText(members[0].teamName, { exact: true })).toHaveCount(0);
      await expect(equator.locator('time')).toHaveAttribute('datetime', changedAt);
      lateEntry = true;
      await page.clock.fastForward(11_000);
      await expect(equator.getByRole('listitem')).toHaveCount(2);
      await expect(panel.getByText('再报 1 人即可凑齐三组')).toHaveCount(0);
    } else {
      await expect(panel.getByText('本轮队长低分、决斗失败免扣血。')).toBeVisible();
      await expect(panel.getByRole('radio')).toHaveCount(0);
    }
    if (width === 320) await panel.screenshot({ path: info.outputPath('signup.png') });

    closed = true;
    await page.clock.setFixedTime(new Date('2026-12-31T01:00:00Z'));
    await page.reload();
    const southMember = antarctic.getByRole('listitem');
    await expect(southMember).toContainText('C Haaland');
    await expect(southMember).toContainText('VC Palmer');
    await expect(southMember).toContainText('14 分');
    await expect(antarctic.getByRole('heading')).toContainText('当前 14 分');
    await expect(equator.getByRole('listitem')).toContainText('未开赛');
    await expect(panel.locator('time')).toHaveCount(0);

    finalized = true;
    await page.reload();
    await expect(panel.getByRole('region').first()).toHaveAccessibleName('南极组');
    await expect(antarctic.getByRole('heading')).toHaveText('南极组14 分');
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
