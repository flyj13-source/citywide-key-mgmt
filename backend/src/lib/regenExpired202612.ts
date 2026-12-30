// ── One-time: regenerate & resend five expired Key Forms (Dec 2026) ──────────
// KF-00073, KF-00075, KF-00076, KF-00077 and KF-00078 expired unsigned. The
// deployed database has no shell, so this runs once at boot — same guard as
// the other one-time changes: a settings key records the run, and it never
// repeats (so a deploy can never re-send these emails).
//
// Each form goes through regenerateAndResend() — the same function as the
// "Regenerate & resend" button — so it only acts on a form that is STILL
// expired and unsigned. One that was signed, voided, superseded or revived in
// the meantime is skipped and named in the report.
//
// The report (old → new form numbers, who each went to, any send error) is
// written to the Audit Log ('regen_expired_2026_12') and kept for /api/_diag.

import { getSetting, setSetting } from './settings';
import db from './db';

const KEY = 'regen_expired_kf_2026_12_v1';
const REPORT_KEY = 'regen_expired_kf_2026_12_report';
export const FORM_NOS = ['KF-00078', 'KF-00077', 'KF-00076', 'KF-00075', 'KF-00073'];

export async function regenExpired202612(): Promise<any | null> {
  if (getSetting(KEY)) return null;
  // Imported here, not at the top: the routes module pulls in the mailer and
  // express, which this module must not load during db initialisation.
  const { regenerateAndResend } = await import('../routes/keyForms');
  const req: any = { manager: { name: 'System deploy', role: 'admin', can_delete: 1 } };
  const results: any[] = [];
  for (const no of FORM_NOS) {
    const row = db.prepare('SELECT id FROM key_form_docs WHERE form_no = ?').get(no) as any;
    if (!row) { results.push({ ok: false, old_form_no: no, reason: 'No form with this number' }); continue; }
    results.push(await regenerateAndResend(req, Number(Object.assign({}, row).id)));
  }
  const report = { ran_at: new Date().toISOString(), results };
  // Recorded whatever the outcome: re-running on the next deploy would re-send.
  setSetting(KEY, report.ran_at, 'System deploy');
  setSetting(REPORT_KEY, JSON.stringify(report), 'System deploy');
  db.prepare(
    'INSERT INTO audit_log (action, account_name, account_id, manager, metadata) VALUES (?, ?, ?, ?, ?)'
  ).run('regen_expired_2026_12', null, null, 'System deploy', JSON.stringify(report));
  return report;
}

export function regenExpired202612State(): any | null {
  try { return JSON.parse(getSetting(REPORT_KEY) ?? 'null'); } catch { return null; }
}
