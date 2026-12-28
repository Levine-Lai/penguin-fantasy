export const abyssGw = 18;
export const abyssGroups = ['arctic', 'equator', 'antarctic'] as const;
export type AbyssGroup = typeof abyssGroups[number];
export const abyssGroupNames: Record<AbyssGroup, string> = {
  arctic: '北极组', equator: '赤道组', antarctic: '南极组',
};

export type AbyssSelection = {
  groups: Record<AbyssGroup, number[]>;
  overflow: number[];
};

export type AbyssResult = {
  standings: Array<{ group: AbyssGroup; points: number }>;
  life: Record<number, number>;
};

export type AbyssRegistration = { entry_id: number; chosen_group: AbyssGroup; created_at: string };
export type AbyssState = {
  opensAt: string;
  closesAt: string;
  selection: AbyssSelection | null;
  registrations: AbyssRegistration[];
};

export type AbyssChoice = { group: AbyssGroup | null; eligible: boolean };

export function isAbyssGroup(value: unknown): value is AbyssGroup {
  return abyssGroups.some(group => group === value);
}

export function abyssWindow(deadline: string) {
  const closes = Date.parse(deadline);
  if (!Number.isFinite(closes)) return null;
  return { opensAt: new Date(closes - 12 * 3600000).toISOString(), closesAt: new Date(closes).toISOString() };
}

export function abyssLife(result: AbyssResult | undefined, entryId: number): number | null {
  return result?.life[entryId] ?? null;
}
