// ── Manage Users (Settings) — Owner and Admin ────────────────────────────────
// Invite, change role, disable / re-enable, resend invite. Passwords never
// appear: an invitee sets their own through a one-time emailed link. Only an
// Owner can change an Owner — the server enforces it; the screen just does
// not offer what would be refused.

import { useCallback, useEffect, useState } from 'react';
import { getManager } from '../lib/auth';
import {
  getUsers, inviteAppUser, resendAppUserInvite, setAppUserRole, setAppUserDisabled, copyAppUserInviteLink,
  type AppUser, type UserRole,
} from '../lib/api';
import DeliveryBadge from './DeliveryBadge';

const ROLE_LABEL: Record<UserRole, string> = { owner: 'Owner', admin: 'Admin', manager: 'Manager' };
const fmt = (iso: string | null) => iso
  ? new Date(iso).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
  : '—';

function StatusPill({ u }: { u: AppUser }) {
  const s = u.status === 'active'
    ? { label: 'Active', cls: 'bg-[#e8f5ea] text-[#2d7a3a] border-[#2d7a3a]' }
    : u.status === 'invited'
      ? { label: 'Invited', cls: 'bg-[#fff8e6] text-[#7a5a00] border-[#e8cf8a]' }
      : { label: 'Disabled', cls: 'bg-[#eeeeec] text-[#6b6b68] border-[#d5d5d1]' };
  return <span className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-semibold border ${s.cls}`}>{s.label}</span>;
}

export default function ManageUsers() {
  const me = getManager();
  const iAmOwner = me?.role === 'owner';
  const [users, setUsers] = useState<AppUser[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  // A saved account whose invite did not send is a warning, not a success.
  const [warn, setWarn] = useState('');
  // The link shown after "Copy invite link", for whoever it belongs to.
  const [shownLink, setShownLink] = useState<{ id: number; link: string; expires_at: string } | null>(null);
  const [busy, setBusy] = useState<number | 'invite' | null>(null);
  const [form, setForm] = useState<{ name: string; email: string; role: UserRole }>({ name: '', email: '', role: 'manager' });

  const load = useCallback(() => {
    getUsers().then((d) => setUsers(d.users)).catch((e) => setError(e?.message || 'Could not load users'));
  }, []);
  useEffect(() => { load(); }, [load]);

  const act = async (id: number | 'invite', fn: () => Promise<string>) => {
    setBusy(id); setError(''); setNotice(''); setWarn('');
    try {
      const msg = await fn();
      if (msg.startsWith('Saved, but')) setWarn(msg); else setNotice(msg);
      load();
    }
    catch (e: any) { setError(e?.message || 'That did not work'); }
    finally { setBusy(null); }
  };
  const mailNote = (m: { ok: boolean; error: string | null }, email: string) =>
    m.ok ? `Invite emailed to ${email}.` : `Saved, but the invite email did not send: ${m.error ?? 'unknown error'}`;

  // What this person may change about that person — mirrors the server.
  const canTouch = (u: AppUser) => u.id !== me?.id && (iAmOwner || u.role !== 'owner');
  const roleChoices: UserRole[] = iAmOwner ? ['owner', 'admin', 'manager'] : ['admin', 'manager'];

  return (
    <div className="card overflow-hidden">
      <div className="px-5 py-3 bg-cw-black">
        <h2 className="text-white font-semibold text-sm">Manage Users</h2>
      </div>
      <div className="px-5 py-4 space-y-4">
        <p className="text-xs text-cw-muted">
          Each person signs in with their own account, so the Audit Log shows who did what. Admins can do everything
          the Owner can, except change an Owner. Disabled users cannot sign in; their history stays.
        </p>

        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            act('invite', async () => {
              const r = await inviteAppUser(form);
              setForm({ name: '', email: '', role: 'manager' });
              return mailNote(r.invite_email, r.user.email);
            });
          }}
        >
          <label className="text-xs">
            <span className="block text-cw-muted mb-1">Name</span>
            <input className="input !w-48" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
          </label>
          <label className="text-xs">
            <span className="block text-cw-muted mb-1">Email</span>
            <input type="email" className="input !w-64" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required />
          </label>
          <label className="text-xs">
            <span className="block text-cw-muted mb-1">Role</span>
            <select className="input !w-auto" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as UserRole })}>
              {roleChoices.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
            </select>
          </label>
          <button type="submit" disabled={busy === 'invite'} className="btn-primary h-[38px]">
            {busy === 'invite' ? 'Sending…' : 'Send invite'}
          </button>
          <span className="text-[11px] text-cw-muted basis-full">
            They get a one-time link to set their own password. It expires in 72 hours.
          </span>
        </form>

        {notice && <p className="text-sm text-green-800 bg-green-50 border border-green-200 rounded px-3 py-2">{notice}</p>}
        {warn && <p className="text-sm text-[#7a5a00] bg-[#fff8e6] border border-[#e8cf8a] rounded px-3 py-2">{warn}</p>}
        {error && <p className="text-sm text-[#C0272D] bg-[#fbeaea] border border-[#f0c9cb] rounded px-3 py-2">{error}</p>}

        <div className="overflow-x-auto border border-cw-border rounded">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-xs text-cw-muted">
              <tr>
                <th className="text-left px-3 py-2 font-medium">Name</th>
                <th className="text-left px-3 py-2 font-medium">Role</th>
                <th className="text-left px-3 py-2 font-medium">Status</th>
                <th className="text-left px-3 py-2 font-medium">Last sign-in / invite</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {users.map((u) => (
                <tr key={u.id} className={u.status === 'disabled' ? 'opacity-60' : ''}>
                  <td className="px-3 py-2">
                    <div className="font-medium text-[#1a1a1a]">{u.name}{u.id === me?.id && <span className="text-cw-muted font-normal"> (you)</span>}</div>
                    <div className="text-xs text-cw-muted">{u.email}</div>
                  </td>
                  <td className="px-3 py-2">
                    {canTouch(u) ? (
                      <select
                        className="input !w-auto !py-1 text-xs"
                        value={u.role}
                        disabled={busy === u.id}
                        onChange={(e) => act(u.id, async () => {
                          const r = await setAppUserRole(u.id, e.target.value as UserRole);
                          return `${r.user.name} is now ${ROLE_LABEL[r.user.role]}.`;
                        })}
                      >
                        {[...new Set([u.role, ...roleChoices])].map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
                      </select>
                    ) : <span className="text-xs font-semibold">{ROLE_LABEL[u.role] ?? u.role}</span>}
                  </td>
                  <td className="px-3 py-2"><StatusPill u={u} /></td>
                  <td className="px-3 py-2 text-xs text-cw-muted min-w-[220px]">
                    {u.status === 'invited' ? (
                      <span className="inline-flex items-center gap-1.5 flex-wrap">
                        Invited {fmt(u.invited_at)} · link expires {fmt(u.invite_expires_at)}
                        <DeliveryBadge status={u.invite_delivery} />
                      </span>
                    ) : u.status === 'disabled'
                      ? <>Disabled {fmt(u.disabled_at)}{u.disabled_by ? ` by ${u.disabled_by}` : ''}</>
                      : <>Last sign-in {fmt(u.last_login_at)}</>}
                  </td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">
                    {canTouch(u) && (
                      <span className="inline-flex gap-2">
                        {u.status === 'invited' && (
                          <>
                            <button className="text-xs text-[#C0272D] hover:underline" disabled={busy === u.id}
                              onClick={() => act(u.id, async () => { setShownLink(null); return mailNote((await resendAppUserInvite(u.id)).invite_email, u.email); })}>
                              Resend invite
                            </button>
                            <button className="text-xs text-[#1a1a1a] hover:underline" disabled={busy === u.id}
                              title="For handing over directly when the email is quarantined. Every copy is recorded in the Audit Log."
                              onClick={() => act(u.id, async () => {
                                const r = await copyAppUserInviteLink(u.id);
                                setShownLink({ id: u.id, ...r });
                                let copied = false;
                                try { await navigator.clipboard.writeText(r.link); copied = true; } catch { /* shown below to copy by hand */ }
                                return `${copied ? 'Copied' : 'Showing'} ${u.name}'s one-time invite link — recorded in the Audit Log.`;
                              })}>
                              Copy invite link
                            </button>
                          </>
                        )}
                        {u.status === 'disabled' ? (
                          <button className="text-xs text-[#1a1a1a] hover:underline" disabled={busy === u.id}
                            onClick={() => act(u.id, async () => `${(await setAppUserDisabled(u.id, false)).user.name} can sign in again.`)}>
                            Enable
                          </button>
                        ) : (
                          <button className="text-xs text-[#C0272D] hover:underline" disabled={busy === u.id}
                            onClick={() => {
                              if (!window.confirm(`Disable ${u.name}? They will not be able to sign in. Their history stays.`)) return;
                              act(u.id, async () => `${(await setAppUserDisabled(u.id, true)).user.name} is disabled.`);
                            }}>
                            Disable
                          </button>
                        )}
                      </span>
                    )}
                  </td>
                </tr>
              )).flatMap((row, i) => {
                const u = users[i];
                if (!shownLink || shownLink.id !== u.id || u.status !== 'invited') return [row];
                return [row, (
                  <tr key={`${u.id}-link`} className="bg-[#fff8e6]">
                    <td colSpan={5} className="px-3 py-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-semibold text-[#7a5a00]">One-time invite link for {u.name}</span>
                        <input readOnly className="input !w-auto flex-1 min-w-[280px] text-xs font-mono" value={shownLink.link}
                          onFocus={(e) => e.currentTarget.select()} />
                        <button className="text-xs text-cw-muted hover:underline" onClick={() => setShownLink(null)}>Hide</button>
                      </div>
                      <p className="text-[11px] text-[#7a5a00] mt-1">
                        Hand this only to {u.name} — whoever opens it first sets the password. It works once and expires {fmt(shownLink.expires_at)}.
                      </p>
                    </td>
                  </tr>
                )];
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
