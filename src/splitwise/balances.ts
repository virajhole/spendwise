/** Pure Splitwise math: who owes whom across shared splits. */

export interface SharedMember {
  id: string;
  splitId: string;
  userId: string | null;
  inviteId: string | null;
  name: string;
  share: number;
  isPayer: boolean;
  settledAt: string | null;
}

export interface SharedSplit {
  id: string;
  createdBy: string;
  description: string;
  amount: number;
  spentOn: string;
  createdAt: string;
  members: SharedMember[];
}

export interface FriendBalance {
  /** Stable key: the friend's user id, or "invite:<invite id>" / "name:<name>" while they haven't joined. */
  key: string;
  name: string;
  userId: string | null;
  inviteId: string | null;
  /** Positive: they owe you. Negative: you owe them. */
  net: number;
}

const cents = (n: number) => Math.round(n * 100);

export function memberKey(m: Pick<SharedMember, "userId" | "inviteId" | "name">): string {
  return m.userId ?? (m.inviteId ? `invite:${m.inviteId}` : `name:${m.name.trim().toLowerCase()}`);
}

export function payerOf(split: SharedSplit): SharedMember | undefined {
  return split.members.find(m => m.isPayer);
}

/** What you get back (+) or owe (−) from one split, from `me`'s point of view. */
export function myNetInSplit(split: SharedSplit, me: string): number {
  const payer = payerOf(split);
  if (!payer) return 0;
  let total = 0;
  if (payer.userId === me) {
    for (const m of split.members) if (!m.isPayer && !m.settledAt) total += cents(m.share);
  } else {
    const mine = split.members.find(m => m.userId === me);
    if (mine && !mine.settledAt) total -= cents(mine.share);
  }
  return total / 100;
}

/** Net balance with each person you share splits with. Only the payer↔member pairs create debts. */
export function friendBalances(splits: SharedSplit[], me: string, nameFor?: (m: SharedMember) => string): FriendBalance[] {
  const byKey = new Map<string, FriendBalance & { c: number }>();
  const add = (m: SharedMember, c: number) => {
    const key = memberKey(m);
    const row = byKey.get(key) ?? { key, name: nameFor?.(m) ?? m.name, userId: m.userId, inviteId: m.inviteId, net: 0, c: 0 };
    row.c += c;
    byKey.set(key, row);
  };
  for (const split of splits) {
    const payer = payerOf(split);
    if (!payer) continue;
    if (payer.userId === me) {
      for (const m of split.members) if (!m.isPayer && m.userId !== me) add(m, m.settledAt ? 0 : cents(m.share));
    } else {
      const mine = split.members.find(m => m.userId === me);
      if (mine) add(payer, mine.settledAt ? 0 : -cents(mine.share));
    }
  }
  return [...byKey.values()]
    .map(({ c, ...row }) => ({ ...row, net: c / 100 }))
    .sort((a, b) => Math.abs(b.net) - Math.abs(a.net) || a.name.localeCompare(b.name));
}

/** Equal split with every paise assigned exactly once (extra paise go to the first people). */
export function splitEqually(amount: number, count: number): number[] {
  if (count <= 0) return [];
  const total = cents(amount);
  return Array.from({ length: count }, (_, i) => (Math.floor(total / count) + (i < total % count ? 1 : 0)) / 100);
}
