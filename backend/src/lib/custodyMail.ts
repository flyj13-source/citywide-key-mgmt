import fs from 'fs';
import path from 'path';
import {
  deliverMessage, fromConfig, fromHeader, activeProvider, providerBlocker,
} from './mailer';
import { custodyNotifyRecipients, custodyNotifyDisplay } from './settings';
import { keyPhrase, type KeyLine } from './custody';
import db from './db';

// ── CW-branded custody notifications ─────────────────────────────────────────
// Check-out and check-in both notify the holder AND Cara. The markup mirrors the
// launch email template: white card on a light page, charcoal header bar with
// the CW logo, a red accent stripe, charcoal table head, red totals.
//
// Sends NEVER fail silently: every attempt returns a MailResult that the route
// writes to audit_log and surfaces to the UI.

const CW_RED = '#C0272D';
const CW_CHARCOAL = '#1a1a1a';
const CW_BG = '#f4f4f2';
const CW_BORDER = '#e0e0dd';
const CW_MUTED = '#6b6b68';

/**
 * Where the "and Cara" copy of every custody email goes. Read from the settings
 * table (Settings → Key custody notifications), NOT from a constant or an env
 * var, so the address survives a staff change without a redeploy.
 */
export function notifyAddresses(): string[] {
  return custodyNotifyRecipients();
}

/** Display form of the same list — what the UI echoes back after a send. */
export function caraAddress(): string {
  return custodyNotifyDisplay();
}

// Same resolution order as the PDF branding — the logo is bundled under
// backend/src/assets so Render serves it without a network fetch. Missing logo
// degrades to a text wordmark, never an exception.
const LOGO_CANDIDATES = [
  path.join(__dirname, '../assets/cw-logo.png'),
  path.join(__dirname, '../../src/assets/cw-logo.png'),
  path.join(process.cwd(), 'src/assets/cw-logo.png'),
];
let cachedLogo: Buffer | null | undefined;
function logoBytes(): Buffer | null {
  if (cachedLogo !== undefined) return cachedLogo;
  for (const p of LOGO_CANDIDATES) {
    try {
      if (fs.existsSync(p)) { cachedLogo = fs.readFileSync(p); return cachedLogo; }
    } catch { /* try next */ }
  }
  cachedLogo = null;
  return null;
}

const esc = (v: any): string =>
  String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// New rows carry an ISO timestamp; older ones carry SQLite's 'YYYY-MM-DD
// HH:MM:SS' in UTC with no zone marker. Normalize before formatting.
const hasZone = (s: string) => /[Tt]/.test(s) || /[Zz]$/.test(s) || /[+-]\d{2}:?\d{2}$/.test(s);

const fmtDate = (iso: string | null | undefined): string => {
  if (!iso) return '—';
  const d = new Date(hasZone(iso) ? iso : `${iso.replace(' ', 'T')}Z`);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('en-US', {
    timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit',
  });
};

const fmtDay = (iso: string | null | undefined): string => {
  if (!iso) return 'No due date';
  const d = new Date(hasZone(iso) ? iso : `${iso}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric' });
};

function keyRows(keys: KeyLine[]): string {
  if (!keys.length) return `<tr><td colspan="2" style="padding:10px 14px;color:${CW_MUTED}">No key types recorded</td></tr>`;
  return keys.map((k, i) => `
    <tr style="background:${i % 2 === 0 ? '#ffffff' : CW_BG}">
      <td style="padding:10px 14px;border-top:1px solid ${CW_BORDER};color:${CW_CHARCOAL}">${esc(k.label)}</td>
      <td style="padding:10px 14px;border-top:1px solid ${CW_BORDER};text-align:right;font-weight:700;color:${CW_CHARCOAL}">${k.qty}</td>
    </tr>`).join('');
}

export function detailRows(pairs: [string, string][]): string {
  return pairs.map(([label, value]) => `
    <tr>
      <td style="padding:5px 0;color:${CW_MUTED};font-size:13px;width:150px;vertical-align:top">${esc(label)}</td>
      <td style="padding:5px 0;color:${CW_CHARCOAL};font-size:13px;font-weight:600">${esc(value)}</td>
    </tr>`).join('');
}

export function brandedShell(title: string, subtitle: string, body: string, hasLogo = !!logoBytes()): string {
  const brand = hasLogo
    ? `<div style="background:#ffffff;border-radius:4px;padding:8px 12px;display:inline-block">
         <img src="cid:cwlogo" alt="City Wide Building Services" width="132" style="display:block;width:132px;height:auto" />
       </div>`
    : `<div style="color:#ffffff;font-weight:700;font-size:16px;letter-spacing:.5px">CITY WIDE BUILDING SERVICES</div>`;

  return `<!doctype html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office"><body style="margin:0;padding:0;background:${CW_BG};font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${CW_BG};padding:24px 12px">
    <tr><td align="center">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border:1px solid ${CW_BORDER};border-radius:6px;overflow:hidden">
        <tr><td style="background:${CW_CHARCOAL};padding:20px 24px">
          ${brand}
          <div style="color:#9a9a97;font-size:11px;letter-spacing:2px;text-transform:uppercase;margin-top:10px">Boston · Key Management</div>
        </td></tr>
        <tr><td style="background:${CW_RED};height:4px;line-height:4px;font-size:0">&nbsp;</td></tr>
        <tr><td style="padding:24px">
          <h1 style="margin:0 0 4px;font-size:19px;color:${CW_CHARCOAL}">${esc(title)}</h1>
          <p style="margin:0 0 20px;font-size:13px;color:${CW_MUTED}">${esc(subtitle)}</p>
          ${body}
        </td></tr>
        <tr><td style="background:${CW_BG};border-top:1px solid ${CW_BORDER};padding:16px 24px;color:${CW_MUTED};font-size:11px">
          City Wide Building Services · Boston, MA<br />
          Sent automatically by the City Wide Key Management System.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

/** Backoff between SMTP retries: ~1s, then ~4s. */
const RETRY_BACKOFF_MS = [1000, 4000];
const MAX_SEND_ATTEMPTS = 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface MailResult {
  ok: boolean;
  recipients: string[];
  error?: string;
  skipped?: boolean;
  /**
   * DELIBERATELY not sent — the recipient is signing on the device right now,
   * so chasing them by email would be noise. Distinct from `skipped`, which
   * also covers "there was no address" and "no mail provider is configured":
   * those are problems, and this is not. Reporting them the same way would
   * tell someone their mail is fine when it is not, or broken when it is.
   */
  suppressed?: boolean;
  /** How many send attempts were made (0 when skipped before trying). */
  attempts: number;
  /** The provider's message ID, present only on an accepted send. This is the
   *  handle to give the mail admin (or paste into Resend's dashboard) when
   *  tracing a message. */
  messageId?: string;
  /** The provider's raw acceptance line, e.g. "250 2.0.0 OK ...". */
  response?: string;
  /** Which path carried it — the two fail in different ways. */
  provider?: 'smtp' | 'resend';
}

export interface MailAttachment {
  filename: string;
  content: Buffer;
  contentType?: string;
}

/** Fields every custody notification carries about WHO and WHERE. */
interface CustodyParty {
  holder: string;
  holderEmail: string | null;
  holderType: 'employee' | 'ic' | null;
  client: string;
  bcNumber: string | null;
}

export interface CheckoutMail extends CustodyParty {
  keys: KeyLine[];
  checkedOutAt: string;
  dueAt: string | null;
  recordedBy: string;
  onBehalf: boolean;
  signoffLink: string | null;
  /** Set when this check-out is the receiving half of a person-to-person transfer. */
  transferFrom?: string | null;
  /** Set when the holder has no email — the recipient is told plainly why
   *  nothing was sent, so an unsigned release cannot pass unnoticed. */
  noEmailReason?: string | null;
}

export interface CheckinMail extends CustodyParty {
  keys: KeyLine[];
  /**
   * TRUE when this entry closes no prior check-out — Cara putting keys somebody
   * ALREADY HAS on record for the first time (origin='reconciled').
   *
   * Nothing physically came back, so every word about returning is false. The
   * recipient is usually the holder, who would read "you have returned these"
   * about keys still in their pocket. The two cases share a request shape
   * deliberately (the person at the counter should not have to know which it
   * is), which is exactly why the DOCUMENT has to tell them apart.
   */
  firstRecord?: boolean;
  returnedAt: string;
  condition: string;
  recordedBy: string;
  onBehalf: boolean;
  signoffLink: string | null;
  /** Set when this return is the releasing half of a person-to-person transfer. */
  transferTo?: string | null;
}

export interface SignedReceiptMail extends CustodyParty {
  action: 'checkout' | 'checkin' | 'established';
  keys: KeyLine[];
  signedAt: string;
  pdf: MailAttachment | null;
  pdfError?: string | null;
  /** Recorded when a manager captured a wet signature on a device at handover. */
  witnessedBy?: string | null;
  /** The other side of a person-to-person transfer — they receive it too, so
   *  both parties end up holding both receipts. */
  counterpartyName?: string | null;
  counterpartyEmail?: string | null;
}

export const holderTypeLabel = (t: 'employee' | 'ic' | null | undefined): string =>
  t === 'ic' ? 'Independent Contractor (IC)' : t === 'employee' ? 'City Wide Employee' : 'Unspecified';

/** Holder + client, the shape every custody subject line uses. */
const subjectFor = (lead: string, holder: string, client: string): string =>
  `${lead} — ${holder} — ${client}`;

/** The identity block shared by every custody email. */
function partyRows(d: CustodyParty): [string, string][] {
  return [
    ['Holder', `${d.holder} (${holderTypeLabel(d.holderType)})`],
    ['Client', d.bcNumber ? `${d.client} (BC #${d.bcNumber})` : d.client],
  ];
}

function keyTable(keys: KeyLine[], header: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border:1px solid ${CW_BORDER};border-radius:4px;border-collapse:separate;overflow:hidden">
       <tr style="background:${CW_CHARCOAL};color:#ffffff;font-size:12px;text-transform:uppercase;letter-spacing:1px">
         <th align="left" style="padding:10px 14px;font-weight:600">${esc(header)}</th>
         <th align="right" style="padding:10px 14px;font-weight:600">Qty</th>
       </tr>
       ${keyRows(keys)}
       <tr style="background:${CW_BG}">
         <td style="padding:10px 14px;border-top:2px solid ${CW_RED};font-weight:700;color:${CW_CHARCOAL}">Total</td>
         <td style="padding:10px 14px;border-top:2px solid ${CW_RED};text-align:right;font-weight:700;color:${CW_RED}">${keys.reduce((n, k) => n + k.qty, 0)}</td>
       </tr>
     </table>`;
}

/**
 * The red "sign here" call-to-action. Wording differs by direction so the
 * signer is never asked to acknowledge RECEIVING keys they are handing back.
 */
/**
 * A button that survives Outlook. Desktop Outlook renders mail with Word,
 * which ignores padding, background and border-radius on an <a> — the old
 * "button" arrived as plain red text, easy to miss. This is the standard
 * bulletproof pattern: a VML rounded rectangle for Outlook (inside an mso
 * conditional), and a table cell with a bgcolor for everything else, so the
 * whole block is the click target in every client. The bare link printed
 * underneath stays as the fallback.
 */
export function emailButton(link: string, label: string): string {
  const href = esc(link);
  const text = esc(label);
  return `<!--[if mso]>
<v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${href}" style="height:46px;v-text-anchor:middle;width:240px;" arcsize="9%" stroke="f" fillcolor="${CW_RED}">
<w:anchorlock/>
<center style="color:#ffffff;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:bold;">${text}</center>
</v:roundrect>
<![endif]-->
<!--[if !mso]><!-->
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;mso-hide:all">
  <tr>
    <td align="center" bgcolor="${CW_RED}" style="background:${CW_RED};border-radius:4px">
      <a href="${href}" target="_blank" style="display:inline-block;padding:13px 26px;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:bold;line-height:20px;color:#ffffff;text-decoration:none;border-radius:4px">${text}</a>
    </td>
  </tr>
</table>
<!--<![endif]-->`;
}

function signoffBlock(link: string, action: 'checkout' | 'checkin' | 'established'): string {
  // An opening balance confirms keys the holder ALREADY has. Asking them to
  // acknowledge "receiving" would date the custody to today and misstate it.
  const line = action === 'checkout'
    ? 'Please acknowledge that you are RECEIVING these keys.'
    : action === 'checkin'
      ? 'Please acknowledge that you are RETURNING these keys.'
      : 'Please confirm that you CURRENTLY HOLD these keys.';
  return `<div style="margin-top:24px;padding:18px;border:1px solid ${CW_BORDER};border-left:4px solid ${CW_RED};border-radius:4px;background:${CW_BG}">
         <div style="font-weight:700;color:${CW_CHARCOAL};font-size:14px;margin-bottom:6px">Signature required</div>
         <p style="margin:0 0 14px;font-size:13px;color:${CW_MUTED}">
           ${esc(line)} No login is needed — the link expires in 5 days.
         </p>
         ${emailButton(link, 'Sign for these keys')}
         <p style="margin:14px 0 0;font-size:11px;color:${CW_MUTED};word-break:break-all">${esc(link)}</p>
       </div>`;
}

// Shared send path: de-duplicates recipients, attaches the inline logo (plus any
// document attachment), and converts any transport error into a REPORTED
// failure. Nothing here ever throws — a caller always gets a MailResult it can
// write to audit_log and show in the UI.
/**
 * Does this address belong to a test fixture? Every fixture contact points at
 * the operator's own inbox, so anything addressed there during a test run is
 * prefixed and unmistakable.
 */
function isTestRecipient(to: string[]): boolean {
  try {
    const rows = db.prepare(
      "SELECT 1 AS x FROM accounts WHERE COALESCE(is_test,0)=1 AND ic_email IS NOT NULL AND LOWER(TRIM(ic_email)) IN (" +
      to.map(() => '?').join(',') + ')'
    ).all(...to.map((t) => t.trim().toLowerCase())) as any[];
    if (rows.length) return true;
    const staff = db.prepare(
      "SELECT 1 AS x FROM staff_managers WHERE COALESCE(is_test,0)=1 AND email IS NOT NULL AND LOWER(TRIM(email)) IN (" +
      to.map(() => '?').join(',') + ')'
    ).all(...to.map((t) => t.trim().toLowerCase())) as any[];
    return staff.length > 0;
  } catch {
    return false;
  }
}

/**
 * Everything a delivery failure actually told us, flattened into one string.
 * Nothing is swallowed: the diagnosis lives in the pieces most error handling
 * discards — the status or error name, the provider's response body, and the
 * failing command. Both providers raise the same enriched shape, so a failure
 * reads the same way whichever one produced it.
 */
export function smtpErrorText(err: any): string {
  if (!err) return 'SMTP send failed';
  const parts: string[] = [];
  if (err.message) parts.push(String(err.message));
  if (err.code && !parts.some((p) => p.includes(String(err.code)))) parts.push(`code=${err.code}`);
  if (err.responseCode) parts.push(`responseCode=${err.responseCode}`);
  if (err.command) parts.push(`command=${err.command}`);
  if (err.response && !parts.some((p) => p.includes(String(err.response)))) {
    parts.push(`response=${String(err.response).trim()}`);
  }
  return parts.join(' · ') || 'SMTP send failed';
}

export async function sendBranded(
  subject: string, html: string, text: string, to: string[], attachments: MailAttachment[] = [],
  opts: { singleAttempt?: boolean } = {},
): Promise<MailResult> {
  const recipients = Array.from(new Set(to.filter(Boolean).map((t) => t.trim()).filter(Boolean)));
  // A test-run email must be unmistakable in an inbox.
  if (recipients.length && isTestRecipient(recipients) && !subject.startsWith('[TEST]')) {
    subject = `[TEST] ${subject}`;
  }
  if (!recipients.length) {
    return { ok: false, recipients: [], skipped: true, attempts: 0, error: 'No recipient address on file' };
  }
  // Whatever the active provider is, say why it cannot send rather than
  // failing at the transport with something less legible.
  const blocker = providerBlocker();
  if (blocker) {
    return { ok: false, recipients, skipped: true, attempts: 0, error: blocker };
  }
  const logo = logoBytes();
  const reply = fromConfig().replyTo;
  const payload = {
    from: fromHeader(),
    replyTo: reply,
    to: recipients,
    subject,
    text,
    html,
    attachments: [
      ...(logo ? [{ filename: 'cw-logo.png', content: logo, contentType: 'image/png', cid: 'cwlogo' }] : []),
      ...attachments.map((a) => ({ filename: a.filename, content: a.content, contentType: a.contentType })),
    ],
  };

  // A transient SMTP hiccup must not become a permanently unsigned record, so
  // retry with backoff before reporting failure. Only after the last attempt
  // does the caller mark the record 'signature_send_failed'.
  // A diagnostic send does NOT retry: three attempts with backoff would turn
  // a config error into a seven-second wait and report the same failure at the
  // end of it. Real custody mail keeps the retries, where a transient hiccup
  // would otherwise cost a signature.
  const maxAttempts = opts.singleAttempt ? 1 : MAX_SEND_ATTEMPTS;
  let lastError = 'SMTP send failed';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const info = await deliverMessage(payload);
      return {
        ok: true, recipients, attempts: attempt,
        messageId: info.messageId, response: info.response,
        provider: info.provider,
      };
    } catch (err: any) {
      // Keep the WHOLE thing. An Office 365 rejection carries its meaning in
      // the response line and the code (5.7.60 send-as, 5.7.57 auth,
      // ESOCKET/ETLS for the handshake) — `err.message` alone often reads as
      // a bare "Invalid login" that says nothing about which of those it was.
      lastError = smtpErrorText(err);
      if (attempt < maxAttempts) await sleep(RETRY_BACKOFF_MS[attempt - 1] ?? 4000);
    }
  }
  return {
    ok: false, recipients, attempts: maxAttempts, error: lastError,
    provider: activeProvider().provider,
  };
}

export async function sendCheckoutNotice(d: CheckoutMail): Promise<MailResult> {
  // No holder email means no signature request went anywhere. Lead the email
  // with that, in red, so it can never be mistaken for a signature in flight.
  const noEmailBanner = !d.holderEmail
    ? `<div style="margin:0 0 20px;padding:16px;border:2px solid ${CW_RED};border-radius:4px;background:#fbeaea">
         <div style="font-weight:700;color:${CW_RED};font-size:15px;margin-bottom:4px">
           No signature sent — ${esc(d.holder)} has no email on file.
         </div>
         <p style="margin:0;font-size:13px;color:${CW_CHARCOAL}">
           This record needs manual follow-up: add an email to their record and resend, or capture a
           signature in person from the Key Registry.
         </p>
         ${d.noEmailReason ? `<p style="margin:8px 0 0;font-size:12px;color:${CW_MUTED}">Reason given: ${esc(d.noEmailReason)}</p>` : ''}
       </div>`
    : '';

  const subject = subjectFor('Keys checked in', d.holder, d.client);
  const recorded: [string, string] = d.onBehalf
    ? ['Recorded by', `${d.recordedBy} (on behalf of ${d.holder})`]
    : ['Recorded by', d.recordedBy];

  const transferNote = d.transferFrom
    ? `<p style="margin:0 0 16px;font-size:13px;color:${CW_CHARCOAL};background:${CW_BG};border-left:4px solid ${CW_RED};padding:10px 14px;border-radius:3px">
         Received directly from <strong>${esc(d.transferFrom)}</strong> — person-to-person transfer.
       </p>`
    : '';

  const html = brandedShell(
    'Keys checked in',
    `${d.holder} has keys checked in for ${d.client}.`,
    `${noEmailBanner}${transferNote}
     <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom:20px">
       ${detailRows([
         ...partyRows(d),
         ['Date out', fmtDate(d.checkedOutAt)],
         ['Due back', fmtDay(d.dueAt)],
         recorded,
       ])}
     </table>
     ${keyTable(d.keys, 'Key type')}
     ${d.signoffLink ? signoffBlock(d.signoffLink, 'checkout') : ''}`,
    !!logoBytes(),
  );

  const text = [
    subject,
    ...(!d.holderEmail
      ? [`** NO SIGNATURE SENT — ${d.holder} has no email on file. Manual follow-up required. **`,
         ...(d.noEmailReason ? [`   Reason given: ${d.noEmailReason}`] : []), '']
      : []),
    ...(d.transferFrom ? [`Received directly from ${d.transferFrom} (person-to-person transfer).`, ''] : []),
    `Holder: ${d.holder} (${holderTypeLabel(d.holderType)})`,
    `Client: ${d.client}${d.bcNumber ? ` (BC #${d.bcNumber})` : ''}`,
    `Date out: ${fmtDate(d.checkedOutAt)}`,
    `Due back: ${fmtDay(d.dueAt)}`,
    `Recorded by: ${d.recordedBy}${d.onBehalf ? ` (on behalf of ${d.holder})` : ''}`,
    '',
    'Keys:',
    ...d.keys.map((k) => `  ${keyPhrase(k)}`),
    ...(d.signoffLink ? ['', `Sign for these keys (expires in 5 days): ${d.signoffLink}`] : []),
  ].join('\n');

  return sendBranded(subject, html, text, [d.holderEmail || '', ...notifyAddresses()]);
}

export async function sendCheckinNotice(d: CheckinMail): Promise<MailResult> {
  // THREE outcomes reach this one function, and they mean different things:
  //
  //   recorded    keys the holder ALREADY HAS, put on record for the first time
  //               — nothing moved (origin='reconciled')
  //   transferred keys handed to a NAMED PERSON — they are still out, with
  //               somebody else, so "returned" tells the reader the opposite
  //               of what happened
  //   returned    keys handed back to City Wide — the plain case
  //
  // One decision, made once, drives subject/headline/date/table/list together,
  // so they cannot drift apart. Recorded wins over transferred: a first-time
  // record is not a handover at all.
  const recorded = !!d.firstRecord;
  const transferredTo = !recorded && d.transferTo ? d.transferTo : null;

  const subject = recorded
    ? subjectFor('Key custody recorded', d.holder, d.client)
    : transferredTo
      ? subjectFor('Keys transferred', d.holder, d.client)
      : subjectFor('Keys returned', d.holder, d.client);
  const headline = recorded
    ? 'Key custody recorded'
    : transferredTo ? 'Keys transferred' : 'Keys returned';
  const lede = recorded
    ? `${d.holder} is on record holding these keys for ${d.client}.`
    : transferredTo
      ? `${d.holder} transferred keys for ${d.client} to ${transferredTo}.`
      : `${d.holder} has returned keys for ${d.client}.`;
  const dateLabel = recorded
    ? 'Recorded on'
    : transferredTo ? 'Date transferred' : 'Date returned';
  const keyTableHeader = recorded
    ? 'Key type held'
    : transferredTo ? 'Key type transferred' : 'Key type returned';
  const keyListLabel = recorded
    ? 'Keys on record:'
    : transferredTo ? 'Keys transferred:' : 'Keys returned:';

  const transferNote = transferredTo
    ? `<p style="margin:0 0 16px;font-size:13px;color:${CW_CHARCOAL};background:${CW_BG};border-left:4px solid ${CW_RED};padding:10px 14px;border-radius:3px">
         Handed directly to <strong>${esc(transferredTo)}</strong> — person-to-person transfer.
         These keys are still out; they are now with ${esc(transferredTo)}.
       </p>`
    : '';

  const html = brandedShell(
    headline,
    lede,
    `${transferNote}
     <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom:20px">
       ${detailRows([
         ...partyRows(d),
         [dateLabel, fmtDate(d.returnedAt)],
         // Condition is an inspection on hand-back. Nothing is inspected on a
         // first-time record, and on a transfer the keys went straight to
         // another holder — so the row is omitted rather than asserted.
         ...(recorded || transferredTo ? [] : ([['Condition', d.condition]] as [string, string][])),
         ['Recorded by', d.onBehalf ? `${d.recordedBy} (on behalf of ${d.holder})` : d.recordedBy],
       ])}
     </table>
     ${keyTable(d.keys, keyTableHeader)}
     ${d.signoffLink ? signoffBlock(d.signoffLink, recorded ? 'established' : 'checkin') : ''}`,
    !!logoBytes(),
  );

  const text = [
    subject,
    '',
    // The same sentence the HTML leads with. Without it a plain-text reader got
    // the subject and then a bare table — and on a first-time record the
    // sentence IS the correction.
    lede,
    '',
    ...(transferredTo
      ? [`Handed directly to ${transferredTo} (person-to-person transfer).`,
         `These keys are still out; they are now with ${transferredTo}.`, '']
      : []),
    `Holder: ${d.holder} (${holderTypeLabel(d.holderType)})`,
    `Client: ${d.client}${d.bcNumber ? ` (BC #${d.bcNumber})` : ''}`,
    `${dateLabel}: ${fmtDate(d.returnedAt)}`,
    ...(recorded || transferredTo ? [] : [`Condition: ${d.condition}`]),
    `Recorded by: ${d.recordedBy}${d.onBehalf ? ` (on behalf of ${d.holder})` : ''}`,
    '',
    keyListLabel,
    ...d.keys.map((k) => `  ${keyPhrase(k)}`),
    ...(d.signoffLink
      ? ['', `${recorded ? 'Confirm these keys' : transferredTo ? 'Sign for this transfer' : 'Sign for this return'}`
           + ` (expires in 5 days): ${d.signoffLink}`]
      : []),
  ].join('\n');

  return sendBranded(subject, html, text, [d.holderEmail || '', ...notifyAddresses()]);
}

/**
 * The signed PDF receipt, emailed the moment a signature lands — to the
 * notification recipient AND back to the signer, so both ends hold the same
 * document. A PDF that failed to render still sends the notification, with the
 * failure stated in the body rather than an email that quietly has no
 * attachment.
 */
// ── Key Form delivery ────────────────────────────────────────────────────────
/**
 * A Key Form is a statement of everything a person holds. The email carries the
 * PDF and, when the form is still unsigned, a link to acknowledge it.
 */
export interface KeyFormMail {
  formNo: string;
  eventLabel: string;
  holder: string;
  holderRole: string | null;
  clients: number;
  totalKeys: number;
  lines: { client: string; bc_client_number?: string | null; subtotal: number }[];
  signLink: string | null;
  signed: boolean;
  pdf: MailAttachment | null;
  /** Explicit recipients — the holder, Cara, and any custom audit address. */
  recipients: string[];
  /** The form's own total label, e.g. "Total keys in this transaction". */
  totalLabel?: string;
}

export async function sendKeyForm(d: KeyFormMail): Promise<MailResult> {
  const subject = `Key Form ${d.formNo} — ${d.holder} — ${d.totalKeys} key${d.totalKeys === 1 ? '' : 's'}`;

  const clientRows = d.lines.length
    ? d.lines.map((l) => `<tr>
         <td style="padding:8px 14px;border-top:1px solid ${CW_BORDER};color:${CW_CHARCOAL}">
           ${esc(l.client)}${l.bc_client_number ? `<span style="color:${CW_MUTED};font-size:12px"> · BC #${esc(l.bc_client_number)}</span>` : ''}
         </td>
         <td align="right" style="padding:8px 14px;border-top:1px solid ${CW_BORDER};font-weight:700;color:${CW_CHARCOAL}">${l.subtotal}</td>
       </tr>`).join('')
    : `<tr><td colspan="2" style="padding:12px 14px;color:${CW_MUTED}">No keys currently held.</td></tr>`;

  const html = brandedShell(
    `Key Form ${d.formNo}`,
    `${d.holder} currently holds ${d.totalKeys} key${d.totalKeys === 1 ? '' : 's'} across ${d.clients} client${d.clients === 1 ? '' : 's'}.`,
    `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom:20px">
       ${detailRows([
         ['Form', d.formNo],
         ['Holder', d.holderRole ? `${d.holder} (${d.holderRole})` : d.holder],
         ['Generated by', d.eventLabel],
         ['Status', d.signed ? 'Signed' : 'Awaiting signature'],
       ])}
     </table>
     <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border:1px solid ${CW_BORDER};border-radius:4px;border-collapse:separate;overflow:hidden">
       <tr style="background:${CW_CHARCOAL};color:#ffffff;font-size:12px;text-transform:uppercase;letter-spacing:1px">
         <th align="left" style="padding:10px 14px;font-weight:600">Client</th>
         <th align="right" style="padding:10px 14px;font-weight:600">Keys</th>
       </tr>
       ${clientRows}
       <tr style="background:${CW_BG}">
         <td style="padding:10px 14px;border-top:2px solid ${CW_RED};font-weight:700;color:${CW_CHARCOAL}">${esc(d.totalLabel ?? 'Total keys held')}</td>
         <td align="right" style="padding:10px 14px;border-top:2px solid ${CW_RED};font-weight:700;color:${CW_RED}">${d.totalKeys}</td>
       </tr>
     </table>
     ${d.signLink && !d.signed ? signoffBlock(d.signLink, 'established') : ''}
     ${d.pdf
       ? `<p style="margin:20px 0 0;font-size:12px;color:${CW_MUTED}">The Key Form PDF is attached. It contains no door or alarm codes.</p>`
       : ''}`,
    !!logoBytes(),
  );

  const text = [
    subject,
    `Holder: ${d.holder}${d.holderRole ? ` (${d.holderRole})` : ''}`,
    `Generated by: ${d.eventLabel}`,
    `Status: ${d.signed ? 'Signed' : 'Awaiting signature'}`,
    '',
    'Keys held:',
    ...(d.lines.length
      ? d.lines.map((l) => `  ${l.client}${l.bc_client_number ? ` (BC #${l.bc_client_number})` : ''}: ${l.subtotal}`)
      : ['  None']),
    `  TOTAL: ${d.totalKeys}`,
    ...(d.signLink && !d.signed ? ['', `Acknowledge this form (expires in 5 days): ${d.signLink}`] : []),
  ].join('\n');

  return sendBranded(subject, html, text, d.recipients, d.pdf ? [d.pdf] : undefined);
}

export async function sendSignedReceipt(d: SignedReceiptMail): Promise<MailResult> {
  const subject = subjectFor(
    d.action === 'established' ? 'Signed key custody acknowledgement' : 'Signed key receipt',
    d.holder, d.client,
  );
  const actionLine = d.action === 'checkout'
    ? `${d.holder} has signed for RECEIVING these keys.`
    : d.action === 'checkin'
      ? `${d.holder} has signed for RETURNING these keys.`
      : `${d.holder} has confirmed CURRENTLY HOLDING these keys.`;

  const attachNote = d.pdf
    ? `<p style="margin:20px 0 0;font-size:12px;color:${CW_MUTED}">The signed PDF receipt is attached to this email.</p>`
    : `<p style="margin:20px 0 0;font-size:12px;color:#7a5a00;background:#fff8e6;border:1px solid #e8cf8a;border-radius:4px;padding:10px 12px">
         The signature was recorded successfully, but the PDF receipt could not be generated${d.pdfError ? ` (${esc(d.pdfError)})` : ''}.
         The signature and its SHA-256 hash are stored on the assignment record.
       </p>`;

  const html = brandedShell(
    'Signed key receipt',
    actionLine,
    `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom:20px">
       ${detailRows([
         ...partyRows(d),
         ['Action', d.action === 'checkout' ? 'Received keys'
           : d.action === 'checkin' ? 'Returned keys' : 'Confirmed keys already held'],
         ['Signed', fmtDate(d.signedAt)],
         ...(d.witnessedBy
           ? [['Witnessed by', `${d.witnessedBy} (signed in person)`] as [string, string]] : []),
         ...(d.counterpartyName
           ? [[d.action === 'checkout' ? 'Handed over by' : 'Handed over to', d.counterpartyName] as [string, string]] : []),
       ])}
     </table>
     ${keyTable(d.keys, d.action === 'checkout' ? 'Key type received'
       : d.action === 'checkin' ? 'Key type returned' : 'Key type held')}
     ${attachNote}`,
    !!logoBytes(),
  );

  const text = [
    subject,
    actionLine,
    `Holder: ${d.holder} (${holderTypeLabel(d.holderType)})`,
    `Client: ${d.client}${d.bcNumber ? ` (BC #${d.bcNumber})` : ''}`,
    `Signed: ${fmtDate(d.signedAt)}`,
    ...(d.witnessedBy ? [`Witnessed by: ${d.witnessedBy} (signed in person)`] : []),
    ...(d.counterpartyName
      ? [`${d.action === 'checkout' ? 'Handed over by' : 'Handed over to'}: ${d.counterpartyName}`] : []),
    '',
    'Keys:',
    ...d.keys.map((k) => `  ${keyPhrase(k)}`),
    '',
    d.pdf
      ? 'The signed PDF receipt is attached.'
      : `The signature was recorded, but the PDF receipt could not be generated${d.pdfError ? ` (${d.pdfError})` : ''}.`,
  ].join('\n');

  // Three recipients: the signer (their own proof), the custody notification
  // address from Settings, and the counterparty on a transfer.
  return sendBranded(
    subject, html, text,
    [d.holderEmail || '', ...notifyAddresses(), d.counterpartyEmail || ''],
    d.pdf ? [{ ...d.pdf, contentType: 'application/pdf' }] : [],
  );
}

// ── Test email ───────────────────────────────────────────────────────────────
// Proves the whole chain end to end: env → transport → STARTTLS → auth →
// Office 365 → an inbox. It reports what it BELIEVES it is doing (host, port,
// TLS mode, From) inside the message body, so the copy that arrives can be
// checked against the copy that was intended.
export async function sendTestEmail(opts: {
  to: string[];
  environment: string;
  provider: string;
  /** How the message left: an SMTP host + TLS mode, or the Resend endpoint. */
  transport: string;
  from: string;
  triggeredBy: string;
}): Promise<MailResult> {
  const at = new Date().toISOString();
  const rows: [string, string][] = [
    ['Environment', opts.environment],
    ['Provider', opts.provider],
    ['Delivered via', opts.transport],
    ['From address', opts.from],
    ['Sent to', opts.to.join(', ')],
    ['Triggered by', opts.triggeredBy],
    ['Timestamp', fmtDate(at)],
  ];
  const html = brandedShell(
    'Test email',
    'If you are reading this, outbound mail is working.',
    `<p style="margin:0 0 20px;font-size:14px;color:${CW_CHARCOAL}">
       This message was sent from the City Wide Key Management Settings screen to confirm that
       outbound email is configured correctly. It carries no key or client data.
     </p>
     <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom:8px">
       ${detailRows(rows)}
     </table>`,
    !!logoBytes(),
  );
  const text = [
    'City Wide Key Management — test email',
    'If you are reading this, outbound mail is working.',
    '',
    ...rows.map(([k, v]) => `${k}: ${v}`),
  ].join('\n');

  return sendBranded(
    'City Wide Key Management — test email', html, text, opts.to, [],
    { singleAttempt: true },
  );
}

// ── "No longer required" notice ──────────────────────────────────────────────
// Sent only when the operator asks for it, and only to a holder who actually
// has an address. It says the request is withdrawn — never that anything was
// signed, and never that keys were returned.
export async function sendVoidNotice(opts: {
  holder: string;
  holderEmail: string;
  client: string;
  reason: string;
  voidedBy: string;
}): Promise<MailResult> {
  const html = brandedShell(
    'Signature no longer required',
    `The key record for ${opts.client} has been withdrawn.`,
    `<p style="margin:0 0 20px;font-size:14px;color:${CW_CHARCOAL}">
       Hello ${esc(opts.holder)}, you can ignore the earlier request to sign for keys at
       <strong>${esc(opts.client)}</strong>. That record was entered in error and has been withdrawn,
       so the signature link no longer works. No action is needed from you.
     </p>
     <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom:8px">
       ${detailRows([
         ['Client', opts.client],
         ['Withdrawn by', opts.voidedBy],
         ['Reason', opts.reason],
       ])}
     </table>
     <p style="margin:16px 0 0;font-size:12px;color:${CW_MUTED}">
       If you DO currently hold keys for this client, reply to this email — the withdrawal means the
       record was wrong, not that the keys came back.
     </p>`,
    !!logoBytes(),
  );
  const text = [
    `You can ignore the earlier request to sign for keys at ${opts.client}.`,
    'That record was entered in error and has been withdrawn; the signature link no longer works.',
    '',
    `Client: ${opts.client}`,
    `Withdrawn by: ${opts.voidedBy}`,
    `Reason: ${opts.reason}`,
    '',
    'If you DO currently hold keys for this client, reply to this email.',
  ].join('\n');

  return sendBranded(
    subjectFor('Signature no longer required', opts.holder, opts.client),
    html, text, [opts.holderEmail],
  );
}
