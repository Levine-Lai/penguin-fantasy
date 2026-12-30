'use client';

import { useEffect, useState, type CSSProperties, type FormEvent } from 'react';
import { abyssGroups, abyssGroupNames, abyssWindow, type AbyssChoice, type AbyssGroup, type AbyssResult, type AbyssState } from '../../shared/abyss-expedition';
import { operationsFetch } from '../operations-client';
import heading from '../components/section-heading.module.css';
import frame from '../test/arena.module.css';
import arena from './live-arena.module.css';
import styles from './abyss-expedition-panel.module.css';
import type { createDuelClient } from './duel-client';
import type { DuelPlayer } from './live-arena';

export type AbyssRound = {
  abyssResult?: AbyssResult;
  teams: {
    entryId: number;
    captainName: string | null;
    viceCaptainName?: string | null;
    captainPoints: number;
    captainStatus?: 'not_started' | 'playing' | 'finished';
  }[];
};

type Props = {
  deadline: string;
  now: number;
  round?: AbyssRound;
  player: DuelPlayer | null;
  players: DuelPlayer[];
  client: ReturnType<typeof createDuelClient> | null;
  assets: CSSProperties;
};

const dateOptions = {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
} as const;
const dateTime = new Intl.DateTimeFormat('zh-CN', dateOptions);
const registrationTime = new Intl.DateTimeFormat('zh-CN', { ...dateOptions, second: '2-digit' });

export default function AbyssExpeditionPanel({ deadline, now, round, player, players, client, assets }: Props) {
  const [state, setState] = useState<AbyssState | null>(null);
  const [choice, setChoice] = useState<AbyssChoice | null>(null);
  const [draft, setDraft] = useState<AbyssGroup | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [choiceError, setChoiceError] = useState(false);
  const [rosterError, setRosterError] = useState(false);
  const [refreshChoice, setRefreshChoice] = useState(0);
  const [refreshRoster, setRefreshRoster] = useState(0);
  const [boundaryTime, setBoundaryTime] = useState(0);
  const window = state?.selection ? state : abyssWindow(deadline);
  const opensAt = Date.parse(window?.opensAt ?? '');
  const closesAt = Date.parse(window?.closesAt ?? '');
  const clock = Math.max(now, boundaryTime);
  const closed = clock >= closesAt || Boolean(state?.selection);
  const open = !closed && clock >= opensAt;
  const nextBoundary = closed ? null : open ? closesAt : opensAt;

  useEffect(() => {
    if (nextBoundary === null || !Number.isFinite(nextBoundary)) return;
    const timer = setTimeout(() => setBoundaryTime(nextBoundary), Math.max(0, nextBoundary - Date.now()));
    return () => clearTimeout(timer);
  }, [nextBoundary]);

  useEffect(() => {
    if (!client || !open) return;
    let active = true;
    void client.abyss().then(data => {
      if (active) { setChoice(data); setDraft(data.group); setChoiceError(false); }
    }).catch(() => { if (active) setChoiceError(true); });
    return () => { active = false; };
  }, [client, open, refreshChoice]);

  useEffect(() => {
    if (!open && !closed) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let loading = false;
    const load = async () => {
      if (loading || controller.signal.aborted || (open && document.hidden)) return;
      loading = true;
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]);
        const data = await operationsFetch<AbyssState>('/abyss-expedition', { signal });
        if (!controller.signal.aborted) {
          setState(data);
          setRosterError(closed && !data.selection);
        }
      } catch {
        if (!controller.signal.aborted) setRosterError(true);
      } finally {
        loading = false;
        if (open && !document.hidden && !controller.signal.aborted) timer = setTimeout(() => { void load(); }, 10_000);
      }
    };
    const onVisibilityChange = () => {
      clearTimeout(timer);
      if (!document.hidden) void load();
    };
    void load();
    if (open) document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [open, closed, refreshRoster]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!open || !client || !draft || !choice?.eligible || saving || draft === choice.group) return;
    setSaving(true); setError('');
    try {
      setChoice(await client.abyss(draft));
    } catch (reason) {
      const saved = await client.abyss().catch(() => null);
      if (saved) setChoice(saved);
      if (saved?.group !== draft) setError(reason instanceof Error ? reason.message : '报名失败，请重试');
    } finally {
      setSaving(false);
      setRefreshRoster(value => value + 1);
    }
  };

  const selection = state?.selection;
  const registrations = state?.registrations ?? [];
  const needed = (abyssGroups.length - registrations.length % abyssGroups.length) % abyssGroups.length;
  const byEntry = new Map(registrations.map((row, index) => [row.entry_id, { time: row.created_at, index }]));
  const result = round?.abyssResult;
  const order = result?.standings.length ? result.standings.map(item => item.group) : abyssGroups;
  const names = new Map(players.map(item => [item.entryId, item.name]));
  const captainRows = new Map(round?.teams.map(team => [team.entryId, team]));
  const entryId = player?.entryId;
  const ownGroup = selection && entryId !== undefined ? abyssGroups.find(group => selection.groups[group].includes(entryId)) : undefined;
  const ownLife = entryId === undefined ? 0 : (result?.life[entryId] ?? 0);
  const canRegister = Boolean(open && choice?.eligible);
  return <section className={`${frame.arena} ${arena.panel} ${styles.panel}`} style={assets} aria-labelledby="abyss-expedition-title">
    <header className={heading.heading}><h2 id="abyss-expedition-title">GW18 · 深渊最后曙光</h2></header>
    {!closed && window ? <p className={arena.deadline}>{dateTime.format(opensAt)} — {dateTime.format(closesAt)}（北京时间）</p> : null}
    {closed ? <>
      {ownGroup ? <p role="status">你的分组：{abyssGroupNames[ownGroup]}{result ? ownLife > 0 ? ` · 复活（${ownLife} 血）` : ' · 未复活' : ''}</p>
        : entryId !== undefined && selection?.overflow.includes(entryId) ? <p role="status">未入选</p> : null}
      {selection ? !selection.groups.arctic.length ? <p>报名不足 3 人，副本取消。</p>
        : !result ? <p className={styles.note}>待结算</p> : null
        : !rosterError ? <p>正在读取分组</p> : null}
    </> : !open ? <p className={styles.note}>仅已淘汰玩家可报名</p>
      : !player ? <p>已淘汰玩家请先登录报名</p>
      : choice && !choice.eligible ? <p>本轮队长低分、决斗失败免扣血。</p>
      : !choice && !choiceError ? <p>正在核对报名资格</p> : null}
    <form onSubmit={submit}>
      <fieldset aria-label={canRegister ? '报名小组' : '分组'} disabled={saving} className={styles.groups}>
        {order.map(group => {
          const standing = result?.standings.find(item => item.group === group);
          const ids = selection
            ? [...selection.groups[group]].sort((a, b) => (byEntry.get(a)?.index ?? registrations.length) - (byEntry.get(b)?.index ?? registrations.length))
            : registrations.filter(row => row.chosen_group === group).map(row => row.entry_id);
          const groupName = abyssGroupNames[group];
          const currentTotal = selection && ids.length > 0 && ids.every(id => captainRows.has(id))
            ? ids.reduce((total, id) => total + (captainRows.get(id)?.captainPoints ?? 0), 0)
            : null;
          const groupValue = standing ? <span>{standing.points} 分</span>
            : currentTotal !== null ? <span>当前 {currentTotal} 分</span>
            : !open || state ? <span>{ids.length} 人</span> : null;
          return <section className={styles.group} aria-label={groupName} key={group}>
            <h3 className={canRegister ? styles.selectableHeading : undefined}>
              {canRegister ? <label>
                <input type="radio" name="abyss-group" value={group} aria-label={groupName} checked={draft === group} onChange={() => { setDraft(group); setError(''); }} />
                {groupName}
                {groupValue}
              </label> : <>{groupName}{groupValue}</>}
            </h3>
            {ids.length ? <ul>{ids.map(id => {
              const team = captainRows.get(id);
              const time = byEntry.get(id)?.time;
              return <li key={id}>
                <div>
                  <span>{names.get(id) ?? `FPL ID ${id}`}</span>
                  {selection ? <div className={styles.picks}>
                    <span><b>C</b> {team?.captainName ?? '—'}</span>
                    <span><b>VC</b> {team?.viceCaptainName ?? '—'}</span>
                  </div> : time ? <time dateTime={time}>{registrationTime.format(Date.parse(time))}</time> : null}
                </div>
                {selection ? <span className={styles.points}>
                  {!team ? '—' : team.captainStatus === 'not_started' && !standing ? '未开赛' : `${team.captainPoints} 分`}
                </span> : null}
              </li>;
            })}</ul> : null}
          </section>;
        })}
      </fieldset>
      {open && state && needed > 0 ? <p className={styles.note}>再报 {needed} 人即可凑齐三组</p> : null}
      {canRegister ? <div className={styles.actions}>
        <button className={frame.challengeButton} disabled={!draft || draft === choice?.group || saving}>
          <strong>{saving ? '提交中…' : choice?.group ? '更换小组' : '报名'}</strong>
        </button>
        {choice?.group ? <span role="status">已报名{abyssGroupNames[choice.group]}</span> : null}
      </div> : null}
    </form>
    {(open && choiceError) || rosterError ? <p role="alert">读取失败 <button type="button" className={styles.retry} onClick={() => {
      if (choiceError) setRefreshChoice(value => value + 1);
      if (rosterError) setRefreshRoster(value => value + 1);
    }}>重试</button></p> : null}
    {error ? <p role="alert" className={styles.error}>{error}</p> : null}
    <details className={styles.rules}>
      <summary>副本规则</summary>
      <ul>
        <li>三组人数相同。截止后优先录取先报名的玩家，多人组较晚报名者补入缺人组。换组后按新时间排序。</li>
        <li>按队长基础总分排名。同分依次比各组个人高分，仍相同按北极、赤道、南极排序。</li>
        <li>第一组全员以 2 血复活。第二组队长得分至少 4 分的玩家以 1 血复活。第三组维持淘汰。</li>
        <li>存活玩家照常加血，队长低分和决斗失败免扣血。</li>
      </ul>
    </details>
  </section>;
}
