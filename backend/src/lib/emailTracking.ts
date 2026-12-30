// ── Email delivery tracking ──────────────────────────────────────────────────
// "Sent" in the Audit Log used to mean only that the provider ACCEPTED a
// message. Whether it then reached the inbox, bounced, or was reported as spam
// was invisible here — which is how an IC can "never get the email" while the
// app says it went.
//
// Every accepted send is recorded in email_messages with the provider's ID and
// what it was for (a custody signature, or a Key Form). Resend's webhook
// (routes/resendWebhook.ts) then records delivered / bounced / complained
// against that ID, and the forms and registry show the latest status beside
// "Sent to".
//
// It also answers "was this record ever emailed?": a custody signature slot
// carries signoff_emailed_at / checkin_signoff_emailed_at once a message
// addressed to the holder was accepted. Never emailed → "Not sent", with a
// "Send signing email" button.

import db from './db';
import type { MailResult } from './custodyMail';

export type Slot = 'checkout' | 'checkin';
export type DeliveryEvent = 'sent' | 'delivered' | 'delivery_delayed' | 'bounced' | 'complained' | 'failed';

/** Resend's ID from the messageId our mailer returns ("<id@resend>"). */
export function resendIdOf(messageId: string | null | undefined): string | null {
  const m = /^<([^@>]+)@resend>$/.exec(String(messageId ?? '').trim());
  return m ? m[1] : null;
}

const norm = (v: any) => String(v ?? '').trim().toLowerCase();

/**
 * Record an accepted send. No-op for a failed or suppressed one — there is no
 * message to track. Returns the provider ID (Resend's, when that is the path).
 */
export function recordSend(result: MailResult, ref: {
  kind: string;
  assignmentId?: number | null;
  slot?: Slot | null;
  formId?: number | null;
  holderEmail?: string | null;
  /** An invite: the user account it was for. */
  userId?: number | null;
}): string | null {
  if (!result?.ok || !result.recipients?.length) return null;
  const providerId = resendIdOf(result.messageId) ?? (result.messageId ? String(result.messageId) : null);
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO email_messages (provider_id, provider, kind, assignment_id, slot, form_id, user_id, recipients, sent_at, last_event, last_event_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'sent', ?)
    ON CONFLICT(provider_id) DO NOTHING
  `).run(providerId, result.provider ?? null, ref.kind, ref.assignmentId ?? null, ref.slot ?? null,
    ref.formId ?? null, ref.userId ?? null, JSON.stringify(result.recipients), now, now);

  // The holder was actually among the recipients → this signature has been emailed.
  const toHolder = !!ref.holderEmail && result.recipients.some((r) => norm(r) === norm(ref.holderEmail));
  if (ref.assignmentId && ref.slot && toHolder) {
    db.prepare(ref.slot === 'checkout'
      ? 'UPDATE key_assignments SET signoff_emailed_at = COALESCE(signoff_emailed_at, ?) WHERE id = ?'
      : 'UPDATE key_assignments SET checkin_signoff_emailed_at = COALESCE(checkin_signoff_emailed_at, ?) WHERE id = ?',
    ).run(now, ref.assignmentId);
  }
  return providerId;
}

/**
 * Which event wins when several arrive (they can arrive out of order). A
 * complaint outranks everything; a bounce or failure outranks delivery; a
 * delay never overwrites a final outcome.
 */
const RANK: Record<DeliveryEvent, number> = {
  sent: 0, delivery_delayed: 1, delivered: 2, failed: 3, bounced: 3, complained: 4,
};

export function applyDeliveryEvent(providerId: string, event: DeliveryEvent, at: string, detail: string | null): boolean {
  const row = db.prepare('SELECT last_event FROM email_messages WHERE provider_id = ?').get(providerId) as any;
  if (!row) return false;
  const current = (Object.assign({}, row).last_event ?? 'sent') as DeliveryEvent;
  if ((RANK[event] ?? 0) < (RANK[current] ?? 0)) return false;
  db.prepare('UPDATE email_messages SET last_event = ?, last_event_at = ?, event_detail = ? WHERE provider_id = ?')
    .run(event, at, detail, providerId);
  return true;
}

export interface DeliveryStatus {
  event: DeliveryEvent;
  at: string;
  detail: string | null;
  recipients: string[];
  provider_id: string | null;
}

const toStatus = (r: any): DeliveryStatus | null => {
  if (!r) return null;
  const o = Object.assign({}, r);
  let recipients: string[] = [];
  try { recipients = JSON.parse(o.recipients || '[]'); } catch { recipients = []; }
  return { event: o.last_event, at: o.last_event_at, detail: o.event_detail ?? null, recipients, provider_id: o.provider_id ?? null };
};

/** The latest message sent for a Key Form. */
export function latestForForm(formId: number): DeliveryStatus | null {
  return toStatus(db.prepare('SELECT * FROM email_messages WHERE form_id = ? ORDER BY id DESC LIMIT 1').get(formId));
}

/** The latest invite email for a user account. */
export function latestForUser(userId: number): DeliveryStatus | null {
  return toStatus(db.prepare('SELECT * FROM email_messages WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(userId));
}

/** The latest message sent for one custody signature slot. */
export function latestForSlot(assignmentId: number, slot: Slot): DeliveryStatus | null {
  return toStatus(db.prepare(
    'SELECT * FROM email_messages WHERE assignment_id = ? AND slot = ? ORDER BY id DESC LIMIT 1',
  ).get(assignmentId, slot));
}

/**
 * Mark custody signatures emailed before email_messages existed, from the
 * Audit Log: a 'custody_email_sent' for the same client and holder within two
 * minutes of the event, whose recipients include the holder's address.
 * Idempotent; never clears a value.
 */
export function backfillEmailedMarkers(): number {
  const audit = (db.prepare(`
    SELECT account_id, created_at, metadata FROM audit_log WHERE action = 'custody_email_sent'
  `).all() as any[]).map((r) => Object.assign({}, r));
  if (!audit.length) return 0;
  const when = (v: any) => {
    const s = String(v ?? '');
    return new Date(/[TZ]|[+-]\d{2}:\d{2}$/.test(s) ? s : `${s.replace(' ', 'T')}Z`).getTime();
  };
  let n = 0;
  const rows = (db.prepare(`
    SELECT id, account_id, assignee, assignee_email, checked_out_at, returned_at,
           signoff_emailed_at, checkin_signoff_emailed_at
      FROM key_assignments
     WHERE (signoff_emailed_at IS NULL OR checkin_signoff_emailed_at IS NULL) AND assignee_email IS NOT NULL
  `).all() as any[]).map((r) => Object.assign({}, r));
  for (const r of rows) {
    for (const slot of ['checkout', 'checkin'] as const) {
      const already = slot === 'checkout' ? r.signoff_emailed_at : r.checkin_signoff_emailed_at;
      const eventAt = slot === 'checkout' ? r.checked_out_at : r.returned_at;
      if (already || !eventAt) continue;
      const t = when(eventAt);
      const hit = audit.find((a) => {
        if (Number(a.account_id) !== Number(r.account_id)) return false;
        let m: any = {};
        try { m = JSON.parse(a.metadata || '{}'); } catch { return false; }
        const kindSlot = m.kind === 'checkout' ? 'checkout' : (m.kind === 'checkin' || m.kind === 'established') ? 'checkin' : null;
        if (kindSlot !== slot || norm(m.holder) !== norm(r.assignee)) return false;
        if (!Array.isArray(m.recipients) || !m.recipients.some((x: string) => norm(x) === norm(r.assignee_email))) return false;
        return Math.abs(when(a.created_at) - t) <= 2 * 60 * 1000;
      });
      if (!hit) continue;
      db.prepare(slot === 'checkout'
        ? 'UPDATE key_assignments SET signoff_emailed_at = ? WHERE id = ? AND signoff_emailed_at IS NULL'
        : 'UPDATE key_assignments SET checkin_signoff_emailed_at = ? WHERE id = ? AND checkin_signoff_emailed_at IS NULL',
      ).run(hit.created_at, r.id);
      n++;
    }
  }
  return n;
}
