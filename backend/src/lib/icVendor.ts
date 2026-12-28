// ── Find an IC vendor record by company name ─────────────────────────────────
// The name a custody record or form carries for an IC is typed or imported
// text, and the vendor record's ic_company_name is too. They can differ only in
// ways a person never sees: case, leading/trailing spaces, a non-breaking space
// from a spreadsheet, or two spaces where one was meant. Any of those used to
// miss the vendor record — and with it ic_email, so the form had nowhere to go.

import db from './db';

/** Case, non-breaking spaces and runs of whitespace normalised away. */
export const companyKey = (v: any): string =>
  String(v ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * The IC vendor row for a company name, or null. Tries the indexed exact match
 * first, then compares normalised names across the IC records.
 */
export function findIcVendor<T = any>(companyName: string, columns = 'id, ic_company_name, ic_email, ic_primary_contact, bc_vendor_number'): T | null {
  const key = companyKey(companyName);
  if (!key) return null;
  const exact = db.prepare(
    `SELECT ${columns} FROM accounts WHERE (record_type = 'ic' OR record_type IS NULL)
       AND LOWER(TRIM(ic_company_name)) = LOWER(TRIM(?)) LIMIT 1`,
  ).get(companyName) as any;
  if (exact) return Object.assign({}, exact) as T;
  const all = (db.prepare(
    `SELECT ${columns}, ic_company_name AS __name FROM accounts WHERE (record_type = 'ic' OR record_type IS NULL)`,
  ).all() as any[]).map((r) => Object.assign({}, r));
  const hit = all.find((r) => companyKey(r.__name) === key);
  if (!hit) return null;
  delete hit.__name;
  return hit as T;
}
