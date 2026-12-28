'use client';

import { useEffect, useState, type CSSProperties, type FormEvent } from 'react';
import { abyssGroups, abyssGroupNames, abyssWindow, type AbyssChoice, type AbyssGroup, type AbyssResult, type AbyssSelection } from '../../shared/abyss-expedition';
import { operationsFetch } from '../operations-client';
import heading from '../components/section-heading.module.css';
import frame from '../test/arena.module.css';
import arena from './live-arena.module.css';
import styles from './abyss-expedition-panel.module.css';
import type { createDuelClient } from './duel-client';
import type { DuelPlayer } from './live-arena';

export type AbyssRound = {
  abyssResult?: AbyssResult;
  teams: { entryId: number; captainPoints: number }[];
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

const dateTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export default function AbyssExpeditionPanel({ deadline, now, round, player, players, client, assets }: Props) {
  const [state, setState] = useState<(NonNullable<ReturnType<typeof abyssWindow>> & { selection: AbyssSelection | null }) | null>(null);
  const [choice, setChoice] = useState<AbyssChoice | null>(null);
  const [draft, setDraft] = useState<AbyssGroup | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [readError, setReadError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const window = state?.selection ? state : abyssWindow(deadline);
  const opensAt = Date.parse(window?.opensAt ?? '');
  const closesAt = Date.parse(window?.closesAt ?? '');
  const closed = now >= closesAt || Boolean(state?.selection);
  const open = !closed && now >= opensAt;

  useEffect(() => {
    if (!client || !open) return;
    let active = true;
    void client.abyss().then(data => {
      if (active) { setChoice(data); setDraft(data.group); setReadError(false); }
    }).catch(() => { if (active) setReadError(true); });
    return () => { active = false; };
  }, [client, open, refresh]);

  useEffect(() => {
    if (!closed) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]);
    void operationsFetch<typeof state>('/abyss-expedition', { signal }).then(data => {
      if (!controller.signal.aborted) { setState(data); setReadError(!data?.selection); }
    }).catch(() => { if (!controller.signal.aborted) setReadError(true); });
    return () => controller.abort();
  }, [closed, refresh]);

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
    }
  };

  const selection = state?.selection;
  const result = round?.abyssResult;
  const order = result?.standings.length ? result.standings.map(item => item.group) : abyssGroups;
  const names = new Map(players.map(item => [item.entryId, item.name]));
  const scores = new Map(round?.teams.map(item => [item.entryId, item.captainPoints]));
  const ownGroup = selection && player ? abyssGroups.find(group => selection.groups[group].includes(player.entryId)) : undefined;
  return <section className={`${frame.arena} ${arena.panel} ${styles.panel}`} style={assets} aria-labelledby="abyss-expedition-title">
    <header className={heading.heading}><h2 id="abyss-expedition-title">GW18 · 深渊最后曙光</h2></header>
    {!closed && window ? <p className={arena.deadline}>{dateTime.format(opensAt)} — {dateTime.format(closesAt)}（北京时间）</p> : null}
    {closed ? <>
      {ownGroup ? <p role="status">你的分组：{abyssGroupNames[ownGroup]}{result ? result.life[player!.entryId] > 0 ? ` · 复活（${result.life[player!.entryId]} 血）` : ' · 未复活' : ''}</p>
        : player && selection?.overflow.includes(player.entryId) ? <p role="status">未入选</p> : null}
      {selection && selection.groups.arctic.length > 0 ? <>
        {!result ? <p className={styles.note}>待结算</p> : null}
        <div className={styles.groups}>
          {order.map(group => {
            const standing = result?.standings.find(item => item.group === group);
            return <section className={styles.group} aria-label={abyssGroupNames[group]} key={group}>
              <h3>{abyssGroupNames[group]}{standing ? <span>{standing.points} 分</span> : null}</h3>
              <ul>{selection.groups[group].map(id => <li key={id}><span>{names.get(id) ?? `FPL ID ${id}`}</span>{standing ? <span>{scores.get(id) ?? 0} 分</span> : null}</li>)}</ul>
            </section>;
          })}
        </div>
      </> : selection ? <p>报名不足 3 人，副本取消。</p> : !readError ? <p>正在读取分组</p> : null}
    </> : !open ? <p className={styles.note}>仅已淘汰玩家可报名</p>
      : !player ? <p>已淘汰玩家请先登录报名</p>
      : choice && !choice.eligible ? <p>本轮队长低分、决斗失败免扣血。</p>
      : choice?.eligible ? <form onSubmit={submit}>
        <fieldset aria-label="报名小组" disabled={saving} className={styles.options}>
          {abyssGroups.map(group => <label key={group}><input type="radio" name="abyss-group" value={group} checked={draft === group} onChange={() => { setDraft(group); setError(''); }} />{abyssGroupNames[group]}</label>)}
        </fieldset>
        <div className={styles.actions}>
          <button className={frame.challengeButton} disabled={!draft || draft === choice.group || saving}><strong>{saving ? '提交中…' : choice.group ? '更换小组' : '报名'}</strong></button>
          {choice.group ? <span role="status">已报名{abyssGroupNames[choice.group]}</span> : null}
        </div>
      </form> : !readError ? <p>正在核对报名资格</p> : null}
    {readError ? <p role="alert">读取失败 <button type="button" className={styles.retry} onClick={() => setRefresh(value => value + 1)}>重试</button></p> : null}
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
