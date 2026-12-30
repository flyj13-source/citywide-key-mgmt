// ── User accounts: invite, role, disable ─────────────────────────────────────
// Individual logins, so every action in the Audit Log names the person who
// took it rather than whoever's shared password was used.
//
// PASSWORDS ARE NEVER GENERATED, LOGGED OR SHOWN. An invited account holds no
// password at all — only a marker no password can match — until its holder
// sets one through a one-time link. The link's token is random, emailed once,
// and stored only as a SHA-256 hash; it expires after 72 hours.
//
// Owner protection: only an Owner can change, disable or demote an Owner, or
// make someone an Owner. The last active Owner can never be removed.

import crypto from 'crypto';
import db from './db';
import { brandedShell, emailButton, sendBranded, type MailResult } from './custodyMail';
import { recordSend, latestForUser, type DeliveryStatus } from './emailTracking';
import { ROLES, isOwner, type Role } from './permissions';
import { encrypt, decrypt } from './crypto';

export const INVITE_TTL_MS = 72 * 60 * 60 * 1000;
/** No bcrypt hash starts with "!", so no password can ever match this. */
const NO_PASSWORD = '!invite-pending';

const frontendBase = (): string => process.env.FRONTEND_URL || 'http://localhost:5173';
const hashToken = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
const obj = (r: any) => (r ? Object.assign({}, r) : null);
const isEmail = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

type Actor = { id: number; name: string; role: string };

export class UserError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export interface UserView {
  id: number; name: string; email: string; role: Role; status: 'active' | 'invited' | 'disabled';
  can_delete: boolean; invited_by: string | null; invited_at: string | null;
  invite_expires_at: string | null; last_login_at: string | null;
  disabled_at: string | null; disabled_by: string | null; is_test: boolean;
  invite_delivery: DeliveryStatus | null;
}

export function listUsers(): UserView[] {
  return (db.prepare('SELECT * FROM managers ORDER BY CASE role WHEN \'owner\' THEN 0 WHEN \'admin\' THEN 1 ELSE 2 END, name')
    .all() as any[]).map(obj).map(view);
}

function view(m: any): UserView {
  return {
    id: m.id, name: m.name, email: m.email, role: m.role, status: m.status ?? 'active',
    can_delete: !!m.can_delete, invited_by: m.invited_by ?? null, invited_at: m.invited_at ?? null,
    invite_expires_at: m.invite_expires_at ?? null, last_login_at: m.last_login_at ?? null,
    disabled_at: m.disabled_at ?? null, disabled_by: m.disabled_by ?? null, is_test: !!m.is_test,
    invite_delivery: latestForUser(m.id),
  };
}

const userById = (id: number) => obj(db.prepare('SELECT * FROM managers WHERE id = ?').get(id));

function audit(actor: Actor, action: string, target: any, meta: Record<string, any>) {
  db.prepare('INSERT INTO audit_log (action, manager, manager_id, metadata) VALUES (?, ?, ?, ?)')
    .run(action, actor.name, actor.id || null, JSON.stringify({ user_id: target.id, user: target.name, email: target.email, ...meta }));
}

const activeOwners = () => Number(obj(db.prepare(
  "SELECT COUNT(*) AS c FROM managers WHERE role = 'owner' AND COALESCE(status, 'active') = 'active'",
).get()).c) || 0;

/** Owner protection, in one place. */
function guardOwner(actor: Actor, target: any, nextRole?: Role) {
  if (isOwner(target) && !isOwner(actor)) throw new UserError(403, 'Only an Owner can change an Owner.');
  if (nextRole === 'owner' && !isOwner(actor)) throw new UserError(403, 'Only an Owner can make someone an Owner.');
}

/** Mint a fresh invite token, email it, and record the send. Returns the mail result. */
async function sendInvite(actor: Actor, user: any): Promise<MailResult> {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + INVITE_TTL_MS).toISOString();
  const enc = encrypt(token);
  db.prepare('UPDATE managers SET invite_token_hash = ?, invite_token_enc = ?, invite_token_iv = ?, invite_expires_at = ? WHERE id = ?')
    .run(hashToken(token), enc.encrypted, enc.iv, expires, user.id);
  const link = inviteLink(token);
  const roleLabel = user.role === 'admin' ? 'an Admin' : user.role === 'owner' ? 'an Owner' : 'a Manager';
  // A deploy-time invite has no person behind the click: say City Wide Boston.
  const inviter = actor.id > 0 ? actor.name : 'City Wide Boston';
  const html = brandedShell(
    'You have been invited',
    'City Wide Boston · Key Management',
    `<p style="margin:0 0 12px;font-size:14px;color:#1a1a1a">Hello ${escapeHtml(user.name)},</p>
     <p style="margin:0 0 18px;font-size:14px;color:#1a1a1a">${escapeHtml(inviter)} has invited you to the City Wide
       Boston Key Management system as ${roleLabel}. Choose your password to activate your account.</p>
     ${emailButton(link, 'Set your password')}
     <p style="margin:16px 0 0;font-size:12px;color:#6b6b68">This link works once and expires in 72 hours.
       If it has expired, ask an Owner or Admin to resend your invite.</p>
     <p style="margin:10px 0 0;font-size:11px;color:#6b6b68;word-break:break-all">${escapeHtml(link)}</p>`,
  );
  const text = `${inviter} has invited you to City Wide Boston Key Management as ${roleLabel}.\n\n`
    + `Set your password (works once, expires in 72 hours): ${link}`;
  const mail = await sendBranded('Your City Wide Key Management invite', html, text, [user.email]);
  recordSend(mail, { kind: 'user_invite', userId: user.id });
  return mail;
}

const inviteLink = (token: string) => `${frontendBase()}/set-password/${token}`;

/**
 * The CURRENT one-time invite link, for handing over directly (quarantined
 * email). The same link the email carries — copying it does not create a new
 * one or invalidate the emailed one. Audit-logged every time. Refused once the
 * invite is used, expired, or the account is disabled.
 */
export function copyInviteLink(actor: Actor, id: number): { link: string; expires_at: string } {
  const user = userById(id);
  if (!user) throw new UserError(404, 'User not found.');
  guardOwner(actor, user);
  if ((user.status ?? 'active') !== 'invited') throw new UserError(409, `${user.name} is not waiting on an invite.`);
  if (!user.invite_token_enc || !user.invite_token_iv) {
    throw new UserError(409, 'This invite was sent before links could be copied. Resend the invite, then copy the new link.');
  }
  if (!user.invite_expires_at || new Date(user.invite_expires_at).getTime() < Date.now()) {
    throw new UserError(410, 'This invite has expired. Resend it to create a new link.');
  }
  const token = decrypt(user.invite_token_enc, user.invite_token_iv);
  audit(actor, 'user_invite_link_copied', user, { expires_at: user.invite_expires_at });
  return { link: inviteLink(token), expires_at: user.invite_expires_at };
}

const escapeHtml = (v: any) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

export async function inviteUser(actor: Actor, input: { name: string; email: string; role: Role }) {
  const name = String(input.name ?? '').trim();
  const email = String(input.email ?? '').trim();
  const role = input.role;
  if (!name) throw new UserError(400, 'A name is required.');
  if (!isEmail(email)) throw new UserError(400, `"${email}" is not a valid email address.`);
  if (!ROLES.includes(role)) throw new UserError(400, 'Role must be owner, admin or manager.');
  guardOwner(actor, {}, role);
  const existing = obj(db.prepare('SELECT * FROM managers WHERE LOWER(TRIM(email)) = LOWER(?)').get(email));
  if (existing) throw new UserError(409, `${existing.name} already has an account with ${email}.`);
  const r = db.prepare(`
    INSERT INTO managers (name, email, password_hash, role, status, invited_by, invited_at, can_delete)
    VALUES (?, ?, ?, ?, 'invited', ?, ?, 0)
  `).run(name, email, NO_PASSWORD, role, actor.name, new Date().toISOString());
  const user = userById(Number(r.lastInsertRowid));
  const mail = await sendInvite(actor, user);
  audit(actor, 'user_invited', user, { role, sent: mail.ok, error: mail.error ?? undefined });
  return { user: view(userById(user.id)), mail };
}

export async function resendInvite(actor: Actor, id: number) {
  const user = userById(id);
  if (!user) throw new UserError(404, 'User not found.');
  if ((user.status ?? 'active') !== 'invited') throw new UserError(409, `${user.name} has already set a password.`);
  guardOwner(actor, user);
  // The previous link stops working: the token hash is replaced.
  const mail = await sendInvite(actor, user);
  audit(actor, 'user_invite_resent', user, { sent: mail.ok, error: mail.error ?? undefined });
  return { user: view(userById(id)), mail };
}

export function changeRole(actor: Actor, id: number, role: Role) {
  const user = userById(id);
  if (!user) throw new UserError(404, 'User not found.');
  if (!ROLES.includes(role)) throw new UserError(400, 'Role must be owner, admin or manager.');
  guardOwner(actor, user, role);
  if (isOwner(user) && role !== 'owner' && activeOwners() <= 1) {
    throw new UserError(409, 'There must always be at least one active Owner.');
  }
  if (user.role === role) return view(user);
  db.prepare('UPDATE managers SET role = ? WHERE id = ?').run(role, id);
  audit(actor, 'user_role_changed', user, { from: user.role, to: role });
  return view(userById(id));
}

export function setDisabled(actor: Actor, id: number, disabled: boolean) {
  const user = userById(id);
  if (!user) throw new UserError(404, 'User not found.');
  if (user.id === actor.id && disabled) throw new UserError(409, 'You cannot disable your own account.');
  guardOwner(actor, user);
  if (disabled && isOwner(user) && activeOwners() <= 1) {
    throw new UserError(409, 'There must always be at least one active Owner.');
  }
  if (disabled) {
    // History stays: nothing is deleted, the account simply cannot sign in,
    // and any session it already had is refused on its next request.
    db.prepare(`UPDATE managers SET status = 'disabled', disabled_at = ?, disabled_by = ?,
      invite_token_hash = NULL, invite_token_enc = NULL, invite_token_iv = NULL, invite_expires_at = NULL WHERE id = ?`)
      .run(new Date().toISOString(), actor.name, id);
    audit(actor, 'user_disabled', user, { previous_status: user.status ?? 'active' });
  } else {
    if ((user.status ?? 'active') !== 'disabled') return view(user);
    // Back to active if they had a password; otherwise back to awaiting an invite.
    const next = String(user.password_hash ?? '').startsWith('$2') ? 'active' : 'invited';
    db.prepare('UPDATE managers SET status = ?, disabled_at = NULL, disabled_by = NULL WHERE id = ?').run(next, id);
    audit(actor, 'user_enabled', user, { status: next });
  }
  return view(userById(id));
}
