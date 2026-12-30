import bcrypt from 'bcryptjs';
import db from './db';
import { encrypt } from './crypto';
import { backfillStaffManagers } from './backfillStaffManagers';
import { seedTestFixtures } from './testFixtures';
import { applyMailboxUpdates, CARA_NEW_EMAIL } from './mailboxUpdates';
import { applyManagerChanges202609 } from './managerChanges202609';
import { backfillSignatures } from './signatureSync';
import { backfillEmailedMarkers } from './emailTracking';
import { migrateAccountCodesToAccessCodes } from './accessCodeMigration';

// Runs at every server startup. Idempotent — only writes when rows are missing.
// This is the ONLY place seeding happens in production; seed.ts is local-dev-only.
/**
 * The test fixtures. Seeded on EVERY boot because it is idempotent and because
 * there is no other way to get them onto the deployed database — the app runs
 * on a managed host with no shell, so an npm script cannot reach it.
 * They are excluded from every count, aggregate and export.
 */
function seedFixtures(): void {
  try {
    const f = seedTestFixtures();
    const where = `clients #${f.clients.a}/#${f.clients.b}/#${f.clients.c}, ic #${f.ic}, `
      + `am #${f.staff.amOne}/#${f.staff.amTwo}, ccm #${f.staff.ccmOne}/#${f.staff.ccmTwo}, `
      + `no-email #${f.staff.noEmail}`;
    if (f.created.length) {
      console.log(`✓ [seed] Test fixtures created: ${f.created.join(', ')} (${where})`);
    } else {
      console.log(`✓ [seed] Test fixtures already present (${where})`);
    }
    // Loud on purpose: a migration only ever runs once, and it is the line you
    // want in the boot log when a roster suddenly looks different.
    for (const m of f.migrated) console.log(`✓ [seed] Test fixture migration: ${m}`);
  } catch (e) {
    // A fixture failure must never stop the app from booting.
    console.error('[seed] Test fixtures could not be seeded:', (e as Error).message);
  }
}

/**
 * Signed on one record, unsigned on another of the same transaction — copy the
 * stored signature (with its original signed_at) across. Idempotent; nothing
 * is re-sent. Audited per record and summarised.
 */
function repairSignatures(): void {
  try {
    // Which custody signatures were already emailed, from the Audit Log — so
    // older records do not all read "Not sent".
    try {
      const m = backfillEmailedMarkers();
      if (m) console.log(`✓ [seed] Emailed markers backfilled: ${m}`);
    } catch (e) { console.error('[seed] Emailed-marker backfill failed:', (e as Error).message); }
    const r = backfillSignatures();
    console.log(`✓ [seed] Signature backfill: ${r.fixed.length} record(s) set to Signed, ${r.links_added} form↔custody link(s) added`);
  } catch (e) {
    console.error('[seed] Signature backfill failed:', (e as Error).message);
  }
}

/**
 * One-time manager changes (Sept 2026): Jeremiah Williams → AM, Brooks Pond →
 * Jeremiah, Odvin Rivas's CCM accounts → Fallon Medrano. Guarded per part; the
 * full report goes to the Audit Log and /api/_diag.
 */
function applyManagerChanges(): void {
  try {
    const r = applyManagerChanges202609();
    const bp = r.brooks_pond.accounts.filter((a) => a.result === 'changed').length;
    console.log(
      `✓ [seed] Manager changes 2026-09 — Jeremiah: ${r.jeremiah.status}; `
      + `Brooks Pond: ${r.brooks_pond.status} (${bp} changed); `
      + `Odvin→Fallon CCM: ${r.odvin_to_fallon.status} (${r.odvin_to_fallon.count} accounts, `
      + `${r.odvin_to_fallon.with_ccm_keys.length} with CCM keys)`,
    );
  } catch (e) {
    console.error('[seed] Manager changes 2026-09 failed:', (e as Error).message);
  }
}

/**
 * One-time address changes that can only reach the deployed database at boot.
 * Guarded internally so a later correction in the UI is never overwritten.
 */
function applyMailboxChanges(): void {
  try {
    const r = applyMailboxUpdates();
    if (!r.applied) return;
    console.log(
      `✓ [seed] Mailbox update applied: ${r.staff_rows_updated} roster row(s) → ${CARA_NEW_EMAIL}; `
      + `custody notifications ${r.notify_before ?? '(unset)'} → ${r.notify_after}`
    );
    if (r.staff_matched.length === 0) {
      // Worth shouting about: her roster row is named something else, so the
      // holder-side half of the change did not happen.
      console.warn(
        `⚠ [seed] No staff_managers row named "Cara Angeloni" — her roster address was NOT changed. `
        + 'Check the spelling on the roster.'
      );
    }
  } catch (e) {
    console.error('[seed] Mailbox update failed:', (e as Error).message);
  }
}

/**
 * Moves each account's single door/alarm code into access_codes. Runs once,
 * guarded internally; the count goes in the boot log because a data migration
 * is the line you want when the Door Codes tab looks emptier than expected.
 */
function migrateAccessCodes(): void {
  try {
    const r = migrateAccountCodesToAccessCodes();
    if (!r.applied) return;
    console.log(
      `\u2713 [seed] Access codes migrated: ${r.total} total `
      + `(${r.door} door \u2192 front_door, ${r.alarm} alarm)`
    );
    if (r.incomplete > 0) {
      console.warn(
        `\u26a0 [seed] ${r.incomplete} code(s) had ciphertext but no IV and were SKIPPED — `
        + 'they cannot be decrypted; the original accounts columns still hold them.'
      );
    }
  } catch (e) {
    console.error('[seed] Access code migration failed:', (e as Error).message);
  }
}

export function autoSeedIfEmpty(): void {
  const seedPassword = process.env.SEED_PASSWORD || 'demo1234';

  // ── Manager ───────────────────────────────────────────────────────────────
  const existingManager = db.prepare('SELECT id FROM managers WHERE email = ?').get('cara@citywideboston.com');
  if (!existingManager) {
    const hash = bcrypt.hashSync(seedPassword, 10);
    db.prepare('INSERT INTO managers (name, email, password_hash, role) VALUES (?, ?, ?, ?)').run(
      'Cara Angeloni', 'cara@citywideboston.com', hash, 'owner'
    );
    console.log(`✓ [seed] Manager created: cara@citywideboston.com`);
  } else {
    console.log('✓ [seed] Manager cara@citywideboston.com already exists');
  }

  // ── Dedicated test/troubleshooting account (Cinch IT) ───────────────────────
  // Created ONLY when TEST_USER_PASSWORD is set. Password never hardcoded.
  // Same insert-if-absent guard as Cara's row → never resets an existing hash.
  const testPassword = process.env.TEST_USER_PASSWORD;
  const testEmail = process.env.TEST_USER_EMAIL || 'test@citywideboston.com';
  if (!testPassword) {
    console.log('• [seed] test user skipped, no password set (TEST_USER_PASSWORD unset)');
  } else {
    const existingTest = db.prepare('SELECT id FROM managers WHERE email = ?').get(testEmail);
    if (!existingTest) {
      const hash = bcrypt.hashSync(testPassword, 10);
      db.prepare(
        'INSERT INTO managers (name, email, password_hash, role, is_test) VALUES (?, ?, ?, ?, 1)'
      ).run('Test Account (Cinch IT)', testEmail, hash, 'admin');
      console.log(`✓ [seed] Test user created: ${testEmail} (is_test=1)`);
    } else {
      // Ensure the flag is set even if the row predates this column.
      db.prepare('UPDATE managers SET is_test = 1 WHERE email = ? AND is_test IS NOT 1').run(testEmail);
      console.log(`✓ [seed] Test user ${testEmail} already exists — password unchanged`);
    }
  }

  // ── Delete permission — Cara + the test account only (idempotent) ───────────
  const grant = db.prepare("UPDATE managers SET can_delete = 1 WHERE email = ? AND COALESCE(can_delete, 0) <> 1");
  const granted = (grant.run('cara@citywideboston.com') as any).changes + (grant.run(testEmail) as any).changes;
  if (granted > 0) console.log(`✓ [seed] Granted delete permission to Cara + test account`);

  // ── Demo accounts — only if the accounts table is completely empty ─────────
  // Skips on any real deployment that already has imported data.
  const count = (db.prepare('SELECT COUNT(*) as c FROM accounts').get() as any).c as number;
  if (count > 0) {
    console.log(`✓ [seed] Accounts table has ${count} rows — skipping demo data`);
    seedStaffManagerRoster();
    applyMailboxChanges();
    applyManagerChanges();
    repairSignatures();
    migrateAccessCodes();
    seedFixtures();
    return;
  }

  const insertIC = db.prepare(`
    INSERT OR IGNORE INTO accounts (
      ic_company_name, bc_vendor_number,
      keys_yn, security_app_yn,
      metal_keys, key_cards, has_fob, dispenser_keys, lockbox_code,
      door_code_encrypted, door_code_iv,
      alarm_code_encrypted, alarm_code_iv,
      notes, status, record_type
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'ic')
  `);

  const ics = [
    { ic_company_name: 'ALVES CLEANING SERVICES INC', bc_vendor_number: '02014100020', keys_yn: 1, security_app_yn: 0, metal_keys: 2, key_cards: 0, has_fob: 0, dispenser_keys: 0, lockbox_code: null, door_code: null, alarm_code: null, notes: 'Demo record' },
    { ic_company_name: 'ICLEAN FACILITIES SERVICES INC', bc_vendor_number: '02014100203', keys_yn: 1, security_app_yn: 1, metal_keys: 3, key_cards: 1, has_fob: 1, dispenser_keys: 1, lockbox_code: '42', door_code: '1234', alarm_code: '0000', notes: 'Demo record with all key types' },
    { ic_company_name: 'SHARP CLEANING CORPORATION', bc_vendor_number: '02014100044', keys_yn: 0, security_app_yn: 0, metal_keys: 0, key_cards: 0, has_fob: 0, dispenser_keys: 0, lockbox_code: null, door_code: null, alarm_code: null, notes: 'Demo record — no keys' },
    { ic_company_name: 'AINE CONTRACTORS CORP', bc_vendor_number: '02014100181', keys_yn: 1, security_app_yn: 1, metal_keys: 1, key_cards: 2, has_fob: 1, dispenser_keys: 0, lockbox_code: '28', door_code: '5678', alarm_code: null, notes: 'Demo record' },
    { ic_company_name: 'HOWARD CLEANING SERVICES', bc_vendor_number: '02014100209', keys_yn: 1, security_app_yn: 0, metal_keys: 4, key_cards: 0, has_fob: 0, dispenser_keys: 2, lockbox_code: null, door_code: null, alarm_code: '9999', notes: 'Demo record with dispenser keys' },
  ];

  for (const a of ics) {
    let door_enc: string | null = null, door_iv: string | null = null;
    let alarm_enc: string | null = null, alarm_iv: string | null = null;
    if (a.door_code) { const r = encrypt(a.door_code); door_enc = r.encrypted; door_iv = r.iv; }
    if (a.alarm_code) { const r = encrypt(a.alarm_code); alarm_enc = r.encrypted; alarm_iv = r.iv; }
    insertIC.run(a.ic_company_name, a.bc_vendor_number, a.keys_yn, a.security_app_yn, a.metal_keys, a.key_cards, a.has_fob, a.dispenser_keys, a.lockbox_code ?? null, door_enc, door_iv, alarm_enc, alarm_iv, a.notes);
  }

  const insertCustomer = db.prepare(`
    INSERT OR IGNORE INTO accounts (
      ic_company_name, bc_client_number, bc_vendor_number,
      ic_name, account_manager, ccm_manager,
      keys_yn, security_app_yn,
      metal_keys, key_cards, has_fob, dispenser_keys,
      am_keys, ccm_keys, contractor_keys,
      lockbox_code,
      door_code_encrypted, door_code_iv,
      alarm_code_encrypted, alarm_code_iv,
      notes, status, record_type
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'customer')
  `);

  const customers = [
    { ic_company_name: 'DEMO MEDICAL CENTER', bc_client_number: '01014200001', bc_vendor_number: '02014200001', ic_name: 'ALVES CLEANING SERVICES INC', account_manager: 'Demo Manager A', ccm_manager: 'Demo Manager B', keys_yn: 1, security_app_yn: 1, metal_keys: 3, key_cards: 2, has_fob: 1, dispenser_keys: 1, am_keys: 1, ccm_keys: 2, contractor_keys: 3, lockbox_code: '55', door_code: '7890', alarm_code: null, notes: 'Demo customer record — medical facility' },
    { ic_company_name: 'DEMO BANK BRANCH', bc_client_number: '01014200002', bc_vendor_number: '02014200002', ic_name: 'HOWARD CLEANING SERVICES', account_manager: 'Demo Manager A', ccm_manager: 'Demo Manager B', keys_yn: 1, security_app_yn: 0, metal_keys: 1, key_cards: 0, has_fob: 0, dispenser_keys: 0, am_keys: 1, ccm_keys: 1, contractor_keys: 2, lockbox_code: null, door_code: null, alarm_code: '3456', notes: 'Demo customer record — bank branch' },
  ];

  for (const c of customers) {
    let door_enc: string | null = null, door_iv: string | null = null;
    let alarm_enc: string | null = null, alarm_iv: string | null = null;
    if (c.door_code) { const r = encrypt(c.door_code); door_enc = r.encrypted; door_iv = r.iv; }
    if (c.alarm_code) { const r = encrypt(c.alarm_code); alarm_enc = r.encrypted; alarm_iv = r.iv; }
    insertCustomer.run(c.ic_company_name, c.bc_client_number, c.bc_vendor_number, c.ic_name, c.account_manager, c.ccm_manager, c.keys_yn, c.security_app_yn, c.metal_keys, c.key_cards, c.has_fob, c.dispenser_keys, c.am_keys, c.ccm_keys, c.contractor_keys, c.lockbox_code ?? null, door_enc, door_iv, alarm_enc, alarm_iv, c.notes);
  }

  db.prepare('INSERT INTO audit_log (action, account_name, account_id, manager, metadata) VALUES (?, ?, ?, ?, ?)').run(
    'system_seed', null, null, 'System', JSON.stringify({ ics: ics.length, customers: customers.length, version: '2.1' })
  );

  console.log(`✓ [seed] Inserted ${ics.length} IC vendors + ${customers.length} demo customers`);

  seedStaffManagerRoster();
  applyMailboxChanges();
  // Runs on a fresh database too: the demo records seeded above carry door and
  // alarm codes, so they arrive in the Door Codes tab like any other client's.
  migrateAccessCodes();
  seedFixtures();
}

/**
 * Backfill the staff manager roster from the clients' account_manager /
 * ccm_manager text. Idempotent (skips names already on the roster), so it runs
 * on every boot. Writes a one-line summary + an audit entry the first time it
 * creates rows, so the distinct-manager count is visible in the Render logs.
 */
function seedStaffManagerRoster(): void {
  try {
    const r = backfillStaffManagers();
    if (r.created > 0 || r.crewCreated > 0 || r.crewPromotedToBoth > 0) {
      console.log(
        `✓ [seed] Staff roster backfilled: ${r.created} manager(s) created ` +
        `(AM-only ${r.byType.account_manager}, CCM-only ${r.byType.ccm}, both ${r.byType.both}) ` +
        `from ${r.distinctNames} distinct client name(s); ` +
        `CREW — ${r.crewDistinct} distinct assignee name(s) seen, ${r.crewCreated} new crew member(s) created, ` +
        `${r.crewPromotedToBoth} manager(s) promoted to 'both'`
      );
      db.prepare(
        'INSERT INTO audit_log (action, account_name, account_id, manager, metadata) VALUES (?, ?, ?, ?, ?)'
      ).run(
        'staff_managers_backfilled', null, null, 'System',
        JSON.stringify({
          created: r.created, by_type: r.byType, distinct_names: r.distinctNames,
          crew_distinct: r.crewDistinct, crew_created: r.crewCreated,
          crew_promoted_to_both: r.crewPromotedToBoth,
        })
      );
    } else {
      console.log(
        `✓ [seed] Staff roster up to date — ${r.alreadyPresent} manager(s) + ` +
        `${r.crewAlreadyPresent} crew already present, none added`
      );
    }
  } catch (err) {
    console.error('[seed] staff roster backfill failed:', err);
  }
}
