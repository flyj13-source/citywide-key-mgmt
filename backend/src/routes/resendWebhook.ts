// ── POST /api/webhooks/resend — delivery events from Resend ──────────────────
// Resend calls this when a message is delivered, bounced, or marked as spam
// (plus delays and failures). Each event is matched to the message we recorded
// at send time by Resend's email ID, and the latest status shows beside
// "Sent to" on the form and the registry row.
//
// SIGNED, NOT TRUSTED: Resend signs every call with the Svix scheme. The
// signature is checked against RESEND_WEBHOOK_SECRET (the "whsec_…" signing
// secret from the webhook's page in Resend) before anything is read. With no
// secret configured, every call is refused — an open endpoint would let anyone
// mark a bounced email "delivered".
//
// Mounted with a RAW body parser: the signature covers the exact bytes Resend
// sent, so the body must not be re-serialised before it is checked.

import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import db from '../lib/db';
import { applyDeliveryEvent, type DeliveryEvent } from '../lib/emailTracking';

const router = Router();

/** Resend event type → the status we record. Anything else is acknowledged and ignored. */
const EVENT: Record<string, DeliveryEvent> = {
  'email.sent': 'sent',
  'email.delivered': 'delivered',
  'email.delivery_delayed': 'delivery_delayed',
  'email.bounced': 'bounced',
  'email.complained': 'complained',
  'email.failed': 'failed',
};

/** Reject signatures older (or newer) than this, so a captured call cannot be replayed. */
const TOLERANCE_S = 5 * 60;

/**
 * Svix signature check: HMAC-SHA256 over "{id}.{timestamp}.{body}" with the
 * base64 secret after "whsec_", compared against each "v1,<sig>" in the
 * header. Exported for the tests.
 */
export function verifySvix(
  secret: string, headers: { id?: string; timestamp?: string; signature?: string }, body: string,
  nowS = Math.floor(Date.now() / 1000),
): boolean {
  const { id, timestamp, signature } = headers;
  if (!secret || !id || !timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowS - ts) > TOLERANCE_S) return false;
  let key: Buffer;
  try { key = Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64'); } catch { return false; }
  const expected = crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest();
  return signature.split(' ').some((part) => {
    const [version, sig] = part.split(',');
    if (version !== 'v1' || !sig) return false;
    let given: Buffer;
    try { given = Buffer.from(sig, 'base64'); } catch { return false; }
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
}

router.post('/', (req: Request, res: Response) => {
  const secret = String(process.env.RESEND_WEBHOOK_SECRET ?? '').trim();
  if (!secret) return res.status(503).json({ error: 'RESEND_WEBHOOK_SECRET is not configured' });

  const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  const ok = verifySvix(secret, {
    id: req.header('svix-id') ?? undefined,
    timestamp: req.header('svix-timestamp') ?? undefined,
    signature: req.header('svix-signature') ?? undefined,
  }, body);
  if (!ok) return res.status(401).json({ error: 'Invalid signature' });

  let evt: any;
  try { evt = JSON.parse(body); } catch { return res.status(400).json({ error: 'Invalid JSON' }); }
  const status = EVENT[String(evt?.type ?? '')];
  const emailId = evt?.data?.email_id ? String(evt.data.email_id) : null;
  // Acknowledge what we do not track, so Resend does not keep retrying it.
  if (!status || !emailId) return res.json({ ok: true, ignored: true });

  const detail = status === 'bounced'
    ? [evt.data?.bounce?.type, evt.data?.bounce?.subType, evt.data?.bounce?.message].filter(Boolean).join(' · ') || null
    : status === 'failed' ? (evt.data?.failed?.reason ?? null) : null;
  const at = String(evt.created_at ?? new Date().toISOString());
  const applied = applyDeliveryEvent(emailId, status, at, detail);

  // A bounce or complaint is worth a line in the Audit Log: it is the answer
  // to "why did they never get it?".
  if (applied && (status === 'bounced' || status === 'complained' || status === 'failed')) {
    db.prepare(
      'INSERT INTO audit_log (action, account_name, account_id, manager, metadata) VALUES (?, ?, ?, ?, ?)'
    ).run(`email_${status}`, null, null, 'Resend', JSON.stringify({
      message_id: emailId, to: evt.data?.to ?? [], subject: evt.data?.subject ?? null, detail,
    }));
  }
  res.json({ ok: true, matched: applied });
});

export default router;
