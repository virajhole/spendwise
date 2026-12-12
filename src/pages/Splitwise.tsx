import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowDownLeft, ArrowUpRight, Check, Copy, Link2, Plus, Share2, SplitSquareHorizontal, Trash2, UserPlus, X } from "lucide-react";
import Header from "../components/Header";
import Sheet from "../components/Sheet";
import { useAuth } from "../auth/AuthProvider";
import { isSupabaseConfigured } from "../lib/supabase";
import { useStore } from "../store/store";
import { pushToast } from "../store/toast";
import { formatAmount, todayISO } from "../utils/format";
import {
  createSplit, deleteSplit, displayName, fetchFriends, fetchInvites, fetchSplits, inviteUrl, setSettled, subscribeSplits,
  type NewSplitMember, type SplitFriend, type SplitInvite,
} from "../splitwise/api";
import { friendBalances, memberKey, myNetInSplit, payerOf, splitEqually, type SharedMember, type SharedSplit } from "../splitwise/balances";

/** A person picked for a new split. */
interface Person {
  key: string;
  name: string;
  isMe?: boolean;
  friendId?: string;
  inviteId?: string;
}

interface InviteToShare { name: string; token: string; description?: string; share?: number }

const errorText = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong");

export default function Splitwise() {
  const { user } = useAuth();
  const me = user?.id ?? "";
  const myName = displayName(user);
  const { currency } = useStore();
  const fmt = (n: number) => formatAmount(n, currency);

  const [splits, setSplits] = useState<SharedSplit[] | null>(null);
  const [friends, setFriends] = useState<SplitFriend[]>([]);
  const [invites, setInvites] = useState<SplitInvite[]>([]);
  const [loadError, setLoadError] = useState("");
  const [view, setView] = useState<"friends" | "activity">("friends");
  const [adding, setAdding] = useState(false);
  const [sharing, setSharing] = useState<InviteToShare[] | null>(null);
  const [openSplit, setOpenSplit] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!me) return;
    try {
      const [s, f, i] = await Promise.all([fetchSplits(), fetchFriends(), fetchInvites(me)]);
      setSplits(s); setFriends(f); setInvites(i); setLoadError("");
    } catch (e) {
      setLoadError(errorText(e).includes("shared_splits") || errorText(e).includes("schema cache")
        ? "The Splitwise tables are missing. Run supabase/migrations/20261212_splitwise.sql in the Supabase SQL Editor."
        : errorText(e));
      setSplits(s => s ?? []);
    }
  }, [me]);

  useEffect(() => {
    if (!isSupabaseConfigured || !me) return;
    // Initial fetch from Supabase; state is only set after the request resolves.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    const unsubscribe = subscribeSplits(() => void load());
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => { unsubscribe(); window.removeEventListener("focus", onFocus); };
  }, [load, me]);

  // People you split with: show your friends' names (not what someone else typed for them).
  const friendName = useMemo(() => new Map(friends.map(f => [f.friendId, f.name])), [friends]);
  const nameFor = useCallback((m: SharedMember) => (m.userId === me ? "You" : (m.userId && friendName.get(m.userId)) || m.name), [me, friendName]);
  const balances = useMemo(() => friendBalances(splits ?? [], me, nameFor), [splits, me, nameFor]);
  const pendingInvites = invites.filter(i => !i.acceptedBy);
  const youGet = balances.filter(b => b.net > 0).reduce((s, b) => s + b.net, 0);
  const youOwe = balances.filter(b => b.net < 0).reduce((s, b) => s - b.net, 0);

  // Friends with no shared bills yet still appear, so you can see who's connected.
  const friendRows = useMemo(() => {
    const rows = [...balances];
    for (const f of friends) if (!rows.some(r => r.userId === f.friendId)) rows.push({ key: f.friendId, name: f.name, userId: f.friendId, inviteId: null, net: 0 });
    for (const i of pendingInvites) if (!rows.some(r => r.inviteId === i.id)) rows.push({ key: `invite:${i.id}`, name: i.name, userId: null, inviteId: i.id, net: 0 });
    return rows;
  }, [balances, friends, pendingInvites]);

  const toggleSettled = async (m: SharedMember, settled: boolean) => {
    if (busy) return;
    setBusy(true);
    try { await setSettled(m.id, settled); await load(); pushToast({ kind: "success", message: settled ? "Marked as settled" : "Marked as unpaid" }); }
    catch (e) { pushToast({ kind: "error", message: errorText(e) }); }
    finally { setBusy(false); }
  };

  const remove = async (split: SharedSplit) => {
    if (busy || !window.confirm(`Delete "${split.description}" for everyone in it?`)) return;
    setBusy(true);
    try { await deleteSplit(split.id); setOpenSplit(null); await load(); pushToast({ kind: "success", message: "Split deleted" }); }
    catch (e) { pushToast({ kind: "error", message: errorText(e) }); }
    finally { setBusy(false); }
  };

  /** Settle everything between you and one friend, in one go. */
  const settleFriend = async (key: string) => {
    if (busy || !splits) return;
    const owed: SharedMember[] = [];
    for (const s of splits) {
      const payer = payerOf(s);
      if (!payer) continue;
      if (payer.userId === me) owed.push(...s.members.filter(m => !m.isPayer && !m.settledAt && memberKey(m) === key));
      else if (memberKey(payer) === key) owed.push(...s.members.filter(m => m.userId === me && !m.settledAt));
    }
    if (!owed.length) return;
    setBusy(true);
    try { for (const m of owed) await setSettled(m.id, true); await load(); pushToast({ kind: "success", message: "Settled up" }); }
    catch (e) { pushToast({ kind: "error", message: errorText(e) }); }
    finally { setBusy(false); }
  };

  /** Only the inviter can read an invite's secret token, so only they get a share button. */
  const tokenOf = (inviteId: string) => invites.find(i => i.id === inviteId)?.token;
  const shareFor = (inviteId: string): InviteToShare | null => {
    const invite = invites.find(i => i.id === inviteId);
    if (!invite) return null;
    const owed = balances.find(b => b.inviteId === inviteId)?.net ?? 0;
    return { name: invite.name, token: invite.token, share: owed > 0 ? owed : undefined };
  };

  if (!isSupabaseConfigured) {
    return <div className="page-layout"><Header /><div className="page-scroll">
      <div className="empty-state"><SplitSquareHorizontal className="mx-auto mb-3 text-teal-600" /><strong>Splitwise needs an account</strong>
        <p>Shared splits sync between friends through the cloud. Add your Supabase keys to .env.local and sign in to use this section.</p></div>
    </div></div>;
  }

  return <div className="page-layout"><Header />
    <div className="page-scroll">
      <div className="page-heading"><div><p className="eyebrow">SPLITWISE</p><h1>Split with friends.</h1></div><div className="page-icon"><SplitSquareHorizontal size={24} /></div></div>
      <p className="page-subtitle">Everyone in a split sees it in their own app. Not connected yet? We'll make an invite link for them.</p>

      <div className="grid grid-cols-2 gap-3 my-5">
        <div className="metric-card mint"><ArrowDownLeft size={20} /><p>You'll get</p><strong>{splits ? fmt(youGet) : "…"}</strong></div>
        <div className="metric-card"><ArrowUpRight size={20} /><p>You owe</p><strong>{splits ? fmt(youOwe) : "…"}</strong></div>
      </div>
      <button className="primary-button flex w-full items-center justify-center gap-2" onClick={() => setAdding(true)}><Plus size={18} />Add a split</button>

      {loadError && <p role="alert" className="mt-4 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-600 dark:bg-red-950/40 dark:text-red-400">{loadError}</p>}

      <div className="segmented mt-5" aria-label="Split view">
        <button className={view === "friends" ? "active" : ""} aria-pressed={view === "friends"} onClick={() => setView("friends")}>Friends</button>
        <button className={view === "activity" ? "active" : ""} aria-pressed={view === "activity"} onClick={() => setView("activity")}>Activity</button>
      </div>

      {splits === null ? <p role="status" className="empty-state">Loading your splits…</p> : view === "friends" ? (
        !friendRows.length ? <div className="empty-state"><UserPlus className="mx-auto mb-3 text-teal-600" /><strong>No friends yet</strong><p>Add a split and type a friend's name. We'll create an invite link to send them.</p></div> :
        <div className="mt-4 space-y-3">{friendRows.map(b => <article key={b.key} className="surface p-4">
          <div className="flex items-center gap-3">
            <span className="person-avatar">{b.name.slice(0, 1).toUpperCase()}</span>
            <div className="min-w-0 flex-1">
              <h3 className="truncate font-semibold">{b.name}</h3>
              <p className="text-xs text-slate-500">{b.userId ? "Connected" : "Invite pending · hasn't joined yet"}</p>
            </div>
            <div className="shrink-0 text-right">
              <strong className={b.net > 0 ? "text-teal-700 dark:text-teal-400" : b.net < 0 ? "text-red-600 dark:text-red-400" : "text-slate-500"}>{fmt(Math.abs(b.net))}</strong>
              <p className="text-xs text-slate-500">{b.net > 0 ? "owes you" : b.net < 0 ? "you owe" : "settled up"}</p>
            </div>
          </div>
          {(b.net !== 0 || (b.inviteId && tokenOf(b.inviteId))) && <div className="mt-3 flex flex-wrap gap-2">
            {b.net !== 0 && <button className="small-button" disabled={busy} onClick={() => void settleFriend(b.key)}>Settle up</button>}
            {b.inviteId && tokenOf(b.inviteId) && <button className="small-button inline-flex items-center gap-1" onClick={() => { const i = shareFor(b.inviteId!); if (i) setSharing([i]); }}><Link2 size={14} />Send invite link</button>}
          </div>}
        </article>)}</div>
      ) : (
        !splits.length ? <div className="empty-state"><Check className="mx-auto mb-3 text-teal-600" /><strong>No splits yet</strong><p>Splits you add, and splits friends add with you, show up here.</p></div> :
        <div className="mt-4 space-y-3">{splits.map(s => {
          const payer = payerOf(s);
          const net = myNetInSplit(s, me);
          const expanded = openSplit === s.id;
          const canSettle = (m: SharedMember) => !m.isPayer && (m.userId === me || payer?.userId === me || s.createdBy === me);
          return <article key={s.id} className="surface p-4">
            <button type="button" className="flex w-full items-start gap-3 text-left" aria-expanded={expanded} onClick={() => setOpenSplit(expanded ? null : s.id)}>
              <div className="min-w-0 flex-1">
                <h3 className="truncate font-semibold">{s.description}</h3>
                <p className="text-xs text-slate-500">{s.spentOn} · {payer ? `${nameFor(payer)} paid ${fmt(s.amount)}` : fmt(s.amount)}</p>
              </div>
              <div className="shrink-0 text-right">
                <strong className={net > 0 ? "text-teal-700 dark:text-teal-400" : net < 0 ? "text-red-600 dark:text-red-400" : "text-slate-500"}>{fmt(Math.abs(net))}</strong>
                <p className="text-xs text-slate-500">{net > 0 ? "you get back" : net < 0 ? "you owe" : "settled"}</p>
              </div>
            </button>
            {expanded && <div className="mt-3 space-y-2 border-t border-slate-100 pt-3 dark:border-slate-800">
              {s.members.map(m => <div key={m.id} className="flex items-center gap-2 text-sm">
                <span className="min-w-0 flex-1 truncate">{nameFor(m)}{m.isPayer ? " · paid" : ""}{!m.userId && m.inviteId ? " · invited" : ""}</span>
                <span className={m.settledAt && !m.isPayer ? "text-slate-400 line-through" : ""}>{fmt(m.share)}</span>
                {canSettle(m) && <button className="small-button !min-h-9 !py-1" disabled={busy} onClick={() => void toggleSettled(m, !m.settledAt)}>{m.settledAt ? "Undo" : "Settle"}</button>}
                {!m.userId && m.inviteId && tokenOf(m.inviteId) && <button className="icon-button !min-h-9 !min-w-9" aria-label={`Send invite to ${m.name}`} onClick={() => setSharing([{ name: m.name, token: tokenOf(m.inviteId!)!, description: s.description, share: m.share }])}><Link2 size={16} /></button>}
              </div>)}
              {s.createdBy === me && <button className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-red-600" disabled={busy} onClick={() => void remove(s)}><Trash2 size={14} />Delete split</button>}
            </div>}
          </article>;
        })}</div>
      )}
      <p className="mt-5 text-xs text-slate-500">Signed in as {myName}. Friends see this name on splits you add.</p>
    </div>

    {adding && <AddSplitSheet
      me={me} myName={myName} friends={friends} invites={pendingInvites} currency={currency}
      onClose={() => setAdding(false)}
      onSaved={async (created) => { setAdding(false); await load(); if (created.length) setSharing(created); else pushToast({ kind: "success", message: "Split added" }); }}
    />}
    {sharing && <InviteSheet invites={sharing} inviter={myName} currency={currency} onClose={() => setSharing(null)} />}
  </div>;
}

function AddSplitSheet({ me, myName, friends, invites, currency, onClose, onSaved }: {
  me: string; myName: string; friends: SplitFriend[]; invites: SplitInvite[]; currency: string;
  onClose: () => void; onSaved: (created: InviteToShare[]) => Promise<void>;
}) {
  const fmt = (n: number) => formatAmount(n, currency);
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(todayISO());
  const [people, setPeople] = useState<Person[]>([{ key: me, name: "You", isMe: true }]);
  const [newName, setNewName] = useState("");
  const [payer, setPayer] = useState(me);
  const [mode, setMode] = useState<"equal" | "exact">("equal");
  const [exact, setExact] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);

  const total = Number(amount) || 0;
  const equal = splitEqually(total, people.length);
  const shares = people.map((p, i) => (mode === "equal" ? equal[i] : Number(exact[p.key] || 0)));
  const shareSum = Math.round(shares.reduce((a, b) => a + b, 0) * 100) / 100;

  const suggestions: Person[] = [
    ...friends.map(f => ({ key: f.friendId, name: f.name, friendId: f.friendId })),
    ...invites.map(i => ({ key: `invite:${i.id}`, name: i.name, inviteId: i.id })),
  ].filter(s => !people.some(p => p.key === s.key));

  const addPerson = (p: Person) => { setPeople(list => [...list, p]); setError(""); };
  const addNew = () => {
    const name = newName.trim().replace(/\s+/g, " ").slice(0, 60);
    if (!name) return;
    const lower = name.toLowerCase();
    const known = suggestions.find(s => s.name.toLowerCase() === lower);
    if (known) addPerson(known);
    else if (people.some(p => p.name.toLowerCase() === lower || (p.isMe && lower === myName.toLowerCase()))) { setError(`${name} is already in this split`); return; }
    else addPerson({ key: `new:${lower}`, name });
    setNewName("");
  };
  const removePerson = (key: string) => { setPeople(list => list.filter(p => p.key !== key)); if (payer === key) setPayer(me); };

  const save = async () => {
    if (lock.current) return;
    setError("");
    if (!description.trim()) return setError("Add a description");
    if (!(total > 0) || Math.round(total * 100) !== total * 100) return setError("Enter a valid amount");
    if (people.length < 2) return setError("Add at least one friend");
    if (shares.some(s => !(s >= 0))) return setError("Shares can't be negative");
    if (Math.round(shareSum * 100) !== Math.round(total * 100)) return setError(`Shares add up to ${fmt(shareSum)}, the bill is ${fmt(total)}`);
    lock.current = true; setBusy(true);
    try {
      const members: NewSplitMember[] = people.map((p, i) => ({
        name: p.isMe ? myName : p.name, share: shares[i], isPayer: p.key === payer, isMe: p.isMe, friendId: p.friendId, inviteId: p.inviteId,
      }));
      const res = await createSplit({ description: description.trim(), amount: total, spentOn: date, myName, members });
      // Invite everyone not connected yet: new names and earlier pending invites.
      const shareOf = (name: string) => shares[people.findIndex(p => p.name.toLowerCase() === name.toLowerCase())];
      const toShare: InviteToShare[] = [
        ...res.invites.map(i => ({ name: i.name, token: i.token, description: description.trim(), share: shareOf(i.name) })),
        ...people.flatMap(p => {
          const token = p.inviteId && invites.find(i => i.id === p.inviteId)?.token;
          return token ? [{ name: p.name, token, description: description.trim(), share: shareOf(p.name) }] : [];
        }),
      ];
      await onSaved(toShare);
    } catch (e) { setError(errorText(e)); }
    finally { lock.current = false; setBusy(false); }
  };

  return <Sheet title="Add a split" onClose={() => { if (!busy) onClose(); }}>
    <form className="space-y-4" onSubmit={e => { e.preventDefault(); void save(); }}>
      <label className="field-label">Description<input required autoFocus className="field" maxLength={200} placeholder="Dinner at Bademiya" value={description} onChange={e => setDescription(e.target.value)} /></label>
      <label className="field-label">Bill total ({currency})<input required className="field amount-field" inputMode="decimal" type="number" min="0.01" step="0.01" placeholder="0.00" value={amount} onChange={e => setAmount(e.target.value)} /></label>

      <div>
        <p className="field-label">With</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {people.map(p => <span key={p.key} className="inline-flex items-center gap-1 rounded-full bg-teal-600/10 px-3 py-1.5 text-sm text-teal-800 dark:text-teal-300">
            {p.name}{p.inviteId || p.key.startsWith("new:") ? <small className="opacity-70"> · invite</small> : null}
            {!p.isMe && <button type="button" aria-label={`Remove ${p.name}`} onClick={() => removePerson(p.key)}><X size={14} /></button>}
          </span>)}
        </div>
        <div className="mt-2 flex gap-2">
          <input className="field !mt-0" placeholder="Friend's name, e.g. Arbaaz" maxLength={60} list="split-friends" value={newName}
            onChange={e => setNewName(e.target.value)} onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); addNew(); } }} />
          <button type="button" className="small-button shrink-0" onClick={addNew}>Add</button>
        </div>
        <datalist id="split-friends">{suggestions.map(s => <option key={s.key} value={s.name} />)}</datalist>
        {!!suggestions.length && <div className="mt-2 flex flex-wrap gap-2">{suggestions.map(s => <button type="button" key={s.key} className="small-button !min-h-9 !py-1" onClick={() => addPerson(s)}>+ {s.name}{s.inviteId ? " (invited)" : ""}</button>)}</div>}
        {people.some(p => p.key.startsWith("new:")) && <p className="info-note mt-2 text-xs text-slate-500">New people get an invite link. Once they sign in, this split shows up in their app.</p>}
      </div>

      <label className="field-label">Paid by<select className="field" value={payer} onChange={e => {
        // Picking a friend who isn't in the split yet adds them to it.
        const friend = suggestions.find(s => s.key === e.target.value);
        if (friend) addPerson(friend);
        setPayer(e.target.value);
      }}>
        <optgroup label="In this split">
          {people.map(p => <option key={p.key} value={p.key}>{p.isMe ? "You" : p.name}</option>)}
        </optgroup>
        {!!suggestions.length && <optgroup label="Your friends">
          {suggestions.map(s => <option key={s.key} value={s.key}>{s.name}{s.inviteId ? " (invited)" : ""}</option>)}
        </optgroup>}
      </select></label>
      {payer !== me && <p className="text-xs text-slate-500">{people.find(p => p.key === payer)?.name} paid, so everyone else's share is owed to them.</p>}

      <div className="segmented"><button type="button" className={mode === "equal" ? "active" : ""} onClick={() => setMode("equal")}>Equally</button><button type="button" className={mode === "exact" ? "active" : ""} onClick={() => setMode("exact")}>Exact amounts</button></div>
      <div className="surface space-y-2 p-3">{people.map((p, i) => <label key={p.key} className="flex items-center justify-between gap-3 text-sm">
        <span>{p.name}</span>
        {mode === "equal" ? <strong>{fmt(shares[i] ?? 0)}</strong> : <input aria-label={`${p.name} share`} className="field !mt-0 !w-28" inputMode="decimal" type="number" min="0" step="0.01" placeholder="0" value={exact[p.key] ?? ""} onChange={e => setExact({ ...exact, [p.key]: e.target.value })} />}
      </label>)}
        {mode === "exact" && <p className={`text-xs ${Math.round(shareSum * 100) === Math.round(total * 100) ? "text-slate-500" : "text-red-600"}`}>{fmt(shareSum)} of {fmt(total)}</p>}
      </div>

      <label className="field-label">Date<input required type="date" className="field" value={date} onChange={e => setDate(e.target.value)} /></label>
      {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
      <button className="primary-button w-full" disabled={busy}>{busy ? "Saving…" : "Save split"}</button>
    </form>
  </Sheet>;
}

function InviteSheet({ invites, inviter, currency, onClose }: { invites: InviteToShare[]; inviter: string; currency: string; onClose: () => void }) {
  const message = (i: InviteToShare) => [
    `Hi ${i.name}, ${inviter} added you to a split on SpendWise${i.description ? `: ${i.description}` : ""}.`,
    i.share ? `Your share: ${formatAmount(i.share, currency)}.` : "",
    `Join to see your splits and settle up: ${inviteUrl(i.token)}`,
  ].filter(Boolean).join("\n");
  const copy = async (i: InviteToShare) => {
    try { await navigator.clipboard.writeText(message(i)); pushToast({ kind: "success", message: "Invite copied" }); }
    catch { pushToast({ kind: "error", message: "Couldn't copy. Long-press the link to copy it." }); }
  };
  const share = async (i: InviteToShare) => {
    try { await navigator.share({ title: "SpendWise split", text: message(i) }); } catch { /* cancelled */ }
  };
  return <Sheet title={invites.length > 1 ? "Invite your friends" : `Invite ${invites[0]?.name}`} onClose={onClose}>
    <p className="text-sm text-slate-500">{invites.length > 1 ? "These people aren't" : `${invites[0]?.name} isn't`} on SpendWise with you yet. Send the link; once they sign in, the split appears in their app.</p>
    <div className="mt-4 space-y-3">{invites.map(i => <div key={i.token} className="surface p-3">
      <p className="font-semibold">{i.name}{i.share ? <span className="font-normal text-slate-500"> · {formatAmount(i.share, currency)}</span> : null}</p>
      <p className="mt-1 break-all text-xs text-slate-500">{inviteUrl(i.token)}</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <a className="small-button inline-flex items-center" target="_blank" rel="noopener noreferrer" href={`https://wa.me/?text=${encodeURIComponent(message(i))}`}>WhatsApp</a>
        {"share" in navigator && <button type="button" className="small-button inline-flex items-center gap-1" onClick={() => void share(i)}><Share2 size={14} />Share</button>}
        <button type="button" className="small-button inline-flex items-center gap-1" onClick={() => void copy(i)}><Copy size={14} />Copy</button>
      </div>
    </div>)}</div>
    <button type="button" className="primary-button mt-5 w-full" onClick={onClose}>Done</button>
  </Sheet>;
}
