export const iceHuntGw = 15;

export const iceHuntPositions = {
  gk: { name: '门将', criteria: '下半区球队主力' },
  def: { name: '后卫', criteria: '球队主力，且本赛季满足任一项：未获得过 DC，或零封不超过 3 场' },
  mid: { name: '中场', criteria: '本赛季进球与助攻合计≤2' },
  fwd: { name: '前锋', criteria: '本赛季进球 ≤3' },
} as const;

export type IceHuntPosition = keyof typeof iceHuntPositions;
export const iceHuntTargets = {
  gk: { playerId: 529, name: 'Roefs', club: '桑德兰' },
  def: { playerId: 34, name: 'Pau', club: '阿斯顿维拉' },
  mid: { playerId: 430, name: 'Mount', club: '曼联' },
  fwd: { playerId: 526, name: 'Solanke', club: '热刺' },
} satisfies Record<IceHuntPosition, { playerId: number; name: string; club: string }>;

export type IceHuntScores = Partial<Record<IceHuntPosition, number>>;
export type IceHuntSelection = { position: IceHuntPosition; entryId: number; teamName: string };
export type IceHuntChoice = { position: IceHuntPosition | null; eligible: boolean; deadline: string };

export function isIceHuntPosition(value: unknown): value is IceHuntPosition {
  return typeof value === 'string' && Object.hasOwn(iceHuntPositions, value);
}
