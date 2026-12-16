import { selectDueRounds, selectRound } from './duel-rules.ts';
import { handleOperations, pruneOperations, type OpsDatabase, type Snapshot } from './operations.ts';
import { commitRound, publicationRevision, publishedHistory, publishedRound } from './publication.ts';
import { iceHuntGw, iceHuntTargets, type IceHuntScores, type IceHuntPosition } from '../../../shared/ice-hunt.ts';

interface KVNamespace {
  get<T>(key: string, type: "json"): Promise<T | null>;
  put(key: string, value: string): Promise<void>;
}

interface ScheduledController {
  scheduledTime: number;
  cron: string;
}

interface Env {
  FPL_CACHE: KVNamespace;
  LEAGUE_ID: string;
  ALLOWED_ORIGINS?: string;
  ADMIN_TOKEN?: string;
  OPS_DB?: OpsDatabase;
  SESSION_SECRET?: string;
  ADMIN_PASSWORD_HASH?: string;
  OPS_PROXY_SECRET?: string;
}

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

type FplEvent = {
  id: number;
  name: string;
  deadline_time: string;
  is_current: boolean;
  is_next: boolean;
  finished: boolean;
  data_checked?: boolean;
};

type Bootstrap = {
  events: FplEvent[];
  elements: Array<{ id: number; web_name: string; team: number }>;
};

type LeagueMember = {
  entryId: number;
  teamName: string;
};

type PickRecord = {
  captainId: number;
  viceCaptainId: number;
  multiplier: number;
};

type PlayerLiveStats = {
  total_points: number;
  minutes: number;
};

type FplFixture = {
  team_h: number;
  team_a: number;
  started: boolean;
  finished: boolean;
  finished_provisional: boolean;
};

type CaptainStatus = "not_started" | "playing" | "finished";

type PicksDocument = {
  gw: number;
  checkedEntryIds: number[];
  picksByEntry: Record<string, PickRecord | null>;
  updatedAt: string;
  completedAt?: string;
};

type CachedValue<T> = {
  value: T;
  cachedAt: string;
};

const FPL_ORIGIN = "https://fantasy.premierleague.com/api";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };
const PICKS_BATCH_SIZE = 40;
const CAPTAIN_RESOLUTION_VERSION = 2;

const worker = {
  async fetch(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
    const url = new URL(request.url);
    const operationsResponse = await handleOperations(request, env);
    if (operationsResponse) return operationsResponse;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    try {
      if (url.pathname === "/api/health") {
        return json({ ok: true, service: "penguin-cup-fpl-api" }, request, env, 30);
      }

      if (url.pathname === "/api/league") {
        const roster = await env.FPL_CACHE.get<LeagueMember[]>("league:roster", "json");
        if (!roster) {
          return json({ ready: false, message: "联赛名单正在首次同步" }, request, env, 5, 202);
        }
        return json({ ready: true, leagueId: Number(env.LEAGUE_ID), teams: roster }, request, env, 300);
      }

      if (url.pathname === "/api/history") {
        const [history, deadlines] = await Promise.all([getSnapshotHistory(env), getSeasonDeadlines(env)]);
        return json({ ready: history.length > 0, snapshots: history, deadlines }, request, env, 60);
      }

      const gwMatch = url.pathname.match(/^\/api\/gw\/(\d{1,2})$/);
      if (gwMatch) {
        const gw = Number(gwMatch[1]);
        const snapshot = await publishedRound(env, gw);
        if (!snapshot) {
          return json({ ready: false, gw, message: "该周数据尚未发布" }, request, env, 5, 202);
        }
        return json(snapshot, request, env, 60);
      }

      if (url.pathname === "/api/status") {
        const status = await env.FPL_CACHE.get("sync:status", "json");
        return json(status ?? { ready: false }, request, env, 5);
      }

      if (url.pathname === "/api/refresh" && request.method === "POST") {
        const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
        if (!env.ADMIN_TOKEN || token !== env.ADMIN_TOKEN) {
          return json({ error: "Unauthorized" }, request, env, 0, 401);
        }
        ctx.waitUntil(publishDailySnapshot(env));
        return json({ accepted: true }, request, env, 0, 202);
      }

      return json({ error: "Not found" }, request, env, 0, 404);
    } catch (error) {
      return json(
        { error: "Worker request failed", detail: error instanceof Error ? error.message : String(error) },
        request,
        env,
        0,
        500,
      );
    }
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContextLike): Promise<void> {
    if (controller.cron === "30 23 * * *") {
      ctx.waitUntil(publishDailySnapshot(env, undefined, controller.scheduledTime).then(() => pruneOperations(env)));
      return;
    }
    ctx.waitUntil(captureDueCaptainPicks(env, controller.scheduledTime));
  },
};

export default worker;

async function captureDueCaptainPicks(env: Env, scheduledTime = Date.now()): Promise<void> {
  const cachedBootstrap = await env.FPL_CACHE.get<CachedValue<Bootstrap>>("fpl:bootstrap", "json");
  const bootstrap = cachedBootstrap?.value
    ?? await cachedFetch<Bootstrap>(env, "fpl:bootstrap", "/bootstrap-static/", 6 * 60 * 60);
  const roster = await getRoster(env);
  const captureTarget = await selectCaptureTarget(env, bootstrap.events, roster, scheduledTime);
  if (!captureTarget) { await selectDueRounds(env, scheduledTime); return; }

  const { event } = captureTarget;
  let { picksDocument } = captureTarget;
  if (picksDocument.completedAt) delete picksDocument.completedAt;
  picksDocument = await syncPicksBatch(env, event.id, roster, picksDocument);
  await selectDueRounds(env, scheduledTime);
  const picksChecked = countCheckedRosterEntries(picksDocument, roster);
  const completed = isPicksCompleteForRoster(picksDocument, roster);
  await env.FPL_CACHE.put(
    "sync:status",
    JSON.stringify({
      state: completed ? "picks_ready" : "capturing_picks",
      gw: event.id,
      picksChecked,
      teams: roster.length,
      completed,
      picksCapturedAt: picksDocument.completedAt ?? null,
      updatedAt: new Date().toISOString(),
    }),
  );
}

async function publishDailySnapshot(env: Env, requestedGw?: number, now = Date.now()): Promise<void> {
  const startedAt = new Date().toISOString();
  const previousStatus = await env.FPL_CACHE.get<Record<string, unknown>>("sync:status", "json");
  await env.FPL_CACHE.put("sync:status", JSON.stringify({ ...previousStatus, state: "running", startedAt }));

  try {
    const bootstrap = requestedGw === undefined
      ? await fetchFpl<Bootstrap>('/bootstrap-static/')
      : await cachedFetch<Bootstrap>(env, "fpl:bootstrap", "/bootstrap-static/", 6 * 60 * 60);
    if (requestedGw === undefined) await env.FPL_CACHE.put('fpl:bootstrap', JSON.stringify({ value: bootstrap, cachedAt: new Date().toISOString() }));
    const roster = await getRoster(env);
    const event = requestedGw
      ? bootstrap.events.find((item) => item.id === requestedGw)
      : selectLatestPassedEvent(bootstrap.events, now);

    if (!event) {
      throw new Error("No relevant FPL event found");
    }

    if (requestedGw === undefined) {
      // Completed second-stage rounds with valid duels must still observe score corrections at 07:30.
      const duelRounds = new Set(env.OPS_DB
        ? (await env.OPS_DB.prepare('SELECT DISTINCT gw FROM duels WHERE deleted_at IS NULL AND gw BETWEEN 9 AND 20').all<{ gw: number }>()).results.map(row => row.gw)
        : []);
      const passedEvents = bootstrap.events
        .filter((item) => item.id !== event.id && now >= Date.parse(item.deadline_time))
        .sort((left, right) => left.id - right.id);
      for (const passedEvent of passedEvents) {
        try {
          const existingSnapshot = await env.FPL_CACHE.get<{ captainResolutionVersion?: number; finished?: boolean; officialFinalized?: boolean }>(`snapshot:gw:${passedEvent.id}`, "json");
          const huntNeedsSettlement = passedEvent.id === iceHuntGw && !(await publishedRound(env, iceHuntGw))?.iceHuntLife;
          if (!huntNeedsSettlement && existingSnapshot?.captainResolutionVersion === CAPTAIN_RESOLUTION_VERSION && existingSnapshot.finished && (passedEvent.id < 9 || existingSnapshot.officialFinalized === true) && !duelRounds.has(passedEvent.id)) continue;
          const backfillPicks = await getPicksDocument(env, passedEvent.id);
          if (isPicksCompleteForRoster(backfillPicks, roster)) {
            await publishDailySnapshot(env, passedEvent.id, now);
          }
        } catch (error) {
          // A historical FPL outage must not prevent publication/settlement of ready rounds.
          console.error('Historical snapshot refresh failed', passedEvent.id, error instanceof Error ? error.message : 'unknown');
        }
      }
    }


    // Capture the expected committed version before fetching scores; overlapping stale work must fail closed.
    const expectedRevision = await publicationRevision(env, event.id);

    const deadlineHasPassed = now >= Date.parse(event.deadline_time);
    const picksDocument = await getPicksDocument(env, event.id);
    const picksChecked = countCheckedRosterEntries(picksDocument, roster);
    if (!picksDocument.completedAt || !isPicksCompleteForRoster(picksDocument, roster)) {
      await env.FPL_CACHE.put(
        "sync:status",
        JSON.stringify({
          state: "waiting_for_picks",
          gw: event.id,
          picksChecked,
          teams: roster.length,
          completed: false,
          updatedAt: new Date().toISOString(),
        }),
      );
      return;
    }

    const [live, fixtures] = deadlineHasPassed
      ? await Promise.all([
          fetchFpl<{ elements: Array<{ id: number; stats: PlayerLiveStats }> }>(`/event/${event.id}/live/`),
          fetchFpl<FplFixture[]>(`/fixtures/?event=${event.id}`),
        ])
      : [{ elements: [] }, []] as [{ elements: Array<{ id: number; stats: PlayerLiveStats }> }, FplFixture[]];

    const playerNames = Object.fromEntries(bootstrap.elements.map((player) => [player.id, player.web_name]));
    const playerTeams = Object.fromEntries(bootstrap.elements.map((player) => [player.id, player.team]));
    const liveStats = Object.fromEntries(live.elements.map((player) => [player.id, player.stats]));
    const validPicks = roster
      .map((member) => picksDocument.picksByEntry[member.entryId] ?? null)
      .filter((pick): pick is PickRecord => Boolean(pick));
    const captainCounts = validPicks.reduce<Record<string, number>>((counts, pick) => {
      counts[pick.captainId] = (counts[pick.captainId] ?? 0) + 1;
      return counts;
    }, {});
    const denominator = validPicks.length;

    const teams = roster.map((member) => {
      const pick = picksDocument.picksByEntry[member.entryId] ?? null;
      const captainPickRate = pick && denominator > 0
        ? Number((((captainCounts[pick.captainId] ?? 0) / denominator) * 100).toFixed(1))
        : null;
      const resolution = pick
        ? resolveCaptainResult(pick, playerNames, playerTeams, liveStats, fixtures)
        : null;

      return {
        ...member,
        captainId: pick?.captainId ?? null,
        captainName: pick ? playerNames[pick.captainId] ?? `Player ${pick.captainId}` : null,
        viceCaptainId: pick?.viceCaptainId ?? null,
        viceCaptainName: pick ? playerNames[pick.viceCaptainId] ?? `Player ${pick.viceCaptainId}` : null,
        scoringCaptainId: resolution?.scoringCaptainId ?? null,
        scoringCaptainName: resolution?.scoringCaptainName ?? null,
        captainPoints: resolution?.points ?? 0,
        originalCaptainPoints: resolution?.originalCaptainPoints ?? 0,
        captainStatus: resolution?.status ?? "finished",
        originalCaptainStatus: resolution?.originalCaptainStatus ?? "finished",
        usedViceCaptain: resolution?.usedViceCaptain ?? false,
        captainPickRate,
      };
    });

    const iceHuntScores: IceHuntScores = {};
    if (event.id === iceHuntGw && deadlineHasPassed) {
      for (const position of Object.keys(iceHuntTargets) as IceHuntPosition[]) {
        const { playerId } = iceHuntTargets[position];
        const stats = liveStats[playerId];
        if (stats && fixtureStatusForPlayer(playerId, playerTeams, fixtures) !== 'not_started') {
          iceHuntScores[position] = stats.total_points;
        }
      }
    }
    const completed = isPicksCompleteForRoster(picksDocument, roster);
    const snapshot = {
      ready: deadlineHasPassed && denominator > 0,
      leagueId: Number(env.LEAGUE_ID),
      gw: event.id,
      eventName: event.name,
      deadlineTime: event.deadline_time,
      deadlineHasPassed,
      captainResolutionVersion: CAPTAIN_RESOLUTION_VERSION,
      finished: fixtures.length > 0 && fixtures.every(fixture => fixture.finished || fixture.finished_provisional),
      officialFinalized: event.finished === true && event.data_checked === true,
      picksSync: {
        checked: picksChecked,
        total: roster.length,
        valid: denominator,
        completed,
        capturedAt: picksDocument.completedAt,
      },
      pointsDefinition: "原队长完赛且未出场时改用已出场副队长的基础分；不计算队长双倍或三倍倍率",
      captainPickRateDefinition: "本联赛中选择该球员为当周队长的有效队伍数 / 本联赛当周可读取队长选择的队伍数",
      teams,
      ...(event.id === iceHuntGw ? { iceHuntScores } : {}),
      updatedAt: new Date().toISOString(),
    };

    // Commit the public snapshot and its matching duel results together.
    await selectRound(env, event.id, now);
    const publishedSnapshot = await commitRound(env, snapshot, expectedRevision);
    if (env.OPS_DB) {
      // Compatibility mirror only. Public APIs and challenge rights use the atomic D1 commit.
      try { await env.FPL_CACHE.put(`snapshot:gw:${event.id}`, JSON.stringify(publishedSnapshot)); }
      catch { console.error('Snapshot mirror failed', event.id); }
    } else {
      await env.FPL_CACHE.put(`snapshot:gw:${event.id}`, JSON.stringify(publishedSnapshot));
      const history = await getSnapshotHistory(env);
      await env.FPL_CACHE.put('snapshot:history', JSON.stringify([...history.filter(item => item.gw !== event.id), publishedSnapshot].sort((a, b) => a.gw - b.gw)));
    }


    await env.FPL_CACHE.put(
      "sync:status",
      JSON.stringify({
        state: "ready",
        gw: event.id,
        picksChecked,
        teams: roster.length,
        completed,
        updatedAt: new Date().toISOString(),
      }),
    );
  } catch (error) {
    await env.FPL_CACHE.put(
      "sync:status",
      JSON.stringify({
        state: "error",
        startedAt,
        updatedAt: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    throw error;
  }
}

async function getSnapshotHistory(env: Env): Promise<Array<{ gw: number } & Record<string, unknown>>> {
  const history = await publishedHistory(env);
  if (history.length) return history as Array<Snapshot & Record<string, unknown>>;

  const status = await env.FPL_CACHE.get<{ gw?: number }>("sync:status", "json");
  if (!status?.gw) return [];
  const current = await publishedRound(env, status.gw);
  return current ? [current as Snapshot & Record<string, unknown>] : [];
}

async function getSeasonDeadlines(env: Env): Promise<Array<{ gw: number; deadlineTime: string }>> {
  const cached = await env.FPL_CACHE.get<CachedValue<Bootstrap>>("fpl:bootstrap", "json");
  const bootstrap = cached?.value ?? await cachedFetch<Bootstrap>(env, "fpl:bootstrap", "/bootstrap-static/", 6 * 60 * 60);
  return bootstrap.events.map((event) => ({ gw: event.id, deadlineTime: event.deadline_time }));
}

async function getRoster(env: Env): Promise<LeagueMember[]> {
  const key = "league:roster:cached";
  const cached = await env.FPL_CACHE.get<CachedValue<LeagueMember[]>>(key, "json");
  if (cached && Date.now() - Date.parse(cached.cachedAt) < 6 * 60 * 60 * 1000) {
    return cached.value;
  }

  const members = new Map<number, LeagueMember>();
  for (let page = 1; page <= 20; page += 1) {
    const payload = await fetchFpl<{
      standings?: { results?: Array<Record<string, unknown>>; has_next?: boolean };
      new_entries?: { results?: Array<Record<string, unknown>>; has_next?: boolean };
    }>(`/leagues-classic/${env.LEAGUE_ID}/standings/?page_new_entries=${page}&page_standings=${page}&phase=1`);

    const groups = [payload.standings, payload.new_entries];
    for (const group of groups) {
      for (const row of group?.results ?? []) {
        const entryId = Number(row.entry ?? row.id);
        const teamName = String(row.entry_name ?? row.name ?? `Team ${entryId}`);
        if (Number.isFinite(entryId)) members.set(entryId, { entryId, teamName });
      }
    }

    if (!groups.some((group) => group?.has_next)) break;
  }

  const roster = [...members.values()];
  await env.FPL_CACHE.put(key, JSON.stringify({ value: roster, cachedAt: new Date().toISOString() }));
  await env.FPL_CACHE.put("league:roster", JSON.stringify(roster));
  return roster;
}

async function getPicksDocument(env: Env, gw: number): Promise<PicksDocument> {
  return (
    (await env.FPL_CACHE.get<PicksDocument>(`picks:gw:${gw}`, "json")) ?? {
      gw,
      checkedEntryIds: [],
      picksByEntry: {},
      updatedAt: new Date(0).toISOString(),
    }
  );
}

async function syncPicksBatch(
  env: Env,
  gw: number,
  roster: LeagueMember[],
  document: PicksDocument,
): Promise<PicksDocument> {
  const checked = new Set(document.checkedEntryIds);
  const pending = roster
    .filter((member) => !checked.has(member.entryId) || needsViceCaptainMigration(document.picksByEntry[member.entryId]))
    .slice(0, PICKS_BATCH_SIZE);
  if (pending.length === 0) {
    if (isPicksCompleteForRoster(document, roster) && !document.completedAt) {
      document.updatedAt = new Date().toISOString();
      document.completedAt = document.updatedAt;
      await env.FPL_CACHE.put(`picks:gw:${gw}`, JSON.stringify(document));
    }
    return document;
  }

  const results = await mapWithConcurrency(pending, 6, async (member) => {
    try {
      const payload = await fetchFpl<{
        picks: Array<{ element: number; multiplier: number; is_captain: boolean; is_vice_captain: boolean }>;
      }>(`/entry/${member.entryId}/event/${gw}/picks/`);
      const captain = payload.picks.find((pick) => pick.is_captain);
      const viceCaptain = payload.picks.find((pick) => pick.is_vice_captain);
      return {
        entryId: member.entryId,
        pick: captain && viceCaptain
          ? { captainId: captain.element, viceCaptainId: viceCaptain.element, multiplier: captain.multiplier }
          : null,
      };
    } catch (error) {
      if (error instanceof FplHttpError && error.status === 404) {
        return { entryId: member.entryId, pick: null };
      }
      throw error;
    }
  });

  for (const result of results) {
    checked.add(result.entryId);
    document.picksByEntry[result.entryId] = result.pick;
  }
  document.checkedEntryIds = [...checked];
  document.updatedAt = new Date().toISOString();
  if (isPicksCompleteForRoster(document, roster)) document.completedAt = document.updatedAt;
  await env.FPL_CACHE.put(`picks:gw:${gw}`, JSON.stringify(document));
  return document;
}

function countCheckedRosterEntries(document: PicksDocument, roster: LeagueMember[]): number {
  const checked = new Set(document.checkedEntryIds);
  return roster.reduce((total, member) => total + Number(checked.has(member.entryId)), 0);
}

function isPicksCompleteForRoster(document: PicksDocument, roster: LeagueMember[]): boolean {
  const checked = new Set(document.checkedEntryIds);
  return roster.length > 0 && roster.every((member) => (
    checked.has(member.entryId) && !needsViceCaptainMigration(document.picksByEntry[member.entryId])
  ));
}

function needsViceCaptainMigration(pick: PickRecord | null | undefined): boolean {
  return Boolean(pick && !Number.isFinite(pick.viceCaptainId));
}

function fixtureStatusForPlayer(
  playerId: number,
  playerTeams: Record<string, number>,
  fixtures: FplFixture[],
): CaptainStatus {
  const teamId = playerTeams[playerId];
  const playerFixtures = fixtures.filter((item) => item.team_h === teamId || item.team_a === teamId);
  if (playerFixtures.length === 0 || playerFixtures.every((fixture) => !fixture.started)) return "not_started";
  return playerFixtures.every((fixture) => fixture.finished || fixture.finished_provisional) ? "finished" : "playing";
}

function resolveCaptainResult(
  pick: PickRecord,
  playerNames: Record<string, string>,
  playerTeams: Record<string, number>,
  liveStats: Record<string, PlayerLiveStats>,
  fixtures: FplFixture[],
): {
  scoringCaptainId: number;
  scoringCaptainName: string;
  points: number;
  originalCaptainPoints: number;
  status: CaptainStatus;
  originalCaptainStatus: CaptainStatus;
  usedViceCaptain: boolean;
} {
  const captainStats = liveStats[pick.captainId] ?? { total_points: 0, minutes: 0 };
  const originalCaptainStatus = fixtureStatusForPlayer(pick.captainId, playerTeams, fixtures);
  const captainName = playerNames[pick.captainId] ?? `Player ${pick.captainId}`;

  if (originalCaptainStatus !== "finished" || captainStats.minutes > 0) {
    return {
      scoringCaptainId: pick.captainId,
      scoringCaptainName: captainName,
      points: Number(captainStats.total_points ?? 0),
      originalCaptainPoints: Number(captainStats.total_points ?? 0),
      status: originalCaptainStatus,
      originalCaptainStatus,
      usedViceCaptain: false,
    };
  }

  const viceStats = liveStats[pick.viceCaptainId] ?? { total_points: 0, minutes: 0 };
  const viceStatus = fixtureStatusForPlayer(pick.viceCaptainId, playerTeams, fixtures);
  const viceCanStillScore = viceStatus !== "finished" || viceStats.minutes > 0;
  if (viceCanStillScore) {
    return {
      scoringCaptainId: pick.viceCaptainId,
      scoringCaptainName: playerNames[pick.viceCaptainId] ?? `Player ${pick.viceCaptainId}`,
      points: Number(viceStats.total_points ?? 0),
      originalCaptainPoints: Number(captainStats.total_points ?? 0),
      status: viceStatus,
      originalCaptainStatus,
      usedViceCaptain: true,
    };
  }

  return {
    scoringCaptainId: pick.captainId,
    scoringCaptainName: captainName,
    points: 0,
    originalCaptainPoints: Number(captainStats.total_points ?? 0),
    status: "finished",
    originalCaptainStatus,
    usedViceCaptain: false,
  };
}

async function selectCaptureTarget(
  env: Env,
  events: FplEvent[],
  roster: LeagueMember[],
  now: number,
): Promise<{ event: FplEvent; picksDocument: PicksDocument } | undefined> {
  const captureDelayMs = 90 * 60 * 1000;
  const dueEvents = events
    .filter((event) => Date.parse(event.deadline_time) + captureDelayMs <= now)
    .sort((left, right) => right.id - left.id);

  for (const event of dueEvents) {
    const picksDocument = await getPicksDocument(env, event.id);
    if (!isPicksCompleteForRoster(picksDocument, roster)) return { event, picksDocument };
  }

  return undefined;
}

async function cachedFetch<T>(env: Env, key: string, path: string, ttlSeconds: number): Promise<T> {
  const cached = await env.FPL_CACHE.get<CachedValue<T>>(key, "json");
  if (cached && Date.now() - Date.parse(cached.cachedAt) < ttlSeconds * 1000) return cached.value;
  const value = await fetchFpl<T>(path);
  await env.FPL_CACHE.put(key, JSON.stringify({ value, cachedAt: new Date().toISOString() }));
  return value;
}

async function fetchFpl<T>(path: string): Promise<T> {
  const response = await fetch(`${FPL_ORIGIN}${path}`, {
    headers: {
      accept: "application/json",
      "user-agent": "PenguinCup/1.0 (+https://example.com)",
    },
  });
  if (!response.ok) throw new FplHttpError(response.status, `${path}: ${response.status}`);
  return response.json() as Promise<T>;
}

class FplHttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function selectLatestPassedEvent(events: FplEvent[], now: number): FplEvent | undefined {
  return events
    .filter((event) => Date.parse(event.deadline_time) <= now)
    .sort((left, right) => left.id - right.id)
    .at(-1);
}

function selectLatestCaptureEvent(events: FplEvent[], now: number): FplEvent | undefined {
  const captureDelayMs = 90 * 60 * 1000;
  return events
    .filter((event) => Date.parse(event.deadline_time) + captureDelayMs <= now)
    .sort((left, right) => left.id - right.id)
    .at(-1);
}

export {
  captureDueCaptainPicks,
  countCheckedRosterEntries,
  isPicksCompleteForRoster,
  publishDailySnapshot,
  resolveCaptainResult,
  selectLatestCaptureEvent,
  selectLatestPassedEvent,
};

async function mapWithConcurrency<T, U>(items: T[], concurrency: number, mapper: (item: T) => Promise<U>): Promise<U[]> {
  const results: U[] = new Array(items.length);
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await mapper(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

function json(
  data: unknown,
  request: Request,
  env: Env,
  maxAge: number,
  status = 200,
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...JSON_HEADERS,
      ...corsHeaders(request, env),
      "cache-control": `public, max-age=${maxAge}, s-maxage=${Math.max(maxAge, 60)}`,
    },
  });
}

function corsHeaders(request: Request, env: Env): Record<string, string> {
  const origin = request.headers.get("origin") ?? "";
  const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  const allowOrigin = allowed.includes("*") || allowed.includes(origin) ? origin || "*" : allowed[0] ?? "null";
  return {
    "access-control-allow-origin": allowOrigin,
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "Authorization,Content-Type",
    vary: "Origin",
  };
}
