'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { chinaTime, loadCommunity, duelSelectionLabels, type Community, type DuelRecord } from '../operations-client';
import { createDuelClient, UncertainSubmission, type PlayerSession } from './duel-client';
import frame from '../test/arena.module.css';
import styles from './live-arena.module.css';
import dialog from '../components/dialog.module.css';
import heading from '../components/section-heading.module.css';
import { iceHuntFollowUpGw } from '../../shared/ice-hunt';
import { abyssGw } from '../../shared/abyss-expedition';
import AbyssExpeditionPanel, { type AbyssRound } from './abyss-expedition-panel';
import IceHuntPanel, { type HuntRound } from './ice-hunt-panel';
import ResurrectionPanel, { type ResurrectionCaptain } from './resurrection-panel';

type DuelCaptainRound = { gw: number; points: number; status?: 'not_started' | 'playing' | 'finished'; usedViceCaptain?: boolean };
export type DuelPlayer = { entryId: number; name: string; rank: number | null; hp: number; captainTotal: number; history?: DuelCaptainRound[] };

// Daily published captain scores are visible before the round is settled.
// Never use these provisional scores to derive health or duel outcomes.
export function duelCaptainScore(gw: number, settledScore: number | null, settledAt: string | null, history?: DuelCaptainRound[]): number | string {
  if (settledAt) return settledScore ?? '—';
  const captain = history?.find(round => round.gw === gw);
  return captain?.status === 'finished' ? captain.points : '—';
}
const siteBasePath = process.env.NEXT_PUBLIC_BASE_PATH ?? '';
const isFeatured = (name: string) => name === '企鹅' || name === 'SSU - Sakai Moka';

function ConfirmHealth({ hp }: { hp: number }) {
  return <span className={styles.confirmHealth} aria-label={`血量 ${hp}`}>
    <span>血量 {hp}</span>
    <span className={styles.confirmDrops} style={{ '--hp-columns': Math.max(1, Math.min(6, hp)) } as CSSProperties} aria-hidden="true">
      {Array.from({ length: hp }, (_, index) => <i className="blood-drop" key={index} />)}
    </span>
  </span>;
}

function DuelHealth({ hp }: { hp: number | undefined }) {
  return <div className={styles.duelHealth}>{hp === undefined ? <small>血量 —</small> : <ConfirmHealth hp={hp} />}</div>;
}

export default function LiveArena({ player, players, showResurrection, resurrectionCaptains, iceHunt, abyss }: {
  player: DuelPlayer | null; players: DuelPlayer[]; showResurrection: boolean; resurrectionCaptains: ReadonlyMap<number, ResurrectionCaptain>;
  abyss?: { deadline: string; now: number; round?: AbyssRound };
  iceHunt?: { deadline: string; now: number; round?: HuntRound };
}) {
  const [community, setCommunity] = useState<Community | null>(null);
  const [session, setSession] = useState<PlayerSession | null>(null);
  const [targetId, setTargetId] = useState('');
  const [search, setSearch] = useState('');
  const [duelFilter, setDuelFilter] = useState<'selected' | 'all'>('selected');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [failure, setFailure] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const pendingRecovery = useRef<{ entryId: number; gw: number } | null>(null);
  const errorDialog = useRef<HTMLDialogElement>(null);
  const failedReads = useRef(new Set<'public' | 'mine'>());
  const loadFailureShown = useRef(false);
  const recoverRead = useCallback((kind: 'public' | 'mine') => {
    failedReads.current.delete(kind);
    if (loadFailureShown.current && failedReads.current.size === 0) {
      loadFailureShown.current = false; setError(''); setFailure('');
    }
  }, []);
  const reportError = useCallback((reason: unknown, loadFailure = false) => {
    loadFailureShown.current = loadFailure;
    if (!(reason instanceof UncertainSubmission)) pendingRecovery.current = null;
    const detail = reason instanceof Error ? reason.message : '请求失败，请稍后再试';
    const message = /fetch|network|load failed/i.test(detail) ? '网络连接失败，请检查网络后重试' : /timed?\s*out|timeout|aborted/i.test(detail) ? '请求超时，请稍后再试' : detail;
    setError(message); setFailure(message);
  }, []);
  const [clock, setClock] = useState(() => Date.now());
  const [confirmation, setConfirmation] = useState<{ entryId: number; targetId: number; targetName: string; gw: number } | null>(null);
  const confirmDialog = useRef<HTMLDialogElement>(null);
  const modalOpen = Boolean(confirmation || failure);
  useEffect(() => {
    if (!modalOpen) return;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = overflow; };
  }, [modalOpen]);
  const submitting = useRef(false);
  const ranks = new Map(players.map((candidate, index) => [candidate.entryId, candidate.rank ?? index + 1]));
  const health = new Map(players.map(candidate => [candidate.entryId, candidate.hp]));
  const members = community?.members.length ? community.members : players.map(candidate => ({ entryId: candidate.entryId, teamName: candidate.name }));
  const identity = player?.entryId ?? null;
  const client = useMemo(() => identity ? createDuelClient(identity) : null, [identity]);
  const currentIdentity = useRef(identity);
  useEffect(() => { currentIdentity.current = identity; }, [identity]);
  const currentSession = session?.entryId === identity ? session : null;
  const mine = currentSession?.mine ?? null;
  const round = mine?.arena ?? community?.arena;
  const refreshMine = useCallback(async () => {
    if (!client) return;
    let own: PlayerSession;
    try { own = await client.read(); }
    catch (reason) { if (identity === currentIdentity.current) failedReads.current.add('mine'); throw reason; }
    if (own.entryId === currentIdentity.current) {
      recoverRead('mine');
      setSession(own); setUncertain(false);
      const pending = pendingRecovery.current;
      if (pending?.entryId === own.entryId) {
        pendingRecovery.current = null;
        setError(''); setFailure('');
        setMessage(own.mine.gw !== pending.gw ? '比赛周已变化，请重新选择。' : own.mine.submitted ? '报名已提交，不可修改。' : '未查到本轮有效报名，可重新选择后提交。');
      }
    }
    return own;
  }, [client, identity, recoverRead]);
  const reload = useCallback(async () => {
    // Registration depends on the signed personal status, not the public feed.
    // Start both reads, but never hold a ready player or a saved POST behind it.
    let publicFailure: unknown;
    const publicRead = loadCommunity().then(data => { recoverRead('public'); setCommunity(data); return data; }).catch(reason => { failedReads.current.add('public'); publicFailure = reason; return undefined; });
    const own = await refreshMine();
    const ownArena = own?.mine.arena;
    if (ownArena && (!ownArena.deadline || Date.now() < Date.parse(ownArena.deadline))) return;
    if (!await publicRead) throw publicFailure;
  }, [refreshMine, recoverRead]);
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(async () => {
      setTargetId(''); setSearch(''); setMessage(''); setError(''); setFailure(''); setConfirmation(null); setUncertain(false);
      pendingRecovery.current = null;
      failedReads.current.clear(); loadFailureShown.current = false;
      if (!identity) { setSession(null); await reload(); return; }
      if (active) await reload();
    }).catch(reason => { if (active) reportError(reason, true); });
    return () => { active = false; };
  }, [identity, reload, reportError]);
  useEffect(() => {
    if (!failure || !errorDialog.current) return;
    const dialog = errorDialog.current;
    dialog.showModal();
    return () => { dialog.close(); };
  }, [failure]);
  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 30000);
    return () => window.clearInterval(timer);
  }, []);
  const deadline = round?.deadline;
  const roundGw = round?.gw;
  const drawReady = community?.arena.gw === roundGw && community?.arena.selectionReady;
  useEffect(() => {
    if (!deadline || !roundGw || drawReady) return;
    const captureAt = Date.parse(deadline) + 90 * 60000;
    if (!Number.isFinite(captureAt)) return;
    let active = true;
    let timer: number | undefined;
    const check = async () => {
      if (!active) return;
      if (document.visibilityState === 'visible') {
        try {
          const data = await loadCommunity();
          if (!active) return;
          setCommunity(data);
          recoverRead('public');
          if (data.arena.gw === roundGw && data.arena.selectionReady) return;
        } catch { /* Preserve existing data; retry only this pending draw. */ }
      }
      if (active) timer = window.setTimeout(() => { void check(); }, 5 * 60000);
    };
    const delay = Math.max(1000, captureAt + 1000 - Date.now());
    if (delay <= 2147483000) timer = window.setTimeout(() => { void check(); }, delay);
    return () => { active = false; window.clearTimeout(timer); };
  }, [deadline, roundGw, drawReady, recoverRead]);
  useEffect(() => {
    const transitions = [round?.opensAt, round?.closesAt, round?.nextOpensAt, deadline];
    const next = transitions.filter((value): value is string => Boolean(value)).map(Date.parse).filter(time => time > Date.now()).sort((a, b) => a - b)[0];
    const delay = next - Date.now();
    if (!Number.isFinite(delay) || delay <= 0 || delay > 2147483000) return;
    const timer = window.setTimeout(() => { setClock(Date.now()); void reload().catch(() => {}); }, delay + 1000);
    return () => window.clearTimeout(timer);
  }, [clock, deadline, round?.opensAt, round?.closesAt, round?.nextOpensAt, reload]);
  useEffect(() => {
    let checkedAt = Date.now();
    const updated = (event: Event) => {
      setCommunity((event as CustomEvent<Community>).detail);
      recoverRead('public');
      void refreshMine().catch(() => {});
    };
    const visible = () => {
      if (document.visibilityState === 'visible' && Date.now() - checkedAt > 5 * 60000) {
        checkedAt = Date.now(); void reload().catch(() => {});
      }
    };
    window.addEventListener('penguin-community-updated', updated);
    document.addEventListener('visibilitychange', visible);
    return () => { window.removeEventListener('penguin-community-updated', updated); document.removeEventListener('visibilitychange', visible); };
  }, [refreshMine, reload, recoverRead]);
  useEffect(() => {
    const pending = pendingRecovery.current;
    if (!uncertain || !pending) return;
    let active = true;
    let attempt = 0;
    let timer: number;
    const delays = [15000, 30000, 60000];
    const check = async () => {
      try { await refreshMine(); }
      catch {
        if (!active || pendingRecovery.current !== pending) return;
        attempt++;
        if (attempt < delays.length) timer = window.setTimeout(() => { void check(); }, delays[attempt]);
        else {
          const detail = '暂无法核对报名结果，请稍后重新打开页面查看，请勿重复提交。';
          setError(detail); setFailure(detail);
        }
      }
    };
    timer = window.setTimeout(() => { void check(); }, delays[0]);
    return () => { active = false; window.clearTimeout(timer); };
  }, [uncertain, refreshMine]);
  useEffect(() => {
    const dialog = confirmDialog.current;
    if (!confirmation || !dialog) return;
    dialog.showModal();
    return () => { dialog.close(); };
  }, [confirmation]);
  const askConfirmation = (event: FormEvent) => {
    event.preventDefault();
    if (eliminated || !round || !mine || !client || busy || uncertain || mine.submitted || closed || mine.gw !== round.gw) return;
    const target = members.find(member => member.entryId === Number(targetId));
    if (!target || !identity) return;
    setConfirmation({ entryId: identity, targetId: target.entryId, targetName: target.teamName, gw: round.gw });
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (eliminated || !confirmation || confirmation.entryId !== identity || confirmation.gw !== round?.gw || !mine || mine.submitted || submitting.current || !client || uncertain) return;
    submitting.current = true;
    const submittedAs = identity;
    setBusy(true); setError(''); setMessage('');
    try {
      const accepted = await client.submit(confirmation);
      if (submittedAs === currentIdentity.current) { setSession(accepted); setTargetId(''); setMessage('报名已提交，不可修改。'); }
      void reload().catch(() => {});
    } catch (reason) {
      if (submittedAs === currentIdentity.current) {
        pendingRecovery.current = reason instanceof UncertainSubmission ? { entryId: confirmation.entryId, gw: confirmation.gw } : null;
        setConfirmation(null); setUncertain(reason instanceof UncertainSubmission); reportError(reason);
      }
      if (!(reason instanceof UncertainSubmission)) void reload().catch(() => {});
    } finally { submitting.current = false; setBusy(false); setConfirmation(null); }
  };
  const duelDeltaLabel = (gw: number, delta: number | null, score: number | null, opponent: number | null, settled: string | null) =>
    !settled || delta == null ? '未结算' : delta > 0 ? '+1 血' : delta < 0 ? '-1 血'
      : gw === abyssGw && score != null && opponent != null && score < opponent ? '0 血' : '平局';
  const revealed = Boolean(round?.deadline && clock >= Date.parse(round.deadline));
  const closed = !round?.open || revealed || Boolean(round.closesAt && clock >= Date.parse(round.closesAt));
  const eliminated = mine?.eliminated || player?.hp === 0;
  const locked = eliminated || busy || uncertain || closed || !mine || mine.resurrectionLocked || mine.gw !== round?.gw || mine.submitted || mine.remaining <= 0;
  const selectionLocked = eliminated || !player || busy || uncertain || Boolean(mine?.submitted);
  const query = search.trim().toLocaleLowerCase();
  const resurrectionParticipants = round?.gw === 12
    ? new Set(community?.resurrection?.registrations.filter(item => item.selection_status === 'selected' || item.selection_status === 'pending').map(item => item.entry_id))
    : new Set<number>();
  const candidates = members.filter(member => member.entryId !== identity && health.get(member.entryId) !== 0 && !resurrectionParticipants.has(member.entryId) && (
    !query || member.teamName.toLocaleLowerCase().includes(query) || String(member.entryId).includes(query)
  )).sort((left, right) => (ranks.get(left.entryId) ?? Number.MAX_SAFE_INTEGER) - (ranks.get(right.entryId) ?? Number.MAX_SAFE_INTEGER) || left.teamName.localeCompare(right.teamName, 'zh-CN'));
  const assets = { '--arena-frame-image': `url("${siteBasePath}/assets/leaderboard/ice-frame-complete.webp")`, '--score-slot-image': `url("${siteBasePath}/assets/leaderboard/score-slot.webp")`, '--pixel-heart-image': `url("${siteBasePath}/assets/leaderboard/pixel-heart.svg")` } as CSSProperties;
  const targetHealth = confirmation ? health.get(confirmation.targetId) ?? 0 : 0;
  const healthRows = Math.max(1, Math.ceil(Math.max(player?.hp ?? 0, targetHealth) / 6));
  const publicDuels = community?.duels.filter(duel => duel.gw === round?.gw) ?? [];
  const selectionReady = community?.arena.gw === round?.gw && community?.arena.selectionReady;
  const resultGw = revealed ? round?.gw : community?.previousRound?.gw;
  const resultDuels = revealed ? publicDuels : community?.previousRound?.duels ?? [];
  const allResultDuels = (revealed ? community?.allDuels : community?.previousRound?.allDuels) ?? resultDuels;
  const displayedDuels = (duelFilter === 'all' ? allResultDuels : resultDuels.filter(duel => duel.selection_status === undefined || duel.selection_status === 'selected')).slice().sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const renderDuels = (duels: DuelRecord[]) => {
    return duels.map(duel => {
          const reasons = { same_captain: '队长一致', overflow: '报名时间在后', missing_captain: '队长数据不可用', pending: '等待队长确认' };
          const reason = duel.selection_status && duel.selection_status !== 'selected' ? reasons[duel.selection_status] : null;
          const inactive = Boolean(reason && duel.selection_status !== 'pending');
          const challengerRound = players.find(candidate => candidate.entryId === duel.challenger_id)?.history?.find(history => history.gw === duel.gw);
          const targetRound = players.find(candidate => candidate.entryId === duel.target_id)?.history?.find(history => history.gw === duel.gw);
          const challengerScore = duelCaptainScore(duel.gw, duel.challenger_score, duel.settled_at, players.find(candidate => candidate.entryId === duel.challenger_id)?.history);
          const targetScore = duelCaptainScore(duel.gw, duel.target_score, duel.settled_at, players.find(candidate => candidate.entryId === duel.target_id)?.history);
          const scoreComparison = typeof challengerScore === 'number' && typeof targetScore === 'number' ? Math.sign(challengerScore - targetScore) : 0;
          return <article className={`${frame.duelCard} ${styles.duelCard} ${inactive ? styles.inactive : ""}`} key={duel.id} data-duel-id={duel.id} style={{ '--duel-health-rows': Math.max(1, Math.ceil(Math.max(health.get(duel.challenger_id) ?? 0, health.get(duel.target_id) ?? 0) / 6)) } as CSSProperties}>
          <header className={frame.duelCardHeader}><span>GW{duel.gw}</span><span>{chinaTime(duel.created_at)}</span></header>
          <div className={`${frame.combatants} ${styles.duelCombatants}`}><div className={`${frame.combatant} ${styles.duelParticipant}`}><small>挑战者</small><strong>{duel.challengerName}</strong><DuelHealth hp={health.get(duel.challenger_id)} /><b className={`${styles.duelCaptain} ${!challengerRound?.usedViceCaptain ? styles.activeCaptain : ''}`}>C {duel.challengerCaptain?.captainName ?? '—'}</b><small className={challengerRound?.usedViceCaptain ? styles.activeCaptain : undefined}>V {duel.challengerCaptain?.viceCaptainName ?? '—'}</small><em className={`${styles.captainScore} ${scoreComparison > 0 ? styles.resultGain : scoreComparison < 0 ? styles.resultLoss : styles.resultDraw}`} aria-label="队长基础分">{challengerScore}</em></div><div className={`${frame.versus} ${styles.duelVersus}`}>{inactive ? <span className={styles.inactiveStamp}>未生效</span> : "VS"}</div><div className={`${frame.combatant} ${styles.duelParticipant}`}><small>被挑战者</small><strong>{duel.targetName}</strong><DuelHealth hp={health.get(duel.target_id)} /><b className={`${styles.duelCaptain} ${!targetRound?.usedViceCaptain ? styles.activeCaptain : ''}`}>C {duel.targetCaptain?.captainName ?? '—'}</b><small className={targetRound?.usedViceCaptain ? styles.activeCaptain : undefined}>V {duel.targetCaptain?.viceCaptainName ?? '—'}</small><em className={`${styles.captainScore} ${scoreComparison < 0 ? styles.resultGain : scoreComparison > 0 ? styles.resultLoss : styles.resultDraw}`} aria-label="队长基础分">{targetScore}</em></div></div>
          <div className={`${frame.outcome} ${styles.duelOutcome} ${reason ? styles.excludedOutcome : ""}`}>{reason ? <strong className={styles.excludedReason}>{reason}</strong> : [<strong key="challenger" className={!duel.settled_at || duel.challenger_delta == null ? styles.resultPending : duel.challenger_delta! > 0 ? styles.resultGain : duel.challenger_delta! < 0 ? styles.resultLoss : styles.resultDraw}>{duelDeltaLabel(duel.gw, duel.challenger_delta, duel.challenger_score, duel.target_score, duel.settled_at)}</strong>,<strong key="target" className={!duel.settled_at || duel.target_delta == null ? styles.resultPending : duel.target_delta! > 0 ? styles.resultGain : duel.target_delta! < 0 ? styles.resultLoss : styles.resultDraw}>{duelDeltaLabel(duel.gw, duel.target_delta, duel.target_score, duel.challenger_score, duel.settled_at)}</strong>]}</div>
        </article>;
        });
  };
  const rankCell = (entryId: number) => {
    const rank = ranks.get(entryId) ?? players.length + members.findIndex(member => member.entryId === entryId) + 1;
    return <strong className={`rank-gem rank-gem-${rank <= 3 ? rank : 4}`} aria-label={`第 ${rank} 名`} style={rank <= 3 ? { '--rank-badge-image': `url("${siteBasePath}/assets/leaderboard/rank-${rank}-ice.webp")` } as CSSProperties : undefined}>{rank}</strong>;
  };
  const selectionHealth = (hp: number) => <span className={styles.selectionHealth} aria-label={`血量 ${hp}`}><b>{hp}</b><span aria-hidden="true">{Array.from({ length: hp }, (_, index) => <i className="blood-drop" key={index} />)}</span></span>;
  return <div className={frame.preview}>
    {abyss ? <AbyssExpeditionPanel key={identity ?? 'guest'} {...abyss} player={player} players={players} client={client} assets={assets} /> : null}
    {iceHunt && !(round?.gw === iceHuntFollowUpGw && !closed) ? <IceHuntPanel key={identity ?? 'guest'} {...iceHunt} client={client} assets={assets} /> : null}
    {showResurrection ? <ResurrectionPanel player={player} players={players} community={community} client={client} onRegistered={reload} assets={assets} captains={resurrectionCaptains} /> : null}
    <section className={`${frame.arena} ${styles.panel}`} style={assets} aria-label="正式决斗">
      <header className={`${heading.heading} ${styles.header}`}>
        <div><small>GW{round?.gw ?? 9}</small><div className={styles.titleRow}><h2>决斗选择</h2>{mine ? <div className={styles.remaining}><small>剩余主动挑战</small><div className={styles.energyMeter} role="meter" aria-label="剩余主动挑战次数" aria-valuemin={0} aria-valuemax={5} aria-valuenow={mine.remaining} aria-valuetext={`剩余 ${mine.remaining} / 5 次`}>{Array.from({ length: 5 }, (_, index) => <i className={index < mine.remaining ? styles.energyFilled : styles.energyEmpty} key={index} aria-hidden="true" />)}</div></div> : null}</div></div>
        {deadline ? <p className={styles.deadline}>DDL {chinaTime(deadline)}</p> : null}
      </header>
      {eliminated ? <p className={styles.muted}>已淘汰，不能再参与挑战。</p> : null}
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      {message ? <p className={styles.message} role="status">{message}</p> : null}
      <div className={styles.registration}>
        <div className={`rank-row ${styles.selectionRow} ${styles.selfRow}`} role="group" aria-label="我的决斗信息">
          {player ? <>{rankCell(player.entryId)}<span className={styles.selectionName}><strong className={isFeatured(player.name) ? styles.featured : undefined}>{player.name}</strong><small>FPL ID {player.entryId}</small></span>{selectionHealth(player.hp)}</> : <p className={styles.muted}>请先在右上角登录。</p>}
        </div>
        <form className={styles.form} onSubmit={askConfirmation}>
          <label className={styles.search} htmlFor="duel-search"><svg className={styles.searchIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m15.5 15.5 5 5" /></svg><span className={styles.srOnly}>搜索玩家名称/FPL ID</span><input id="duel-search" type="search" placeholder="搜索玩家名称/FPL ID" value={search} onChange={event => { setSearch(event.target.value); setTargetId(''); }} disabled={!player || busy || Boolean(mine?.submitted)} autoComplete="off" /></label>
          <div className={styles.selectionHead} aria-hidden="true"><span>阶位</span><span>玩家 ID</span><span>血量</span></div>
          <fieldset className={styles.fieldset} disabled={selectionLocked}><legend className={styles.srOnly}>选择挑战对象</legend><div className={styles.candidates}>
            {candidates.map(member => <label key={member.entryId} className={`rank-row ${styles.selectionRow} ${targetId === String(member.entryId) ? styles.selectedRow : ''}`}>
              <input className={styles.selectionRadio} type="radio" name="duel-target" value={member.entryId} checked={targetId === String(member.entryId)} onChange={event => setTargetId(event.target.value)} />
              {rankCell(member.entryId)}<span className={styles.selectionName}><strong className={isFeatured(member.teamName) ? styles.featured : undefined} title={member.teamName}>{member.teamName}</strong><small>FPL ID {member.entryId}</small></span>{selectionHealth(health.get(member.entryId) ?? 0)}
            </label>)}
            {!candidates.length ? <p className={frame.candidateEmpty}>{members.length ? '未找到玩家' : '玩家名单暂不可用，请刷新后重试'}</p> : null}
          </div></fieldset>
          {mine?.resurrectionLocked ? <p className={styles.muted}>已报名深渊复生，本轮普通决斗已锁定。</p>
            : mine?.submitted ? <div className={styles.submitted} role="status"><strong>已提交挑战：{mine.challenge?.targetName ?? '正在读取…'}</strong><small>{duelSelectionLabels[mine.selectionStatus ?? 'pending']}</small><p>提交后不可修改</p></div> : <button className={frame.challengeButton} disabled={locked || !targetId}><strong>{busy ? '正在提交…' : '确认发起决斗'}</strong></button>}
          {closed && round ? <p className={styles.muted}>{round.opensAt && clock < Date.parse(round.opensAt) ? `报名开放：${chinaTime(round.opensAt)}` : '报名未开放或已截止'}</p> : null}
        </form>
      </div>
    </section>
    {resultGw ? <section className={`${frame.arena} ${styles.panel} ${styles.resultsPanel}`} style={assets} aria-label={`GW${resultGw}决斗`}>
      <header className={`${heading.heading} ${styles.header}`}><div><small>GW{resultGw}</small><h2>决斗情况</h2></div><div className={styles.filters} role="group" aria-label="决斗显示范围"><button type="button" aria-pressed={duelFilter === 'selected'} onClick={() => setDuelFilter('selected')}>已生效</button><button type="button" aria-pressed={duelFilter === 'all'} onClick={() => setDuelFilter('all')}>全部</button></div></header>
      <div className={styles.duels}>{renderDuels(displayedDuels)}{!displayedDuels.length ? <p className={styles.muted}>{revealed && !selectionReady ? '正在确认队长与入选对阵。' : '本轮暂无对阵。'}</p> : null}</div>
    </section> : null}
    <dialog ref={confirmDialog} className={`${dialog.panel} ${dialog.native}`} style={assets} aria-labelledby="confirm-duel-title" aria-describedby="confirm-duel-note" onCancel={event => { if (busy) event.preventDefault(); else setConfirmation(null); }} onClick={event => { if (event.target === event.currentTarget && !busy) { const rect = event.currentTarget.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) setConfirmation(null); } }}>
      <form className={styles.confirmContent} onSubmit={submit}>
        <header><small>GW{confirmation?.gw ?? round?.gw ?? 9}</small><h2 className={dialog.heading} id="confirm-duel-title">确认发起决斗</h2></header>
        <div className={styles.confirmPlayers} style={{ '--confirmation-heart-rows': healthRows } as CSSProperties}>
          <div className={styles.confirmPlayer}>
            <small>挑战者</small><strong>{player?.name}</strong>
            <ConfirmHealth hp={player?.hp ?? 0} />
          </div>
          <span className={styles.confirmVersus}>VS</span>
          <div className={styles.confirmPlayer}>
            <small>被挑战者</small><strong>{confirmation?.targetName}</strong>
            <ConfirmHealth hp={targetHealth} />
          </div>
        </div>
        <p id="confirm-duel-note">每轮只能提交一次，提交后不能修改。</p>
        <div className={dialog.actions}><button type="button" disabled={busy} onClick={() => setConfirmation(null)}>取消</button><button type="submit" className={dialog.primary} disabled={busy}>{busy ? '正在提交…' : '确认提交'}</button></div>
      </form>
    </dialog>
    <dialog ref={errorDialog} className={`${dialog.panel} ${dialog.native} ${styles.errorDialog}`} style={assets} aria-labelledby="duel-error-title" aria-describedby="duel-error-detail" onCancel={() => setFailure('')}>
      <div className={styles.confirmContent}>
        <h2 className={dialog.heading} id="duel-error-title">{uncertain ? '报名结果待确认' : '操作失败'}</h2>
        <p id="duel-error-detail" className={styles.failureDetail}>{failure}</p>
        <div className={dialog.actions}><button type="button" className={dialog.primary} onClick={() => setFailure('')}>知道了</button></div>
      </div>
    </dialog>
  </div>;
}
