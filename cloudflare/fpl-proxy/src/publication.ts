import { abyssGw } from '../../../shared/abyss-expedition.ts';
import { selectAbyssGroups, settleAbyss } from './abyss-expedition.ts';
import { selectRound } from './duel-rules.ts';
import type { Duel, OpsEnv, OpsStatement, Snapshot } from './operations.ts';
import { iceHuntBonus, iceHuntGw, type IceHuntLife, type IceHuntPosition } from '../../../shared/ice-hunt.ts';
import { playerHealth } from '../../../shared/player-health.ts';
import { selectResurrection, settleResurrection } from './resurrection.ts';

export class PublicationConflict extends Error {
  constructor(gw: number) { super(`GW${gw} publication changed while scores were being fetched`); }
}

export async function publicationRevision(env: OpsEnv, gw: number): Promise<number> {
  if (!env.OPS_DB) return 0;
  return (await env.OPS_DB.prepare('SELECT revision FROM published_rounds WHERE gw=?').bind(gw).first<{ revision: number }>())?.revision ?? 0;
}

export async function publishedHistory(env: OpsEnv): Promise<Snapshot[]> {
  const legacy = await env.FPL_CACHE.get<Snapshot[]>('snapshot:history', 'json') ?? [];
  if (!env.OPS_DB) return legacy;
  const rows = await env.OPS_DB.prepare('SELECT snapshot FROM published_rounds ORDER BY gw').all<{ snapshot: string }>();
  const merged = new Map(legacy.map(snapshot => [snapshot.gw, snapshot]));
  for (const row of rows.results) { const snapshot = JSON.parse(row.snapshot) as Snapshot; merged.set(snapshot.gw, snapshot); }
  return [...merged.values()].sort((a, b) => a.gw - b.gw);
}

export async function publishedRound(env: OpsEnv, gw: number): Promise<Snapshot | null> {
  const row = env.OPS_DB ? await env.OPS_DB.prepare('SELECT snapshot FROM published_rounds WHERE gw=?').bind(gw).first<{ snapshot: string }>() : null;
  return row ? JSON.parse(row.snapshot) as Snapshot : env.FPL_CACHE.get<Snapshot>(`snapshot:gw:${gw}`, 'json');
}

// One D1 transaction commits frozen scores, matching outcomes, and the rights derived from them.
export async function commitRound(env: OpsEnv, snapshot: Snapshot, expectedRevision: number): Promise<Snapshot> {
  const db = env.OPS_DB;
  if (!db) return { ...snapshot, duelResults: [] };
  await selectRound(env, snapshot.gw);
  const rows = await db.prepare("SELECT * FROM duels WHERE gw=? AND deleted_at IS NULL AND selection_status='selected' ORDER BY created_at,rowid").bind(snapshot.gw).all<Duel>();
  const scores = new Map(snapshot.teams.map(team => [team.entryId, team.captainPoints]));
  const statements: OpsStatement[] = [];
  const results: Duel[] = [];
  const revisionGuard = 'COALESCE((SELECT revision FROM published_rounds WHERE gw=?),0)=?';
  const now = new Date().toISOString();
  for (const row of rows.results) {
    if (snapshot.gw < 9 || snapshot.gw > 20 || !snapshot.finished || !snapshot.officialFinalized) continue;
    const left = scores.get(row.challenger_id), right = scores.get(row.target_id);
    if (left === undefined || right === undefined) continue;
    const delta = Math.sign(left - right);
    const challengerDelta = snapshot.gw === abyssGw ? Math.max(0, delta) : delta;
    const targetDelta = snapshot.gw === abyssGw ? Math.max(0, -delta) : -delta;
    const changed = row.challenger_score !== left || row.target_score !== right || row.challenger_delta !== challengerDelta || row.target_delta !== targetDelta || !row.settled_at;
    const settled = { ...row, settled_at: changed ? now : row.settled_at, challenger_score: left, target_score: right, challenger_delta: challengerDelta, target_delta: targetDelta };
    results.push(settled);
    if (!changed) continue;
    if (row.settled_at) statements.push(db.prepare(`INSERT INTO audit_log(id,action,target,detail,created_at)
      SELECT ?,'correct_duel',?,?,? WHERE ${revisionGuard} AND EXISTS(SELECT 1 FROM duels WHERE id=? AND deleted_at IS NULL)`)
      .bind(crypto.randomUUID(), row.id, JSON.stringify({ before: [row.challenger_score, row.target_score], after: [left, right] }), now, snapshot.gw, expectedRevision, row.id));
    statements.push(db.prepare(`UPDATE duels SET settled_at=?,challenger_score=?,target_score=?,challenger_delta=?,target_delta=?
      WHERE id=? AND deleted_at IS NULL AND ${revisionGuard}`)
      .bind(settled.settled_at, left, right, challengerDelta, targetDelta, row.id, snapshot.gw, expectedRevision));
  }
  const resurrection = snapshot.gw === 12 ? settleResurrection(await selectResurrection(env), snapshot) : undefined;
  const abyss = snapshot.gw === abyssGw ? await selectAbyssGroups(env) : null;
  const abyssResult = abyss?.selection ? settleAbyss(abyss.selection, snapshot) : undefined;
  let iceHuntLife: IceHuntLife | undefined;
  if (snapshot.gw === iceHuntGw && snapshot.finished && snapshot.officialFinalized && snapshot.iceHuntScores) {
    const choices = await db.prepare('SELECT entry_id, position FROM ice_hunt_choices WHERE gw=?')
      .bind(iceHuntGw).all<{ entry_id: number; position: IceHuntPosition }>();
    const teams = new Map(snapshot.teams.map(team => [team.entryId, team]));
    iceHuntLife = {};
    for (const { entry_id, position } of choices.results) {
      const team = teams.get(entry_id);
      const target = snapshot.iceHuntScores[position];
      if (team && team.captainName !== null && Number.isFinite(team.captainPoints) && target !== undefined) {
        iceHuntLife[entry_id] = iceHuntBonus(team.captainPoints, target);
      }
    }
  }
  const published = { ...snapshot, ...(iceHuntLife ? { iceHuntLife } : {}), ...(resurrection ? { resurrection } : {}), ...(abyssResult ? { abyssResult } : {}), duelResults: results, publicationRevision: expectedRevision + 1 };
  if (snapshot.finished && snapshot.officialFinalized && snapshot.gw >= 9) {
    const removedRows = (await db.prepare('SELECT id FROM duels WHERE deleted_at IS NOT NULL').all<{ id: string }>()).results;
    const removed = new Set(removedRows.map(row => row.id));
    // A corrected older round must respect a later finalized resurrection.
    const history = (await publishedHistory(env)).filter(round => round.gw !== snapshot.gw);
    const eliminated = snapshot.teams.filter(team => playerHealth([...history, published], team.entryId, removed).eliminated).map(team => team.entryId);
    // A newer round may have accepted a registration before this round settled.
    // Void it with the same publication, releasing its reserved challenge right.
    if (eliminated.length) {
      statements.push(db.prepare(`INSERT INTO audit_log(id,action,target,detail,created_at)
        SELECT lower(hex(randomblob(16))),'remove_duels',id,'参与玩家已淘汰，取消后续对阵',?
        FROM duels WHERE gw>? AND deleted_at IS NULL AND settled_at IS NULL
        AND (challenger_id IN (SELECT value FROM json_each(?)) OR target_id IN (SELECT value FROM json_each(?))) AND ${revisionGuard}`)
        .bind(now, snapshot.gw, JSON.stringify(eliminated), JSON.stringify(eliminated), snapshot.gw, expectedRevision));
      statements.push(db.prepare(`UPDATE duels SET deleted_at=?,delete_reason='参与玩家已淘汰，取消后续对阵'
        WHERE gw>? AND deleted_at IS NULL AND settled_at IS NULL
        AND (challenger_id IN (SELECT value FROM json_each(?)) OR target_id IN (SELECT value FROM json_each(?))) AND ${revisionGuard}`)
        .bind(now, snapshot.gw, JSON.stringify(eliminated), JSON.stringify(eliminated), snapshot.gw, expectedRevision));
    }
  }
  statements.push(db.prepare(`INSERT INTO published_rounds(gw,revision,snapshot,published_at)
    SELECT ?,?,?,? WHERE ${revisionGuard}
    ON CONFLICT(gw) DO UPDATE SET revision=excluded.revision,snapshot=excluded.snapshot,published_at=excluded.published_at`)
    .bind(snapshot.gw, expectedRevision + 1, JSON.stringify(published), now, snapshot.gw, expectedRevision));
  const committed = await db.batch(statements);
  if ((committed.at(-1) as { meta?: { changes?: number } })?.meta?.changes !== 1) throw new PublicationConflict(snapshot.gw);
  // Never re-read mutable duel scores here: these results came from exactly the committed input.
  return published;
}
