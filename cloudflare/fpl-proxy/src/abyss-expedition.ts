import { abyssGroups, abyssGw, abyssWindow, type AbyssGroup, type AbyssRegistration, type AbyssResult, type AbyssSelection } from '../../../shared/abyss-expedition.ts';
import type { OpsDatabase, OpsEnv, Snapshot } from './operations.ts';

export async function readAbyssRegistrations(db: OpsDatabase): Promise<AbyssRegistration[]> {
  const rows = await db.prepare('SELECT entry_id,chosen_group,created_at FROM abyss_registrations ORDER BY created_at,id')
    .all<AbyssRegistration>();
  return rows.results;
}

export function balanceAbyssGroups(rows: Pick<AbyssRegistration, 'entry_id' | 'chosen_group'>[]): AbyssSelection {
  const size = Math.floor(rows.length / abyssGroups.length);
  const groups: AbyssSelection['groups'] = { arctic: [], equator: [], antarctic: [] };
  const transfers: number[] = [];
  for (const row of rows.slice(0, size * abyssGroups.length)) {
    const group = groups[row.chosen_group];
    (group.length < size ? group : transfers).push(row.entry_id);
  }
  for (const entryId of transfers) {
    const group = abyssGroups.reduce((smallest, candidate) =>
      groups[candidate].length < groups[smallest].length ? candidate : smallest);
    groups[group].push(entryId);
  }
  return { groups, overflow: rows.slice(size * abyssGroups.length).map(row => row.entry_id) };
}

export async function abyssSchedule(env: OpsEnv) {
  const bootstrap = await env.FPL_CACHE.get<{ value: { events: Array<{ id: number; deadline_time: string }> } }>('fpl:bootstrap', 'json');
  return abyssWindow(bootstrap?.value.events.find(event => event.id === abyssGw)?.deadline_time ?? '');
}

export async function selectAbyssGroups(env: OpsEnv, now = Date.now()) {
  const db = env.OPS_DB;
  if (!db) return null;
  const saved = await db.prepare('SELECT selection,closes_at FROM abyss_selection WHERE gw=?').bind(abyssGw)
    .first<{ selection: string; closes_at: string }>();
  if (saved) return { selection: JSON.parse(saved.selection) as AbyssSelection, ...abyssWindow(saved.closes_at)! };
  const window = await abyssSchedule(env);
  if (!window) return null;
  if (now < Date.parse(window.closesAt)) return { selection: null, ...window };
  const selection = balanceAbyssGroups(await readAbyssRegistrations(db));
  await db.prepare('INSERT OR IGNORE INTO abyss_selection(gw,selection,closes_at) VALUES (?,?,?)')
    .bind(abyssGw, JSON.stringify(selection), window.closesAt).run();
  const locked = await db.prepare('SELECT selection,closes_at FROM abyss_selection WHERE gw=?').bind(abyssGw)
    .first<{ selection: string; closes_at: string }>();
  return locked ? { selection: JSON.parse(locked.selection) as AbyssSelection, ...abyssWindow(locked.closes_at)! } : null;
}

export async function registerAbyss(env: OpsEnv, entryId: number, group: AbyssGroup,
  window: NonNullable<ReturnType<typeof abyssWindow>>, health: { revision: number; removed: number }) {
  const write = await env.OPS_DB!.prepare(`INSERT INTO abyss_registrations(entry_id,chosen_group,created_at)
    SELECT ?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE julianday('now')>=julianday(?) AND julianday('now')<julianday(?)
    AND NOT EXISTS(SELECT 1 FROM abyss_selection WHERE gw=?)
    AND (SELECT COALESCE(SUM(revision),0) FROM published_rounds)=?
    AND (SELECT COUNT(*) FROM duels WHERE deleted_at IS NOT NULL)=?
    ON CONFLICT(entry_id) DO UPDATE SET id=excluded.id,chosen_group=excluded.chosen_group,
      created_at=excluded.created_at WHERE abyss_registrations.chosen_group!=excluded.chosen_group`)
    .bind(entryId, group, window.opensAt, window.closesAt, abyssGw, health.revision, health.removed).run();
  return write.meta.changes === 1;
}

export function settleAbyss(selection: AbyssSelection, snapshot: Snapshot): AbyssResult | undefined {
  if (!snapshot.finished || !snapshot.officialFinalized) return undefined;
  if (selection.groups.arctic.length === 0) return { standings: [], life: {} };
  const scores = new Map(snapshot.teams.map(team => [team.entryId, team.captainPoints]));
  const points = (id: number) => scores.get(id) ?? 0;
  const standings = abyssGroups.map(group => {
    const individual = selection.groups[group].map(points).sort((a, b) => b - a);
    return { group, points: individual.reduce((sum, score) => sum + score, 0), individual };
  }).sort((a, b) => {
    if (a.points !== b.points) return b.points - a.points;
    for (const [i, score] of a.individual.entries()) {
      if (score !== b.individual[i]) return b.individual[i] - score;
    }
    return abyssGroups.indexOf(a.group) - abyssGroups.indexOf(b.group);
  });
  const life = Object.fromEntries(standings.flatMap(({ group }, rank) =>
    selection.groups[group].map(id => [id, rank === 0 ? 2 : rank === 1 && points(id) >= 4 ? 1 : 0])));
  return { standings: standings.map(({ group, points }) => ({ group, points })), life };
}
