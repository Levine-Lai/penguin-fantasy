import assert from 'node:assert/strict';
import test from 'node:test';
import { database } from './helpers/operations-db.mjs';
import { balanceAbyssGroups, selectAbyssGroups, settleAbyss } from '../cloudflare/fpl-proxy/src/abyss-expedition.ts';
import { handleOperations, signSession, submitDuel } from '../cloudflare/fpl-proxy/src/operations.ts';
import { selectRound } from '../cloudflare/fpl-proxy/src/duel-rules.ts';
import { commitRound } from '../cloudflare/fpl-proxy/src/publication.ts';
import { playerHealth } from '../shared/player-health.ts';

const prior = { gw: 17, finished: true, officialFinalized: true,
  teams: Array.from({ length: 10 }, (_, index) => ({ entryId: index + 1, captainPoints: index < 7 ? 2 : 7 })) };

function setup(deadline) {
  const db = database();
  const events = [{ id: 18, deadline_time: deadline }];
  const cache = new Map([
    ['fpl:bootstrap', { value: { events } }], ['snapshot:history', [prior]],
    ['league:roster', prior.teams.map(({ entryId }) => ({ entryId, teamName: `Player ${entryId}` }))],
    ['picks:gw:18', { checkedEntryIds: [8, 9], picksByEntry: { 8: { captainId: 123 }, 9: { captainId: 456 } } }],
  ]);
  const env = { OPS_DB: db, SESSION_SECRET: 'test-session', OPS_PROXY_SECRET: 'test-proxy',
    FPL_CACHE: { async get(key) { return cache.get(key) ?? null; } } };
  const request = async (entryId, method, body, path = '/abyss-expedition') => {
    const headers = { 'x-penguin-proxy-key': env.OPS_PROXY_SECRET, 'content-type': 'application/json',
      origin: 'https://penguin-fantasy.pages.dev' };
    if (entryId) {
      const token = await signSession(env.SESSION_SECRET, { role: 'player', entryId, exp: Date.now() + 60000 });
      headers.authorization = `Bearer ${token}`;
    }
    return handleOperations(new Request('https://penguin-fantasy.pages.dev/api' + path, {
      method, headers, body: body && JSON.stringify(body),
    }), env);
  };
  return { db, env, events, request };
}

const groupRows = groups => groups.map((chosen_group, index) => ({ entry_id: index + 1, chosen_group }));

test('keeps the earliest applicants, moving late choices to the smallest groups', () => {
  const rows = groupRows(['arctic', 'equator', 'arctic', 'arctic', 'arctic', 'arctic', 'antarctic']);
  assert.deepEqual(balanceAbyssGroups(rows), {
    groups: { arctic: [1, 3], equator: [2, 5], antarctic: [4, 6] }, overflow: [7],
  });
  const toppedUp = [...rows, { entry_id: 8, chosen_group: 'equator' }, { entry_id: 9, chosen_group: 'antarctic' }];
  const balanced = balanceAbyssGroups(toppedUp);
  assert.deepEqual(balanced.overflow, []);
  assert.deepEqual(Object.values(balanced.groups).map(group => group.length), [3, 3, 3]);
  assert.ok(balanced.groups.antarctic.includes(7));
  assert.deepEqual(balanceAbyssGroups(rows.slice(0, 2)), {
    groups: { arctic: [], equator: [], antarctic: [] }, overflow: [1, 2],
  });
});

test('only signed eliminated players can choose a group, with change and cutoff enforced in D1', async () => {
  const { request, events, db } = setup(new Date(Date.now() + 13 * 3600000).toISOString());
  const post = (id, group) => request(id, 'POST', { group });
  assert.equal((await post(1, 'arctic')).status, 409);
  events[0].deadline_time = new Date(Date.now() + 100 * 60000).toISOString();
  assert.equal((await post(null, 'arctic')).status, 401);
  assert.equal((await post(8, 'arctic')).status, 403);
  assert.equal((await post(1, 'ice')).status, 400);
  assert.equal((await post(1, 'arctic')).status, 200);
  assert.equal((await post(2, 'equator')).status, 200);
  assert.equal((await post(3, 'arctic')).status, 200);
  assert.equal((await post(1, 'equator')).status, 200);
  const afterChange = await db.prepare('SELECT id FROM abyss_registrations WHERE entry_id=1').first();
  assert.equal((await post(1, 'equator')).status, 200);
  assert.deepEqual(await db.prepare('SELECT id FROM abyss_registrations WHERE entry_id=1').first(), afterChange);
  const mine = await request(1, 'GET', undefined, '/abyss-expedition/mine');
  assert.deepEqual(await mine.json(), { eligible: true, group: 'equator' });
  const live = await (await request(null, 'GET')).json();
  assert.equal(live.selection, null);
  assert.deepEqual(live.registrations.map(row => [row.entry_id, row.chosen_group]), [[2, 'equator'], [3, 'arctic'], [1, 'equator']]);
  assert.ok(live.registrations.every(row => Number.isFinite(Date.parse(row.created_at))));
  events[0].deadline_time = new Date(Date.now() + 13 * 3600000).toISOString();
  assert.deepEqual((await (await request(null, 'GET')).json()).registrations, []);
  events[0].deadline_time = new Date(Date.now() - 1000).toISOString();
  assert.equal((await post(1, 'arctic')).status, 409);
  const locked = await (await request(null, 'GET')).json();
  assert.deepEqual(locked.selection.groups, { arctic: [3], equator: [2], antarctic: [1] });
  assert.deepEqual(locked.registrations, live.registrations);
  events[0].deadline_time = new Date(Date.now() + 3600000).toISOString();
  assert.equal((await post(1, 'arctic')).status, 409);
  assert.deepEqual(await (await request(null, 'GET')).json(), locked);
});

test('settles base scores only when official, revives qualifying teams, and shields ordinary losses', async () => {
  const { db, env } = setup('2026-12-29T18:00:00Z');
  const registrations = ['arctic', 'equator', 'antarctic', 'arctic', 'equator', 'antarctic'];
  for (const [index, group] of registrations.entries()) {
    await db.prepare('INSERT INTO abyss_registrations(entry_id,chosen_group,created_at) VALUES (?,?,?)')
      .bind(index + 1, group, '2026-12-29T06:00:00Z').run();
  }
  const closes = Date.parse('2026-12-29T18:00:00Z');
  assert.equal((await selectAbyssGroups(env, closes - 1)).selection, null);
  await selectAbyssGroups(env, closes);
  await submitDuel(db, 18, 8, 9);
  await selectRound(env, 18, closes);
  const snapshot = { gw: 18, finished: true, officialFinalized: true,
    teams: [8, 4, 3, 7, 5, 6, 20, 3, 11, 0].map((captainPoints, index) => ({ entryId: index + 1, captainPoints })) };
  const pending = await commitRound(env, { ...snapshot, officialFinalized: false }, 0);
  assert.equal(pending.abyssResult, undefined);
  assert.equal(pending.duelResults.length, 0);
  const final = await commitRound(env, snapshot, 1);
  assert.deepEqual(final.abyssResult.standings, [
    { group: 'arctic', points: 15 }, { group: 'antarctic', points: 9 }, { group: 'equator', points: 9 },
  ]);
  assert.deepEqual(final.abyssResult.life, { 1: 2, 2: 0, 3: 0, 4: 2, 5: 0, 6: 1 });
  assert.deepEqual(final.duelResults.map(row => [row.challenger_delta, row.target_delta]), [[0, 1]]);
  assert.deepEqual(prior.teams.map(({ entryId }) => playerHealth([prior, final], entryId).hp), [2, 0, 0, 2, 0, 1, 0, 1, 3, 1]);
  const next = { ...snapshot, gw: 19, teams: [{ entryId: 8, captainPoints: 0 }, { entryId: 1, captainPoints: 10 }] };
  assert.equal(playerHealth([prior, final, next], 8).hp, 0);
  assert.equal(playerHealth([prior, final, next], 1).hp, 3);
  assert.deepEqual((await commitRound(env, snapshot, 2)).abyssResult, final.abyssResult);
  const exactTie = settleAbyss({ groups: { arctic: [2, 5], equator: [5, 2], antarctic: [3, 6] }, overflow: [] }, snapshot);
  assert.equal(exactTie.standings[0].group, 'antarctic');
  assert.equal(exactTie.standings[1].group, 'arctic');
});
