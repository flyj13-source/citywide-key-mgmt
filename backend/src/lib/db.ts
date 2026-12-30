import { DatabaseSync } from 'node:sqlite';
import path from 'path';
import fs from 'fs';

// DB_PATH env var → /data/citywide.db on Render persistent disk
// CITYWIDE_DB_DIR → Electron desktop (%APPDATA%/CityWideKMS)
// default → ./database/citywide.db for local dev
const DB_PATH = process.env.DB_PATH ||
  path.join(process.env.CITYWIDE_DB_DIR || path.join(process.cwd(), 'database'), 'citywide.db');
const dbDir = path.dirname(DB_PATH);

if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

// Diagnostic: printed on every boot so Render logs confirm which file is live
console.log(`[db] DB_PATH=${DB_PATH} exists=${fs.existsSync(DB_PATH)} DB_PATH_env=${process.env.DB_PATH ?? '(unset — using default)'}`);

const db = new DatabaseSync(DB_PATH);

db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

// Apply schema (CREATE TABLE IF NOT EXISTS — safe to run every startup)
const schemaPath =
  process.env.CITYWIDE_SCHEMA_PATH || path.join(dbDir, 'schema.sql') ;
const fallbackSchema = path.join(process.cwd(), 'database', 'schema.sql');
const resolvedSchema = fs.existsSync(schemaPath) ? schemaPath : fallbackSchema;
if (fs.existsSync(resolvedSchema)) {
  const schema = fs.readFileSync(resolvedSchema, 'utf8');
  db.exec(schema);
}

// Safe migrations — run after schema so columns exist on fresh DBs
function cols(): string[] {
  return (db.prepare('PRAGMA table_info(accounts)').all() as any[]).map((c) => c.name);
}

// Rename name → ic_company_name (SQLite 3.25+)
if (cols().includes('name') && !cols().includes('ic_company_name'))
  db.exec('ALTER TABLE accounts RENAME COLUMN name TO ic_company_name');

// New columns
const needed: [string, string][] = [
  ['ic_company_name', 'TEXT'],
  ['bc_vendor_number', 'TEXT'],
  ['keys_yn', 'INTEGER DEFAULT 0'],
  ['security_app_yn', 'INTEGER DEFAULT 0'],
  ['metal_keys', 'INTEGER DEFAULT 0'],
  ['key_cards', 'INTEGER DEFAULT 0'],
  ['dispenser_keys', 'INTEGER DEFAULT 0'],
  ['office_keys', 'INTEGER DEFAULT 0'],
  ['ic_office_keys', 'INTEGER DEFAULT 0'],
  ['am_office_keys', 'INTEGER DEFAULT 0'],
  ['ccm_office_keys', 'INTEGER DEFAULT 0'],
  ['archived', 'INTEGER DEFAULT 0'],
  ['archived_at', 'DATETIME'],
  ['archived_by', 'TEXT'],
  ['am_metal_keys', 'INTEGER DEFAULT 0'],
  ['am_key_cards', 'INTEGER DEFAULT 0'],
  ['am_key_fobs', 'INTEGER DEFAULT 0'],
  ['ccm_metal_keys', 'INTEGER DEFAULT 0'],
  ['ccm_key_cards', 'INTEGER DEFAULT 0'],
  ['ccm_key_fobs', 'INTEGER DEFAULT 0'],
  ['contractor_metal_keys', 'INTEGER DEFAULT 0'],
  ['contractor_key_cards', 'INTEGER DEFAULT 0'],
  ['contractor_key_fobs', 'INTEGER DEFAULT 0'],
  // Holder × type grid (TRANSPOSED — Office is a HOLDER, not a type).
  ['am_metal', 'INTEGER DEFAULT 0'],
  ['am_card', 'INTEGER DEFAULT 0'],
  ['am_fob', 'INTEGER DEFAULT 0'],
  ['am_dispenser', 'INTEGER DEFAULT 0'],
  ['ccm_metal', 'INTEGER DEFAULT 0'],
  ['ccm_card', 'INTEGER DEFAULT 0'],
  ['ccm_fob', 'INTEGER DEFAULT 0'],
  ['ccm_dispenser', 'INTEGER DEFAULT 0'],
  ['contractor_metal', 'INTEGER DEFAULT 0'],
  ['contractor_card', 'INTEGER DEFAULT 0'],
  ['contractor_fob', 'INTEGER DEFAULT 0'],
  ['contractor_dispenser', 'INTEGER DEFAULT 0'],
  ['office_metal', 'INTEGER DEFAULT 0'],
  ['office_card', 'INTEGER DEFAULT 0'],
  ['office_fob', 'INTEGER DEFAULT 0'],
  ['office_dispenser', 'INTEGER DEFAULT 0'],
  ['office_keys_held', 'INTEGER DEFAULT 0'],
  ['lockbox_code', 'TEXT'],
  ['door_access_code_encrypted', 'TEXT'],
  ['door_access_code_iv', 'TEXT'],
  // legacy kept for compat
  ['ic_name', 'TEXT'],
  ['ic_id_number', 'TEXT'],
  ['customer_id', 'TEXT'],
  ['am_keys', 'INTEGER DEFAULT 0'],
  ['ccm_keys', 'INTEGER DEFAULT 0'],
  ['contractor_keys', 'INTEGER DEFAULT 0'],
  ['bc_client_number', 'TEXT'],
  ['account_manager', 'TEXT'],
  ['ccm_manager', 'TEXT'],
  // Contact address for an IC vendor, so a contractor holder can be emailed.
  ['ic_email', 'TEXT'],
  // The named human at the vendor. Key receipts go to the IC's PRIMARY
  // CONTACT, not to crew, so this is the person a signature form addresses.
  ['ic_primary_contact', 'TEXT'],
  // ── Test fixtures ────────────────────────────────────────────────────────
  // Marks a record as a FIXTURE for exercising forms and custody without
  // touching real data. Every count, aggregate and export excludes these
  // unless explicitly asked for; the registry shows them behind a filter and
  // badges them, so they are never invisible, only out of the way.
  ['is_test', 'INTEGER DEFAULT 0'],
];

const existing = cols();
const freshlyAddedGridCols = needed
  .filter(([col]) => col.match(/^(am_metal|am_card|am_fob|am_dispenser|ccm_metal|ccm_card|ccm_fob|ccm_dispenser|contractor_metal|contractor_card|contractor_fob|contractor_dispenser|office_metal|office_card|office_fob|office_dispenser)$/))
  .some(([col]) => !existing.includes(col));
for (const [col, def] of needed) {
  if (!existing.includes(col))
    db.exec(`ALTER TABLE accounts ADD COLUMN ${col} ${def}`);
}

// ── One-time data migration: role×type grid TRANSPOSE (Office becomes a
// HOLDER, not a key TYPE). Runs only the first time the new grid columns are
// added to this DB, and each copy is itself guarded (only fires when the
// destination is still 0 and the source has data) — so it is safe even if
// this branch ever re-runs, and it NEVER overwrites data someone has already
// entered into the new fields. Nothing is dropped; old columns stay in place.
if (freshlyAddedGridCols) {
  // 1) Old 9-cell role×type breakdown (am_metal_keys/am_key_cards/am_key_fobs,
  //    same for ccm_/contractor_) → the new am_metal/am_card/am_fob, etc.
  //    Same underlying data, just renamed fields; am_dispenser/ccm_dispenser/
  //    contractor_dispenser have no prior equivalent and stay 0.
  for (const role of ['am', 'ccm', 'contractor']) {
    db.exec(`
      UPDATE accounts SET
        ${role}_metal = ${role}_metal_keys,
        ${role}_card  = ${role}_key_cards,
        ${role}_fob   = ${role}_key_fobs
      WHERE ${role}_metal = 0 AND ${role}_card = 0 AND ${role}_fob = 0
        AND (${role}_metal_keys > 0 OR ${role}_key_cards > 0 OR ${role}_key_fobs > 0)
    `);
  }
  // 2) Legacy site-level office_keys (Office used to be a TYPE, one flat count)
  //    → office_metal. Ambiguous by nature (no prior type breakdown existed for
  //    office keys), so it lands entirely in the "metal" cell as the most common
  //    physical form — reported to the user rather than silently guessed at.
  db.exec(`
    UPDATE accounts SET office_metal = office_keys
    WHERE office_metal = 0 AND office_keys > 0
  `);
  const migrated = Object.assign({}, db.prepare(
    "SELECT COUNT(*) AS c FROM accounts WHERE office_metal > 0 AND office_metal = office_keys"
  ).get()).c as number;
  if (migrated > 0) {
    console.log(`✓ [migration] Copied legacy office_keys → office_metal for ${migrated} row(s) (ambiguous type, defaulted to "metal")`);
  }
  // NOTE: the old per-role office bolt-on columns (ic_office_keys/am_office_keys/
  // ccm_office_keys — "office-type keys attributed to role X") are intentionally
  // NOT migrated into the new grid. They represented a different concept (a
  // role's office-key count) than the new model (keys the Office HOLDER itself
  // has, by type) and conflating them would fabricate data. Those columns are
  // left in place, untouched, and no longer read by the app.
}

// bc_vendor_number must NOT be unique — one IC serves many clients (same vendor# on many rows).
// SQLite auto-indexes backing a UNIQUE constraint cannot be dropped via DROP INDEX; must rebuild.
{
  const indexes = (db.prepare('PRAGMA index_list(accounts)').all() as any[]).map((i: any) => i.name);
  if (indexes.includes('sqlite_autoindex_accounts_1')) {
    const currentCols = (db.prepare('PRAGMA table_info(accounts)').all() as any[]);
    const colDefs = currentCols.map((c) => {
      let def = `${c.name} ${c.type}`;
      if (c.notnull && c.name !== 'id') def += ' NOT NULL';
      if (c.dflt_value !== null) def += ` DEFAULT ${c.dflt_value}`;
      return def;
    }).join(', ');
    const colNames = currentCols.map((c) => c.name).join(', ');
    db.exec(`
      CREATE TABLE accounts_new (${colDefs});
      INSERT INTO accounts_new SELECT ${colNames} FROM accounts;
      DROP TABLE accounts;
      ALTER TABLE accounts_new RENAME TO accounts;
    `);
  }
}

// record_type column ('ic' | 'customer')
if (!cols().includes('record_type'))
  db.exec("ALTER TABLE accounts ADD COLUMN record_type TEXT DEFAULT 'ic'");
db.exec("UPDATE accounts SET record_type='ic' WHERE record_type IS NULL");

// Backup run log — one row per scheduled/manual backup. Written by the backup
// lib (which may open its own connection from the cron path); created here too
// so the /api/backups/status endpoint can always read it even before the first
// backup runs. Idempotent.
db.exec(`
  CREATE TABLE IF NOT EXISTS backups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    status TEXT NOT NULL,
    row_count INTEGER,
    size_bytes INTEGER,
    destination TEXT,
    filename TEXT,
    duration_ms INTEGER,
    message TEXT,
    detail TEXT
  )
`);

// Staff manager roster — first-class records for the PEOPLE who manage clients
// (Account Managers / CCMs), separate from the `managers` login table. Created
// here too (idempotent) so the roster API can always read it even on a DB whose
// schema.sql predates this feature. Client linkage stays on accounts.* TEXT
// columns, matched by name — this table never mutates those rows.
db.exec(`
  CREATE TABLE IF NOT EXISTS staff_managers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    manager_type TEXT NOT NULL,
    shift TEXT,
    day_night TEXT,
    email TEXT,
    phone TEXT,
    active INTEGER DEFAULT 1,
    login_manager_id INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);

// ── Generalize staff_managers into the unified CW-staff roster ───────────────
// role_category widens the table from managers-only to ALL City Wide staff:
//   'manager' — an Account Manager / CCM (manager_type holds AM/CCM/both)
//   'crew'    — field crew, discovered from check-out history (manager_type is
//               the non-null sentinel 'crew' since the column predates this and
//               is NOT NULL; it is surfaced to the API/UI as null)
//   'both'    — a manager who ALSO appears as a crew assignee
// Every pre-existing row is a manager, so backfill role_category='manager' once.
const smCols = (db.prepare('PRAGMA table_info(staff_managers)').all() as any[]).map(
  (c) => Object.assign({}, c).name
);
// The roster needs its own test flag. `managers` (login accounts) has carried
// is_test since the test-user build, but staff_managers never did.
if (!smCols.includes('is_test')) {
  db.exec('ALTER TABLE staff_managers ADD COLUMN is_test INTEGER DEFAULT 0');
}
if (!smCols.includes('role_category')) {
  db.exec("ALTER TABLE staff_managers ADD COLUMN role_category TEXT");
  db.exec("UPDATE staff_managers SET role_category = 'manager' WHERE role_category IS NULL");
}

// ── Contractors: the BC vendor number the invitation belongs to ─────────────
// A contractor invitation names a person and an address, which is not enough to
// say WHICH vendor the signed document covers — two contacts at the same vendor
// and one contact working for two vendors are both ordinary. The number is what
// ties the signature to a record in the registry, so it is carried on the row
// and printed on the PDF.
const contractorCols = (db.prepare('PRAGMA table_info(contractors)').all() as any[]).map(
  (c) => (Object.assign({}, c) as any).name as string,
);
if (!contractorCols.includes('bc_vendor_number')) {
  db.exec('ALTER TABLE contractors ADD COLUMN bc_vendor_number TEXT');
}

// ── Access codes ─────────────────────────────────────────────────────────────
// A client has MANY labeled codes — front door, back door, supply closet, gate,
// alarm, lockbox — not the single door/alarm pair the accounts row could hold.
//
// SECURITY: code_encrypted/code_iv are AES-256-GCM and leave this table by
// exactly ONE route (the reveal endpoint), which audit-logs every read. No list
// response, export or log line ever carries them.
//
// Rows are archived, never deleted: a code that existed is part of the audit
// history of who could open what.
db.exec(`
  CREATE TABLE IF NOT EXISTS access_codes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES accounts(id),
    code_type TEXT NOT NULL,
    custom_label TEXT,
    code_encrypted TEXT NOT NULL,
    code_iv TEXT NOT NULL,
    notes TEXT,
    created_by TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_by TEXT,
    updated_at DATETIME,
    is_test INTEGER DEFAULT 0,
    archived INTEGER DEFAULT 0
  )
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_access_codes_account ON access_codes(account_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_access_codes_type ON access_codes(code_type)');

// Key sign-off forms — append-only log of in-person e-signatures for employees
// and contractors receiving/returning keys. Created here too (idempotent) so the
// forms API can always read/write it even on a DB whose schema.sql predates it.
db.exec(`
  CREATE TABLE IF NOT EXISTS key_forms (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    party_type TEXT NOT NULL,
    action TEXT NOT NULL,
    person_name TEXT NOT NULL,
    person_id INTEGER,
    person_email TEXT,
    account_names TEXT,
    key_details TEXT,
    notes TEXT,
    signature_data TEXT NOT NULL,
    signature_hash TEXT NOT NULL,
    signed_at DATETIME NOT NULL,
    collected_by TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);

// ── Key Form documents ───────────────────────────────────────────────────────
// A Key Form is the auditable artifact: the complete list of every key one
// person holds, by client and type, at a moment in time. One is generated on
// every custody event (check-in, check-out, transfer, reassignment) and on
// demand for an audit.
//
// This is a SEPARATE table from key_forms above, which stores in-person
// signature captures and requires a signature to exist. A Key Form document
// starts life unsigned — Draft or Sent — so it cannot live there.
//
// It NEVER stores door or alarm codes. The snapshot holds client names, BC
// numbers, key types and counts, and nothing else.
db.exec(`
  CREATE TABLE IF NOT EXISTS key_form_docs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    form_no TEXT,
    event_type TEXT NOT NULL,
    holder_name TEXT NOT NULL,
    holder_type TEXT,
    holder_role TEXT,
    holder_shift TEXT,
    holder_id INTEGER,
    holder_email TEXT,
    holder_phone TEXT,
    scope_json TEXT NOT NULL,
    clients_covered INTEGER DEFAULT 0,
    total_keys INTEGER DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'draft',
    token TEXT,
    token_expires_at DATETIME,
    signed_at DATETIME,
    signature_data TEXT,
    signature_hash TEXT,
    signature_typed_name TEXT,
    pdf_path TEXT,
    sent_to TEXT,
    last_sent_at DATETIME,
    send_count INTEGER DEFAULT 0,
    send_error TEXT,
    generated_by TEXT,
    source_kind TEXT,
    source_ref TEXT,
    counterparty_name TEXT,
    no_email INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);
// ── Corrections on key forms ────────────────────────────────────────────────
// Same two states as key_assignments, guarded so an existing deployment gains
// them without touching the rows already there.
const formCols = (db.prepare('PRAGMA table_info(key_form_docs)').all() as any[]).map(
  (c) => (Object.assign({}, c) as any).name as string,
);
for (const [col, def] of [
  ['voided_at', 'TEXT'],
  ['voided_by', 'TEXT'],
  ['void_reason', 'TEXT'],
  ['status_before_void', 'TEXT'],
  ['acknowledged_at', 'TEXT'],
  ['acknowledged_by', 'TEXT'],
  ['acknowledge_reason', 'TEXT'],
  // ── Staleness, made visible ────────────────────────────────────────────
  // A form states a position. These say WHICH position: when it was made, and
  // the newest record it was made from. Two forms carrying the same
  // data_version must describe the same holdings — if they ever disagree, the
  // marker is what proves it rather than leaving it to be argued about.
  ['data_version', 'TEXT'],
  // Regeneration keeps the old document — it may already have been signed or
  // sent — and links the pair in both directions.
  ['supersedes', 'INTEGER'],
  ['superseded_by', 'INTEGER'],
  ['superseded_at', 'TEXT'],
  // A return receipt's subject: how many keys this event handed back. Kept
  // separate from total_keys (the position AFTER the return, which is often
  // zero and legitimately so) so a list can report what the form is FOR
  // without reading the scope blob.
  ['returned_keys', 'INTEGER DEFAULT 0'],
  // What the document ASSERTS: 'holdings' or 'return_receipt'. A stored
  // property rather than a function of event_type, because one transfer
  // produces both at once — a receipt for the party handing keys over and a
  // holdings statement for the party receiving them.
  ['doc_kind', 'TEXT'],
  // ── Signature-link lifecycle (see signatureLink.ts) ────────────────────
  // How many times the link has been renewed automatically, when it last was,
  // and when the renewal cap stopped it. Expiring-soon / expired are derived
  // from token_expires_at at read time and never stored.
  ['link_renewals', 'INTEGER DEFAULT 0'],
  ['link_renewed_at', 'TEXT'],
  ['link_exhausted_at', 'TEXT'],
  // What the form COVERS: 'transaction' (only the keys one event moved, at
  // one client), 'full' (every client the holder has keys at — the audit
  // statement) or 'client' (an audit statement for one chosen client).
  // NULL on forms written before this existed; keyForm.formCoverageOf()
  // infers those from their kind.
  ['form_coverage', 'TEXT'],
] as [string, string][]) {
  if (!formCols.includes(col)) db.exec(`ALTER TABLE key_form_docs ADD COLUMN ${col} ${def}`);
}

db.exec('CREATE INDEX IF NOT EXISTS idx_key_form_docs_token ON key_form_docs(token)');
db.exec('CREATE INDEX IF NOT EXISTS idx_key_form_docs_holder ON key_form_docs(holder_name)');

// ── form_clients: which client(s) each Key Form covers ─────────────────────
// A form's clients live inside its scope_json blob, which cannot be indexed or
// joined. This link table makes "every form for this account" a lookup, and is
// what the Key Forms search and Client filter read. Written by createKeyForm;
// existing forms are backfilled from their line items below.
db.exec(`
  CREATE TABLE IF NOT EXISTS form_clients (
    -- No foreign keys, deliberately. Forms are never deleted and must outlive
    -- the account they name: purging a client cannot be allowed to fail on,
    -- or cascade into, the signed documents about its keys.
    form_id INTEGER NOT NULL,
    account_id INTEGER NOT NULL,
    PRIMARY KEY (form_id, account_id)
  )
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_form_clients_account ON form_clients(account_id)');

// ── custody_sign_links: which custody signature each Key Form stands for ─────
// One transaction, one signature: a form is the document for one or more
// custody rows' signature SLOTS ('checkout' = issued, 'checkin' = returned /
// recorded). Signing any of them signs all — see signatureSync.ts. No foreign
// keys, for the same reason as form_clients: these records are never deleted.
db.exec(`
  CREATE TABLE IF NOT EXISTS custody_sign_links (
    form_id INTEGER NOT NULL,
    assignment_id INTEGER NOT NULL,
    slot TEXT NOT NULL CHECK (slot IN ('checkout', 'checkin')),
    PRIMARY KEY (form_id, assignment_id, slot)
  )
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_custody_sign_links_assignment ON custody_sign_links(assignment_id, slot)');

// ── email_messages: every accepted send, and what became of it ──────────────
// provider_id is Resend's message ID (or the SMTP Message-ID). The webhook
// updates last_event to delivered / bounced / complained. See emailTracking.ts.
db.exec(`
  CREATE TABLE IF NOT EXISTS email_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider_id TEXT UNIQUE,
    provider TEXT,
    kind TEXT,
    assignment_id INTEGER,
    slot TEXT,
    form_id INTEGER,
    recipients TEXT,
    sent_at TEXT,
    last_event TEXT,
    last_event_at TEXT,
    event_detail TEXT
  )
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_email_messages_form ON email_messages(form_id)');

// ── key_form_token_history: every link a form has ever had ──────────────────
// A form's token changes when its link is auto-renewed, revived by a manual
// send, or cleared on signing. The holder still has the OLD link in their
// inbox, and it used to answer "Invalid or expired link" — even when the form
// was waiting for them, or already signed. A trigger records each retired
// token, on every path, so the link page can resolve it to its form.
db.exec(`
  CREATE TABLE IF NOT EXISTS key_form_token_history (
    token TEXT PRIMARY KEY,
    form_id INTEGER NOT NULL,
    retired_at TEXT NOT NULL
  )
`);
db.exec(`
  CREATE TRIGGER IF NOT EXISTS trg_key_form_token_retired
  AFTER UPDATE OF token ON key_form_docs
  WHEN OLD.token IS NOT NULL AND (NEW.token IS NULL OR NEW.token <> OLD.token)
  BEGIN
    INSERT OR IGNORE INTO key_form_token_history (token, form_id, retired_at)
    VALUES (OLD.token, OLD.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
  END
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_email_messages_slot ON email_messages(assignment_id, slot)');
{
  const emCols = (db.prepare('PRAGMA table_info(email_messages)').all() as any[]).map((c) => Object.assign({}, c).name as string);
  // For invites: which user account the message was for.
  if (!emCols.includes('user_id')) db.exec('ALTER TABLE email_messages ADD COLUMN user_id INTEGER');
}
// Was this custody signature ever emailed to the holder? NULL = never.
{
  const kaCols = (db.prepare('PRAGMA table_info(key_assignments)').all() as any[]).map((c) => Object.assign({}, c).name as string);
  for (const col of ['signoff_emailed_at', 'checkin_signoff_emailed_at']) {
    if (!kaCols.includes(col)) db.exec(`ALTER TABLE key_assignments ADD COLUMN ${col} TEXT`);
  }
}

/**
 * Backfill form_clients for forms that have no rows yet. A line carries an
 * account_id on every form written since line items had one; older lines are
 * matched on the client name, exactly as it was printed. Idempotent: a form
 * that already has rows is skipped, and INSERT OR IGNORE absorbs overlap.
 */
export function backfillFormClients(): { forms: number; links: number } {
  const pending = (db.prepare(`
    SELECT id, scope_json FROM key_form_docs
     WHERE id NOT IN (SELECT form_id FROM form_clients)
  `).all() as any[]).map((r) => Object.assign({}, r));
  if (!pending.length) return { forms: 0, links: 0 };
  const exists = db.prepare('SELECT id FROM accounts WHERE id = ?');
  const byName = db.prepare('SELECT id FROM accounts WHERE LOWER(TRIM(ic_company_name)) = LOWER(TRIM(?)) LIMIT 1');
  const insert = db.prepare('INSERT OR IGNORE INTO form_clients (form_id, account_id) VALUES (?, ?)');
  let links = 0; let forms = 0;
  db.exec('BEGIN');
  try {
    for (const f of pending) {
      let lines: any[] = [];
      try { lines = JSON.parse(f.scope_json || '{}').lines ?? []; } catch { lines = []; }
      let any = false;
      for (const l of lines) {
        let id: number | null = null;
        if (l?.account_id != null && exists.get(Number(l.account_id))) id = Number(l.account_id);
        else if (l?.client) {
          const m = byName.get(String(l.client)) as any;
          if (m) id = Number(Object.assign({}, m).id);
        }
        if (id != null) { links += Number(insert.run(f.id, id).changes); any = true; }
      }
      if (any) forms++;
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { forms, links };
}
try {
  const r = backfillFormClients();
  if (r.links) console.log(`✓ [forms] form_clients backfilled: ${r.links} link(s) across ${r.forms} form(s)`);
} catch (e: any) {
  console.error('✗ [forms] form_clients backfill failed:', e?.message ?? e);
}

// ── Key custody columns on key_assignments ──────────────────────────────────
// Multi-key transactions (keys_json), holder identity/type, the ACTOR who
// recorded each side of the transaction (distinct from the holder, for
// on-behalf recording), and the check-out sign-off fields. PRAGMA-guarded so
// existing rows and their history are untouched — legacy single-key rows keep
// keys_json NULL and are read back through their key_type/keys_held text.
const assignmentCols = (db.prepare('PRAGMA table_info(key_assignments)').all() as any[]).map(
  (c) => Object.assign({}, c).name
);
const assignmentNeeded: [string, string][] = [
  ['keys_json', 'TEXT'],
  ['holder_type', 'TEXT'],
  ['holder_id', 'INTEGER'],
  ['recorded_by', 'TEXT'],
  ['checkin_recorded_by', 'TEXT'],
  ['signoff_token', 'TEXT'],
  ['signoff_expires_at', 'DATETIME'],
  ['signed_at', 'DATETIME'],
  ['signature_data', 'TEXT'],
  ['signature_hash', 'TEXT'],
  ['signature_typed_name', 'TEXT'],
  ['pdf_path', 'TEXT'],
  // Check-IN sign-off — the mirror of the check-out set above. Kept as its own
  // columns rather than reusing signed_at/pdf_path so a record signed on the
  // way out AND on the way back keeps BOTH receipts; one overwriting the other
  // would destroy the very evidence the signature exists to provide.
  ['checkin_signoff_token', 'TEXT'],
  ['checkin_signoff_expires_at', 'DATETIME'],
  ['checkin_signed_at', 'DATETIME'],
  ['checkin_signature_data', 'TEXT'],
  ['checkin_signature_hash', 'TEXT'],
  ['checkin_signature_typed_name', 'TEXT'],
  ['checkin_pdf_path', 'TEXT'],
  // Person-to-person transfer linkage (both sides share transfer_id).
  ['transfer_id', 'TEXT'],
  ['transfer_role', 'TEXT'],
  ['linked_assignment_id', 'INTEGER'],
  ['return_reason', 'TEXT'],
];
// Signature lifecycle. The status is EXPLICIT rather than inferred from
// signed_at being null, because "waiting for a signature that is coming" and
// "no signature will ever arrive" must never look the same to Cara:
//   signed                 — captured, PDF delivered
//   awaiting_signature     — link sent, holder has not signed yet   (amber)
//   signature_unavailable  — holder has no email; nothing was sent  (RED)
//   signature_send_failed  — email exists, SMTP gave up after 3 tries (RED)
//   not_required           — check-ins, which never demand one
assignmentNeeded.push(
  ['signature_status', "TEXT"],
  ['no_email_reason', 'TEXT'],            // typed justification for proceeding unsigned
  ['signed_in_person_by', 'TEXT'],        // the witness who captured a wet signature
  ['signature_send_attempts', 'INTEGER DEFAULT 0'],
  ['signature_send_error', 'TEXT'],
  ['signature_last_attempt_at', 'DATETIME'],
  // The other party when keys pass directly between two holders. Both sides
  // receive both signed PDFs.
  ['counterparty_name', 'TEXT'],
  ['counterparty_email', 'TEXT'],
  // ── Opening balances ─────────────────────────────────────────────────────
  // People already held keys before this system existed, so a check-IN had
  // nothing to close against. `origin` separates HOW a row began without
  // touching `status`, which still means "these keys are out with someone":
  //   'checked_out'  — a transaction this system recorded
  //   'established'  — an opening balance: keys already held, acknowledged
  // Keeping status as 'checked_out' is deliberate. Twenty-six queries across
  // ten files gate availability, archiving and reporting on that value; a
  // second "keys are out" status would have to be added to every one of them,
  // and a single miss would let a site be archived or over-checked-out while
  // keys are genuinely in someone's pocket.
  //   'reconciled'   — a check-IN with no prior record: the keys came back
  //                    from someone the system never saw take them, so the
  //                    row is created and closed in the same breath
  ['origin', "TEXT DEFAULT 'checked_out'"],
  ['held_since', 'TEXT'],                 // approximate date the holder has had them
  // Retained after Establish Custody was replaced by the reconciling check-in:
  // rows already written in production still carry these, and their signed
  // acknowledgements must keep opening. New rows never set them.
  ['establish_group_id', 'TEXT'],
  // ── Corrections ────────────────────────────────────────────────────────────
  // A record entered by mistake is VOIDED, never deleted: the row stays, the
  // status changes, and who/when/why is written beside it. status_before_void
  // is kept so the record can still be read as what it was.
  ['voided_at', 'TEXT'],
  ['voided_by', 'TEXT'],
  ['void_reason', 'TEXT'],
  ['status_before_void', 'TEXT'],
  // A signature that will never arrive is ACKNOWLEDGED, which is a different
  // claim from signed and must never be rendered as one.
  ['acknowledged_at', 'TEXT'],
  ['acknowledged_by', 'TEXT'],
  ['acknowledge_reason', 'TEXT'],
);
for (const [col, def] of assignmentNeeded) {
  if (!assignmentCols.includes(col)) db.exec(`ALTER TABLE key_assignments ADD COLUMN ${col} ${def}`);
}

// Backfill the status for rows that predate the column, from what they already
// prove: a signature means signed, an open check-out means awaiting, a returned
// record never needed one.
if (!assignmentCols.includes('signature_status')) {
  db.exec("UPDATE key_assignments SET signature_status = 'signed' WHERE signed_at IS NOT NULL");
  db.exec("UPDATE key_assignments SET signature_status = 'awaiting_signature' WHERE signature_status IS NULL AND status = 'checked_out'");
  db.exec("UPDATE key_assignments SET signature_status = 'not_required' WHERE signature_status IS NULL");
}
db.exec('CREATE INDEX IF NOT EXISTS idx_key_assignments_sig_status ON key_assignments(signature_status)');
// Token lookup is a public, unauthenticated path — keep both indexed.
db.exec('CREATE INDEX IF NOT EXISTS idx_key_assignments_signoff_token ON key_assignments(signoff_token)');
db.exec('CREATE INDEX IF NOT EXISTS idx_key_assignments_checkin_token ON key_assignments(checkin_signoff_token)');
db.exec('CREATE INDEX IF NOT EXISTS idx_key_assignments_status ON key_assignments(status)');
db.exec('CREATE INDEX IF NOT EXISTS idx_key_assignments_transfer ON key_assignments(transfer_id)');

// ── System settings ─────────────────────────────────────────────────────────
// Operator-editable configuration (who receives every custody email, …) that
// must outlive a staff change without a redeploy. Created here too (idempotent)
// so the settings API works on a DB whose schema.sql predates it.
db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_by TEXT
  )
`);

// ── Manager reassignment: physical-handover tracking ────────────────────────
// Reassigning a manager moves REGISTRY responsibility instantly; the physical
// keys still have to change hands. These columns keep those two truths
// separate: the registry is already correct, while pending_handover=1 flags
// that metal is still with the previous manager. Cleared when Cara confirms.
const acctCols2 = (db.prepare('PRAGMA table_info(accounts)').all() as any[]).map(
  (c) => Object.assign({}, c).name
);
const handoverNeeded: [string, string][] = [
  ['pending_handover', 'INTEGER DEFAULT 0'],
  ['pending_handover_from', 'TEXT'],
  ['pending_handover_to', 'TEXT'],
  ['pending_handover_role', 'TEXT'],
  ['pending_handover_at', 'DATETIME'],
];
for (const [col, def] of handoverNeeded) {
  if (!acctCols2.includes(col)) db.exec(`ALTER TABLE accounts ADD COLUMN ${col} ${def}`);
}

// is_test flag on managers — marks the dedicated troubleshooting account so its
// actions can be badged in the audit UI. PRAGMA-guarded: added only if absent.
const managerCols = (db.prepare('PRAGMA table_info(managers)').all() as any[]).map(
  (c) => Object.assign({}, c).name
);
if (!managerCols.includes('is_test'))
  db.exec('ALTER TABLE managers ADD COLUMN is_test INTEGER DEFAULT 0');
// can_delete — archive/restore/purge permission (Cara + the test account by default)
if (!managerCols.includes('can_delete'))
  db.exec('ALTER TABLE managers ADD COLUMN can_delete INTEGER DEFAULT 0');

// ── Individual user accounts ─────────────────────────────────────────────────
// status: 'active' (can log in), 'invited' (has not set a password yet) or
// 'disabled' (cannot log in; their history stays). The invite token is stored
// only as a SHA-256 hash; the link itself exists only in the invite email.
for (const [col, def] of [
  ['status', "TEXT DEFAULT 'active'"],
  ['invite_token_hash', 'TEXT'],
  ['invite_expires_at', 'TEXT'],
  ['invited_by', 'TEXT'],
  ['invited_at', 'TEXT'],
  ['disabled_at', 'TEXT'],
  ['disabled_by', 'TEXT'],
  ['last_login_at', 'TEXT'],
  // The same invite token, encrypted (AES-256-GCM, ENCRYPTION_KEY) — so an
  // Owner or Admin can copy the one-time link to hand over directly when the
  // email is quarantined. The hash above is what the link is checked against.
  ['invite_token_enc', 'TEXT'],
  ['invite_token_iv', 'TEXT'],
] as [string, string][]) {
  if (!managerCols.includes(col)) db.exec(`ALTER TABLE managers ADD COLUMN ${col} ${def}`);
}
// Cara is the Owner. Her login (email + password) is untouched.
db.prepare("UPDATE managers SET role = 'owner' WHERE LOWER(email) = 'cara@citywideboston.com' AND role <> 'owner'").run();

// Who did it, by ID as well as by name — a name can change, an ID cannot.
{
  const auditCols = (db.prepare('PRAGMA table_info(audit_log)').all() as any[]).map((c) => Object.assign({}, c).name as string);
  if (!auditCols.includes('manager_id')) db.exec('ALTER TABLE audit_log ADD COLUMN manager_id INTEGER');
}

// ── Desktop-only local tables (offline sync + queued AI) ────────────────────
// Created only in the Electron build so the Render schema stays untouched.
if (process.env.CITYWIDE_DESKTOP === '1') {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      method TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      payload TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      synced_at DATETIME
    );

    CREATE TABLE IF NOT EXISTS sync_meta (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS ai_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      question TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      answer TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      answered_at DATETIME
    );
  `);
}

export const DATABASE_FILE = DB_PATH;
export default db;
