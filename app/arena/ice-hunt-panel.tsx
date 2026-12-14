'use client';

import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { iceHuntGw, iceHuntPositions, iceHuntTargets, type IceHuntChoice, type IceHuntPosition, type IceHuntScores, type IceHuntSelection } from '../../shared/ice-hunt';
import { chinaTime, operationsFetch } from '../operations-client';
import heading from '../components/section-heading.module.css';
import frame from '../test/arena.module.css';
import type { createDuelClient } from './duel-client';
import layout from './live-arena.module.css';
import styles from './ice-hunt-panel.module.css';

const healthRewards = [
  { lead: '1–2 分', hp: 1, minimumLead: 1 },
  { lead: '3–5 分', hp: 2, minimumLead: 3 },
  { lead: '6–10 分', hp: 3, minimumLead: 6 },
  { lead: '≥11 分', hp: 4, minimumLead: 11 },
];

const positions = Object.keys(iceHuntPositions) as IceHuntPosition[];
const siteBasePath = process.env.NEXT_PUBLIC_BASE_PATH ?? '';

export type HuntRound = {
  iceHuntScores?: IceHuntScores;
  officialFinalized?: boolean;
  teams: Array<{
    entryId: number;
    captainName: string | null;
    scoringCaptainName?: string | null;
    usedViceCaptain?: boolean;
    captainPoints: number;
    captainStatus?: 'not_started' | 'playing' | 'finished';
  }>;
};

function IceHuntResults({ round }: { round?: HuntRound }) {
  const rosterRef = useRef<HTMLElement>(null);
  const [expanded, setExpanded] = useState<IceHuntPosition | null>(null);
  const [choices, setChoices] = useState<IceHuntSelection[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    void operationsFetch<{ choices: IceHuntSelection[] }>('/ice-hunt/results').then(result => {
      if (active) setChoices(result.choices);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [attempt]);

  useEffect(() => {
    if (expanded) rosterRef.current?.scrollIntoView({ block: 'nearest' });
  }, [expanded]);

  const activeRoster = expanded ? choices?.filter(choice => choice.position === expanded) : undefined;
  const captains = new Map(round?.teams.map(team => [team.entryId, team]));
  const targetPoints = expanded ? round?.iceHuntScores?.[expanded] : undefined;

  return <>
    {failed ? <button type="button" className={frame.challengeButton} onClick={() => { setFailed(false); setAttempt(value => value + 1); }}>
      <strong>名单读取失败，重试</strong>
    </button> : null}
    <div className={`${styles.options} ${styles.results}`}>
      {positions.map(position => {
        const target = iceHuntTargets[position];
        const selectors = choices?.filter(choice => choice.position === position);
        const score = round?.iceHuntScores?.[position];
        return <button type="button" key={position} className={`${layout.profile} ${styles.target}`}
          aria-label={`${target.name} · 选择名单`} aria-expanded={expanded === position}
          onClick={() => setExpanded(current => current === position ? null : position)}>
            <span className={styles.positionCode}>{iceHuntPositions[position].name} {position.toUpperCase()}</span>
            {/* The assets are pre-sized WebP files, served unchanged in both static exports. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={`${siteBasePath}/assets/ice-hunt/${position}.webp`} alt="" width={440} height={460} />
            <strong>{target.name}</strong>
            <small>{target.club} · {score === undefined ? '— 分' : `${score} 分`}</small>
            <span className={styles.rosterLabel}>选择名单{selectors ? ` · ${selectors.length} 人` : ''}</span>
        </button>;
      })}
    </div>
    {expanded ? <section ref={rosterRef} className={styles.roster} aria-label={`${iceHuntTargets[expanded].name} 的选择名单`}>
      <h3>{iceHuntTargets[expanded].name} · 选择名单</h3>
      {activeRoster?.length ? <ul>
        {activeRoster.map(player => {
          const team = captains.get(player.entryId);
          const captain = team?.captainName;
          const pointsReady = Boolean(captain) && team?.captainStatus !== 'not_started' && Number.isFinite(team?.captainPoints);
          const lead = pointsReady && targetPoints !== undefined && team ? team.captainPoints - targetPoints : null;
          const hp = lead === null ? null : healthRewards.reduce((gain, tier) => lead >= tier.minimumLead ? tier.hp : gain, 0);
          return <li key={player.entryId}>
            <strong>{player.teamName}</strong>
            <span className={styles.rosterCaptain}>
              <span>{captain ? `C ${captain}` : '队长待更新'}</span>
              {team?.usedViceCaptain && team.scoringCaptainName ? <span>V {team.scoringCaptainName}</span> : null}
              {pointsReady ? <span>{team?.captainPoints} 分</span> : null}
            </span>
            <span className={hp !== null && hp > 0 ? styles.gain : styles.pending}>
              {hp === null ? '待计分' : `${round?.officialFinalized ? '' : '预计 '}${hp > 0 ? '+' : ''}${hp} 血`}
            </span>
          </li>;
        })}
      </ul> : <p>{activeRoster ? '无人选择' : failed ? '名单暂不可用' : '读取中…'}</p>}
    </section> : null}
  </>;
}

type Props = {
  assets: CSSProperties;
  client: ReturnType<typeof createDuelClient> | null;
  deadline: string;
  now: number;
  round?: HuntRound;
};

export default function IceHuntPanel({ assets, client, deadline, now, round }: Props) {
  const [choice, setChoice] = useState<IceHuntChoice | null>(null);
  const [draft, setDraft] = useState<IceHuntPosition | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const closesAt = choice?.deadline ?? deadline;
  const closed = now >= Date.parse(closesAt);

  useEffect(() => {
    if (!client) return;
    let active = true;
    void client.iceHunt().then(result => {
      if (!active) return;
      setChoice(result);
      setDraft(result.position);
    }).catch(reason => { if (active) setError(reason.message); });
    return () => { active = false; };
  }, [client, attempt]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!client || !draft || !choice?.eligible || closed || saving || draft === choice.position) return;
    setSaving(true);
    setError('');
    try {
      setChoice(await client.iceHunt(draft));
    } catch (reason) {
      // An interrupted response can still have committed the choice.
      const actual = await client.iceHunt().catch(() => null);
      if (actual) setChoice(actual);
      if (actual?.position !== draft) setError(reason instanceof Error ? reason.message : '保存失败，请重试');
    } finally {
      setSaving(false);
    }
  }

  return <section className={`${frame.arena} ${layout.panel} ${styles.panel}`} style={assets} aria-labelledby="ice-hunt-title">
    <header className={`${heading.heading} ${layout.header}`}>
      <div><small>GW{iceHuntGw}</small><h2 id="ice-hunt-title">冰海狩猎时刻</h2></div>
      <time className={layout.deadline} dateTime={closesAt}>{closed ? '已截止' : `${chinaTime(closesAt)} 截止（北京时间）`}</time>
    </header>
    <p className={styles.ruleText}>您可根据您的偏好，任意选择一个位置的“猎物”，作为捕猎的对象，本轮GW15会按照你实际选择的队长（自己的队长不需要符合您选择的位置，您可以选择任意球员作为队长）领先“猎物”的分差计算加血数量，目前给出的是部分符合“猎物”本赛季表现的线索，截止时间后会公布对应位置的“猎物”名单。同分或低于“猎物”的分数不加血。</p>
    {!closed ? <p className={styles.ruleText}>截止前可反复修改，以最后一次保存为准。</p> : null}
    <form onSubmit={save}>
      {closed ? <IceHuntResults round={round} /> : <fieldset aria-label="挑战位置" disabled={!choice?.eligible || closed || saving} className={styles.options}>
        {positions.map(position => {
          const option = iceHuntPositions[position];
          return <label key={position} className={`${layout.profile} ${styles.option}`}>
            <input type="radio" name="ice-hunt-position" value={position} checked={(closed ? choice?.position : draft) === position} onChange={() => { setDraft(position); setError(''); }} />
            <strong>{option.name} <span className={styles.positionCode}>{position.toUpperCase()}</span></strong>
            <small>{option.criteria}</small>
          </label>;
        })}
      </fieldset>}
      <div className={styles.actions}>
        {choice?.position ? <p role="status">{closed ? '最终选择' : '已保存'} · {iceHuntPositions[choice.position].name}</p>
          : closed ? (choice ? <p>本轮未选择</p> : null)
          : !client ? <p>登录后选择挑战位置</p>
          : choice && !choice.eligible ? <p>仅存活玩家可参与</p>
          : !choice && !error ? <p role="status">读取选择中…</p> : null}
        {!closed && choice?.eligible ? <button type="submit" className={frame.challengeButton} disabled={!draft || draft === choice.position || saving}><strong>{saving ? '保存中…' : '保存选择'}</strong></button> : null}
        {!choice && error ? <button type="button" className={frame.challengeButton} onClick={() => { setError(''); setAttempt(attempt + 1); }}><strong>重新读取</strong></button> : null}
      </div>
      {error ? <p role="alert" className={styles.error}>{error}</p> : null}
    </form>
    <div className={styles.rewards}>
      <ul aria-label="加血规则">
        {healthRewards.map(({ lead, hp }) => <li key={hp}><span>{lead}</span><strong>+{hp} 血</strong></li>)}
      </ul>
    </div>
  </section>;
}
