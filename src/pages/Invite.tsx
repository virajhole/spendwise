import { useEffect, useRef, useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { Loader2, Users } from "lucide-react";
import { useAuth } from "../auth/AuthProvider";
import { isSupabaseConfigured } from "../lib/supabase";
import { acceptInvite, clearPendingInvite, previewInvite, rememberPendingInvite } from "../splitwise/api";
import { pushToast } from "../store/toast";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Landing page for a split invite link (/invite/:token). Signed-out visitors
 * see who invited them and sign in; the token is remembered so the invite is
 * accepted right after login, and their splits appear in the Split tab.
 */
export default function Invite() {
  const { token = "" } = useParams();
  const { session, initializing } = useAuth();
  const navigate = useNavigate();
  const [preview, setPreview] = useState<{ inviter_name: string; name: string; accepted: boolean } | null | undefined>(undefined);
  const [error, setError] = useState("");
  const accepting = useRef(false);
  const valid = UUID.test(token);

  useEffect(() => {
    if (!valid || !isSupabaseConfigured) return;
    rememberPendingInvite(token);
    previewInvite(token).then(setPreview).catch(() => setPreview(null));
  }, [token, valid]);

  useEffect(() => {
    if (!valid || initializing || !session || accepting.current) return;
    accepting.current = true;
    acceptInvite(token)
      .then(res => {
        clearPendingInvite();
        pushToast({ kind: "success", message: `You're connected with ${res.inviter_name}. Your splits are here.` });
        navigate("/splitwise", { replace: true });
      })
      .catch(e => {
        clearPendingInvite();
        setError(e instanceof Error ? e.message : "Couldn't accept this invite");
      });
  }, [token, valid, session, initializing, navigate]);

  if (!isSupabaseConfigured) return <Navigate to="/" replace />;

  return <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 pt-[calc(env(safe-area-inset-top,0px)+48px)] pb-8">
    <div className="mx-auto w-full max-w-[400px] text-center">
      <div className="mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-3xl bg-teal-600 text-white shadow-lg shadow-teal-600/30"><Users size={30} aria-hidden /></div>
      {!valid ? <><h1 className="text-2xl font-bold">Invite link not valid</h1><p className="mt-2 text-sm text-slate-500">Ask your friend to send the link again.</p></>
        : error ? <><h1 className="text-2xl font-bold">Couldn't join</h1><p role="alert" className="mt-2 text-sm text-red-600">{error}</p><Link className="primary-button mt-6 inline-flex" to="/splitwise">Go to Split</Link></>
        : session ? <p role="status" className="flex items-center justify-center gap-2 text-sm text-slate-500"><Loader2 className="animate-spin" size={18} />Adding your splits…</p>
        : preview === undefined ? <Loader2 className="mx-auto animate-spin text-teal-600" aria-label="Loading" />
        : preview === null ? <><h1 className="text-2xl font-bold">Invite link not valid</h1><p className="mt-2 text-sm text-slate-500">Ask your friend to send the link again.</p></>
        : <>
          <h1 className="text-2xl font-bold">Hi {preview.name}!</h1>
          <p className="mt-2 text-sm text-slate-500"><strong>{preview.inviter_name}</strong> split some bills with you on SpendWise. Sign in or create a free account to see what's yours and settle up.</p>
          <Link className="primary-button mt-6 flex w-full items-center justify-center" to="/login">Sign in to see your splits</Link>
        </>}
    </div>
  </div>;
}
