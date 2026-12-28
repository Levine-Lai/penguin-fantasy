import { iceHuntGw, type IceHuntLife } from './ice-hunt.ts';
import { abyssGw, abyssLife, type AbyssResult } from './abyss-expedition.ts';
import { resurrectionLife, type ResurrectionResult } from './resurrection.ts';

export type HealthRound = {
  gw: number; finished?: boolean; officialFinalized?: boolean;
  teams: Array<{ entryId: number; captainPoints: number; captainName?: string | null; captainPickRate?: number | null }>;
  duelResults?: Array<{ id: string; challenger_id: number; target_id: number; challenger_delta: number | null; target_delta: number | null; settled_at: string | null }>;
  resurrection?: ResurrectionResult;
  abyssResult?: AbyssResult;
  iceHuntLife?: IceHuntLife;
};

export function captainLife(gw: number, points: number, rate: number | null | undefined): number {
  if (gw <= 8) return points >= 10 ? (rate != null && rate < 10 ? 2 : 1) : 0;
  if (gw > 34) return 0;
  if (points >= 10) return 1;
  return gw !== abyssGw && points <= 3 ? -1 : 0;
}

// Corrections and deletions re-derive life from the published rounds in order.
export function playerHealth(history: HealthRound[], entryId: number, removed: ReadonlySet<string> = new Set()) {
  let hp = 1;
  let eliminatedGw: number | null = null;
  for (const round of [...history].sort((a, b) => a.gw - b.gw)) {
    if (round.gw >= 9 && (!round.finished || !round.officialFinalized)) continue;
    const special = round.gw === 12 ? resurrectionLife(round.resurrection, entryId) : null;
    if (special !== null) {
      if (round.resurrection!.abyss.includes(entryId)) {
        hp = special;
        eliminatedGw = hp > 0 ? null : eliminatedGw ?? round.gw;
      } else if (hp > 0) {
        hp = Math.max(0, hp + special);
        if (hp === 0) eliminatedGw = round.gw;
      }
      continue;
    }
    if (hp === 0) {
      if (round.gw === abyssGw) hp = abyssLife(round.abyssResult, entryId) ?? 0;
      if (hp > 0) eliminatedGw = null;
      continue;
    }
    const team = round.teams.find(item => item.entryId === entryId);
    if (!team || team.captainName === null) continue;
    const regular = captainLife(round.gw, team.captainPoints, team.captainPickRate);
    const duel = round.duelResults?.find(row => row.settled_at && !removed.has(row.id) && (row.challenger_id === entryId || row.target_id === entryId));
    const delta = duel ? (duel.challenger_id === entryId ? duel.challenger_delta : duel.target_delta) ?? 0 : 0;
    const hunt = round.gw === iceHuntGw ? round.iceHuntLife?.[entryId] ?? 0 : 0;
    hp = Math.max(0, hp + regular + (round.gw === abyssGw ? Math.max(0, delta) : delta) + hunt);
    if (round.gw >= 9 && hp === 0) eliminatedGw = round.gw;
  }
  return { hp, eliminated: hp === 0, eliminatedGw };
}
