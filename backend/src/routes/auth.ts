import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import db from '../lib/db';
import { canDelete as canDeleteFor } from '../lib/permissions';

const router = Router();

router.post('/login', (req: Request, res: Response) => {
  const { email, password } = req.body as { email: string; password: string };
  if (!email || !password) return res.status(400).json({ error: 'Email and password required' });

  const raw = db.prepare('SELECT * FROM managers WHERE LOWER(TRIM(email)) = LOWER(TRIM(?))').get(email) as any;
  const manager = raw ? Object.assign({}, raw) : null;
  if (!manager) return res.status(401).json({ error: 'Invalid credentials' });
  // Invited users have no password until they set one through their link;
  // disabled users cannot sign in at all. Both are refused BEFORE any
  // password comparison, with the same message as a wrong password, so the
  // login form never reveals which accounts exist.
  const status = manager.status ?? 'active';
  if (status !== 'active' || !String(manager.password_hash ?? '').startsWith('$2')) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  const valid = bcrypt.compareSync(password, manager.password_hash);
  if (!valid) return res.status(401).json({ error: 'Invalid credentials' });
  db.prepare('UPDATE managers SET last_login_at = ? WHERE id = ?').run(new Date().toISOString(), manager.id);

  const isTest = !!manager.is_test;
  // Effective permission: Owner and Admin always; a Manager only by grant.
  const canDelete = canDeleteFor(manager);
  const token = jwt.sign(
    { id: manager.id, name: manager.name, email: manager.email, role: manager.role, is_test: isTest, can_delete: canDelete },
    process.env.JWT_SECRET || 'dev-secret',
    { expiresIn: '8h' }
  );

  return res.json({
    token,
    manager: { id: manager.id, name: manager.name, email: manager.email, role: manager.role, is_test: isTest, can_delete: canDelete },
  });
});

// JWT-protected password change
router.post('/change-password', async (req: Request, res: Response) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' });

  let payload: any;
  try {
    payload = jwt.verify(authHeader.slice(7), process.env.JWT_SECRET || 'dev-secret');
  } catch {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { currentPassword, newPassword } = req.body as { currentPassword: string; newPassword: string };
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'currentPassword and newPassword required' });
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters' });
  }

  const manager = db.prepare('SELECT * FROM managers WHERE id = ?').get(payload.id) as any;
  if (!manager) return res.status(401).json({ error: 'Unauthorized' });

  const match = await bcrypt.compare(currentPassword, manager.password_hash);
  if (!match) return res.status(401).json({ error: 'Current password incorrect' });

  const hash = await bcrypt.hash(newPassword, 12);
  db.prepare('UPDATE managers SET password_hash = ? WHERE id = ?').run(hash, manager.id);

  return res.json({ success: true });
});

// ── Invite links: set a password (PUBLIC — the token is the credential) ──────
// The token in the email is never stored: only its SHA-256 hash is. It works
// once, for 72 hours, and only for an account still waiting on its invite.
const hashToken = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
function inviteFor(token: string): any | null {
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const raw = db.prepare("SELECT * FROM managers WHERE invite_token_hash = ? AND status = 'invited'").get(hashToken(token)) as any;
  return raw ? Object.assign({}, raw) : null;
}
const inviteExpired = (m: any) => !m.invite_expires_at || new Date(m.invite_expires_at).getTime() < Date.now();

router.get('/invite/:token', (req: Request, res: Response) => {
  const m = inviteFor(req.params.token);
  if (!m) return res.status(404).json({ error: 'This invite link is not valid, or has already been used.' });
  if (inviteExpired(m)) return res.status(410).json({ error: 'This invite link has expired. Ask an Owner or Admin to resend it.' });
  res.json({ name: m.name, email: m.email, role: m.role, expires_at: m.invite_expires_at });
});

router.post('/invite/:token', async (req: Request, res: Response) => {
  const m = inviteFor(req.params.token);
  if (!m) return res.status(404).json({ error: 'This invite link is not valid, or has already been used.' });
  if (inviteExpired(m)) return res.status(410).json({ error: 'This invite link has expired. Ask an Owner or Admin to resend it.' });
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (password.length < 10) return res.status(400).json({ error: 'Choose a password of at least 10 characters.' });
  const hash = await bcrypt.hash(password, 12);
  // Consumed in the same statement that activates the account: the link
  // cannot be used twice, even by two tabs at once.
  const r = db.prepare(`
    UPDATE managers SET password_hash = ?, status = 'active', invite_token_hash = NULL,
           invite_token_enc = NULL, invite_token_iv = NULL, invite_expires_at = NULL
     WHERE id = ? AND status = 'invited' AND invite_token_hash = ?
  `).run(hash, m.id, hashToken(req.params.token));
  if (Number(r.changes) !== 1) return res.status(409).json({ error: 'This invite link has already been used.' });
  db.prepare('INSERT INTO audit_log (action, manager, manager_id, metadata) VALUES (?, ?, ?, ?)')
    .run('user_invite_accepted', m.name, m.id, JSON.stringify({ email: m.email, role: m.role }));
  res.json({ success: true, email: m.email });
});

// ONE-TIME emergency reset — inert unless RESET_SECRET env var is set
router.post('/admin-reset', async (req: Request, res: Response) => {
  const secret = process.env.RESET_SECRET;
  if (!secret) return res.status(404).json({ error: 'Not found' });

  if (req.headers['x-reset-secret'] !== secret) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  const { email, newPassword } = req.body as { email: string; newPassword: string };
  if (!email || !newPassword) {
    return res.status(400).json({ error: 'email and newPassword required' });
  }

  const hash = await bcrypt.hash(newPassword, 12);
  const result = db.prepare('UPDATE managers SET password_hash = ? WHERE email = ?')
    .run(hash, email) as { changes: number };

  return res.json({ updated: result.changes });
});

export default router;
