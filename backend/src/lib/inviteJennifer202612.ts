// ── One-time: Admin account for Jennifer Judge (Dec 2026) ────────────────────
// Created and invited at boot — the deployed database has no shell — exactly
// as the Manage Users screen would do it: an invited account with no
// password, and a one-time set-password link (72 hours) emailed via the mail
// provider. Runs once (settings key), so a later deploy never re-invites; if
// the account already exists it is left alone and the report says so.
// Outcome: Audit Log ('user_invited'), the boot log, and /api/_diag.

import db from './db';
import { getSetting, setSetting } from './settings';
import { inviteUser } from './users';

const KEY = 'invite_jennifer_judge_2026_12_v1';
const REPORT_KEY = 'invite_jennifer_judge_2026_12_report';
export const JENNIFER = { name: 'Jennifer Judge', email: 'Jennifer.Judge@gocitywide.com', role: 'admin' as const };

export async function inviteJennifer202612(): Promise<any | null> {
  if (getSetting(KEY)) return null;
  let report: any;
  const existing = db.prepare('SELECT id, role, status FROM managers WHERE LOWER(email) = LOWER(?)').get(JENNIFER.email) as any;
  if (existing) {
    report = { ran_at: new Date().toISOString(), created: false, reason: 'An account with this email already exists', user: Object.assign({}, existing) };
  } else {
    const r = await inviteUser({ id: 0, name: 'System deploy', role: 'owner' }, JENNIFER);
    report = {
      ran_at: new Date().toISOString(), created: true, user_id: r.user.id, role: r.user.role, status: r.user.status,
      invite_email: { ok: r.mail.ok, recipients: r.mail.recipients, error: r.mail.error ?? null, message_id: r.mail.messageId ?? null },
    };
  }
  setSetting(KEY, report.ran_at, 'System deploy');
  setSetting(REPORT_KEY, JSON.stringify(report), 'System deploy');
  return report;
}

export function inviteJennifer202612State(): any | null {
  try { return JSON.parse(getSetting(REPORT_KEY) ?? 'null'); } catch { return null; }
}
