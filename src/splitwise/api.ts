import type { User } from "@supabase/supabase-js";
import { supabase } from "../lib/supabase";
import type { SharedMember, SharedSplit } from "./balances";

export interface SplitFriend {
  friendId: string;
  name: string;
}

export interface SplitInvite {
  id: string;
  token: string;
  name: string;
  acceptedBy: string | null;
  createdAt: string;
}

export interface NewSplitMember {
  name: string;
  share: number;
  isPayer: boolean;
  isMe?: boolean;
  friendId?: string;
  inviteId?: string;
}

const PENDING_KEY = "spendwise.pending-invite";

function check<T>(res: { data: T; error: { message: string } | null }): T {
  if (res.error) throw new Error(res.error.message);
  return res.data;
}

/** The name your friends see for you. */
export function displayName(user: User | null): string {
  const meta = (user?.user_metadata ?? {}) as Record<string, unknown>;
  const fromMeta = [meta.full_name, meta.name].find(v => typeof v === "string" && v.trim()) as string | undefined;
  const fromEmail = user?.email?.split("@")[0];
  return (fromMeta ?? fromEmail ?? "Friend").trim().slice(0, 60);
}

export function inviteUrl(token: string): string {
  return `${window.location.origin}/invite/${token}`;
}

export function rememberPendingInvite(token: string) {
  try { localStorage.setItem(PENDING_KEY, token); } catch { /* storage disabled */ }
}
export function pendingInvite(): string | null {
  try { return localStorage.getItem(PENDING_KEY); } catch { return null; }
}
export function clearPendingInvite() {
  try { localStorage.removeItem(PENDING_KEY); } catch { /* storage disabled */ }
}

interface SplitRow {
  id: string; created_by: string; description: string; amount: number | string; spent_on: string; created_at: string;
  shared_split_members: {
    id: string; split_id: string; user_id: string | null; invite_id: string | null; name: string;
    share: number | string; is_payer: boolean; settled_at: string | null;
  }[];
}

export async function fetchSplits(): Promise<SharedSplit[]> {
  const rows = check(await supabase
    .from("shared_splits")
    .select("id, created_by, description, amount, spent_on, created_at, shared_split_members(id, split_id, user_id, invite_id, name, share, is_payer, settled_at)")
    .order("spent_on", { ascending: false })
    .order("created_at", { ascending: false })) as unknown as SplitRow[];
  return rows.map(r => ({
    id: r.id,
    createdBy: r.created_by,
    description: r.description,
    amount: Number(r.amount),
    spentOn: r.spent_on,
    createdAt: r.created_at,
    members: r.shared_split_members.map((m): SharedMember => ({
      id: m.id, splitId: m.split_id, userId: m.user_id, inviteId: m.invite_id, name: m.name,
      share: Number(m.share), isPayer: m.is_payer, settledAt: m.settled_at,
    })).sort((a, b) => Number(b.isPayer) - Number(a.isPayer) || a.name.localeCompare(b.name)),
  }));
}

export async function fetchFriends(): Promise<SplitFriend[]> {
  const rows = check(await supabase.from("split_friends").select("friend_id, friend_name").order("friend_name")) as { friend_id: string; friend_name: string }[];
  return rows.map(r => ({ friendId: r.friend_id, name: r.friend_name }));
}

/** Invites you sent (accepted or not). */
export async function fetchInvites(userId: string): Promise<SplitInvite[]> {
  const rows = check(await supabase.from("split_invites").select("id, token, name, accepted_by, created_at").eq("inviter_id", userId).order("created_at", { ascending: false })) as
    { id: string; token: string; name: string; accepted_by: string | null; created_at: string }[];
  return rows.map(r => ({ id: r.id, token: r.token, name: r.name, acceptedBy: r.accepted_by, createdAt: r.created_at }));
}

export async function createSplit(input: { description: string; amount: number; spentOn: string; myName: string; members: NewSplitMember[] }) {
  const data = check(await supabase.rpc("create_shared_split", {
    p: {
      description: input.description,
      amount: input.amount,
      spent_on: input.spentOn,
      my_name: input.myName,
      members: input.members.map(m => ({
        name: m.name, share: m.share, is_payer: m.isPayer, is_me: !!m.isMe,
        friend_id: m.friendId ?? null, invite_id: m.inviteId ?? null,
      })),
    },
  })) as { id: string; invites: { name: string; id: string; token: string }[] };
  return data;
}

export async function setSettled(memberId: string, settled: boolean) {
  check(await supabase.rpc("set_split_member_settled", { p_member: memberId, p_settled: settled }));
}

export async function deleteSplit(id: string) {
  check(await supabase.from("shared_splits").delete().eq("id", id));
}

export async function previewInvite(token: string) {
  return check(await supabase.rpc("get_split_invite", { p_token: token })) as { inviter_name: string; name: string; accepted: boolean } | null;
}

export async function acceptInvite(token: string) {
  return check(await supabase.rpc("accept_split_invite", { p_token: token })) as { inviter_name: string; linked: number };
}

/** Calls `onChange` whenever a split you can see changes. */
export function subscribeSplits(onChange: () => void): () => void {
  const channel = supabase
    .channel("shared-splits")
    .on("postgres_changes", { event: "*", schema: "public", table: "shared_split_members" }, onChange)
    .on("postgres_changes", { event: "*", schema: "public", table: "shared_splits" }, onChange)
    .subscribe();
  return () => { void supabase.removeChannel(channel); };
}
