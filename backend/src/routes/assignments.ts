import { Router, Response } from 'express';
import { DENIED_DELETE } from '../lib/permissions';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { requireAuth, AuthRequest } from '../middleware/auth';
import db from '../lib/db';
import { logAudit } from '../lib/audit';
import {
  KEY_TYPES, availabilityFor, checkAvailability, parseKeyLines, readKeyLines, counterpartyOf,
  summarizeKeys, totalQty, KeyLine, bcNumberFor, bcNumberForAssignment,
  transferSignatureState,
} from '../lib/custody';
import { sendCheckoutNotice, sendCheckinNotice, sendSignedReceipt, caraAddress, MailResult } from '../lib/custodyMail';
import { hashSignature } from '../lib/pdf';
import { generateCustodyReceipt } from '../lib/custodyPdf';
import { createKeyForm, serializeForm, getKeyForm, EmptyHoldingsError, type FormEventType } from '../lib/keyForm';
import { SIGNATURE_TTL_MS } from '../lib/signatureLink';
import { backwardsAudit } from '../lib/backwardsAudit';
import { recordSend, resendIdOf, latestForSlot } from '../lib/emailTracking';
import { linkFormToCustody, propagateSignature, refreshFormPdfs } from '../lib/signatureSync';
import { rolesForHolder, hasRoleAtClient, holderKeysAtClient, hasGrid, ROLE_SHORT } from '../lib/roleScope';
import { generateKeyFormPdf } from '../lib/keyFormPdf';
import { NOT_TEST_ASSIGNMENT } from '../lib/testFixtures';
import {
  openRecordsFor, allocateReturn, describeAllocation, returnContext, type OpenRecord,
} from '../lib/returns';
import {
  checkReason, voidAssignment, acknowledgeAssignment, correctionCounts, MIN_REASON_LENGTH,
  SIGNATURE_OUTSTANDING,
} from '../lib/corrections';
import { sendVoidNotice } from '../lib/custodyMail';
import {
  defaultDueDate, defaultDueDays, suggestedHolderFor, suggestedKeys, recentHolders,
} from '../lib/custodyDefaults';

const router = Router();

// Five days — the one signature-link TTL, owned by signatureLink.ts.
export const SIGNOFF_TTL_MS = SIGNATURE_TTL_MS;

const frontendBase = (): string => process.env.FRONTEND_URL || 'http://localhost:5173';
export const signoffLinkFor = (token: string): string => `${frontendBase()}/key-signoff/${token}`;
const mintToken = (): { token: string; expires: string } => ({
  token: crypto.randomBytes(32).toString('hex'),
  expires: new Date(Date.now() + SIGNOFF_TTL_MS).toISOString(),
});

export type SignatureStatus =
  | 'signed' | 'awaiting_signature' | 'signature_unavailable'
  | 'signature_send_failed' | 'not_required';

// The two states that mean "a human has to do something about this". Both are
// shown in red; neither will resolve on its own.
export const NEEDS_ATTENTION: SignatureStatus[] = ['signature_unavailable', 'signature_send_failed'];

const cleanText = (v: any): string | null => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
};

// ── Row serializer ───────────────────────────────────────────────────────────
// Every custody row surfaces the parsed key set, the holder/actor split, and the
// signature state the Checked Out tab renders as a pill.
export function serializeAssignment(raw: any) {
  const a = Object.assign({}, raw);
  const keys = readKeyLines(a);
  const overdue = a.status === 'checked_out' && !!a.due_at && new Date(`${a.due_at}`.replace(' ', 'T')) < new Date();
  return {
    id: a.id,
    account_id: a.account_id ?? null,
    account_name: a.account_name,
    holder: a.assignee,
    holder_email: a.assignee_email ?? null,
    holder_type: (a.holder_type as 'employee' | 'ic') ?? null,
    holder_id: a.holder_id ?? null,
    keys,
    keys_summary: keys.length ? summarizeKeys(keys) : (a.keys_held ?? ''),
    total_keys: totalQty(keys),
    checked_out_at: a.checked_out_at,
    due_at: a.due_at ?? null,
    returned_at: a.returned_at ?? null,
    condition_on_return: a.condition_on_return ?? null,
    notes: a.notes ?? null,
    status: a.status,
    overdue,
    recorded_by: a.recorded_by ?? null,
    checkin_recorded_by: a.checkin_recorded_by ?? null,
    signed_at: a.signed_at ?? null,
    signature_hash: a.signature_hash ?? null,
    signature_typed_name: a.signature_typed_name ?? null,
    has_pdf: !!a.pdf_path,
    // Every custody record is signable now, so an unset status means the
    // signature has not landed yet — never that none was wanted.
    signature_status: (a.signature_status as SignatureStatus)
      ?? (a.signed_at ? 'signed' : 'awaiting_signature'),
    no_email_reason: a.no_email_reason ?? null,
    signed_in_person_by: a.signed_in_person_by ?? null,
    signature_send_error: a.signature_send_error ?? null,
    signature_send_attempts: a.signature_send_attempts ?? 0,
    counterparty_name: a.counterparty_name ?? null,
    counterparty_email: a.counterparty_email ?? null,
    // ── Corrections ────────────────────────────────────────────────────────
    // Surfaced so the row can show WHY it is out of the active list, and so
    // an acknowledgement can never be mistaken for a signature.
    voided: a.status === 'voided',
    voided_at: a.voided_at ?? null,
    voided_by: a.voided_by ?? null,
    void_reason: a.void_reason ?? null,
    status_before_void: a.status_before_void ?? null,
    acknowledged_at: a.acknowledged_at ?? null,
    acknowledged_by: a.acknowledged_by ?? null,
    acknowledge_reason: a.acknowledge_reason ?? null,
    // A pending sign-off means a signature is still expected. Voided and
    // acknowledged records expect nothing, so neither is "pending".
    signoff_pending: a.status === 'checked_out' && !a.signed_at
      && a.signature_status !== 'acknowledged_unsigned',
    signoff_expires_at: a.signoff_expires_at ?? null,
    // Check-IN signature — its own independent state, so a record can be
    // "signed out, awaiting return signature" and say so.
    checkin_signed_at: a.checkin_signed_at ?? null,
    checkin_signature_hash: a.checkin_signature_hash ?? null,
    checkin_signature_typed_name: a.checkin_signature_typed_name ?? null,
    has_checkin_pdf: !!a.checkin_pdf_path,
    checkin_signoff_pending: a.status === 'returned' && !a.checkin_signed_at,
    checkin_signoff_expires_at: a.checkin_signoff_expires_at ?? null,
    // Was each signature ever emailed to the holder? null = never — the row
    // shows "Not sent" and offers "Send signing email".
    signoff_emailed_at: a.signoff_emailed_at ?? null,
    checkin_signoff_emailed_at: a.checkin_signoff_emailed_at ?? null,
    // The latest message for each signature and what became of it.
    signoff_delivery: latestForSlot(a.id, 'checkout'),
    checkin_signoff_delivery: latestForSlot(a.id, 'checkin'),
    // Person-to-person transfer linkage.
    transfer_id: a.transfer_id ?? null,
    transfer_role: (a.transfer_role as 'from' | 'to') ?? null,
    linked_assignment_id: a.linked_assignment_id ?? null,
    return_reason: a.return_reason ?? null,
    transfer_signatures: a.transfer_id ? transferSignatureState(a.transfer_id) : null,
    // Legacy fields kept so older consumers (reports, Claude context) still read.
    assignee: a.assignee,
    keys_held: a.keys_held ?? null,
    key_type: a.key_type ?? null,
  };
}

// ── GET /api/assignments ─────────────────────────────────────────────────────
// ?status=checked_out|returned  ?search=  ?sort=<field>  ?dir=asc|desc
const SORTABLE: Record<string, string> = {
  holder: 'assignee',
  account_name: 'account_name',
  checked_out_at: 'checked_out_at',
  due_at: 'due_at',
  returned_at: 'returned_at',
  status: 'status',
  condition: 'condition_on_return',
  recorded_by: 'checkin_recorded_by',
};

router.get('/', requireAuth, (req: AuthRequest, res: Response) => {
  const {
    status = '', search = '', page = '1', limit = '50', sort = '', dir = 'desc',
  } = req.query as Record<string, string>;
  const offset = (Math.max(1, parseInt(page) || 1) - 1) * (parseInt(limit) || 50);
  let where = '1=1';
  const params: any[] = [];
  // Fixture custody is invisible here unless asked for, so a test check-out
  // never lands in the dashboard's "keys currently out".
  if (req.query.include_test !== '1' && req.query.include_test !== 'true') {
    where += ` AND ${NOT_TEST_ASSIGNMENT}`;
  }
  if (status) { where += ' AND status = ?'; params.push(status); }

  // ── Correction filters ────────────────────────────────────────────────────
  // A voided record is hidden from every ordinary view — it is a mistake, not
  // history someone should have to scroll past — but reachable by asking for
  // it, which is what keeps it auditable rather than deleted.
  const view = String((req.query as any).view || '');
  if (view === 'voided') {
    where += " AND status = 'voided'";
  } else if (view === 'acknowledged_unsigned') {
    where += " AND COALESCE(signature_status,'') = 'acknowledged_unsigned' AND COALESCE(status,'') <> 'voided'";
  } else if (view === 'overdue') {
    where += " AND status = 'checked_out' AND due_at IS NOT NULL AND due_at < datetime('now')"
      + " AND COALESCE(signature_status,'') <> 'acknowledged_unsigned'";
  } else if (view === 'awaiting_signature') {
    // Same broad meaning as the chip count: outstanding, not merely in flight.
    where += " AND status = 'checked_out' AND COALESCE(signature_status,'') IN ("
      + SIGNATURE_OUTSTANDING.map((x) => `'${x}'`).join(',') + ')';
  } else if (!status || status !== 'voided') {
    where += " AND COALESCE(status,'') <> 'voided'";
  }
  if (search) {
    where += ' AND (assignee LIKE ? OR account_name LIKE ? OR keys_held LIKE ? OR assignee_email LIKE ?)';
    const s = `%${search}%`;
    params.push(s, s, s, s);
  }
  // ?signature=missing — everything Cara has to chase: no email on file, a send
  // that failed, or a link that was sent and never signed.
  const signature = String((req.query as any).signature || '');
  if (signature === 'missing') {
    where += " AND COALESCE(signature_status, CASE WHEN signed_at IS NOT NULL THEN 'signed' ELSE 'awaiting_signature' END) IN ('signature_unavailable','signature_send_failed','awaiting_signature')";
  } else if (signature === 'unresolvable') {
    where += " AND COALESCE(signature_status,'') IN ('signature_unavailable','signature_send_failed')";
  } else if (signature) {
    where += ' AND signature_status = ?';
    params.push(signature);
  }

  const countRow = db.prepare(`SELECT COUNT(*) as c FROM key_assignments WHERE ${where}`).get(...params) as any;
  const total = Object.assign({}, countRow).c as number;

  const col = SORTABLE[sort] || (status === 'returned' ? 'returned_at' : 'checked_out_at');
  const order = String(dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';

  const rows = db.prepare(
    `SELECT * FROM key_assignments WHERE ${where} ORDER BY ${col} ${order}, id ${order} LIMIT ? OFFSET ?`
  ).all(...params, parseInt(limit) || 50, offset);

  res.json({ assignments: rows.map(serializeAssignment), total });
});

// ── GET /api/assignments/key-types — the catalog the dropdown renders ────────
router.get('/key-types', requireAuth, (_req: AuthRequest, res: Response) => {
  res.json({ types: KEY_TYPES.map((t) => ({ type: t.key, label: t.label })) });
});

// ── GET /api/assignments/availability?account_id=N ───────────────────────────
// Per-type: what exists at the client site, what is already out, what is left.
// ── GET /api/assignments/checkout-context?account_id=N ──────────────────────
// Everything a pre-filled check-out needs, in ONE call: the client, the key
// types with a suggested quantity, who normally takes them, and a due date.
// The point is that the caller has to decide nothing to get a valid
// transaction — the quick action posts exactly what comes back from here.
router.get('/checkout-context', requireAuth, (req: AuthRequest, res: Response) => {
  const accountId = Number(req.query.account_id);
  if (!accountId) return res.status(400).json({ error: 'account_id is required' });
  const raw = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId) as any;
  if (!raw) return res.status(404).json({ error: 'Account not found' });
  const account = Object.assign({}, raw);

  const keys = suggestedKeys(accountId);
  const holder = suggestedHolderFor(account);
  res.json({
    account: {
      id: account.id,
      name: account.ic_company_name,
      record_type: account.record_type ?? 'ic',
      bc_number: account.bc_client_number || account.bc_vendor_number || null,
    },
    keys,
    // What the one-click button would actually do. Null when the site has no
    // keys available or nobody assigned — the button hides rather than
    // pretending it can act.
    suggested_holder: holder,
    suggested_total: keys.reduce((n: number, k: any) => n + k.suggested, 0),
    due_at: defaultDueDate(),
    default_due_days: defaultDueDays(),
    can_quick_checkout: !!holder && keys.some((k: any) => k.suggested > 0),
  });
});

// ── GET /api/assignments/checkin-context?account_id=N ───────────────────────
// The mirror: what is actually out at this client, so a return pre-fills with
// the open check-out and its full key set rather than an empty form.
router.get('/checkin-context', requireAuth, (req: AuthRequest, res: Response) => {
  const accountId = Number(req.query.account_id);
  if (!accountId) return res.status(400).json({ error: 'account_id is required' });
  const raw = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId) as any;
  if (!raw) return res.status(404).json({ error: 'Account not found' });
  const account = Object.assign({}, raw);

  const open = (db.prepare(
    `SELECT * FROM key_assignments
      WHERE account_id = ? AND status = 'checked_out'
      ORDER BY checked_out_at DESC`
  ).all(accountId) as any[]).map(serializeAssignment);

  // One open record is the unambiguous case — pre-select it and return all of
  // its keys, since a full return is the norm and a partial one is the edit.
  const only = open.length === 1 ? open[0] : null;
  res.json({
    account: { id: account.id, name: account.ic_company_name },
    open,
    suggested_assignment_id: only ? only.id : null,
    suggested_keys: only ? only.keys : [],
    suggested_holder: only ? { name: only.holder, email: only.holder_email ?? null } : null,
    condition: 'good',
    can_quick_checkin: !!only,
  });
});

// ── GET /api/assignments/return-context?account_id=N&holder=… ───────────────
// What the Check In modal needs once the client and the person are chosen, so
// it can fill itself in and say ONE quiet line about where the keys came from.
//
// This replaces an "Open check-out" dropdown that made Cara pick a transaction
// she had no way to identify — and which, on the common path, was empty. The
// answer is derivable from the two facts she already entered, so it is derived.
router.get('/return-context', requireAuth, (req: AuthRequest, res: Response) => {
  const accountId = Number(req.query.account_id);
  const holder = String(req.query.holder ?? '').trim();
  if (!accountId) return res.status(400).json({ error: 'account_id is required' });
  if (!holder) return res.status(400).json({ error: 'holder is required' });
  res.json(returnContext(accountId, holder));
});

// ── GET /api/assignments/recent-holders ─────────────────────────────────────
// Most-recently-used people first. An alphabetical list of 260+ records put
// the person standing in front of you in the middle of a scroll.
router.get('/recent-holders', requireAuth, (req: AuthRequest, res: Response) => {
  const limit = Math.min(25, Math.max(1, Number(req.query.limit) || 8));
  res.json({ holders: recentHolders(limit) });
});

router.get('/availability', requireAuth, (req: AuthRequest, res: Response) => {
  const accountId = Number(req.query.account_id);
  if (!accountId) return res.status(400).json({ error: 'account_id is required' });
  const raw = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId) as any;
  if (!raw) return res.status(404).json({ error: 'Account not found' });
  const account = Object.assign({}, raw);

  // Scoped to a holder when one is named. Unscoped it still reports the whole
  // site, which is what the registry and the client detail page ask for.
  const holderName = cleanText(req.query.holder as string);
  const holderType = req.query.holder_type === 'ic' ? 'ic' : 'employee';
  const holder = holderName ? { name: holderName, type: holderType } : null;

  // A client whose holder grid was never filled in has nothing to scope to, so
  // it keeps the whole-client numbers and reports itself as unscoped.
  const gridded = hasGrid(accountId);
  const roles = holder && gridded
    ? rolesForHolder(accountId, holder.name, holder.type, { includeEmpty: true })
    : [];

  res.json({
    account: { id: account.id, name: account.ic_company_name, record_type: account.record_type ?? 'ic' },
    types: availabilityFor(accountId, { holder }),
    // What the numbers above are scoped TO, so the UI can say so rather than
    // leaving the reader to assume they are looking at the whole client.
    scope: holder && gridded
      ? {
        holder: holder.name,
        // No role at all is different from a role holding nothing: the first
        // means this person has no business with this client's keys.
        has_role: roles.length > 0,
        roles: roles.map((r) => ({ role: r.role, label: r.label, total: r.total })),
        summary: roles.length ? roles.map((r) => ROLE_SHORT[r.role]).join(' + ') : null,
      }
      : { holder: null, has_role: true, roles: [], summary: null },
  });
});

// ── GET /api/assignments/holders — the "Recording for" / holder picker ───────
// City Wide staff roster + the IC list, one shape, so the picker can offer both
// self-service and on-behalf selections from a single dropdown.
router.get('/holders', requireAuth, (req: AuthRequest, res: Response) => {
  const search = String(req.query.search || '').trim();
  const like = `%${search}%`;

  // The roster group a person belongs to. Crew wins over manager_type: a crew
  // row can carry a stale type from before the split, and what they DO is the
  // thing the person picking needs to see.
  const roleOf = (roleCategory: any, managerType: any): 'AM' | 'CCM' | 'AM + CCM' | 'Crew' => {
    if (roleCategory === 'crew' || managerType === 'crew') return 'Crew';
    if (managerType === 'both') return 'AM + CCM';
    if (managerType === 'ccm') return 'CCM';
    if (managerType === 'account_manager') return 'AM';
    return 'Crew';
  };

  const staff = (db.prepare(`
    SELECT id, name, email, role_category, manager_type, COALESCE(is_test, 0) AS is_test
      FROM staff_managers
     WHERE COALESCE(active, 1) = 1 ${search ? 'AND (name LIKE ? OR email LIKE ?)' : ''}
     ORDER BY name ASC
  `).all(...(search ? [like, like] : [])) as any[]).map((r) => {
    const s = Object.assign({}, r);
    const email = cleanText(s.email);
    const role = roleOf(s.role_category, s.manager_type);
    return {
      // A stable identity for the option. The picker selects by this, never
      // by id: a vendor and its named contact share one id, and matching on id
      // alone would make the contact unselectable.
      key: `employee:${s.id}`,
      id: s.id, name: s.name, email, type: 'employee' as const,
      role, detail: role,
      has_email: !!email, is_test: Number(s.is_test) === 1 ? 1 : 0,
    };
  });

  // ── IC vendors, and the named person at each ───────────────────────────────
  // Keys are handed to a PERSON. Where a vendor record names its primary
  // contact, that person is offered as their own option alongside the company:
  // "AFC Cleaning" and "AFC Cleaning — Maria Santos" are different answers to
  // "who took the keys", and only the second one is true when Maria took them.
  // Both carry the vendor's address, because that is the address on file.
  const ics: any[] = [];
  const icRows = (db.prepare(`
    SELECT id, ic_company_name, bc_vendor_number, ic_email, ic_primary_contact,
           COALESCE(is_test, 0) AS is_test
      FROM accounts
     WHERE (record_type = 'ic' OR record_type IS NULL) AND COALESCE(archived, 0) = 0
       ${search ? 'AND (ic_company_name LIKE ? OR bc_vendor_number LIKE ? OR ic_primary_contact LIKE ?)' : ''}
     ORDER BY ic_company_name ASC
  `).all(...(search ? [like, like, like] : [])) as any[]).map((r) => Object.assign({}, r));

  for (const c of icRows) {
    const email = cleanText(c.ic_email);
    const isTest = Number(c.is_test) === 1 ? 1 : 0;
    ics.push({
      key: `ic:${c.id}`,
      id: c.id, name: c.ic_company_name, email, type: 'ic' as const,
      role: 'IC Vendor', detail: c.bc_vendor_number || 'IC',
      has_email: !!email, is_test: isTest, contact: cleanText(c.ic_primary_contact),
    });
    const contact = cleanText(c.ic_primary_contact);
    if (contact) {
      ics.push({
        // Same vendor id: the assignment still points at the vendor record,
        // and only the name written on the form differs.
        key: `ic:${c.id}:contact`,
        id: c.id, name: `${c.ic_company_name} — ${contact}`, email, type: 'ic' as const,
        role: 'IC Contact', detail: contact,
        has_email: !!email, is_test: isTest, contact,
      });
    }
  }

  res.json({ employees: staff, ics });
});

// ── Audit helpers ────────────────────────────────────────────────────────────
// Both the ACTOR and the HOLDER are recorded on every custody entry — the audit
// trail must read "Cara Angeloni recorded checkout for J. Martinez", never just
// one of the two names.
function custodySummary(actor: string, verb: 'checkout' | 'checkin', holder: string, onBehalf: boolean): string {
  return onBehalf
    ? `${actor} recorded ${verb} for ${holder}`
    : `${holder} recorded their own ${verb}`;
}

/**
 * The keys a return handed back, as the single form line they belong on.
 *
 * `source` is whatever carries the client's identity — an assignment row or an
 * account row; both spell the name differently, so both spellings are tried.
 * These lines are the RETURN's subject, so `checked_out` carries the quantity
 * and `assigned` is zero: nothing here is a standing attribution.
 */
function returnedFormLines(
  source: any, keys: KeyLine[], bcNumber: string | null, via = 'Returned by this event',
): any[] {
  const total = totalQty(keys);
  if (!total) return [];
  const line: any = {
    account_id: source?.account_id ?? source?.id ?? null,
    client: source?.account_name ?? source?.ic_company_name ?? 'Client',
    bc_client_number: bcNumber,
    metal: 0, card: 0, fob: 0, dispenser: 0, office: 0,
    subtotal: total, assigned: 0, checked_out: total,
    via,
  };
  for (const k of keys) {
    if (k.type in line) line[k.type] += k.qty;
  }
  return [line];
}

/**
 * Every custody event produces a Key Form — the complete statement of what the
 * holder has AFTER the event. Generated here so no event path can forget one.
 * A form failure is logged but never fails the custody transaction itself: the
 * keys really moved, and losing that record to a PDF error would be worse.
 */
export async function generateEventForm(
  req: AuthRequest,
  input: {
    eventType: FormEventType; holderName: string; holderType: 'employee' | 'ic';
    holderEmail?: string | null; holderId?: number | null; eventNote?: string | null;
    sourceKind?: string | null; sourceRef?: string | null; counterpartyName?: string | null;
    lines?: any[];
    docKind?: 'holdings' | 'return_receipt';
    coverage?: 'transaction' | 'full' | 'client';
    /**
     * The custody signature(s) this form stands for. Signing the form signs
     * these; signing any of these signs the form (signatureSync.ts).
     */
    signs?: { assignmentId: number; slot: 'checkout' | 'checkin' }[];
  },
): Promise<any | null> {
  try {
    const row = createKeyForm({
      eventType: input.eventType,
      holderName: input.holderName,
      holderType: input.holderType,
      holderEmail: input.holderEmail ?? null,
      holderId: input.holderId ?? null,
      lines: input.lines,
      docKind: input.docKind,
      coverage: input.coverage,
      eventNote: input.eventNote ?? null,
      generatedBy: req.manager?.name ?? 'System',
      sourceKind: input.sourceKind ?? null,
      sourceRef: input.sourceRef ?? null,
      counterpartyName: input.counterpartyName ?? null,
    });
    if (input.signs?.length) linkFormToCustody(row.id, input.signs);
    try {
      const pdf = await generateKeyFormPdf(row);
      db.prepare('UPDATE key_form_docs SET pdf_path = ? WHERE id = ?').run(pdf, row.id);
    } catch (e) {
      console.error('[keyform] PDF failed:', (e as Error).message);
    }
    const fresh = getKeyForm(row.id);
    logAudit(req, 'key_form_generated', null, null, {
      form_id: row.id, form_no: row.form_no, holder: input.holderName,
      event_type: input.eventType, total_keys: row.total_keys,
      clients: row.clients_covered, no_email: !!row.no_email,
      source: input.sourceKind, source_ref: input.sourceRef,
    });
    return serializeForm(fresh);
  } catch (e) {
    // Nothing to put on the document. Expected, not a fault: a transfer that
    // moves only an account assignment leaves the outgoing side with no keys
    // to sign for. Logged as the skip it is rather than as a failure.
    if (e instanceof EmptyHoldingsError) {
      console.log(`[keyform] no form for ${input.holderName} — ${e.message}`);
      return null;
    }
    console.error('[keyform] generation failed:', (e as Error).message);
    return null;
  }
}

function logMail(
  req: AuthRequest, result: MailResult, kind: 'checkout' | 'checkin' | 'established',
  accountName: string, accountId: number | null, holder: string,
  // Which custody signature this email asked for. Recorded so its delivery
  // can be tracked and so the record knows it was emailed.
  ref?: { assignmentId: number | null; slot: 'checkout' | 'checkin'; holderEmail: string | null },
) {
  const providerId = ref
    ? recordSend(result, { kind: `custody_${kind}`, assignmentId: ref.assignmentId, slot: ref.slot, holderEmail: ref.holderEmail })
    : (resendIdOf(result.messageId) ?? result.messageId ?? null);
  logAudit(req, result.ok ? 'custody_email_sent' : 'custody_email_failed', accountName, accountId, {
    kind, holder, recipients: result.recipients, error: result.error, skipped: result.skipped || undefined,
    // Resend's message ID — the handle that links this entry to its delivery
    // status (delivered / bounced / complained) and to Resend's dashboard.
    message_id: result.ok ? providerId : undefined,
    assignment_id: ref?.assignmentId ?? undefined,
  });
}

// ── POST /api/assignments/checkout ───────────────────────────────────────────
// Multi-key, self-service OR on-behalf. Blocks over-checkout, mints a 5-day
// sign-off token, emails the holder + Cara, and audits actor AND holder.
router.post('/checkout', requireAuth, async (req: AuthRequest, res: Response) => {
  const body = req.body || {};
  const actor = req.manager?.name ?? 'System';

  const account_id = body.account_id != null && body.account_id !== '' ? Number(body.account_id) : null;
  if (!account_id) return res.status(400).json({ error: 'A client is required' });
  const acctRaw = db.prepare('SELECT * FROM accounts WHERE id = ?').get(account_id) as any;
  if (!acctRaw) return res.status(404).json({ error: 'Client not found' });
  const account = Object.assign({}, acctRaw);
  const account_name = cleanText(body.account_name) || account.ic_company_name;

  const holder = cleanText(body.holder ?? body.assignee);
  if (!holder) return res.status(400).json({ error: 'A holder is required' });
  const holder_email = cleanText(body.holder_email ?? body.assignee_email);
  const holder_type = body.holder_type === 'ic' ? 'ic' : 'employee';
  const holder_id = body.holder_id != null && body.holder_id !== '' ? Number(body.holder_id) : null;

  // Legacy single-key callers (the pre-multi-key API) send key_type/keys_held
  // instead of a keys array. Honor both, but only the multi-key path writes
  // keys_json — a legacy row keeps its own free text verbatim rather than being
  // rewritten into a normalized summary that could lose detail.
  const multiKey = Array.isArray(body.keys);
  let lines: KeyLine[];
  if (multiKey) {
    const parsed = parseKeyLines(body.keys);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    lines = parsed.lines;
    // Check-OUT is capped by PHYSICAL reality — is there a key left at this
    // client to hand over — which is the site total minus everything already
    // out. It is deliberately NOT capped to the holder's grid role.
    //
    // The grid records who is RESPONSIBLE for keys at a client. Handing keys to
    // someone is a transaction, and a crew member, a temp or a covering manager
    // can legitimately be issued keys at a client they are not the AM, CCM or
    // contractor of. Capping check-out to the grid would make those people
    // unable to receive keys at all.
    //
    // Check-IN is the opposite case and IS capped to the holder (see the
    // return context): you cannot hand back what you never had.
    const conflict = checkAvailability(account_id, lines);
    if (conflict) return res.status(409).json({ error: conflict });
  } else {
    lines = readKeyLines({ key_type: body.key_type, keys_held: body.keys_held });
  }

  const due_at = cleanText(body.due_at);
  const notes = cleanText(body.notes);
  // Self-service when the actor IS the holder; otherwise this is on-behalf.
  const onBehalf = body.on_behalf != null
    ? !!body.on_behalf
    : actor.trim().toLowerCase() !== holder.trim().toLowerCase();

  // ── Missing-email gate ────────────────────────────────────────────────────
  // No email means no signature request can be sent. Refuse to create the
  // record silently: the caller must either supply an address or state, in
  // writing, why the keys are going out unsigned.
  const no_email_reason = cleanText(body.no_email_reason);
  if (!holder_email && !no_email_reason) {
    return res.status(422).json({
      error: `${holder} has no email on file — a signature cannot be sent.`,
      code: 'HOLDER_EMAIL_MISSING',
      holder,
      remedies: ['add_email', 'continue_without_signature'],
    });
  }

  const counterparty_name = cleanText(body.counterparty_name);
  const counterparty_email = cleanText(body.counterparty_email);

  // ── Sign-now vs email-the-link ────────────────────────────────────────────
  // 'in_person' means the holder is standing here and will sign on the device
  // in the next few seconds, so the "please sign" email would arrive asking
  // for something already done. The token is still minted: if the pad is
  // closed without a signature the record is recoverable through exactly the
  // same link, and the registry still shows it as awaiting one.
  const signInPerson = body.sign_mode === 'in_person';

  const checked_out_at = new Date().toISOString();
  // A record with nowhere to send the link gets NO token — an unusable token
  // would only make the record look like it is waiting for something.
  const minted = holder_email ? mintToken() : { token: null, expires: null };
  const token = minted.token;
  const signoff_expires_at = minted.expires;
  const initialSigStatus: SignatureStatus = holder_email ? 'awaiting_signature' : 'signature_unavailable';
  const keys_json = multiKey ? JSON.stringify(lines) : null;
  const summary = multiKey ? summarizeKeys(lines) : cleanText(body.keys_held);
  const legacy_key_type = multiKey ? (lines[0]?.type ?? 'physical') : (cleanText(body.key_type) || 'physical');

  const result = db.prepare(`
    INSERT INTO key_assignments
      (account_id, account_name, assignee, assignee_email, key_type, keys_held, keys_json,
       holder_type, holder_id, recorded_by, checked_out_at, due_at, notes, status,
       signoff_token, signoff_expires_at, signature_status, no_email_reason,
       counterparty_name, counterparty_email)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'checked_out', ?, ?, ?, ?, ?, ?)
  `).run(
    account_id, account_name, holder, holder_email, legacy_key_type,
    summary, keys_json, holder_type, holder_id, actor,
    checked_out_at, due_at, notes, token, signoff_expires_at,
    initialSigStatus, no_email_reason, counterparty_name, counterparty_email,
  );
  const id = Number(result.lastInsertRowid);

  logAudit(req, 'key_checked_out', account_name, account_id, {
    assignment_id: id,
    holder, holder_type, holder_email,
    actor, on_behalf: onBehalf,
    summary: custodySummary(actor, 'checkout', holder, onBehalf),
    keys: lines, total_keys: totalQty(lines), due_at,
    signature_status: initialSigStatus,
    no_email_reason: no_email_reason || undefined,
  });

  const signoffLink = token ? signoffLinkFor(token) : null;

  // Cara is notified either way (spec 4) — when there is no holder email the
  // notice goes to her alone, carrying a red "No signature sent" banner.
  // Signing in person skips it: the signed receipt that follows seconds later
  // carries the same facts plus the signature, so sending both would ask the
  // holder to sign something they just signed.
  const mail: MailResult = signInPerson
    ? { ok: true, recipients: [], skipped: true, suppressed: true, attempts: 0 }
    : await sendCheckoutNotice({
        holder, holderEmail: holder_email, holderType: holder_type,
        client: account_name, bcNumber: bcNumberFor(account), keys: lines,
        checkedOutAt: checked_out_at, dueAt: due_at, recordedBy: actor, onBehalf, signoffLink,
        noEmailReason: no_email_reason,
      });
  if (!signInPerson) logMail(req, mail, 'checkout', account_name, account_id, holder, { assignmentId: id, slot: 'checkout', holderEmail: holder_email || null });

  // Email existed but SMTP gave up after its retries → this record is NOT
  // waiting for a signature, it is stuck. Say so in red, not amber.
  let signatureStatus: SignatureStatus = initialSigStatus;
  if (holder_email && !mail.ok && !signInPerson) {
    signatureStatus = 'signature_send_failed';
    logAudit(req, 'signature_send_failed', account_name, account_id, {
      assignment_id: id, holder, recipients: mail.recipients,
      attempts: mail.attempts, error: mail.error,
    });
  }
  db.prepare(
    `UPDATE key_assignments
        SET signature_status = ?, signature_send_attempts = ?, signature_send_error = ?,
            signature_last_attempt_at = ?
      WHERE id = ?`
  ).run(signatureStatus, mail.attempts, mail.ok ? null : (mail.error ?? null), new Date().toISOString(), id);

  if (!holder_email) {
    logAudit(req, 'signature_unavailable', account_name, account_id, {
      assignment_id: id, holder, holder_type, reason: no_email_reason,
      note: 'Keys released without a signature — holder has no email on file',
    });
  }

  const keyForm = await generateEventForm(req, {
    signs: [{ assignmentId: id, slot: 'checkout' }],
    eventType: 'checkout', holderName: holder, holderType: holder_type,
    holderEmail: holder_email || null, holderId: holder_id,
    // Only the keys handed over in THIS event, at this client — not the
    // holder's whole position. The holder signs for what they received.
    lines: returnedFormLines(
      { account_id, account_name }, lines, bcNumberFor(account), 'Issued in this transaction',
    ),
    eventNote: `Checked in at ${account_name}: ${summarizeKeys(lines)}`,
    sourceKind: 'assignment', sourceRef: String(id),
  });

  const row = db.prepare('SELECT * FROM key_assignments WHERE id = ?').get(id);
  res.status(201).json({
    id,
    assignment: serializeAssignment(row),
    key_form: keyForm,
    signoff_link: signoffLink,
    signature_status: signatureStatus,
    email: {
      ok: mail.ok, recipients: mail.recipients, error: mail.error,
      // Deliberately not sent (the holder is signing here) reads very
      // differently from sent-and-failed. The banner needs to tell them apart.
      skipped: !!mail.skipped,
      attempts: mail.attempts, cara: caraAddress(),
    },
  });
});

// ── POST /api/assignments/checkin ────────────────────────────────────────────
// Every custody EVENT generates a signature form, returns included: the holder
// gets a 5-day tokenized link asking them to acknowledge that they are RETURNING
// these keys, and the signed PDF goes to the notification recipient.
//
// The whole transaction returns by default. When `keys` names a SUBSET of what
// is out, the return is split: the returned subset becomes its own 'returned'
// record (what the Checked In tab shows) and the original row stays checked out
// carrying only the keys still in the holder's possession, so availability keeps
// telling the truth.
/**
 * A check-IN for keys this system never saw go out. Creates the record and
 * closes it in one transaction, marked origin='reconciled' so a report can
 * tell a reconciling entry from a transaction we actually issued.
 *
 * If an OPEN record already exists for this holder at this client, it is used
 * instead of inventing a second one — otherwise a careless entry would leave
 * the original still showing as out.
 */
async function reconcileCheckin(req: AuthRequest, res: Response) {
  const body = req.body || {};
  const actor = req.manager?.name ?? 'System';

  const holder = cleanText(body.holder ?? body.assignee);
  if (!holder) return res.status(400).json({ error: 'A holder is required' });
  const account_id = body.account_id != null && body.account_id !== '' ? Number(body.account_id) : null;
  if (!account_id) return res.status(400).json({ error: 'A client is required' });
  const acctRaw = db.prepare('SELECT * FROM accounts WHERE id = ?').get(account_id) as any;
  if (!acctRaw) return res.status(404).json({ error: 'Client not found' });
  const account = Object.assign({}, acctRaw);

  const parsed = parseKeyLines(body.keys);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  if (!parsed.lines.length) return res.status(400).json({ error: 'Select at least one key' });

  const holder_email = cleanText(body.holder_email ?? body.assignee_email);
  const holder_type = body.holder_type === 'ic' ? 'ic' : 'employee';
  const holder_id = body.holder_id != null && body.holder_id !== '' ? Number(body.holder_id) : null;
  const condition = cleanText(body.condition_on_return) || 'good';
  const notes = cleanText(body.notes);
  const returned_at = cleanText(body.returned_at) || new Date().toISOString();
  const lines = parsed.lines;

  // No prior check-out to cap this against, so the ceiling is the holder's own
  // grid cells at this client — their role's keys, not the site total (which is
  // the sum across the AM, CCM, contractor and Office). Recording a return of
  // six keys from a contractor who holds two is how the registry loses its
  // meaning, and it is exactly what the unscoped site total used to allow.
  const gridded = hasGrid(account_id);
  if (gridded && !hasRoleAtClient(account_id, holder, holder_type)) {
    return res.status(409).json({
      error: `No keys on record for ${holder} at ${account.ic_company_name}.`,
    });
  }
  const held = new Map(
    holderKeysAtClient(account_id, holder, holder_type).map((k) => [k.type, k]),
  );
  for (const line of gridded ? lines : []) {
    const h = held.get(line.type);
    const qty = h?.qty ?? 0;
    if (line.qty > qty) {
      return res.status(409).json({
        error: `${holder} holds ${qty} ${line.label}${qty === 1 ? '' : 's'} at `
          + `${account.ic_company_name} — cannot record a return of ${line.qty}.`,
      });
    }
  }

  const result = db.prepare(`
    INSERT INTO key_assignments
      (account_id, account_name, assignee, assignee_email, key_type, keys_held, keys_json,
       holder_type, holder_id, recorded_by, checkin_recorded_by, checked_out_at, returned_at,
       condition_on_return, notes, status, signature_status, origin)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'returned', 'awaiting_signature', 'reconciled')
  `).run(
    account_id, account.ic_company_name, holder, holder_email,
    lines[0]?.type ?? 'physical', summarizeKeys(lines), JSON.stringify(lines),
    holder_type, holder_id, actor, actor, returned_at, returned_at,
    condition, notes,
  );
  const newId = Number(result.lastInsertRowid);

  logAudit(req, 'key_checked_in', account.ic_company_name, account_id, {
    assignment_id: newId, holder, holder_type, actor,
    origin: 'reconciled',
    keys: lines, total_keys: totalQty(lines), condition,
    summary: `${actor} recorded a return from ${holder} with no prior check-out on file`,
    note: 'Reconciling entry — the keys came back from someone this system never saw take them',
  });

  // EVERY custody event is signable. A first-time record is still a statement
  // somebody is asserting about keys in their possession, so it gets the same
  // 5-day token and the same link as a return — only the wording differs.
  const { token: recordToken, expires: recordExpires } = mintToken();
  db.prepare(
    'UPDATE key_assignments SET checkin_signoff_token=?, checkin_signoff_expires_at=?, return_reason=COALESCE(return_reason, ?) WHERE id=?'
  ).run(recordToken, recordExpires, 'recorded', newId);
  const recordSignoffLink = signoffLinkFor(recordToken);

  const form = await generateEventForm(req, {
    signs: [{ assignmentId: newId, slot: 'checkin' }],
    eventType: 'checkin', holderName: holder, holderType: holder_type,
    holderEmail: holder_email || null, holderId: holder_id,
    // A HOLDINGS assertion, not a receipt. Nothing was handed back, so
    // "I confirm I have returned the keys listed above" would be false — and a
    // signature on a false sentence is worse than no signature. What is true,
    // and what this records, is that the holder HAS these keys.
    docKind: 'holdings',
    lines: returnedFormLines(
      account, lines, bcNumberFor(account), 'Recorded as held',
    ),
    eventNote: `Recorded at ${account.ic_company_name}: ${summarizeKeys(lines)} on record as held`,
    sourceKind: 'assignment', sourceRef: String(newId),
  });

  const mail = await sendCheckinNotice({
    holder, holderEmail: holder_email || null, holderType: holder_type,
    client: account.ic_company_name, bcNumber: bcNumberFor(account),
    keys: lines, returnedAt: returned_at, condition, recordedBy: actor, onBehalf: true,
    // Nothing came back: this is keys the holder already had, put on record.
    firstRecord: true,
    signoffLink: recordSignoffLink,
  });
  logMail(req, mail, 'checkin', account.ic_company_name, account_id, holder, { assignmentId: newId, slot: 'checkin', holderEmail: holder_email || null });

  const row = db.prepare('SELECT * FROM key_assignments WHERE id = ?').get(newId);
  return res.status(201).json({
    success: true,
    reconciled: true,
    partial: false,
    still_out: [],
    assignment: serializeAssignment(row),
    key_form: form,
    signoff_link: recordSignoffLink,
    email: {
      ok: mail.ok, recipients: mail.recipients, error: mail.error,
      skipped: !!mail.skipped, cara: caraAddress(),
    },
  });
}

/**
 * A return spanning MORE THAN ONE open check-out.
 *
 * The person handing keys back knows the client and their own name; they do
 * not know that the four keys in their hand came out on three transactions,
 * and there is no reason they should. The returned keys are allocated across
 * the open records oldest-first (see lib/returns): records covered in full
 * close, at most one is split, the rest are left alone, and anything the open
 * records cannot account for is reconciled into its own closed row.
 *
 * One 'returned' row is written per record actually touched, so the Checked In
 * tab and the audit trail both show exactly what came back against what.
 */
async function multiRecordCheckin(req: AuthRequest, res: Response, records: OpenRecord[]) {
  const body = req.body || {};
  const actor = req.manager?.name ?? 'System';
  const first = records[0].row;
  const holder = first.assignee as string;
  const accountId = first.account_id as number;
  const accountName = first.account_name as string;

  // No `keys` means "everything they have out" — the whole union.
  const parsed = Array.isArray(body.keys) && body.keys.length
    ? parseKeyLines(body.keys)
    : { lines: records.flatMap((r) => r.keys), error: undefined as string | undefined };
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  if (!parsed.lines.length) return res.status(400).json({ error: 'Select at least one key' });

  const alloc = allocateReturn(records, parsed.lines);
  const condition = cleanText(body.condition_on_return) || 'good';
  const extraNotes = cleanText(body.notes);
  const returned_at = new Date().toISOString();
  const onBehalf = body.on_behalf != null
    ? !!body.on_behalf
    : actor.trim().toLowerCase() !== String(holder).trim().toLowerCase();

  const appendNote = (existing: string | null, add: string | null): string | null =>
    add ? (existing ? `${existing} | ${add}` : add) : (existing ?? null);

  const returnedIds: number[] = [];
  const returnedLines: KeyLine[] = [];

  // Whole records first.
  for (const rec of alloc.close) {
    db.prepare(`
      UPDATE key_assignments
         SET status='returned', returned_at=?, condition_on_return=?, checkin_recorded_by=?, notes=?
       WHERE id=?
    `).run(returned_at, condition, actor, appendNote(rec.row.notes ?? null, extraNotes), rec.id);
    returnedIds.push(rec.id);
    returnedLines.push(...rec.keys);
  }

  // Then the one partially-covered record, split so the remainder stays out.
  if (alloc.split) {
    const { record, returning, remaining } = alloc.split;
    db.prepare('UPDATE key_assignments SET keys_json=?, keys_held=?, key_type=? WHERE id=?')
      .run(JSON.stringify(remaining), summarizeKeys(remaining), remaining[0].type, record.id);
    const inserted = db.prepare(`
      INSERT INTO key_assignments
        (account_id, account_name, assignee, assignee_email, key_type, keys_held, keys_json,
         holder_type, holder_id, recorded_by, checkin_recorded_by, checked_out_at, due_at,
         returned_at, condition_on_return, notes, status,
         signed_at, signature_data, signature_hash, pdf_path)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'returned', ?, ?, ?, ?)
    `).run(
      record.row.account_id, record.row.account_name, record.row.assignee, record.row.assignee_email,
      returning[0].type, summarizeKeys(returning), JSON.stringify(returning),
      record.row.holder_type, record.row.holder_id, record.row.recorded_by, actor,
      record.row.checked_out_at, record.row.due_at, returned_at, condition,
      appendNote(record.row.notes ?? null, extraNotes ? `Partial return: ${extraNotes}` : 'Partial return'),
      record.row.signed_at, record.row.signature_data, record.row.signature_hash, record.row.pdf_path,
    );
    returnedIds.push(Number(inserted.lastInsertRowid));
    returnedLines.push(...returning);
  }

  // Anything the open records could not account for still happened. Recorded
  // as its own reconciling row rather than refused or silently dropped.
  if (alloc.unmatched.length) {
    const extra = db.prepare(`
      INSERT INTO key_assignments
        (account_id, account_name, assignee, assignee_email, key_type, keys_held, keys_json,
         holder_type, holder_id, recorded_by, checkin_recorded_by, checked_out_at, returned_at,
         condition_on_return, notes, status, signature_status, origin)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'returned', 'awaiting_signature', 'reconciled')
    `).run(
      accountId, accountName, holder, first.assignee_email ?? null,
      alloc.unmatched[0].type, summarizeKeys(alloc.unmatched), JSON.stringify(alloc.unmatched),
      first.holder_type ?? 'employee', first.holder_id ?? null, actor, actor,
      returned_at, returned_at, condition,
      appendNote(null, extraNotes),
    );
    returnedIds.push(Number(extra.lastInsertRowid));
    returnedLines.push(...alloc.unmatched);
  }

  // The signature covers the whole return, so it is minted against the newest
  // returned row — the one the sign-off form is generated from.
  const signRecordId = returnedIds[returnedIds.length - 1];
  const { token: checkinToken, expires: checkinExpires } = mintToken();
  db.prepare('UPDATE key_assignments SET checkin_signoff_token=?, checkin_signoff_expires_at=?, return_reason=COALESCE(return_reason, ?) WHERE id=?')
    .run(checkinToken, checkinExpires, 'returned', signRecordId);
  const signoffLink = signoffLinkFor(checkinToken);

  logAudit(req, 'key_checked_in', accountName, accountId, {
    holder, holder_type: first.holder_type ?? null, actor, on_behalf: onBehalf,
    summary: custodySummary(actor, 'checkin', holder, onBehalf),
    keys: returnedLines, total_keys: totalQty(returnedLines), condition,
    // The whole point of the audit line: which records this one return touched.
    spanned_records: records.map((r) => r.id),
    closed_records: alloc.close.map((r) => r.id),
    split_record: alloc.split ? alloc.split.record.id : null,
    left_open: alloc.untouched.map((r) => r.id),
    reconciled_keys: alloc.unmatched.length ? alloc.unmatched : undefined,
    returned_record_ids: returnedIds,
    resolution: describeAllocation(alloc),
    partial: !!alloc.split || alloc.untouched.length > 0,
    signature_requested: true,
  });

  const signInPerson = body.sign_mode === 'in_person';
  const mail: MailResult = signInPerson
    ? { ok: true, recipients: [], skipped: true, suppressed: true, attempts: 0 }
    : await sendCheckinNotice({
      holder, holderEmail: first.assignee_email ?? null,
      holderType: (first.holder_type as 'employee' | 'ic') ?? null,
      client: accountName, bcNumber: bcNumberForAssignment(first),
      keys: returnedLines, returnedAt: returned_at, condition, recordedBy: actor, onBehalf,
      signoffLink,
    });
  if (!signInPerson) logMail(req, mail, 'checkin', accountName, accountId, holder, { assignmentId: signRecordId, slot: 'checkin', holderEmail: first.assignee_email ?? null });

  const keyForm = await generateEventForm(req, {
    // Every row this one return closed — signing any link closes them all.
    signs: returnedIds.map((rid) => ({ assignmentId: rid, slot: 'checkin' as const })),
    eventType: 'checkin', holderName: holder,
    holderType: (first.holder_type as 'employee' | 'ic') ?? 'employee',
    holderEmail: first.assignee_email ?? null, holderId: first.holder_id ?? null,
    // A return spanning several open records is still ONE handover, so the
    // receipt lists the union of what came back — not the position left over.
    docKind: 'return_receipt',
    lines: returnedFormLines(
      { account_id: accountId, account_name: accountName },
      returnedLines,
      bcNumberForAssignment(first),
    ),
    eventNote: `Returned at ${accountName}: ${summarizeKeys(returnedLines)}`,
    sourceKind: 'assignment', sourceRef: String(signRecordId),
  });

  const stillOut = [
    ...(alloc.split ? alloc.split.remaining : []),
    ...alloc.untouched.flatMap((r) => r.keys),
  ];
  const row = db.prepare('SELECT * FROM key_assignments WHERE id = ?').get(signRecordId);
  return res.json({
    success: true,
    partial: stillOut.length > 0,
    still_out: stillOut,
    spanned_records: records.length,
    closed_records: alloc.close.map((r) => r.id),
    reconciled: alloc.unmatched.length > 0,
    assignment: serializeAssignment(row),
    key_form: keyForm,
    signoff_link: signoffLink,
    email: {
      ok: mail.ok, recipients: mail.recipients, error: mail.error,
      skipped: !!mail.skipped, cara: caraAddress(),
    },
  });
}

router.post('/checkin', requireAuth, async (req: AuthRequest, res: Response) => {
  const { id, condition_on_return, notes } = req.body || {};

  // ── No assignment named? Resolve one, or take the entry anyway. ───────────
  // People held keys long before this system existed, and a check-IN that
  // refuses the return because nothing was ever checked OUT is a dead end that
  // loses real information.
  //
  // Order matters: an OPEN record for this holder at this client is closed
  // normally, because inventing a second row would leave the original showing
  // as still out. Only when there is genuinely nothing on file does the entry
  // become a reconciling one.
  let resolvedId = id;
  if (resolvedId == null || resolvedId === '') {
    const holderName = cleanText(req.body?.holder ?? req.body?.assignee);
    const acctId = req.body?.account_id != null && req.body.account_id !== ''
      ? Number(req.body.account_id) : null;
    if (holderName && acctId) {
      const records = openRecordsFor(acctId, holderName);
      // More than one open record is NOT a question for the person at the
      // counter. The keys are fungible within a type, so the return is
      // allocated across the records oldest-first and whichever ones it
      // satisfies are closed. Asking "which check-out was this?" is asking
      // someone to reconstruct bookkeeping they never saw.
      if (records.length > 1) return multiRecordCheckin(req, res, records);
      if (records.length === 1) resolvedId = records[0].id;
    }
    if (resolvedId == null || resolvedId === '') return reconcileCheckin(req, res);
  }

  const raw = db.prepare('SELECT * FROM key_assignments WHERE id = ?').get(resolvedId) as any;
  if (!raw) return res.status(404).json({ error: 'Assignment not found' });
  const assignment = Object.assign({}, raw);
  if (assignment.status === 'returned') {
    return res.status(409).json({ error: 'These keys have already been checked out' });
  }

  const actor = req.manager?.name ?? 'System';
  const holder = assignment.assignee as string;
  const onBehalf = req.body?.on_behalf != null
    ? !!req.body.on_behalf
    : actor.trim().toLowerCase() !== String(holder).trim().toLowerCase();
  const condition = cleanText(condition_on_return) || 'good';
  const returned_at = new Date().toISOString();
  const extraNotes = cleanText(notes);

  const outstanding = readKeyLines(assignment);
  let returning: KeyLine[] = outstanding;
  let remaining: KeyLine[] = [];

  if (Array.isArray(req.body.keys) && outstanding.length) {
    const parsed = parseKeyLines(req.body.keys);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    for (const line of parsed.lines) {
      const held = outstanding.find((o) => o.type === line.type);
      if (!held) return res.status(400).json({ error: `${line.label} is not part of this check-in` });
      if (line.qty > held.qty) {
        return res.status(400).json({ error: `Only ${held.qty} ${held.label}${held.qty === 1 ? '' : 's'} are checked in — cannot return ${line.qty}.` });
      }
    }
    returning = parsed.lines;
    remaining = outstanding
      .map((o) => ({ ...o, qty: o.qty - (parsed.lines.find((l) => l.type === o.type)?.qty ?? 0) }))
      .filter((o) => o.qty > 0);
  }

  const appendNote = (existing: string | null, add: string | null): string | null => {
    if (!add) return existing ?? null;
    return existing ? `${existing} | ${add}` : add;
  };

  let returnedId = Number(resolvedId);

  if (remaining.length) {
    // Partial return — split the transaction.
    db.prepare('UPDATE key_assignments SET keys_json=?, keys_held=?, key_type=? WHERE id=?')
      .run(JSON.stringify(remaining), summarizeKeys(remaining), remaining[0].type, resolvedId);

    const inserted = db.prepare(`
      INSERT INTO key_assignments
        (account_id, account_name, assignee, assignee_email, key_type, keys_held, keys_json,
         holder_type, holder_id, recorded_by, checkin_recorded_by, checked_out_at, due_at,
         returned_at, condition_on_return, notes, status,
         signed_at, signature_data, signature_hash, pdf_path)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'returned', ?, ?, ?, ?)
    `).run(
      assignment.account_id, assignment.account_name, assignment.assignee, assignment.assignee_email,
      returning[0].type, summarizeKeys(returning), JSON.stringify(returning),
      assignment.holder_type, assignment.holder_id, assignment.recorded_by, actor,
      assignment.checked_out_at, assignment.due_at, returned_at, condition,
      appendNote(assignment.notes ?? null, extraNotes ? `Partial return: ${extraNotes}` : 'Partial return'),
      assignment.signed_at, assignment.signature_data, assignment.signature_hash, assignment.pdf_path,
    );
    returnedId = Number(inserted.lastInsertRowid);
  } else {
    db.prepare(`
      UPDATE key_assignments
         SET status='returned', returned_at=?, condition_on_return=?, checkin_recorded_by=?, notes=?
       WHERE id=?
    `).run(returned_at, condition, actor, appendNote(assignment.notes ?? null, extraNotes), resolvedId);
  }

  // The return needs its own signature. Mint the token against the RETURNED
  // record (which on a partial return is the newly split row, not the original)
  // so the form lists exactly the keys that actually came back.
  const { token: checkinToken, expires: checkinExpires } = mintToken();
  db.prepare('UPDATE key_assignments SET checkin_signoff_token=?, checkin_signoff_expires_at=?, return_reason=COALESCE(return_reason, ?) WHERE id=?')
    .run(checkinToken, checkinExpires, 'returned', returnedId);
  const signoffLink = signoffLinkFor(checkinToken);

  logAudit(req, 'key_checked_in', assignment.account_name, assignment.account_id, {
    assignment_id: Number(resolvedId),
    returned_record_id: returnedId,
    holder, holder_type: assignment.holder_type ?? null,
    actor, on_behalf: onBehalf,
    summary: custodySummary(actor, 'checkin', holder, onBehalf),
    keys: returning, total_keys: totalQty(returning), condition,
    partial: remaining.length > 0,
    still_out: remaining.length ? remaining : undefined,
    signature_requested: true,
  });

  // Same rule as check-out: when the return is being signed for on the device
  // right now, the "please sign" email would chase a signature already given.
  const signInPerson = req.body?.sign_mode === 'in_person';
  const mail: MailResult = signInPerson
    ? { ok: true, recipients: [], skipped: true, suppressed: true, attempts: 0 }
    : await sendCheckinNotice({
        holder, holderEmail: assignment.assignee_email ?? null,
        holderType: (assignment.holder_type as 'employee' | 'ic') ?? null,
        client: assignment.account_name, bcNumber: bcNumberForAssignment(assignment),
        keys: returning, returnedAt: returned_at, condition, recordedBy: actor, onBehalf,
        signoffLink,
      });
  if (!signInPerson) logMail(req, mail, 'checkin', assignment.account_name, assignment.account_id, holder, { assignmentId: returnedId, slot: 'checkin', holderEmail: assignment.assignee_email ?? null });

  const keyForm = await generateEventForm(req, {
    signs: [{ assignmentId: returnedId, slot: 'checkin' }],
    eventType: 'checkin', holderName: holder,
    holderType: (assignment.holder_type as 'employee' | 'ic') ?? 'employee',
    holderEmail: assignment.assignee_email ?? null, holderId: assignment.holder_id ?? null,
    // The receipt's subject: what actually came back at this client, and
    // nothing else. Falling back to a snapshot here is the bug that made a
    // full return read as "you hold no keys".
    docKind: 'return_receipt',
    lines: returnedFormLines(assignment, returning, bcNumberForAssignment(assignment)),
    eventNote: `Returned at ${assignment.account_name}: ${summarizeKeys(returning)}`
      + (remaining.length ? ` — ${summarizeKeys(remaining)} still out` : ''),
    sourceKind: 'assignment', sourceRef: String(returnedId),
  });

  const row = db.prepare('SELECT * FROM key_assignments WHERE id = ?').get(returnedId);
  res.json({
    success: true,
    partial: remaining.length > 0,
    still_out: remaining,
    assignment: serializeAssignment(row),
    key_form: keyForm,
    signoff_link: signoffLink,
    email: {
      ok: mail.ok, recipients: mail.recipients, error: mail.error,
      skipped: !!mail.skipped, cara: caraAddress(),
    },
  });
});

// ── POST /api/assignments/:id/resend-signoff ─────────────────────────────────
// Re-mints the 5-day token and re-sends the notification. Used when the first
// send failed (SMTP down) or the link expired unsigned. Works in BOTH
// directions: `kind` picks the check-out or the check-in signature, defaulting
// to whichever one this record is still waiting on.
router.post('/:id/resend-signoff', requireAuth, async (req: AuthRequest, res: Response) => {
  const raw = db.prepare('SELECT * FROM key_assignments WHERE id = ?').get(req.params.id) as any;
  if (!raw) return res.status(404).json({ error: 'Assignment not found' });
  const a = Object.assign({}, raw);

  const requested = String(req.body?.kind || '').toLowerCase();
  const kind: 'checkout' | 'checkin' = requested === 'checkin' || requested === 'checkout'
    ? (requested as 'checkout' | 'checkin')
    : (a.status === 'returned' ? 'checkin' : 'checkout');

  if (kind === 'checkout' && a.signed_at) {
    return res.status(409).json({ error: 'These keys have already been signed for' });
  }
  if (kind === 'checkin') {
    if (a.status !== 'returned') {
      return res.status(409).json({ error: 'This record has not been checked out yet' });
    }
    if (a.checkin_signed_at) {
      return res.status(409).json({ error: 'This return has already been signed for' });
    }
  }

  const { token, expires } = mintToken();
  db.prepare(
    kind === 'checkout'
      ? 'UPDATE key_assignments SET signoff_token=?, signoff_expires_at=? WHERE id=?'
      : 'UPDATE key_assignments SET checkin_signoff_token=?, checkin_signoff_expires_at=? WHERE id=?'
  ).run(token, expires, a.id);

  const signoffLink = signoffLinkFor(token);
  const actor = req.manager?.name ?? 'System';
  const keys = readKeyLines(a);
  const bcNumber = bcNumberForAssignment(a);
  const holderType = (a.holder_type as 'employee' | 'ic') ?? null;

  const mail = kind === 'checkout'
    ? await sendCheckoutNotice({
      holder: a.assignee, holderEmail: a.assignee_email ?? null, holderType,
      client: a.account_name, bcNumber, keys,
      checkedOutAt: a.checked_out_at, dueAt: a.due_at ?? null,
      recordedBy: a.recorded_by || actor, onBehalf: !!a.recorded_by && a.recorded_by !== a.assignee,
      signoffLink,
      transferFrom: a.transfer_role === 'to' ? transferCounterpartyName(a) : null,
    })
    : await sendCheckinNotice({
      holder: a.assignee, holderEmail: a.assignee_email ?? null, holderType,
      client: a.account_name, bcNumber, keys,
      // A resend must say the same thing the original did, so the wording is
      // taken from the record's own origin rather than assumed.
      firstRecord: a.origin === 'reconciled',
      returnedAt: a.returned_at, condition: a.condition_on_return || 'good',
      recordedBy: a.checkin_recorded_by || a.recorded_by || actor,
      onBehalf: !!a.checkin_recorded_by && a.checkin_recorded_by !== a.assignee,
      signoffLink,
      transferTo: a.transfer_role === 'from' ? transferCounterpartyName(a) : null,
    });

  logAudit(req, kind === 'checkout' ? 'checkout_signoff_resent' : 'checkin_signoff_resent',
    a.account_name, a.account_id, {
      assignment_id: a.id, holder: a.assignee, kind, email_ok: mail.ok, error: mail.error,
    });
  logMail(req, mail, kind, a.account_name, a.account_id, a.assignee, { assignmentId: a.id, slot: kind === 'checkout' ? 'checkout' : 'checkin', holderEmail: a.assignee_email ?? null });

  res.json({
    success: true, kind, signoff_link: signoffLink,
    email: {
      ok: mail.ok, recipients: mail.recipients, error: mail.error,
      skipped: !!mail.skipped, cara: caraAddress(),
    },
  });
});

/** The other party on a transferred record — used to label transfer emails. */
function transferCounterpartyName(row: any): string | null {
  if (!row?.linked_assignment_id) return null;
  const raw = db.prepare('SELECT assignee FROM key_assignments WHERE id = ?').get(row.linked_assignment_id) as any;
  return raw ? (Object.assign({}, raw).assignee ?? null) : null;
}

// ── GET /api/assignments/:id/receipt?kind=checkout|checkin ───────────────────
// The signed PDF. A record can hold BOTH receipts (signed out, then signed
// back in), so the direction is explicit and defaults to whichever exists.
router.get('/:id/receipt', requireAuth, (req: AuthRequest, res: Response) => {
  const raw = db.prepare('SELECT * FROM key_assignments WHERE id = ?').get(req.params.id) as any;
  if (!raw) return res.status(404).json({ error: 'Assignment not found' });
  const a = Object.assign({}, raw);

  const requested = String(req.query.kind || '').toLowerCase();
  const kind: 'checkout' | 'checkin' = requested === 'checkin'
    ? 'checkin'
    : requested === 'checkout'
      ? 'checkout'
      : (a.pdf_path ? 'checkout' : 'checkin');

  const file = kind === 'checkin' ? a.checkin_pdf_path : a.pdf_path;
  if (!file) {
    return res.status(404).json({
      error: kind === 'checkin' ? 'No signed return receipt for this record' : 'No signed receipt for this check-in',
    });
  }
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'Receipt file not found' });

  logAudit(req, 'custody_receipt_downloaded', a.account_name, a.account_id, {
    assignment_id: a.id, holder: a.assignee, kind,
  });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${path.basename(file)}"`);
  fs.createReadStream(file).pipe(res);
});

// ═══════════════════════════════ TRANSFERS ══════════════════════════════════
// Keys moving straight from one person to another, without a trip through the
// office. Modelled as one atomic operation that closes the releasing holder's
// custody and opens the receiving holder's — never as "check in, then remember
// to check out", which leaves a window where the registry says nobody holds
// keys that are in someone's pocket.

/** The FROM holder's open check-outs at a client, plus the aggregate key set. */
function openHoldingsFor(accountId: number, holder: string): { rows: any[]; keys: KeyLine[] } {
  const rows = (db.prepare(
    `SELECT * FROM key_assignments
      WHERE account_id = ? AND status = 'checked_out' AND LOWER(TRIM(assignee)) = LOWER(TRIM(?))
      ORDER BY checked_out_at ASC, id ASC`
  ).all(accountId, holder) as any[]).map((r) => Object.assign({}, r));

  const totals = new Map<string, KeyLine>();
  for (const row of rows) {
    for (const line of readKeyLines(row)) {
      const cur = totals.get(line.type);
      if (cur) cur.qty += line.qty;
      else totals.set(line.type, { ...line });
    }
  }
  return { rows, keys: [...totals.values()] };
}

// ── GET /api/assignments/transferable?account_id=N&holder=NAME ───────────────
// Feeds the Transfer modal: everything this person currently has out at this
// client, aggregated across their open check-outs so the checkbox list is one
// line per key type.
router.get('/transferable', requireAuth, (req: AuthRequest, res: Response) => {
  const accountId = Number(req.query.account_id);
  const holder = cleanText(req.query.holder);
  if (!accountId || !holder) {
    return res.status(400).json({ error: 'account_id and holder are required' });
  }
  const acctRaw = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId) as any;
  if (!acctRaw) return res.status(404).json({ error: 'Client not found' });
  const account = Object.assign({}, acctRaw);

  const { rows, keys } = openHoldingsFor(accountId, holder);
  res.json({
    account: { id: account.id, name: account.ic_company_name, bc_number: bcNumberFor(account) },
    holder,
    holder_type: (rows[0]?.holder_type as 'employee' | 'ic') ?? null,
    holder_email: rows[0]?.assignee_email ?? null,
    keys,
    total_keys: totalQty(keys),
    assignments: rows.map(serializeAssignment),
  });
});

// ── GET /api/assignments/holders-with-custody ────────────────────────────────
// Everyone currently holding keys ANYWHERE, with the clients they hold them
// at. This is what lets Transfer start from the person rather than the place:
// the person handing keys over is standing there, and which of their sites the
// keys belong to is something the record already knows.
//
// Only people with something out can transfer anything, so this list is short
// by construction — it is the open-custody set, not the roster.
router.get('/holders-with-custody', requireAuth, (req: AuthRequest, res: Response) => {
  const includeTest = req.query.include_test === '1' || req.query.include_test === 'true';
  const rows = (db.prepare(
    `SELECT * FROM key_assignments
      WHERE status = 'checked_out' ${includeTest ? '' : `AND ${NOT_TEST_ASSIGNMENT}`}
      ORDER BY COALESCE(checked_out_at, '') ASC, id ASC`
  ).all() as any[]).map((r) => Object.assign({}, r));

  interface Site { account_id: number; account_name: string; keys: Map<string, KeyLine>; since: string | null; records: number }
  const byHolder = new Map<string, {
    holder: string; holder_type: 'employee' | 'ic' | null; holder_email: string | null;
    holder_id: number | null; sites: Map<number, Site>;
  }>();

  for (const row of rows) {
    const key = String(row.assignee ?? '').trim().toLowerCase();
    if (!key || row.account_id == null) continue;
    let entry = byHolder.get(key);
    if (!entry) {
      entry = {
        holder: row.assignee,
        holder_type: (row.holder_type as 'employee' | 'ic') ?? null,
        holder_email: row.assignee_email ?? null,
        holder_id: row.holder_id ?? null,
        sites: new Map(),
      };
      byHolder.set(key, entry);
    }
    if (!entry.holder_email && row.assignee_email) entry.holder_email = row.assignee_email;
    let site = entry.sites.get(row.account_id);
    if (!site) {
      site = {
        account_id: row.account_id, account_name: row.account_name,
        keys: new Map(), since: row.checked_out_at ?? null, records: 0,
      };
      entry.sites.set(row.account_id, site);
    }
    site.records += 1;
    for (const line of readKeyLines(row)) {
      const cur = site.keys.get(line.type);
      if (cur) cur.qty += line.qty;
      else site.keys.set(line.type, { ...line });
    }
  }

  res.json({
    holders: [...byHolder.values()].map((h) => {
      const sites = [...h.sites.values()].map((s) => {
        const keys = [...s.keys.values()];
        return {
          account_id: s.account_id, account_name: s.account_name,
          keys, total_keys: totalQty(keys), since: s.since, records: s.records,
        };
      }).sort((a, b) => a.account_name.localeCompare(b.account_name));
      return {
        holder: h.holder, holder_type: h.holder_type, holder_email: h.holder_email,
        holder_id: h.holder_id, sites,
        total_keys: sites.reduce((n, s) => n + s.total_keys, 0),
        client_count: sites.length,
      };
    }).sort((a, b) => a.holder.localeCompare(b.holder)),
  });
});

// ── GET /api/assignments/current-holders?account_id=N ────────────────────────
// Who currently has keys out at a client — the "From" side of the Transfer
// modal. Only people with something out can transfer anything.
router.get('/current-holders', requireAuth, (req: AuthRequest, res: Response) => {
  const accountId = Number(req.query.account_id);
  if (!accountId) return res.status(400).json({ error: 'account_id is required' });

  const rows = (db.prepare(
    `SELECT * FROM key_assignments WHERE account_id = ? AND status = 'checked_out'
      ORDER BY checked_out_at ASC, id ASC`
  ).all(accountId) as any[]).map((r) => Object.assign({}, r));

  const byHolder = new Map<string, {
    holder: string; holder_type: 'employee' | 'ic' | null; holder_email: string | null;
    holder_id: number | null; keys: Map<string, KeyLine>; assignments: number;
  }>();
  for (const row of rows) {
    const key = String(row.assignee ?? '').trim().toLowerCase();
    if (!key) continue;
    let entry = byHolder.get(key);
    if (!entry) {
      entry = {
        holder: row.assignee,
        holder_type: (row.holder_type as 'employee' | 'ic') ?? null,
        holder_email: row.assignee_email ?? null,
        holder_id: row.holder_id ?? null,
        keys: new Map(), assignments: 0,
      };
      byHolder.set(key, entry);
    }
    entry.assignments += 1;
    if (!entry.holder_email && row.assignee_email) entry.holder_email = row.assignee_email;
    for (const line of readKeyLines(row)) {
      const cur = entry.keys.get(line.type);
      if (cur) cur.qty += line.qty;
      else entry.keys.set(line.type, { ...line });
    }
  }

  res.json({
    holders: [...byHolder.values()]
      .map((h) => {
        const keys = [...h.keys.values()];
        return {
          holder: h.holder, holder_type: h.holder_type, holder_email: h.holder_email,
          holder_id: h.holder_id, assignments: h.assignments,
          keys, total_keys: totalQty(keys),
        };
      })
      .sort((a, b) => a.holder.localeCompare(b.holder)),
  });
});

/**
 * Take `want` keys out of `rows` (a holder's open check-outs, oldest first).
 * Returns, per source row, exactly what to remove from it. A row that gives up
 * everything it holds gets closed; a row that gives up part of what it holds is
 * split, exactly as a partial check-in already does.
 */
function allocate(rows: any[], want: KeyLine[]): { row: any; take: KeyLine[]; held: KeyLine[] }[] {
  const need = new Map(want.map((l) => [l.type, l.qty]));
  const plan: { row: any; take: KeyLine[]; held: KeyLine[] }[] = [];
  for (const row of rows) {
    const held = readKeyLines(row);
    const take: KeyLine[] = [];
    for (const line of held) {
      const outstanding = need.get(line.type) ?? 0;
      if (outstanding <= 0) continue;
      const qty = Math.min(outstanding, line.qty);
      take.push({ ...line, qty });
      need.set(line.type, outstanding - qty);
    }
    if (take.length) plan.push({ row, take, held });
  }
  return plan;
}

// ── POST /api/assignments/transfer ───────────────────────────────────────────
// Person-to-person handover. Atomically: closes the FROM holder's custody
// (reason 'transferred'), opens the TO holder's, links the two records, and
// mints BOTH signature tokens. Emails go out after the commit — an SMTP outage
// must never roll back a handover that physically happened.
router.post('/transfer', requireAuth, async (req: AuthRequest, res: Response) => {
  const body = req.body || {};
  const actor = req.manager?.name ?? 'System';

  const account_id = body.account_id != null && body.account_id !== '' ? Number(body.account_id) : null;
  if (!account_id) return res.status(400).json({ error: 'A client is required' });
  const acctRaw = db.prepare('SELECT * FROM accounts WHERE id = ?').get(account_id) as any;
  if (!acctRaw) return res.status(404).json({ error: 'Client not found' });
  const account = Object.assign({}, acctRaw);
  const account_name = account.ic_company_name;
  const bcNumber = bcNumberFor(account);

  // ── Transfer mode ─────────────────────────────────────────────────────────
  // A transfer can move the physical keys, the manager assignment, or both.
  // They are genuinely different events: keys change hands without the account
  // moving (covering a shift), and an account moves without keys changing
  // hands (a reassignment where the metal follows later).
  const mode: 'keys' | 'accounts' | 'both' =
    body.mode === 'accounts' ? 'accounts' : body.mode === 'both' ? 'both' : 'keys';
  const movesKeys = mode === 'keys' || mode === 'both';
  const movesAccounts = mode === 'accounts' || mode === 'both';

  const from_holder = cleanText(body.from_holder);
  const to_holder = cleanText(body.to_holder);
  if (!from_holder) return res.status(400).json({ error: 'A holder to transfer FROM is required' });
  if (!to_holder) return res.status(400).json({ error: 'A holder to transfer TO is required' });
  if (from_holder.trim().toLowerCase() === to_holder.trim().toLowerCase()) {
    return res.status(400).json({ error: 'Keys cannot be transferred to the same person who already holds them' });
  }

  const to_holder_type: 'employee' | 'ic' = body.to_holder_type === 'ic' ? 'ic' : 'employee';
  const to_holder_id = body.to_holder_id != null && body.to_holder_id !== '' ? Number(body.to_holder_id) : null;
  const to_holder_email = cleanText(body.to_holder_email);
  const due_at = cleanText(body.due_at);
  const notes = cleanText(body.notes);

  // An accounts-only transfer moves no keys, so there is nothing to parse and
  // nothing to validate against holdings.
  let lines: KeyLine[] = [];
  if (movesKeys) {
    const parsed = parseKeyLines(body.keys);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    if (!parsed.lines.length) {
      return res.status(400).json({ error: 'Select at least one key to transfer' });
    }
    lines = parsed.lines;
  }

  // What the FROM holder actually has out at this client, right now.
  const { rows: sourceRows, keys: heldKeys } = openHoldingsFor(account_id, from_holder);
  if (movesKeys && !sourceRows.length) {
    return res.status(409).json({
      error: `${from_holder} has no keys on record at ${account_name}. If they already hold keys, put them on record first with Check In → Record Keys Held — or choose "Accounts only" to move the assignment without the keys.`,
      code: 'NO_KEYS_ON_RECORD',
    });
  }
  const heldBy = new Map(heldKeys.map((k) => [k.type, k.qty]));
  for (const line of (movesKeys ? lines : [])) {
    const have = heldBy.get(line.type) ?? 0;
    if (line.qty > have) {
      return res.status(409).json({
        error: `${from_holder} has ${have} ${line.label}${have === 1 ? '' : 's'} out at ${account_name} — cannot transfer ${line.qty}.`,
      });
    }
  }

  const from_holder_type = (sourceRows[0]?.holder_type as 'employee' | 'ic') ?? null;
  const from_holder_email = sourceRows.find((r) => r.assignee_email)?.assignee_email ?? null;

  // ── Missing-email gate (same contract as check-out) ───────────────────────
  // A transfer needs BOTH signatures to be complete, so a party with no address
  // is a hole in the chain of custody, not a detail. Refuse silently creating
  // one: the caller must supply an address or state why it is going unsigned.
  const no_email_reason = cleanText(body.no_email_reason);
  const unreachable = movesKeys
    ? [
      ...(!from_holder_email ? [from_holder] : []),
      ...(!to_holder_email ? [to_holder] : []),
    ]
    // An accounts-only move issues no signature request — there is no custody
    // hand-over to acknowledge — so a missing address costs a notification,
    // not a link in the chain of custody.
    : [];
  if (unreachable.length && !no_email_reason) {
    return res.status(422).json({
      error: `${unreachable.join(' and ')} ${unreachable.length === 1 ? 'has' : 'have'} no email on file — a signature cannot be sent.`,
      code: 'HOLDER_EMAIL_MISSING',
      holder: unreachable.join(' and '),
      unreachable,
      remedies: ['add_email', 'continue_without_signature'],
    });
  }
  const transferId = crypto.randomBytes(12).toString('hex');
  const now = new Date().toISOString();
  let accountMoved: { role: 'am' | 'ccm'; from: string | null; to: string } | null = null;
  const plan = allocate(sourceRows, lines);

  const toToken = mintToken();
  const fromToken = mintToken();

  let toId = 0;
  let primaryFromId = 0;
  const fromIds: number[] = [];

  // ── Atomic swap ────────────────────────────────────────────────────────────
  // Custody must never show the same key held by two people, nor by nobody.
  // Everything below lands together or not at all.
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const { row, take, held } of (movesKeys ? plan : [])) {
      const remaining = held
        .map((h) => ({ ...h, qty: h.qty - (take.find((t) => t.type === h.type)?.qty ?? 0) }))
        .filter((h) => h.qty > 0);

      if (remaining.length) {
        // Partial — the source row keeps what was not handed over, and the
        // transferred slice becomes its own closed record.
        db.prepare('UPDATE key_assignments SET keys_json=?, keys_held=?, key_type=? WHERE id=?')
          .run(JSON.stringify(remaining), summarizeKeys(remaining), remaining[0].type, row.id);

        const inserted = db.prepare(`
          INSERT INTO key_assignments
            (account_id, account_name, assignee, assignee_email, key_type, keys_held, keys_json,
             holder_type, holder_id, recorded_by, checkin_recorded_by, checked_out_at, due_at,
             returned_at, condition_on_return, notes, status, return_reason,
             signed_at, signature_data, signature_hash, pdf_path,
             transfer_id, transfer_role)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'returned', 'transferred', ?, ?, ?, ?, ?, 'from')
        `).run(
          row.account_id, row.account_name, row.assignee, row.assignee_email,
          take[0].type, summarizeKeys(take), JSON.stringify(take),
          row.holder_type, row.holder_id, row.recorded_by, actor,
          row.checked_out_at, row.due_at, now, 'good',
          `Transferred to ${to_holder}`,
          row.signed_at, row.signature_data, row.signature_hash, row.pdf_path,
          transferId,
        );
        fromIds.push(Number(inserted.lastInsertRowid));
      } else {
        db.prepare(`
          UPDATE key_assignments
             SET status='returned', returned_at=?, condition_on_return=COALESCE(condition_on_return,'good'),
                 checkin_recorded_by=?, return_reason='transferred',
                 transfer_id=?, transfer_role='from',
                 notes = CASE WHEN notes IS NULL OR notes = '' THEN ? ELSE notes || ' | ' || ? END
           WHERE id=?
        `).run(now, actor, transferId, `Transferred to ${to_holder}`, `Transferred to ${to_holder}`, row.id);
        fromIds.push(Number(row.id));
      }
    }

    primaryFromId = fromIds[0] ?? 0;

    if (movesKeys) {
    const insertedTo = db.prepare(`
      INSERT INTO key_assignments
        (account_id, account_name, assignee, assignee_email, key_type, keys_held, keys_json,
         holder_type, holder_id, recorded_by, checked_out_at, due_at, notes, status,
         signoff_token, signoff_expires_at, transfer_id, transfer_role, linked_assignment_id,
         signature_status, no_email_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'checked_out', ?, ?, ?, 'to', ?, ?, ?)
    `).run(
      account_id, account_name, to_holder, to_holder_email,
      lines[0].type, summarizeKeys(lines), JSON.stringify(lines),
      to_holder_type, to_holder_id, actor, now, due_at,
      notes ? `Transferred from ${from_holder}. ${notes}` : `Transferred from ${from_holder}`,
      // No address for the receiver → no usable link, and the record is flagged
      // red rather than left looking like it is waiting on a signature.
      to_holder_email ? toToken.token : null,
      to_holder_email ? toToken.expires : null,
      transferId, primaryFromId,
      to_holder_email ? 'awaiting_signature' : 'signature_unavailable',
      to_holder_email ? null : no_email_reason,
    );
    toId = Number(insertedTo.lastInsertRowid);

    // Cross-reference every from-record back to the new to-record, and put the
    // single check-in signature form on the PRIMARY one so a transfer always
    // produces exactly two signature requests.
    for (const id of fromIds) {
      db.prepare('UPDATE key_assignments SET linked_assignment_id=? WHERE id=?').run(toId, id);
    }
    db.prepare('UPDATE key_assignments SET checkin_signoff_token=?, checkin_signoff_expires_at=? WHERE id=?')
      .run(fromToken.token, fromToken.expires, primaryFromId);
    }

    // ── Account assignment ──────────────────────────────────────────────────
    // The manager column moves inside the SAME transaction as the keys, so a
    // "keys and accounts" transfer can never half-land.
    if (movesAccounts) {
      const role: 'am' | 'ccm' = body.account_role === 'ccm' ? 'ccm' : 'am';
      const col = role === 'ccm' ? 'ccm_manager' : 'account_manager';
      const before = Object.assign({}, db.prepare(
        `SELECT ${col} AS current FROM accounts WHERE id = ?`
      ).get(account_id) as any).current ?? null;
      db.prepare(`UPDATE accounts SET ${col} = ?, pending_handover = ?, pending_handover_from = ?,
                         pending_handover_to = ?, pending_handover_role = ?, pending_handover_at = ?
                   WHERE id = ?`)
        .run(to_holder, movesKeys ? 0 : 1, before, to_holder, role, now, account_id);
      accountMoved = { role, from: before, to: to_holder };
    }

    db.exec('COMMIT');
  } catch (err: any) {
    db.exec('ROLLBACK');
    return res.status(500).json({ error: err?.message || 'Transfer failed — nothing was changed' });
  }

  const fromLink = movesKeys ? signoffLinkFor(fromToken.token) : null;
  const toLink = movesKeys ? signoffLinkFor(toToken.token) : null;

  logAudit(req, 'keys_transferred', account_name, account_id, {
    transfer_id: transferId,
    mode,
    account_moved: accountMoved ?? undefined,
    from: from_holder, from_holder_type, from_record_ids: fromIds, primary_from_record_id: primaryFromId,
    to: to_holder, to_holder_type, to_record_id: toId,
    client: account_name, bc_number: bcNumber,
    keys: lines, total_keys: totalQty(lines),
    actor,
    summary: `${actor} transferred ${totalQty(lines)} key(s) from ${from_holder} to ${to_holder} at ${account_name}`,
  });

  // Both halves are notified, and both signature forms go out, before this
  // responds — so the UI can report the true outcome of each send.
  const fromMail = !movesKeys
    ? ({ ok: true, recipients: [], attempts: 0, skipped: true, suppressed: true } as MailResult)
    : await sendCheckinNotice({
    holder: from_holder, holderEmail: from_holder_email, holderType: from_holder_type,
    client: account_name, bcNumber, keys: lines, returnedAt: now, condition: 'good',
    recordedBy: actor, onBehalf: actor.trim().toLowerCase() !== from_holder.trim().toLowerCase(),
    signoffLink: fromLink, transferTo: to_holder,
  });
  if (movesKeys) logMail(req, fromMail, 'checkin', account_name, account_id, from_holder, { assignmentId: primaryFromId || null, slot: 'checkin', holderEmail: from_holder_email ?? null });

  // The person RECEIVING the keys is the one standing there, so "sign here
  // now" suppresses their email exactly as it does on a check-out — chasing a
  // signature that is about to be given on the device is noise. The person
  // handing them over is emailed either way: they are, by definition, the half
  // of the handover who may already have walked off.
  const signInPerson = body.sign_mode === 'in_person' && !!to_holder_email;

  const toMail = !movesKeys || signInPerson
    ? ({ ok: true, recipients: [], attempts: 0, skipped: true, suppressed: true } as MailResult)
    : await sendCheckoutNotice({
    holder: to_holder, holderEmail: to_holder_email, holderType: to_holder_type,
    client: account_name, bcNumber, keys: lines, checkedOutAt: now, dueAt: due_at,
    recordedBy: actor, onBehalf: actor.trim().toLowerCase() !== to_holder.trim().toLowerCase(),
    signoffLink: toLink, transferFrom: from_holder,
  });
  if (movesKeys && !signInPerson) logMail(req, toMail, 'checkout', account_name, account_id, to_holder, { assignmentId: toId || null, slot: 'checkout', holderEmail: to_holder_email ?? null });

  // ── Paired Key Forms ──────────────────────────────────────────────────────
  // Both parties get a form stating what they hold AFTER the transfer, each
  // naming the other. One form for the outgoing side and one for the incoming
  // side — a transfer that produced only one would leave half the chain of
  // custody undocumented.
  const movedNote = [
    movesKeys ? `${summarizeKeys(lines)} at ${account_name}` : null,
    movesAccounts ? `account assignment (${accountMoved?.role.toUpperCase()}) for ${account_name}` : null,
  ].filter(Boolean).join(' + ');

  // The OUTGOING side signs a RETURN RECEIPT for exactly the keys they handed
  // over — the same document a check-in produces, because it is the same act:
  // keys leaving that person's possession. Their position afterwards is not
  // what they are attesting to here.
  //
  // An accounts-only transfer moves no keys, so there is no receipt to sign;
  // that side falls back to a holdings statement documenting where the account
  // reassignment leaves them, and is skipped entirely if they hold nothing.
  const fromForm = await generateEventForm(req, {
    signs: movesKeys ? fromIds.map((id) => ({ assignmentId: id, slot: 'checkin' as const })) : [],
    eventType: 'transfer', holderName: from_holder,
    holderType: from_holder_type ?? 'employee', holderEmail: from_holder_email,
    ...(movesKeys
      ? {
          docKind: 'return_receipt' as const,
          lines: returnedFormLines(
            { account_id, account_name }, lines, bcNumber,
            `Transferred to ${to_holder}`,
          ),
        }
      // Accounts only: no keys moved, so there is no transaction to list. The
      // form documents where the reassignment leaves them, in full.
      : { coverage: 'full' as const }),
    eventNote: `Transferred OUT to ${to_holder}: ${movedNote}`,
    sourceKind: 'transfer', sourceRef: transferId, counterpartyName: to_holder,
  });
  // The INCOMING side signs for the keys it received in this transfer — only
  // those. An accounts-only transfer moved none, so that side documents its
  // position in full instead.
  const toForm = await generateEventForm(req, {
    signs: movesKeys && toId ? [{ assignmentId: toId, slot: 'checkout' as const }] : [],
    eventType: 'transfer', holderName: to_holder,
    holderType: to_holder_type, holderEmail: to_holder_email, holderId: to_holder_id,
    docKind: 'holdings',
    ...(movesKeys
      ? { lines: returnedFormLines({ account_id, account_name }, lines, bcNumber, `Received from ${from_holder}`) }
      : { coverage: 'full' as const }),
    eventNote: `Received IN from ${from_holder}: ${movedNote}`,
    sourceKind: 'transfer', sourceRef: transferId, counterpartyName: from_holder,
  });

  const fromRow = primaryFromId
    ? db.prepare('SELECT * FROM key_assignments WHERE id = ?').get(primaryFromId) : null;
  const toRow = toId
    ? db.prepare('SELECT * FROM key_assignments WHERE id = ?').get(toId) : null;

  res.status(201).json({
    success: true,
    transfer_id: transferId,
    mode,
    account_moved: accountMoved,
    key_forms: { from: fromForm, to: toForm },
    from: { record_id: primaryFromId, all_record_ids: fromIds, holder: from_holder, signoff_link: fromLink, assignment: fromRow ? serializeAssignment(fromRow) : null },
    to: { record_id: toId, holder: to_holder, signoff_link: toLink, assignment: toRow ? serializeAssignment(toRow) : null },
    keys: lines,
    total_keys: totalQty(lines),
    signatures: transferSignatureState(transferId),
    email: {
      // `skipped` is not cosmetic: a send suppressed because the person is
      // signing on the device would otherwise render as "sent to nobody".
      from: { ok: fromMail.ok, recipients: fromMail.recipients, error: fromMail.error, skipped: !!fromMail.skipped, suppressed: !!fromMail.suppressed },
      to: { ok: toMail.ok, recipients: toMail.recipients, error: toMail.error, skipped: !!toMail.skipped, suppressed: !!toMail.suppressed },
      cara: caraAddress(),
    },
  });
});

// ── POST /api/assignments/holder-email — close the gap permanently ──────────
// Saves an address onto the person's actual staff/IC record (not just this one
// transaction), so the same hole is not hit again at the next handover.
router.post('/holder-email', requireAuth, (req: AuthRequest, res: Response) => {
  const type = req.body?.holder_type === 'ic' ? 'ic' : 'employee';
  const id = Number(req.body?.holder_id);
  const email = cleanText(req.body?.email);
  if (!id) return res.status(400).json({ error: 'holder_id is required' });
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return res.status(400).json({ error: 'Enter a valid email address' });
  }

  if (type === 'employee') {
    const raw = db.prepare('SELECT id, name, email FROM staff_managers WHERE id = ?').get(id) as any;
    if (!raw) return res.status(404).json({ error: 'Staff member not found' });
    const person = Object.assign({}, raw);
    db.prepare('UPDATE staff_managers SET email = ? WHERE id = ?').run(email, id);
    logAudit(req, 'holder_email_added', person.name, null, {
      holder_type: 'employee', holder_id: id, email, previous: person.email ?? null,
    });
    return res.json({ success: true, name: person.name, email });
  }

  // ICs are account rows; their contact address rides on the account record.
  const raw = db.prepare('SELECT id, ic_company_name, ic_email FROM accounts WHERE id = ?').get(id) as any;
  if (!raw) return res.status(404).json({ error: 'IC not found' });
  const acct = Object.assign({}, raw);
  db.prepare('UPDATE accounts SET ic_email = ? WHERE id = ?').run(email, id);
  logAudit(req, 'holder_email_added', acct.ic_company_name, id, {
    holder_type: 'ic', holder_id: id, email, previous: acct.ic_email ?? null,
  });
  res.json({ success: true, name: acct.ic_company_name, email });
});

// ── POST /api/assignments/:id/sign-in-person ────────────────────────────────
// The fallback that makes every unsigned record recoverable: Cara or a manager
// captures a wet signature on a tablet at handover. Same canvas, same PDF, same
// audit — the only difference is a recorded witness, which is the honest
// distinction between "they signed remotely" and "someone watched them sign".
router.post('/:id/sign-in-person', requireAuth, async (req: AuthRequest, res: Response) => {
  const raw = db.prepare('SELECT * FROM key_assignments WHERE id = ?').get(req.params.id) as any;
  if (!raw) return res.status(404).json({ error: 'Assignment not found' });
  const a = Object.assign({}, raw);
  // Direction matters: a return is acknowledged, not received, and each
  // direction carries its own signature so one never overwrites the other.
  const kind: 'checkout' | 'checkin' = req.body?.kind === 'checkin' ? 'checkin' : 'checkout';
  const alreadySigned = kind === 'checkin' ? a.checkin_signed_at : a.signed_at;
  if (alreadySigned) {
    return res.status(409).json({
      error: kind === 'checkin'
        ? 'This return has already been signed for'
        : 'These keys have already been signed for',
    });
  }

  const signature_data = typeof req.body?.signature_data === 'string' ? req.body.signature_data : '';
  if (!signature_data.startsWith('data:image/png;base64,')) {
    return res.status(400).json({ error: 'A signature is required' });
  }

  const witness = req.manager?.name ?? 'System';
  const signedAt = new Date().toISOString();
  const keys = readKeyLines(a);
  const hash = hashSignature(signature_data);

  let pdfPath: string | null = null;
  let pdfError: string | null = null;
  try {
    pdfPath = await generateCustodyReceipt({
      action: kind,
      assignmentId: a.id,
      holder: a.assignee,
      holderType: a.holder_type === 'ic' ? 'ic' : 'employee',
      holderEmail: a.assignee_email ?? null,
      client: a.account_name,
      keys,
      checkedOutAt: a.checked_out_at,
      dueAt: a.due_at ?? null,
      recordedBy: a.recorded_by || 'City Wide Boston',
      signatureData: signature_data,
      signedAt,
      witnessedBy: witness,
      transferCounterparty: counterpartyOf(a)?.name ?? null,
    });
  } catch (err: any) {
    // The signature is the legal record — never lose it to a PDF failure.
    pdfError = err?.message || 'PDF generation failed';
  }

  const closeInPerson = db.prepare(
    kind === 'checkin'
      ? `UPDATE key_assignments
            SET checkin_signed_at = ?, checkin_signature_data = ?, checkin_signature_hash = ?,
                checkin_pdf_path = ?, signed_in_person_by = ?, checkin_signoff_token = NULL
          WHERE id = ?`
      : `UPDATE key_assignments
            SET signed_at = ?, signature_data = ?, signature_hash = ?, pdf_path = ?,
                signed_in_person_by = ?, signature_status = 'signed', signoff_token = NULL
          WHERE id = ?`
  );
  // One transaction: this row, its Key Form and any sibling rows of the same
  // event are Signed together.
  let synced = { forms: [] as number[], slots: [] as { assignmentId: number; slot: 'checkout' | 'checkin' }[] };
  db.exec('BEGIN IMMEDIATE');
  try {
    closeInPerson.run(signedAt, signature_data, hash, pdfPath, witness, a.id);
    if (kind === 'checkin') {
      db.prepare("UPDATE key_assignments SET signature_status = 'signed' WHERE id = ? AND origin = 'reconciled'").run(a.id);
    }
    synced = propagateSignature({ assignmentId: a.id, slot: kind === 'checkin' ? 'checkin' : 'checkout' }, {
      signed_at: signedAt, signature_data, signature_hash: hash, typed_name: a.assignee ?? null, pdf_path: pdfPath,
    });
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* */ }
    throw e;
  }
  await refreshFormPdfs(synced.forms);

  logAudit(req, 'checkout_signed_in_person', a.account_name, a.account_id, {
    assignment_id: a.id, kind, holder: a.assignee, witnessed_by: witness,
    previous_status: a.signature_status ?? null,
    hash: hash.slice(0, 16), pdf: pdfPath ? path.basename(pdfPath) : null,
    pdf_error: pdfError || undefined,
  });

  const other = counterpartyOf(a);
  const mail = await sendSignedReceipt({
    action: kind,
    holder: a.assignee,
    holderEmail: a.assignee_email ?? null,
    holderType: a.holder_type === 'ic' ? 'ic' : 'employee',
    client: a.account_name,
    bcNumber: bcNumberFor(db.prepare('SELECT * FROM accounts WHERE id = ?').get(a.account_id)),
    keys,
    signedAt,
    witnessedBy: witness,
    counterpartyName: other?.name ?? null,
    counterpartyEmail: other?.email ?? null,
    pdf: pdfPath && fs.existsSync(pdfPath)
      ? { filename: path.basename(pdfPath), content: fs.readFileSync(pdfPath) }
      : null,
    pdfError,
  });
  logAudit(req, mail.ok ? 'signed_receipt_sent' : 'signed_receipt_failed', a.account_name, a.account_id, {
    assignment_id: a.id, recipients: mail.recipients, attempts: mail.attempts, error: mail.error,
  });

  const row = db.prepare('SELECT * FROM key_assignments WHERE id = ?').get(a.id);
  res.json({
    success: true,
    signed_at: signedAt,
    witnessed_by: witness,
    pdf: pdfPath ? path.basename(pdfPath) : null,
    pdf_error: pdfError,
    assignment: serializeAssignment(row),
    email: { ok: mail.ok, recipients: mail.recipients, error: mail.error, attempts: mail.attempts },
  });
});

// ── GET /api/assignments/signature-gaps — the systemic view ─────────────────
// Feeds the dashboard card and the Custody Report summary. Counts only OPEN
// custody, since a returned record's missing signature is history, not a task.
// ── GET /api/assignments/backwards-audit — READ ONLY ─────────────────────────
// Entries likely recorded with the custody buttons reversed (see
// lib/backwardsAudit.ts). A list for review; nothing is changed.
router.get('/backwards-audit', requireAuth, (req: AuthRequest, res: Response) => {
  res.json(backwardsAudit({ includeTest: req.query.include_test === '1' }));
});

router.get('/signature-gaps', requireAuth, (_req: AuthRequest, res: Response) => {
  const count = (clause: string): number => {
    const row = db.prepare(
      `SELECT COUNT(*) AS c FROM key_assignments
        WHERE status = 'checked_out' AND ${NOT_TEST_ASSIGNMENT} AND ${clause}`
    ).get() as any;
    return Object.assign({}, row).c as number;
  };
  const resolved = "COALESCE(signature_status, CASE WHEN signed_at IS NOT NULL THEN 'signed' ELSE 'awaiting_signature' END)";
  const no_email = count(`${resolved} = 'signature_unavailable'`);
  const send_failed = count(`${resolved} = 'signature_send_failed'`);
  const awaiting = count(`${resolved} = 'awaiting_signature'`);

  // People who will hit this again next time — the proactive half.
  const staffNoEmail = Object.assign({}, db.prepare(
    "SELECT COUNT(*) AS c FROM staff_managers WHERE COALESCE(active,1)=1 AND COALESCE(is_test,0)=0 AND (email IS NULL OR TRIM(email)='')"
  ).get() as any).c as number;

  res.json({
    no_email, send_failed, awaiting,
    needs_attention: no_email + send_failed,   // red — will not resolve itself
    total_missing: no_email + send_failed + awaiting,
    staff_without_email: staffNoEmail,
  });
});

// ── Corrections ──────────────────────────────────────────────────────────────
// Nothing here deletes. A record entered by mistake is VOIDED and a signature
// that will never arrive is ACKNOWLEDGED; both leave the row in place with who
// did it, when, and why.

const CORRECTION_DENIED = DENIED_DELETE;
function requireDelete(req: AuthRequest, res: Response): boolean {
  if (!req.manager?.can_delete) { res.status(403).json({ error: CORRECTION_DENIED }); return false; }
  return true;
}

/** Counts behind the filter chips. */
router.get('/correction-counts', requireAuth, (_req: AuthRequest, res: Response) => {
  res.json(correctionCounts());
});

// ── POST /api/assignments/:id/void ──────────────────────────────────────────
router.post('/:id(\\d+)/void', requireAuth, async (req: AuthRequest, res: Response) => {
  if (!requireDelete(req, res)) return;
  const check = checkReason(req.body?.reason);
  if (!check.ok) {
    return res.status(400).json({ error: check.error, code: 'REASON_REQUIRED', min_length: MIN_REASON_LENGTH });
  }
  const actor = req.manager?.name ?? 'System';
  const out = voidAssignment(Number(req.params.id), check.reason, actor);
  if (!out) {
    const exists = db.prepare('SELECT status FROM key_assignments WHERE id = ?').get(req.params.id) as any;
    if (!exists) return res.status(404).json({ error: 'Assignment not found' });
    // Already voided — say so rather than silently overwriting the first
    // reason and actor, which are the record.
    return res.status(409).json({ error: 'This record is already voided.', code: 'ALREADY_VOIDED' });
  }

  logAudit(req, 'custody_voided', out.account_name, null, {
    assignment_id: out.id, holder: out.holder, previous_status: out.previous_status,
    reason: check.reason, voided_by: actor, link_invalidated: out.link_invalidated,
    total_keys: out.total_keys,
  });

  // Optional courtesy: tell whoever was asked to sign that they no longer
  // need to. Never blocks the void, and never invents a recipient.
  let notice: MailResult | null = null;
  const notify = req.body?.notify_holder === true || req.body?.notify_holder === 'true';
  if (notify && out.holder_email) {
    notice = await sendVoidNotice({
      holder: out.holder ?? '', holderEmail: out.holder_email,
      client: out.account_name ?? '', reason: check.reason, voidedBy: actor,
    });
    if (notice) logMail(req, notice, 'checkout', out.account_name ?? '', null, out.holder ?? '');
  }

  res.json({ ok: true, ...out, reason: check.reason, voided_by: actor, notice });
});

// ── POST /api/assignments/:id/acknowledge ───────────────────────────────────
// NOT a signature. The record keeps saying so, everywhere it is rendered.
router.post('/:id(\\d+)/acknowledge', requireAuth, (req: AuthRequest, res: Response) => {
  if (!requireDelete(req, res)) return;
  const check = checkReason(req.body?.reason);
  if (!check.ok) {
    return res.status(400).json({ error: check.error, code: 'REASON_REQUIRED', min_length: MIN_REASON_LENGTH });
  }
  const actor = req.manager?.name ?? 'System';
  const out = acknowledgeAssignment(Number(req.params.id), check.reason, actor);
  if (out && 'refused' in out) return res.status(409).json({ error: out.refused });
  if (!out) {
    const exists = db.prepare('SELECT id FROM key_assignments WHERE id = ?').get(req.params.id);
    if (!exists) return res.status(404).json({ error: 'Assignment not found' });
    return res.status(409).json({ error: 'This record is already acknowledged.' });
  }

  logAudit(req, 'signature_acknowledged_unsigned', out.account_name, null, {
    assignment_id: out.id, holder: out.holder,
    previous_signature_status: out.previous_signature_status,
    reason: check.reason, acknowledged_by: actor,
    // Stated explicitly so nothing downstream can read this as a signature.
    signature_collected: false,
  });

  res.json({ ok: true, ...out, reason: check.reason, acknowledged_by: actor });
});

// ── POST /api/assignments/bulk-correct ──────────────────────────────────────
// One reason for the whole batch, applied per record, each audited on its own.
router.post('/bulk-correct', requireAuth, (req: AuthRequest, res: Response) => {
  if (!requireDelete(req, res)) return;
  const action = req.body?.action === 'acknowledge' ? 'acknowledge' : 'void';
  const check = checkReason(req.body?.reason);
  if (!check.ok) {
    return res.status(400).json({ error: check.error, code: 'REASON_REQUIRED', min_length: MIN_REASON_LENGTH });
  }
  const ids: number[] = Array.isArray(req.body?.ids)
    ? (req.body.ids as any[]).map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : [];
  if (!ids.length) return res.status(400).json({ error: 'No records selected' });
  if (ids.length > 200) return res.status(400).json({ error: 'Too many records at once (max 200)' });

  const actor = req.manager?.name ?? 'System';
  const done: number[] = [];
  const skipped: { id: number; why: string }[] = [];

  for (const id of [...new Set(ids)]) {
    if (action === 'void') {
      const out = voidAssignment(id, check.reason, actor);
      if (!out) { skipped.push({ id, why: 'not found or already voided' }); continue; }
      done.push(id);
      logAudit(req, 'custody_voided', out.account_name, null, {
        assignment_id: id, holder: out.holder, previous_status: out.previous_status,
        reason: check.reason, voided_by: actor, bulk: true,
      });
    } else {
      const out = acknowledgeAssignment(id, check.reason, actor);
      if (!out || 'refused' in out) {
        skipped.push({ id, why: out && 'refused' in out ? out.refused : 'not found or already acknowledged' });
        continue;
      }
      done.push(id);
      logAudit(req, 'signature_acknowledged_unsigned', out.account_name, null, {
        assignment_id: id, holder: out.holder, reason: check.reason,
        acknowledged_by: actor, signature_collected: false, bulk: true,
      });
    }
  }

  logAudit(req, action === 'void' ? 'custody_bulk_voided' : 'signature_bulk_acknowledged', null, null, {
    requested: ids.length, applied: done.length, skipped: skipped.length,
    reason: check.reason, by: actor,
  });

  res.json({ ok: true, action, applied: done.length, skipped, ids: done, reason: check.reason });
});

export default router;
