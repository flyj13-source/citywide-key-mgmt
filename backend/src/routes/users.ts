// ── /api/users — Manage Users (Owner and Admin only) ─────────────────────────
import { Router, Response } from 'express';
import { requireAuth, AuthRequest } from '../middleware/auth';
import { isAdmin, DENIED_ADMIN } from '../lib/permissions';
import { listUsers, inviteUser, resendInvite, changeRole, setDisabled, copyInviteLink, UserError } from '../lib/users';

const router = Router();

router.use(requireAuth, (req: AuthRequest, res: Response, next) => {
  if (!isAdmin(req.manager)) return res.status(403).json({ error: DENIED_ADMIN });
  next();
});

const actorOf = (req: AuthRequest) => ({ id: req.manager!.id, name: req.manager!.name, role: req.manager!.role });
const fail = (res: Response, e: any) => (e instanceof UserError
  ? res.status(e.status).json({ error: e.message })
  : res.status(500).json({ error: e?.message || 'Something went wrong' }));
const mailOut = (m: any) => ({ ok: m.ok, recipients: m.recipients, error: m.error ?? null, message_id: m.messageId ?? null });

router.get('/', (_req: AuthRequest, res: Response) => res.json({ users: listUsers() }));

router.post('/', async (req: AuthRequest, res: Response) => {
  try {
    const r = await inviteUser(actorOf(req), { name: req.body?.name, email: req.body?.email, role: req.body?.role });
    res.status(201).json({ user: r.user, invite_email: mailOut(r.mail) });
  } catch (e) { fail(res, e); }
});

router.post('/:id(\\d+)/resend-invite', async (req: AuthRequest, res: Response) => {
  try {
    const r = await resendInvite(actorOf(req), Number(req.params.id));
    res.json({ user: r.user, invite_email: mailOut(r.mail) });
  } catch (e) { fail(res, e); }
});

// POST, not GET: it reveals a credential, and a GET can be prefetched or cached.
router.post('/:id(\\d+)/invite-link', (req: AuthRequest, res: Response) => {
  try { res.json(copyInviteLink(actorOf(req), Number(req.params.id))); } catch (e) { fail(res, e); }
});

router.patch('/:id(\\d+)/role', (req: AuthRequest, res: Response) => {
  try { res.json({ user: changeRole(actorOf(req), Number(req.params.id), req.body?.role) }); } catch (e) { fail(res, e); }
});

router.post('/:id(\\d+)/disable', (req: AuthRequest, res: Response) => {
  try { res.json({ user: setDisabled(actorOf(req), Number(req.params.id), true) }); } catch (e) { fail(res, e); }
});
router.post('/:id(\\d+)/enable', (req: AuthRequest, res: Response) => {
  try { res.json({ user: setDisabled(actorOf(req), Number(req.params.id), false) }); } catch (e) { fail(res, e); }
});

export default router;
