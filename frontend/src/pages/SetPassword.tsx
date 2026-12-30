// ── Set your password — opened from an invite email (public) ─────────────────
// The token in the link is the only credential; it works once, for 72 hours.
// Nothing here is logged, and the password goes straight to the server.

import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { CWLogoSidebar } from '../components/CWLogo';
import { getInvite, acceptInvite } from '../lib/api';

export default function SetPassword() {
  const { token = '' } = useParams();
  const [invite, setInvite] = useState<{ name: string; email: string; role: string } | null>(null);
  const [loadError, setLoadError] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    getInvite(token)
      .then((r) => (r.status === 200 ? setInvite(r.body) : setLoadError(r.body?.error || 'This invite link is not valid.')))
      .catch(() => setLoadError('Could not load this invite.'));
  }, [token]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (password.length < 10) { setError('Choose a password of at least 10 characters.'); return; }
    if (password !== confirm) { setError('The two passwords do not match.'); return; }
    setSaving(true);
    try {
      const r = await acceptInvite(token, password);
      if (r.status === 200) setDone(true); else setError(r.body?.error || 'Could not set your password.');
    } catch { setError('Could not set your password.'); }
    finally { setSaving(false); }
  };

  return (
    <div className="min-h-screen bg-cw-bg flex items-start justify-center px-4 py-10">
      <div className="w-full max-w-sm space-y-4">
        <div className="bg-white border border-cw-border rounded-lg p-6 flex justify-center">
          <CWLogoSidebar className="w-40 h-auto" />
        </div>
        <div className="bg-white border border-cw-border rounded-lg p-6">
          {loadError ? (
            <p className="text-sm text-[#C0272D]">{loadError}</p>
          ) : done ? (
            <div className="space-y-3 text-center">
              <h1 className="text-lg font-bold">Your password is set</h1>
              <p className="text-sm text-cw-muted">Sign in with {invite?.email}.</p>
              <Link to="/login" className="btn-primary inline-block">Go to sign in</Link>
            </div>
          ) : !invite ? (
            <p className="text-sm text-cw-muted text-center">Loading…</p>
          ) : (
            <form onSubmit={submit} className="space-y-3">
              <h1 className="text-lg font-bold">Welcome, {invite.name}</h1>
              <p className="text-sm text-cw-muted">Choose a password for {invite.email}.</p>
              <input type="email" value={invite.email} autoComplete="username" readOnly hidden />
              <label className="block text-xs text-cw-muted">New password
                <input type="password" className="input mt-1" autoComplete="new-password" value={password}
                  onChange={(e) => setPassword(e.target.value)} minLength={10} required />
              </label>
              <label className="block text-xs text-cw-muted">Confirm password
                <input type="password" className="input mt-1" autoComplete="new-password" value={confirm}
                  onChange={(e) => setConfirm(e.target.value)} required />
              </label>
              {error && <p className="text-sm text-[#C0272D]">{error}</p>}
              <button type="submit" disabled={saving} className="btn-primary w-full">{saving ? 'Saving…' : 'Set password'}</button>
              <p className="text-[11px] text-cw-muted">At least 10 characters. This link works once.</p>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
