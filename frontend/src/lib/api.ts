import { getToken, clearAuth } from './auth';

// In local dev, VITE_API_URL is unset so the Vite proxy handles /api/*
// In production (Render), VITE_API_URL = https://citywide-backend-0xuj.onrender.com
const API_ORIGIN = import.meta.env.VITE_API_URL ?? '';
const BASE = `${API_ORIGIN}/api`;

// ── Global 401/403 handler ────────────────────────────────────────────────────
// Clears stored credentials and hard-redirects to /login so a stale token
// never silently renders "0 records" or a dead modal.
function handleUnauth(): never {
  clearAuth();
  const loginUrl = `${window.location.origin}/login`;
  // Use replace so Back doesn't loop back to the expired session page
  window.location.replace(loginUrl);
  throw new Error('Session expired');
}

async function req<T>(path: string, options: RequestInit = {}): Promise<T> {
  const token = getToken();
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
  });
  if (res.status === 401 || res.status === 403) handleUnauth();
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || 'Request failed');
  }
  return res.json();
}

// Raw fetch helper for blob/multipart responses — same auth + 401 guard
async function reqRaw(path: string, options: RequestInit = {}): Promise<Response> {
  const token = getToken();
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
  });
  if (res.status === 401 || res.status === 403) handleUnauth();
  return res;
}

// Auth
export const login = (email: string, password: string) =>
  req<{ token: string; manager: any }>('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });

export const changePassword = (currentPassword: string, newPassword: string) =>
  req<{ success: true }>('/auth/change-password', {
    method: 'POST',
    body: JSON.stringify({ currentPassword, newPassword }),
  });

// Accounts
export const getAccounts = (params?: Record<string, string>) => {
  const q = params ? '?' + new URLSearchParams(params).toString() : '';
  return req<{ accounts: any[]; total: number }>(`/accounts${q}`);
};
export const getAccount = (id: number) => req<any>(`/accounts/${id}`);
export const getKeyHolderStats = () =>
  req<{
    am_total: number; ccm_total: number; contractor_total: number; office_total: number;
    ic_personal: number; am_personal: number; ccm_personal: number; office_personal: number;
  }>('/accounts/key-holder-stats');
export interface BackupStatus {
  latest: {
    created_at: string;
    status: string;
    row_count: number | null;
    size_bytes: number | null;
    destination: string | null;
    message: string | null;
  } | null;
  recent: Array<{
    created_at: string;
    status: string;
    row_count: number | null;
    size_bytes: number | null;
    destination: string | null;
    duration_ms: number | null;
    message: string | null;
  }>;
}
export const getBackupStatus = () => req<BackupStatus>('/backups/status');
export const runBackupNow = () =>
  req<{ status: string; rowCount: number | null; destination: string | null; durationMs: number; message?: string }>(
    '/backups/run',
    { method: 'POST' }
  );

// Staff manager roster (the PEOPLE who manage clients — distinct from login
// accounts). Metrics (clients_managed / keys_personally_held /
// total_managed_inventory) are computed server-side.
export interface StaffManager {
  id: number;
  name: string;
  manager_type: 'account_manager' | 'ccm' | 'both';
  email: string | null;
  phone: string | null;
  active: number;
  login_manager_id: number | null;
  created_at: string;
  clients_managed: number;
  keys_personally_held: number;
  total_managed_inventory: number;
}
export const getStaffManagers = (includeInactive = false) =>
  req<{ managers: StaffManager[] }>(`/staff-managers${includeInactive ? '?include_inactive=1' : ''}`);
export const getStaffManager = (id: number) =>
  req<{ manager: StaffManager; clients: any[] }>(`/staff-managers/${id}`);
export const createStaffManager = (data: Partial<StaffManager>) =>
  req<{ manager: StaffManager }>('/staff-managers', { method: 'POST', body: JSON.stringify(data) });
export const updateStaffManager = (id: number, data: Partial<StaffManager>) =>
  req<{ manager: StaffManager }>(`/staff-managers/${id}`, { method: 'PATCH', body: JSON.stringify(data) });

// Roster-driven manager tabs: staff_managers records WITH their aggregates.
// `unmatched` carries names found on client rows that have no roster record —
// surfaced rather than dropped, since they hold real keys.
export interface ManagerRosterRow {
  id: number;
  name: string;
  manager_type: 'account_manager' | 'ccm' | 'both';
  role_category: string;
  email: string | null;
  phone: string | null;
  active: number;
  clients_managed: number;
  personal_metal: number;
  personal_cards: number;
  personal_fobs: number;
  personal_dispenser: number;
  /** Standing holder-grid attribution — what they are responsible for. */
  total_held: number;
  /**
   * Open custody right now. Check-in closes custody but never edits the grid,
   * so these two legitimately differ; shown together they explain each other.
   */
  checked_out: number;
  total_client_keys: number;
  on_roster: true;
  /** 1 for a ZZ TEST fixture. Its totals come from the fixture client book. */
  is_test?: number;
}
export interface UnmatchedManager {
  person: string;
  clients_managed: number;
  total_held: number;
}
export const getManagerRoster = (role: 'am' | 'ccm', includeTest = false) =>
  req<{ role: 'am' | 'ccm'; managers: ManagerRosterRow[]; unmatched: UnmatchedManager[] }>(
    `/staff-managers/roster?role=${role}${includeTest ? '&include_test=1' : ''}`
  );

export const getAccountManagers = () =>
  req<{ managers: any[] }>('/managers/account-managers');
export const getCcms = () =>
  req<{ managers: any[] }>('/managers/ccms');
export const getAccountByCustomerId = (customerId: string) =>
  req<any>(`/accounts/by-customer-id/${encodeURIComponent(customerId)}`);
export const getCustomerByBcNumber = (bcNumber: string) =>
  req<any>(`/accounts/customer-lookup/${encodeURIComponent(bcNumber)}`);
export const createAccount = (data: any) =>
  req<any>('/accounts', { method: 'POST', body: JSON.stringify(data) });
export const updateAccount = (id: number, data: any) =>
  req<{ success: true; changed: string[] }>(`/accounts/${id}`, { method: 'PATCH', body: JSON.stringify(data) });
export const archiveAccount = (id: number) =>
  req<any>(`/accounts/${id}/archive`, { method: 'POST' });
export const restoreAccount = (id: number) =>
  req<any>(`/accounts/${id}/restore`, { method: 'POST' });
export const purgeAccount = (id: number, confirm: string) =>
  req<any>(`/accounts/${id}`, { method: 'DELETE', body: JSON.stringify({ confirm }) });

// ── Access codes (Door Codes tab) ───────────────────────────────────────────
// A client's many labeled codes. NOTE what is absent from this type: there is
// no ciphertext and no plaintext field. The server never puts one in a list
// response — the only way to a value is revealAccessCode(), which is audited
// server-side on every call.
export type AccessCodeType =
  | 'front_door' | 'back_door' | 'supply_closet' | 'gate' | 'alarm' | 'lockbox' | 'other';

export interface AccessCode {
  id: number;
  account_id: number;
  client: string | null;
  bc_client_number: string | null;
  record_type: string | null;
  code_type: AccessCodeType;
  /** The type's display name, e.g. "Supply Closet". */
  type_label: string;
  /** What the row is called: the custom label for 'other', else the type name. */
  label: string;
  custom_label: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: string | null;
  updated_by: string | null;
  updated_at: string | null;
  is_test: number;
  archived: number;
}

export interface AccessCodeFeed {
  codes: AccessCode[];
  counts: { total: number; by_type: Record<string, number> };
  types: { key: AccessCodeType; label: string }[];
}

export const getAccessCodes = (params?: Record<string, string>) => {
  const q = params ? '?' + new URLSearchParams(params).toString() : '';
  return req<AccessCodeFeed>(`/access-codes${q}`);
};

/** The single audited path to a plaintext code. POST because it is an event. */
export const revealAccessCode = (id: number) =>
  req<{ code: string }>(`/access-codes/${id}/reveal`, { method: 'POST' });

export const createAccessCode = (data: {
  account_id: number; code_type: AccessCodeType; custom_label?: string;
  code: string; notes?: string;
}) => req<{ code: AccessCode }>('/access-codes', { method: 'POST', body: JSON.stringify(data) });

/** Omit `code` to leave the stored secret untouched. */
export const updateAccessCode = (id: number, data: {
  code_type?: AccessCodeType; custom_label?: string; code?: string; notes?: string;
}) => req<{ code: AccessCode; changed: string[] }>(
  `/access-codes/${id}`, { method: 'PATCH', body: JSON.stringify(data) },
);

export const moveAccessCode = (id: number, accountId: number) =>
  req<{ code: AccessCode; from: string; to: string }>(
    `/access-codes/${id}/move`, { method: 'POST', body: JSON.stringify({ account_id: accountId }) },
  );

export const archiveAccessCode = (id: number) =>
  req<{ success: true }>(`/access-codes/${id}/archive`, { method: 'POST' });
export const restoreAccessCode = (id: number) =>
  req<{ success: true }>(`/access-codes/${id}/restore`, { method: 'POST' });

// ── Key custody (Check Out / Check In, inside the Key Registry) ─────────────
export type KeyTypeKey = 'metal' | 'card' | 'fob' | 'dispenser';
export interface KeyLine { type: KeyTypeKey; label: string; qty: number }
export interface KeyAvailability {
  type: KeyTypeKey;
  label: string;
  site_total: number;
  checked_out: number;
  available: number;
}
export interface Assignment {
  id: number;
  account_id: number | null;
  account_name: string;
  holder: string;
  holder_email: string | null;
  holder_type: 'employee' | 'ic' | null;
  holder_id: number | null;
  keys: KeyLine[];
  keys_summary: string;
  total_keys: number;
  checked_out_at: string;
  due_at: string | null;
  returned_at: string | null;
  condition_on_return: string | null;
  notes: string | null;
  status: 'checked_out' | 'returned';
  overdue: boolean;
  recorded_by: string | null;
  checkin_recorded_by: string | null;
  signed_at: string | null;
  signature_hash: string | null;
  signature_typed_name: string | null;
  has_pdf: boolean;
  signoff_pending: boolean;
  // Corrections — why this record left the ordinary flow.
  voided?: boolean;
  voided_at?: string | null;
  voided_by?: string | null;
  void_reason?: string | null;
  status_before_void?: string | null;
  acknowledged_at?: string | null;
  acknowledged_by?: string | null;
  acknowledge_reason?: string | null;
  signoff_expires_at: string | null;
  // Check-IN signature — tracked independently of the check-out one, so a
  // record can be signed out and still awaiting its return signature.
  checkin_signed_at: string | null;
  checkin_signature_hash: string | null;
  checkin_signature_typed_name: string | null;
  has_checkin_pdf: boolean;
  checkin_signoff_pending: boolean;
  checkin_signoff_expires_at: string | null;
  /** When each signature was first emailed to the holder; null = never. */
  signoff_emailed_at?: string | null;
  checkin_signoff_emailed_at?: string | null;
  signoff_delivery?: import('../components/DeliveryBadge').DeliveryStatus | null;
  checkin_signoff_delivery?: import('../components/DeliveryBadge').DeliveryStatus | null;
  // Person-to-person transfer linkage.
  transfer_id: string | null;
  transfer_role: 'from' | 'to' | null;
  linked_assignment_id: number | null;
  return_reason: string | null;
  transfer_signatures: TransferSignatures | null;
  // Signature DELIVERABILITY — whether one could ever be collected, which is a
  // different question from whether one exists.
  signature_status: SignatureStatus;
  no_email_reason: string | null;
  signed_in_person_by: string | null;
  signature_send_error: string | null;
  signature_send_attempts: number;
  counterparty_name: string | null;
  counterparty_email: string | null;
}
export interface TransferSignatures {
  signed: number;
  total: 2;
  complete: boolean;
  from_signed: boolean;
  to_signed: boolean;
}
export interface MailOutcome {
  ok: boolean;
  recipients: string[];
  error?: string;
  cara?: string;
  /** How many send attempts were made (0 when skipped before trying). */
  attempts?: number;
  /** Deliberately not sent — the holder is signing on this device right now.
   *  Distinct from a send that was tried and failed. */
  skipped?: boolean;
  /** Deliberately not sent — the recipient is signing on the device. */
  suppressed?: boolean;
}

export interface HolderOption {
  /** Null when the person is named on a client row but has no roster or
   *  vendor record behind them — still a valid holder, just not a linkable one. */
  id: number | null;
  name: string;
  email: string | null;
  type: 'employee' | 'ic';
  detail: string;
  has_email: boolean;
  /** Stable option identity. A vendor and its named contact share one id, so
   *  selection is keyed on this, never on id alone. */
  key?: string;
  /** Roster group: AM · CCM · AM + CCM · Crew · IC Vendor · IC Contact. */
  role?: string;
  is_test?: number;
  /** IC only: the named primary contact on the vendor record. */
  contact?: string | null;
}

// ── Account picker feed ─────────────────────────────────────────────────────
// Deliberately not the registry list endpoint: that does SELECT *, and a
// dropdown does not need (or want) every column of 578 rows. Search runs
// server-side over the name and BOTH numbers.
export interface AccountOption {
  id: number;
  name: string;
  /** Already resolved to the number that means something for this type. */
  number: string | null;
  record_type: 'customer' | 'ic';
  is_test: number;
  ic_name: string | null;
}
export const getAccountOptions = (search = '', type: 'all' | 'customer' | 'ic' = 'all', limit = 40) =>
  req<{
    customers: AccountOption[];
    ics: AccountOption[];
    /** True totals for BOTH groups, even the one filtered out — so a group
     *  tab can show its count without a second request. */
    totals: { customers: number; ics: number };
    truncated: boolean;
    limit: number;
    search: string;
    type: string;
  }>(`/accounts/options?limit=${limit}&type=${type}${search ? `&search=${encodeURIComponent(search)}` : ''}`);

// Explicit lifecycle so "a signature is coming" and "no signature will ever
// arrive" are never rendered the same way.
export type SignatureStatus =
  | 'signed' | 'awaiting_signature' | 'signature_unavailable'
  | 'signature_send_failed' | 'not_required'
  // Settled by hand. NOT a signature, and never rendered as one.
  | 'acknowledged_unsigned';

/** The two states that will NOT resolve on their own — always red. */
export const SIGNATURE_NEEDS_ATTENTION: SignatureStatus[] =
  ['signature_unavailable', 'signature_send_failed'];

export const getAssignments = (params?: Record<string, string>) => {
  const q = params ? '?' + new URLSearchParams(params).toString() : '';
  return req<{ assignments: Assignment[]; total: number }>(`/assignments${q}`);
};
/** What the availability numbers are scoped TO — the whole client, or one holder. */
export interface AvailabilityScopeInfo {
  holder: string | null;
  /** False when the holder occupies no role on this client at all. */
  has_role: boolean;
  roles: { role: string; label: string; total: number }[];
  /** "AM", or "AM + CCM" when they wear two hats. Null when unscoped. */
  summary: string | null;
}
/**
 * Naming a holder scopes the numbers to THAT person's keys at the client — the
 * am_, ccm_, contractor_ and office_ cells — instead of the site total, which is
 * the sum across all four holders.
 */
export const getKeyAvailability = (
  accountId: number,
  holder?: { name: string; type?: 'employee' | 'ic' | null } | null,
) => {
  const q = new URLSearchParams({ account_id: String(accountId) });
  if (holder?.name) {
    q.set('holder', holder.name);
    if (holder.type) q.set('holder_type', holder.type);
  }
  return req<{
    account: { id: number; name: string; record_type: string };
    types: KeyAvailability[];
    scope: AvailabilityScopeInfo;
  }>(`/assignments/availability?${q.toString()}`);
};
// What is on file for a client + person, resolved server-side so the Check In
// modal never has to show a record picker.
export interface ReturnContext {
  open_count: number;
  keys: { type: KeyTypeKey; label: string; qty: number }[];
  /** Earliest open check-out, for the one quiet context line. */
  since: string | null;
  record_ids: number[];
  holder_email: string | null;
  holder_type: 'employee' | 'ic' | null;
}
// Everyone currently holding keys anywhere, with the clients they hold them
// at. Lets Transfer start from the PERSON — the one standing there — instead
// of asking which site the keys in their hand belong to.
export interface CustodySite {
  account_id: number;
  account_name: string;
  keys: { type: KeyTypeKey; label: string; qty: number }[];
  total_keys: number;
  since: string | null;
  records: number;
}
export interface HolderWithCustody {
  holder: string;
  holder_type: 'employee' | 'ic' | null;
  holder_email: string | null;
  holder_id: number | null;
  sites: CustodySite[];
  total_keys: number;
  client_count: number;
}
export const getHoldersWithCustody = (includeTest = false) =>
  req<{ holders: HolderWithCustody[] }>(
    `/assignments/holders-with-custody${includeTest ? '?include_test=1' : ''}`,
  );

export const getReturnContext = (accountId: number, holder: string) =>
  req<ReturnContext>(`/assignments/return-context?account_id=${accountId}&holder=${encodeURIComponent(holder)}`);

// The signed-in person's ROSTER record. The login table and the roster are two
// records about one person and can hold different addresses — the login is how
// they sign in, the roster is where their mail goes. Custody recorded for
// "Myself" must use the roster one.
export interface MyRosterRecord {
  on_roster: boolean;
  id?: number;
  name: string | null;
  /** The address to use — roster where there is one, login otherwise. */
  email: string | null;
  roster_email?: string | null;
  login_email: string | null;
  role_category?: string | null;
  manager_type?: string | null;
}
export const getMyRosterRecord = () => req<MyRosterRecord>('/staff/me');

export const getHolders = () =>
  req<{ employees: HolderOption[]; ics: HolderOption[] }>('/assignments/holders');
export const checkout = (data: {
  account_id: number;
  account_name?: string;
  holder: string;
  holder_email?: string | null;
  holder_type: 'employee' | 'ic';
  holder_id?: number | null;
  keys: { type: KeyTypeKey; qty: number }[];
  due_at?: string | null;
  notes?: string | null;
  on_behalf: boolean;
  /** Required when the holder has no email — states why keys go out unsigned. */
  no_email_reason?: string | null;
  counterparty_name?: string | null;
  counterparty_email?: string | null;
  /** 'in_person' suppresses the "please sign" email — the signature is being
   *  captured here and the signed receipt follows seconds later. */
  sign_mode?: 'in_person' | 'email';
}) =>
  req<{
    id: number; assignment: Assignment; signoff_link: string | null;
    signature_status: SignatureStatus; email: MailOutcome;
  }>('/assignments/checkout', { method: 'POST', body: JSON.stringify(data) });

// ── Custody context — every default the form opens with, in one call ────────
export interface SuggestedHolder {
  id: number | null;
  name: string;
  email: string | null;
  type: 'employee' | 'ic';
  /** "assigned IC" / "account manager" — shown on the quick-action button so
   *  the pre-selected holder is never a mystery. */
  reason: string;
  has_email: boolean;
}
export interface CheckoutContext {
  account: { id: number; name: string; record_type: string; bc_number: string | null };
  keys: (KeyAvailability & { suggested: number })[];
  suggested_holder: SuggestedHolder | null;
  suggested_total: number;
  due_at: string;
  default_due_days: number;
  can_quick_checkout: boolean;
}
export const getCheckoutContext = (accountId: number) =>
  req<CheckoutContext>(`/assignments/checkout-context?account_id=${accountId}`);

export interface CheckinContext {
  account: { id: number; name: string };
  open: Assignment[];
  suggested_assignment_id: number | null;
  suggested_keys: KeyLine[];
  suggested_holder: { name: string; email: string | null } | null;
  condition: string;
  can_quick_checkin: boolean;
}
export const getCheckinContext = (accountId: number) =>
  req<CheckinContext>(`/assignments/checkin-context?account_id=${accountId}`);

export interface RecentHolder {
  id: number | null;
  name: string;
  email: string | null;
  type: 'employee' | 'ic';
  last_used: string | null;
  times: number;
}
export const getRecentHolders = (limit = 8) =>
  req<{ holders: RecentHolder[] }>(`/assignments/recent-holders?limit=${limit}`);

export interface CustodyDefaults {
  due_days: number;
  is_default: boolean;
  fallback_due_days: number;
  example_due_at: string;
  updated_at: string | null;
  updated_by: string | null;
}
export const getCustodyDefaults = () => req<CustodyDefaults>('/settings/custody-defaults');

// ── Email configuration + test send ─────────────────────────────────────────
export interface EmailConfig {
  provider: string;
  provider_key: 'smtp' | 'resend';
  provider_source: 'MAIL_PROVIDER' | 'auto' | 'default';
  provider_configured: boolean;
  blocker: string | null;
  resend: {
    api_key_set: boolean;
    key_hint: string | null;
    endpoint: string;
    shared_test_sender: boolean;
    test_sender_address: string;
  };
  smtp: {
    host: string; port: number;
    host_source: 'env' | 'default'; port_source: 'env' | 'default';
    secure: boolean; require_tls: boolean;
    tls_mode: string; min_tls_version: string;
    user: string | null; password_set: boolean; configured: boolean;
  };
  from: {
    name: string; address: string | null; header: string | null;
    reply_to: string | null;
    name_source: string; address_source: string;
    mismatch: boolean; shared_test_sender: boolean;
  };
  notification_recipients: string[];
  environment: string;
  warnings: string[];
  last_test: {
    ok: boolean; at: string; by: string | null;
    recipients: string[]; message_id: string | null; error: string | null;
  } | null;
}
export interface TestEmailResult {
  ok: boolean;
  recipients: string[];
  message_id: string | null;
  response: string | null;
  error: string | null;
  skipped: boolean;
  attempts: number;
  sent_at?: string;
}
export const getEmailConfig = () => req<EmailConfig>('/settings/email');

// ── Data quality (READ ONLY) ────────────────────────────────────────────────
// Candidate duplicate pairs and records with no address. Nothing in this
// section writes: there is deliberately no merge, archive or edit call here,
// because real account data has to be verified before anything is merged.
export interface DuplicateSide {
  id: number;
  name: string;
  email: string | null;
  role: string;
  number: string | null;
  active: number;
  is_test: number;
  clients_linked: number;
  keys_held: number;
  active_custody: number;
  created_at: string | null;
}
export interface DuplicatePair {
  kind: 'staff_name' | 'staff_email' | 'ic_vendor_number' | 'ic_name' | 'customer_number';
  population: 'staff' | 'ic' | 'customer';
  reason: string;
  confidence: 'exact' | 'near';
  a: DuplicateSide;
  b: DuplicateSide;
}
export interface NoEmailRecord {
  id: number;
  name: string;
  role: string;
  population: 'staff' | 'ic' | 'customer';
  active: number;
  is_test: number;
  clients_linked: number;
  keys_held: number;
  active_custody: number;
  created_at: string | null;
}
export interface DataQualitySummary {
  pairs: number;
  exact: number;
  near: number;
  by_population: { staff: number; ic: number; customer: number };
  no_email: number;
  staff_total: number;
  ic_total: number;
}
export const getDuplicates = (population?: string, includeTest = false) =>
  req<{ pairs: DuplicatePair[]; total: number; summary: DataQualitySummary; read_only: true }>(
    `/data-quality/duplicates?${population ? `population=${population}&` : ''}include_test=${includeTest ? 1 : 0}`,
  );
export const getMissingEmail = (includeTest = false) =>
  req<{ records: NoEmailRecord[]; total: number; of_total: number; read_only: true }>(
    `/data-quality/missing-email?include_test=${includeTest ? 1 : 0}`,
  );
export const getDataQualitySummary = () => req<DataQualitySummary>('/data-quality/summary');
/** The review workbook. Two sheets: the candidate pairs and the missing addresses. */
export const downloadDataQualityWorkbook = async (includeTest = false) => {
  const res = await reqRaw(`/data-quality/export?include_test=${includeTest ? 1 : 0}`);
  if (!res.ok) throw new Error('Export failed');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `possible-duplicates-${new Date().toISOString().slice(0, 10)}.xlsx`;
  a.click();
  URL.revokeObjectURL(url);
};

// ── Test fixtures ───────────────────────────────────────────────────────────
export interface TestDataResult {
  ok: boolean;
  deleted?: { assignments: number; forms: number; audit: number };
  fixtures: {
    clients: { a: number; b: number; c: number };
    ic: number;
    staff: { amOne: number; amTwo: number; ccmOne: number; ccmTwo: number; noEmail: number };
    created: string[];
    existing: string[];
    /** Rewrites applied to an older fixture shape — normally empty. */
    migrated: string[];
  };
  real_customers: { before: number; after: number; unchanged: boolean };
  error?: string;
}
/** `confirm` must be the literal word RESET — the server checks it too. */
export const resetTestData = (confirm: string) =>
  req<TestDataResult>('/settings/test-data/reset', {
    method: 'POST', body: JSON.stringify({ confirm }),
  });
export const seedTestData = () =>
  req<TestDataResult>('/settings/test-data/seed', { method: 'POST', body: '{}' });
/**
 * Deliberately NOT routed through `req`: a failed test send answers 502 with
 * the diagnosis in the body, and `req` would collapse that into a thrown
 * string, losing the message ID, the attempt count and the skipped flag. The
 * whole point of this call is the detail.
 */
export const sendTestEmail = async (to?: string): Promise<TestEmailResult> => {
  const token = getToken();
  const res = await fetch(`${BASE}/settings/email/test`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(to ? { to } : {}),
  });
  const body = await res.json().catch(() => null);
  if (body && typeof body.ok === 'boolean') return body as TestEmailResult;
  // 400 (bad address), 403 (not admin), or a non-JSON response.
  return {
    ok: false, recipients: [], message_id: null, response: null,
    error: body?.error || `${res.status} ${res.statusText}`,
    skipped: false, attempts: 0,
  };
};
export const setCustodyDefaults = (due_days: number) =>
  req<{ due_days: number; example_due_at: string }>('/settings/custody-defaults', {
    method: 'PUT', body: JSON.stringify({ due_days }),
  });

// ── Key Forms ────────────────────────────────────────────────────────────────
export type FormEventType = 'checkin' | 'checkout' | 'transfer' | 'reassignment' | 'audit';
export type FormStatus =
  | 'draft' | 'sent' | 'signed' | 'unsigned'
  // Replaced by a newer form. Kept, never deleted — it may already have been
  // sent, and the document somebody was shown is itself a record.
  | 'superseded'
  | 'voided' | 'acknowledged_unsigned';

export interface KeyFormLine {
  account_id: number | null;
  client: string;
  bc_client_number: string | null;
  metal: number; card: number; fob: number; dispenser: number; office: number;
  subtotal: number;
}

export type LinkState = 'signed' | 'awaiting' | 'expiring_soon' | 'expired';
export type LinkStateCounts = Record<LinkState, number>;

export interface KeyFormDoc {
  id: number;
  form_no: string;
  voided_at?: string | null;
  voided_by?: string | null;
  void_reason?: string | null;
  acknowledged_at?: string | null;
  acknowledged_by?: string | null;
  acknowledge_reason?: string | null;
  event_type: FormEventType;
  event_label: string;
  /**
   * What the document asserts. 'holdings' = "I currently hold the following";
   * 'return_receipt' = "I have returned/transferred the keys listed".
   * A transfer produces one of each, so this is not a function of event_type.
   */
  doc_kind: 'holdings' | 'return_receipt';
  doc_title: string;
  table_heading: string;
  total_label: string;
  /** transaction = one event's keys at one client; full = audit, every client; client = audit, one client. */
  form_coverage: 'transaction' | 'full' | 'client';
  ack_variant: 'received' | 'held' | 'returned' | 'transferred';
  /** Past the 12-month retention window and not tied to open custody. */
  archived: boolean;
  /** The latest email for this form and what became of it; null = never emailed. */
  delivery: import('../components/DeliveryBadge').DeliveryStatus | null;
  /** How many keys the receipt covers; 0 on a holdings statement. */
  returned_keys: number;
  holder_name: string;
  holder_type: 'employee' | 'ic';
  holder_role: string | null;
  holder_email: string | null;
  clients_covered: number;
  total_keys: number;
  status: FormStatus;
  generated_at: string;
  generated_by: string | null;
  sent_to: string[];
  last_sent_at: string | null;
  send_count: number;
  send_error: string | null;
  signed_at: string | null;
  signature_typed_name: string | null;
  /**
   * The signature link's lifecycle, evaluated server-side at read time.
   * null when the form has left the signature cycle (voided, acknowledged,
   * superseded).
   */
  link_state: LinkState | null;
  link_expires_at: string | null;
  /** Automatic renewals so far; the link stops renewing at link_max_renewals. */
  link_renewals: number;
  link_max_renewals: number;
  link_renewed_at: string | null;
  /** Set when the renewal cap stopped the cycle — needs manual attention. */
  link_exhausted_at: string | null;
  has_pdf: boolean;
  no_email: boolean;
  counterparty_name: string | null;
  clients: KeyFormLine[];
  event_note: string | null;
  /** Which holder position this form states — a hash of the snapshot. */
  data_version?: string | null;
  supersedes?: number | null;
  superseded_by?: number | null;
  /** The replacement's number, e.g. "KF-00081". */
  superseded_by_form_no?: string | null;
  superseded_at?: string | null;
}

export const getKeyFormDocs = (params: Record<string, string>) =>
  req<{
    forms: KeyFormDoc[]; total: number; page: number; limit: number; failed_count: number;
    link_counts: LinkStateCounts; archived_count: number;
  }>(
    `/key-forms?${new URLSearchParams(params)}`
  );

/** The clients a holder has keys at now — for the client-by-client picker. */
export const getHolderFormClients = (holder: string, type: 'employee' | 'ic') =>
  req<{ clients: { account_id: number; client: string; bc_client_number: string | null; keys: number }[] }>(
    `/key-forms/holder-clients?${new URLSearchParams({ holder, holder_type: type })}`,
  );

/** The filtered Key Forms list — every matching row, not just the page — as Excel. */
export const exportKeyFormDocs = async (params: Record<string, string>) => {
  const res = await reqRaw(`/key-forms/export?${new URLSearchParams(params)}`);
  if (!res.ok) throw new Error('Could not export');
  await saveResponseAsFile(res, `CityWide-KeyForms-${new Date().toISOString().slice(0, 10)}.xlsx`);
};

/** Replay every form whose last send failed — the post-fix drain. */
export const retryFailedKeyForms = () =>
  req<{
    queued: number; attempted: number; sent: number; failed: number;
    remaining: number; stopped_early: boolean;
    results: { id: number; form_no: string | null; ok: boolean; error?: string | null }[];
  }>('/key-forms/retry-failed', { method: 'POST', body: '{}' });

/** One form per holder, each carrying that person's CURRENT state. */
export const generateKeyFormDocs = (
  holders: { name: string; type: 'employee' | 'ic'; email?: string | null }[],
  /** Full picture (default) or one form per selected client. */
  opts: { coverage?: 'full' | 'client'; account_ids?: number[] } = {},
) =>
  // `skipped` names holders with no keys on record. A holdings form states a
  // position and cannot be built without one, so they are reported rather than
  // issued as a blank — see the 409 when NOBODY in the selection has keys.
  req<{ forms: KeyFormDoc[]; count: number; skipped: string[] }>('/key-forms/generate', {
    method: 'POST', body: JSON.stringify({ holders, ...opts }),
  });

/** Send or resend. `to` routes a copy anywhere during an audit. */
export const sendKeyFormDoc = (id: number, to?: string | null) =>
  req<{ ok: boolean; recipients: string[]; error: string | null; form: KeyFormDoc }>(
    `/key-forms/${id}/send`, { method: 'POST', body: JSON.stringify({ to: to || null }) },
  );

export const bulkSendKeyFormDocs = (ids: number[], to?: string | null) =>
  req<{ sent: number; failed: number; results: { id: number; ok: boolean; error?: string | null }[] }>(
    '/key-forms/bulk-send', { method: 'POST', body: JSON.stringify({ ids, to: to || null }) },
  );

/** A fresh form at the CURRENT position; the old one is kept, superseded. */
/**
 * Regenerate & resend EXPIRED forms: same holder, client and key lines, a
 * fresh link, sent to the same recipient; each old form is kept, superseded.
 */
export const regenerateResendKeyForms = (ids: number[]) =>
  req<{
    regenerated: number; sent: number;
    results: ({ ok: true; old_form_no: string; new_form_no: string; sent: boolean; recipients: string[]; error?: string | null }
      | { ok: false; old_form_no: string | null; reason: string })[];
  }>('/key-forms/regenerate-resend', { method: 'POST', body: JSON.stringify({ ids }) });

export const regenerateKeyForm = (id: number) =>
  req<{ form: KeyFormDoc; superseded: KeyFormDoc }>(
    `/key-forms/${id}/regenerate`, { method: 'POST', body: '{}' },
  );

export const downloadKeyFormDocPdf = async (id: number, formNo: string) => {
  const res = await reqRaw(`/key-forms/${id}/pdf`);
  if (!res.ok) throw new Error('Could not download the PDF');
  await saveResponseAsFile(res, `${formNo}.pdf`);
};

/** Public — the tokenized signature page. */
export const getKeyFormDocByToken = (token: string) =>
  fetch(`${API_ORIGIN}/api/key-forms/token/${token}`).then((r) => r.json());

export const signKeyFormDoc = (token: string, signature_data: string, typed_name: string) =>
  fetch(`${API_ORIGIN}/api/key-forms/token/${token}/sign`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ signature_data, typed_name }),
  }).then((r) => r.json());

/** Save an address onto the person's staff/IC record so the gap closes for good. */
export const saveHolderEmail = (data: {
  holder_type: 'employee' | 'ic'; holder_id: number; email: string;
}) =>
  req<{ success: true; name: string; email: string }>('/assignments/holder-email', {
    method: 'POST', body: JSON.stringify(data),
  });

/** In-person (wet) signature captured on a device at handover. */
export const signInPerson = (id: number, signature_data: string, kind: 'checkout' | 'checkin' = 'checkout') =>
  req<{
    success: true; signed_at: string; witnessed_by: string;
    pdf: string | null; pdf_error: string | null;
    assignment: Assignment; email: MailOutcome;
  }>(`/assignments/${id}/sign-in-person`, {
    method: 'POST', body: JSON.stringify({ signature_data, kind }),
  });

export interface SignatureGaps {
  no_email: number;
  send_failed: number;
  awaiting: number;
  needs_attention: number;
  total_missing: number;
  staff_without_email: number;
}
export const getSignatureGaps = () => req<SignatureGaps>('/assignments/signature-gaps');

// Read-only review list: custody entries likely recorded with the buttons
// reversed. Nothing on the server changes when this is fetched.
export interface BackwardsAudit {
  generated_at: string;
  returns_logged_as_issues: {
    record_id: number; holder: string; client: string; keys: string; date: string;
    recorded_by: string | null; status_now: string;
    already_open: { record_id: number; since: string; keys: string; recorded_by: string | null };
  }[];
  holdings_likely_returned: {
    holder: string; client: string; open_keys: string; role_keys: string | null;
    excess: string | null; reason: string;
    records: { record_id: number; date: string; keys: string; recorded_by: string | null }[];
  }[];
  first_time_records: {
    record_id: number; holder: string; client: string; keys: string; date: string; recorded_by: string | null;
  }[];
}
export const getBackwardsAudit = (includeTest = false) =>
  req<BackwardsAudit>(`/assignments/backwards-audit${includeTest ? '?include_test=1' : ''}`);
/**
 * Check-in takes two shapes against one endpoint:
 *  • `id` names an OPEN record — the normal return.
 *  • no `id` sends the whole entry, and the server reconciles it: with nothing
 *    on file it creates and closes the record in one step, so a return is never
 *    refused just because the check-OUT was never captured.
 */
export const checkin = (data: {
  id?: number;
  keys?: { type: KeyTypeKey; qty: number }[];
  condition_on_return?: string;
  notes?: string | null;
  on_behalf?: boolean;
  /** Manual-entry fields — required when `id` is absent. */
  holder?: string;
  holder_email?: string | null;
  holder_type?: 'employee' | 'ic';
  holder_id?: number | null;
  account_id?: number;
  returned_at?: string | null;
  sign_mode?: 'in_person' | 'email';
}) =>
  req<{
    success: true; partial: boolean; still_out: KeyLine[]; assignment: Assignment;
    signoff_link: string | null; email: MailOutcome;
    reconciled?: boolean; key_form?: KeyFormDoc | null;
  }>('/assignments/checkin', { method: 'POST', body: JSON.stringify(data) });

// ── Corrections ─────────────────────────────────────────────────────────────
export const CORRECTION_MIN_REASON = 10;
export interface CorrectionCounts {
  overdue: number;
  awaiting_signature: number;
  voided: number;
  acknowledged_unsigned: number;
}
export const getCorrectionCounts = () =>
  req<CorrectionCounts>('/assignments/correction-counts');

export const voidAssignment = (id: number, reason: string, notify_holder = false) =>
  req<{ ok: true; link_invalidated: boolean; notice: MailOutcome | null }>(
    `/assignments/${id}/void`, { method: 'POST', body: JSON.stringify({ reason, notify_holder }) },
  );
export const acknowledgeAssignment = (id: number, reason: string) =>
  req<{ ok: true }>(`/assignments/${id}/acknowledge`, {
    method: 'POST', body: JSON.stringify({ reason }),
  });
export const bulkCorrectAssignments = (
  action: 'void' | 'acknowledge', ids: number[], reason: string,
) =>
  req<{ ok: true; applied: number; skipped: { id: number; why: string }[] }>(
    '/assignments/bulk-correct', { method: 'POST', body: JSON.stringify({ action, ids, reason }) },
  );

export const voidKeyFormDoc = (id: number, reason: string) =>
  req<{ ok: true; form: KeyFormDoc }>(`/key-forms/${id}/void`, {
    method: 'POST', body: JSON.stringify({ reason }),
  });
export const acknowledgeKeyFormDoc = (id: number, reason: string) =>
  req<{ ok: true; form: KeyFormDoc }>(`/key-forms/${id}/acknowledge`, {
    method: 'POST', body: JSON.stringify({ reason }),
  });
export const bulkCorrectKeyForms = (
  action: 'void' | 'acknowledge', ids: number[], reason: string,
) =>
  req<{ ok: true; applied: number; skipped: { id: number; why: string }[] }>(
    '/key-forms/bulk-correct', { method: 'POST', body: JSON.stringify({ action, ids, reason }) },
  );

export type SignoffKind = 'checkout' | 'checkin';

export const resendSignoff = (id: number, kind?: SignoffKind) =>
  req<{ success: true; kind: SignoffKind; signoff_link: string; email: MailOutcome }>(
    `/assignments/${id}/resend-signoff`, { method: 'POST', body: JSON.stringify({ kind }) }
  );
export const downloadReceipt = async (id: number, kind: SignoffKind = 'checkout') => {
  const res = await reqRaw(`/assignments/${id}/receipt?kind=${kind}`);
  await saveResponseAsFile(res, `CityWide-KeyReceipt-${kind}-${id}.pdf`);
};

// ── Person-to-person transfer ───────────────────────────────────────────────
export interface CurrentHolder {
  holder: string;
  holder_type: 'employee' | 'ic' | null;
  holder_email: string | null;
  holder_id: number | null;
  assignments: number;
  keys: KeyLine[];
  total_keys: number;
}
export const getCurrentHolders = (accountId: number) =>
  req<{ holders: CurrentHolder[] }>(`/assignments/current-holders?account_id=${accountId}`);

export const getTransferable = (accountId: number, holder: string) =>
  req<{
    account: { id: number; name: string; bc_number: string | null };
    holder: string;
    holder_type: 'employee' | 'ic' | null;
    holder_email: string | null;
    keys: KeyLine[];
    total_keys: number;
    assignments: Assignment[];
  }>(`/assignments/transferable?account_id=${accountId}&holder=${encodeURIComponent(holder)}`);

export interface TransferResult {
  success: true;
  transfer_id: string;
  from: { record_id: number; all_record_ids: number[]; holder: string; signoff_link: string; assignment: Assignment };
  to: { record_id: number; holder: string; signoff_link: string; assignment: Assignment };
  keys: KeyLine[];
  total_keys: number;
  signatures: TransferSignatures;
  email: { from: MailOutcome; to: MailOutcome; cara?: string };
}
/** A transfer moves the physical keys, the account assignment, or both. */
export type TransferMode = 'keys' | 'accounts' | 'both';

export const transferKeys = (data: {
  account_id: number;
  mode?: TransferMode;
  /** Which manager column moves, for the account half. */
  account_role?: 'am' | 'ccm';
  from_holder: string;
  to_holder: string;
  to_holder_type: 'employee' | 'ic';
  to_holder_id?: number | null;
  to_holder_email?: string | null;
  keys: { type: KeyTypeKey; qty: number }[];
  due_at?: string | null;
  notes?: string | null;
  /** 'in_person' suppresses the RECEIVER's email — they sign on the device. */
  sign_mode?: 'in_person' | 'email';
}) => req<TransferResult & {
  mode: TransferMode;
  account_moved: { role: 'am' | 'ccm'; from: string | null; to: string } | null;
  key_forms: { from: KeyFormDoc | null; to: KeyFormDoc | null };
}>('/assignments/transfer', { method: 'POST', body: JSON.stringify(data) });

// ── Custody Report ──────────────────────────────────────────────────────────
export interface CustodyReportFilters {
  date_from?: string;
  date_to?: string;
  holder?: string;
  client?: string;
  holder_type?: 'all' | 'employee' | 'ic';
  status?: 'all' | 'active' | 'returned' | 'overdue';
  signature?: 'all' | 'signed' | 'awaiting' | 'missing' | 'unresolvable';
}
export interface CustodyReportRow {
  id: number;
  holder: string;
  holder_type: 'employee' | 'ic' | null;
  holder_type_label: string;
  client: string;
  bc_number: string | null;
  keys: KeyLine[];
  keys_summary: string;
  total_keys: number;
  checked_out_at: string | null;
  due_at: string | null;
  returned_at: string | null;
  status: 'checked_out' | 'returned';
  overdue: boolean;
  status_label: string;
  signed_out_at: string | null;
  signed_in_at: string | null;
  signature_status: 'signed' | 'partial' | 'awaiting';
  signature_label: string;
  recorded_by: string | null;
  transfer_id: string | null;
  transfer_role: 'from' | 'to' | null;
  linked_assignment_id: number | null;
  return_reason: string | null;
}
export interface CustodyReportSummary {
  total: number;
  currently_out: number;
  overdue: number;
  awaiting_signature: number;
  no_email: number;
  send_failed: number;
  needs_follow_up: number;
  total_keys_out: number;
}

const custodyQuery = (f: CustodyReportFilters): string => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) {
    if (v !== undefined && v !== null && v !== '' && v !== 'all') p.set(k, String(v));
  }
  const q = p.toString();
  return q ? `?${q}` : '';
};

export const getCustodyReport = (f: CustodyReportFilters) =>
  req<{ rows: CustodyReportRow[]; summary: CustodyReportSummary; description: string }>(
    `/exports/custody-report${custodyQuery(f)}`
  );

export const exportCustodyReport = async (f: CustodyReportFilters, format: 'xlsx' | 'pdf') => {
  const q = custodyQuery({ ...f });
  const res = await reqRaw(`/exports/custody-report/download${q ? `${q}&` : '?'}format=${format}`);
  await saveResponseAsFile(res, `CityWide-CustodyReport.${format}`);
};

// ── Custody notification recipient (Settings) ───────────────────────────────
export interface CustodyNotificationSetting {
  value: string;
  effective: string[];
  source: 'settings' | 'environment' | 'default';
  updated_at: string | null;
  updated_by: string | null;
}
export const getCustodyNotification = () =>
  req<CustodyNotificationSetting>('/settings/custody-notification');
export const setCustodyNotification = (value: string) =>
  req<CustodyNotificationSetting & { success: true }>('/settings/custody-notification', {
    method: 'PUT', body: JSON.stringify({ value }),
  });

// Public sign-off portal (no JWT — the 5-day token is the credential)
export interface SignoffView {
  id: number;
  action: 'checkout' | 'checkin' | 'established';
  holder: string;
  holder_type: 'employee' | 'ic';
  client: string;
  bc_number: string | null;
  keys: KeyLine[];
  total_keys: number;
  checked_out_at: string;
  due_at: string | null;
  returned_at: string | null;
  condition_on_return: string | null;
  recorded_by: string | null;
  signed_at: string | null;
  status: string;
  is_transfer: boolean;
  transfer_counterparty: string | null;
  /** Opening balances: the approximate date the holder has had the keys. */
  held_since: string | null;
  /** Set when ONE acknowledgement covers several clients (bulk rollout). */
  sites: { assignment_id: number; client: string; bc_number: string | null; keys: KeyLine[] }[] | null;
}
export const getSignoffByToken = (token: string) =>
  fetch(`${API_ORIGIN}/api/signoff/${token}`).then((r) => r.json());
// Both factors travel together: the drawn mark and the typed name that ties it
// to the person the keys are recorded against.
export const submitSignoff = (token: string, signature_data: string, typed_name: string) =>
  fetch(`${API_ORIGIN}/api/signoff/${token}/sign`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ signature_data, typed_name }),
  }).then((r) => r.json());

// Vault
export const getVault = () => req<any[]>('/vault');
export const revealCode = (id: number, type: 'door' | 'alarm' | 'door_access') =>
  req<{ code: string }>(`/vault/reveal/${id}`, { method: 'POST', body: JSON.stringify({ type }) });
export const addVaultCode = (data: any) =>
  req<any>('/vault', { method: 'POST', body: JSON.stringify(data) });

// Audit
export const getAudit = (params?: Record<string, string>) => {
  const q = params ? '?' + new URLSearchParams(params).toString() : '';
  return req<{ logs: any[]; total: number }>(`/audit${q}`);
};

// Unified CW staff roster (managers + field crew). Key aggregates are computed
// server-side by resolving each person's holdings against the live source data.
export interface StaffMember {
  id: number;
  name: string;
  role_category: 'manager' | 'crew' | 'both';
  manager_type: 'account_manager' | 'ccm' | 'both' | null;
  role_label: string;
  email: string | null;
  phone: string | null;
  active: number;
  login_manager_id: number | null;
  created_at: string;
  keys_metal: number;
  keys_card: number;
  keys_fob: number;
  keys_dispenser: number;
  keys_other: number;
  total_keys_held: number;
  accounts_assigned: number;
}
export interface StaffDetail extends StaffMember {
  holdings: any[];
  accounts: any[];
}
export const getStaff = (opts?: { category?: 'all' | 'managers' | 'crew'; includeInactive?: boolean; includeTest?: boolean }) => {
  const p = new URLSearchParams();
  if (opts?.category && opts.category !== 'all') p.set('category', opts.category);
  if (opts?.includeInactive) p.set('include_inactive', '1');
  if (opts?.includeTest) p.set('include_test', '1');
  const q = p.toString();
  return req<StaffMember[]>(`/staff${q ? `?${q}` : ''}`);
};
export const getStaffMember = (id: number) =>
  req<{ staff: StaffDetail }>(`/staff/${id}`);
export const updateStaffMember = (id: number, data: Partial<StaffMember>) =>
  req<{ staff: StaffDetail }>(`/staff/${id}`, { method: 'PATCH', body: JSON.stringify(data) });

// ── Downloads ────────────────────────────────────────────────────────────────
// Save a fetch Response body as a file, preferring the server-provided
// Content-Disposition filename (so the CityWide-… naming is authoritative).
async function saveResponseAsFile(res: Response, fallback: string): Promise<void> {
  if (!res.ok) {
    const e = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(e.error || 'Export failed');
  }
  const cd = res.headers.get('Content-Disposition') || '';
  const match = /filename="?([^"]+)"?/.exec(cd);
  const name = match?.[1] || fallback;
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

// Per-employee export (Excel or one-page branded PDF).
export const exportEmployee = async (id: number, format: 'xlsx' | 'pdf') => {
  const res = await reqRaw(`/staff/${id}/export?format=${format}`);
  await saveResponseAsFile(res, `CityWide-Employee-${id}.${format}`);
};

// Full or current-tab registry export (xlsx primary, or csv).
export interface RegistryExportOpts {
  scope: 'current' | 'all';
  tab: string;
  format: 'xlsx' | 'csv';
  search?: string;
  includeArchived?: boolean;
  /** "Export selected" — exactly these account ids. */
  ids?: number[];
  /** Test fixtures are left out unless this is ticked. */
  includeTest?: boolean;
}
export const exportRegistry = async (opts: RegistryExportOpts) => {
  const res = await reqRaw('/exports/registry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(opts),
  });
  await saveResponseAsFile(res, `CityWide-KeyRegistry-${opts.scope}.${opts.format}`);
};

// Key sign-off forms (in-person e-signatures — employees + contractors).
export interface KeyForm {
  id: number;
  party_type: 'employee' | 'contractor';
  action: 'receive' | 'return';
  person_name: string;
  person_id: number | null;
  person_email: string | null;
  account_names: string[];
  key_details: string | null;
  notes: string | null;
  signature_hash: string;
  signed_at: string;
  collected_by: string | null;
  created_at: string;
}
export interface KeyFormFull extends KeyForm {
  signature_data: string;
}
export const getKeyForms = (params?: Record<string, string>) => {
  const q = params ? '?' + new URLSearchParams(params).toString() : '';
  return req<{ forms: KeyForm[] }>(`/forms${q}`);
};
export const getKeyForm = (id: number) => req<{ form: KeyFormFull }>(`/forms/${id}`);
export const createKeyForm = (data: {
  party_type: 'employee' | 'contractor';
  action: 'receive' | 'return';
  person_name: string;
  person_id?: number | null;
  person_email?: string | null;
  account_names?: string[];
  key_details?: string | null;
  notes?: string | null;
  signature_data: string;
}) => req<{ form: KeyForm }>('/forms', { method: 'POST', body: JSON.stringify(data) });

// Reports
export const getOverdue = () => req<any[]>('/reports/overdue');
export const sendOutlookAlert = (to?: string) =>
  req<any>('/reports/outlook', { method: 'POST', body: JSON.stringify({ to }) });
export const sendTeamsAlert = () =>
  req<any>('/reports/teams', { method: 'POST', body: JSON.stringify({}) });

export const downloadExcel = async () => {
  const res = await reqRaw('/reports/excel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  if (!res.ok) throw new Error('Export failed');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `CityWide_KeyReport_${new Date().toISOString().slice(0, 10)}.xlsx`;
  a.click();
  URL.revokeObjectURL(url);
};

// Claude
export interface AiQueueItem {
  id: number;
  question: string;
  status: 'pending' | 'answered' | 'failed';
  answer: string | null;
  created_at: string;
  answered_at: string | null;
}
export type AskResult =
  | { response: string }
  | { queued: true; id: number; question: string; status: 'pending' };

export const askClaude = (message: string, history: any[]) =>
  req<AskResult>('/claude', { method: 'POST', body: JSON.stringify({ message, history }) });

export const getAiQueue = () =>
  req<{ queue: AiQueueItem[]; pending: number }>('/claude/queue');

// Import — routed through reqRaw so the 401 guard applies identically
// ── Bulk selection ───────────────────────────────────────────────────────────
/** The minimal shape the selection toolbar needs to decide which bulk actions
 *  are legal. Never the full row — and never a code of any kind. */
export interface AccountIdItem {
  id: number;
  ic_company_name: string;
  record_type: string | null;
  account_manager: string | null;
  ccm_manager: string | null;
  archived: number;
  pending_handover: number;
}

/** Every id matching the CURRENT filter — powers "Select all N matching". */
export const getAccountIds = (params: Record<string, string>) =>
  req<{ ids: number[]; items: AccountIdItem[]; total: number }>(
    `/accounts/ids?${new URLSearchParams(params)}`
  );

/** Archive N records in one transaction. Rows holding checked-out keys are
 *  refused individually and named back. Requires the can_delete gate. */
export const bulkArchiveAccounts = (ids: number[]) =>
  req<{
    archived: number; archivedNames: string[];
    blocked: { id: number; name: string; reason?: 'checked_out' | 'test_fixture' }[];
    alreadyArchived: number; notFound: number;
  }>('/accounts/bulk-archive', { method: 'POST', body: JSON.stringify({ ids }) });

export const previewImport = async (file: File) => {
  const fd = new FormData();
  fd.append('file', file);
  const res = await reqRaw('/accounts/import', { method: 'POST', body: fd });
  if (!res.ok) {
    const e = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(e.error || 'Import failed');
  }
  // The uploader handles three sheet shapes. The two email backfills come back
  // tagged with `kind` and a DRY-RUN preview instead of the valid/warnings/
  // errors triple the customer registry sheet returns.
  return res.json() as Promise<ImportPreview>;
};

export type EmailImportKind = 'staff-emails' | 'ic-emails';

export interface HeaderReport {
  recognized: { header: string; field: string }[];
  unrecognized: string[];
  ignoredByDesign: string[];
}

export interface StaffEmailPreview {
  totalRows: number;
  matchedUpdated: { name: string; email: string }[];
  matchedAlreadyHadEmail: { name: string; existing: string; incoming: string }[];
  created: { name: string; email: string; role_category: string; manager_type: string }[];
  ambiguous: { name: string; ids: number[] }[];
  invalidEmail: { row: number; name: string; value: string }[];
  remainingWithoutEmail: { id: number; name: string; role_category: string }[];
  fieldFills: Record<string, number>;
}

export interface IcEmailPreview {
  totalRows: number;
  matchedUpdated: { vendor: string; dba: string; contact: string; email: string }[];
  matchedAlreadyPopulated: { vendor: string; dba: string }[];
  created: { vendor: string; dba: string; contact: string; email: string }[];
  missingEmail: { row: number; dba: string; vendor: string }[];
  missingVendorNo: { row: number; dba: string; email: string }[];
  invalidEmail: { row: number; dba: string; value: string }[];
  duplicateVendorNos: { vendor: string; count: number }[];
  vendorPadded: { row: number; dba: string; vendor: string }[];
  fieldFills: Record<string, number>;
}

export interface IcResolution {
  totalCustomers: number;
  resolved: number;
  unresolvedNoVendorNo: number;
  unresolvedNoMatchingIc: number;
  unresolvedIcHasNoEmail: number;
  samples: { customer: string; bc_vendor_number: string; reason: string }[];
}

export type ImportPreview =
  | { kind?: undefined; valid: any[]; warnings: any[]; errors: any[]; total: number;
      unmappedHeaders?: string[]; fieldCollisions?: { field: string; headers: string[] }[] }
  | { kind: 'staff-emails'; sheet: string; rows: any[]; headers: HeaderReport; preview: StaffEmailPreview }
  | { kind: 'ic-emails'; sheet: string; rows: any[]; headers: HeaderReport; preview: IcEmailPreview; resolutionBefore: IcResolution };

export const confirmImport = (rows: any[], mode?: 'insert' | 'upsert') =>
  req<{ inserted: number; updated?: number; skipped: number; errors?: any[] }>('/accounts/import/confirm', {
    method: 'POST', body: JSON.stringify({ rows, mode }),
  });

/** Apply an email backfill. Idempotent — only ever fills blanks. */
export const confirmEmailImport = (kind: EmailImportKind, rows: any[]) =>
  req<{ kind: EmailImportKind; report: any; resolution?: IcResolution }>(
    '/accounts/import/emails/confirm',
    { method: 'POST', body: JSON.stringify({ kind, rows }) },
  );

export const downloadImportTemplate = async () => {
  const res = await reqRaw('/accounts/import/template');
  if (!res.ok) throw new Error('Template download failed');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'CityWide_IC_Import_Template.xlsx';
  a.click();
  URL.revokeObjectURL(url);
};

// Contractors
export const getContractors = () => req<any[]>('/contractors');
export const inviteContractor = (data: any) =>
  req<any>('/contractors/invite', { method: 'POST', body: JSON.stringify(data) });

/** One IC record as the invite modal's lookup returns it. */
export interface IcMatch {
  id: number;
  /** Best default for "Contractor Name": the named contact, else the company. */
  name: string;
  company: string;
  contact: string | null;
  email: string | null;
  bc_vendor_number: string | null;
}
/**
 * Bidirectional IC lookup for the invite modal: a vendor number resolves to at
 * most one record, a name to several. Either direction fills the other fields.
 */
export const icLookup = (by: 'vendor' | 'name', value: string) =>
  req<{ matches: IcMatch[]; by: 'vendor' | 'name' | null }>(
    `/contractors/ic-lookup?${by}=${encodeURIComponent(value)}`
  );
// These two are public (no JWT) — contractor portal routes
export const getContractorByToken = (token: string) =>
  fetch(`${API_ORIGIN}/api/contractor/${token}`).then((r) => r.json());
export const signContractor = (token: string, signature_data: string) =>
  fetch(`${API_ORIGIN}/api/contractor/${token}/sign`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ signature_data }),
  }).then((r) => r.json());

// ── Bulk manager reassignment ───────────────────────────────────────────────
export interface ReassignClient {
  id: number;
  name: string;
  bc_client_number: string | null;
  keys: { type: string; label: string; qty: number }[];
  total_keys: number;
  pending_handover: boolean;
}
export interface ReassignTarget {
  id: number;
  name: string;
  manager_type: string;
  email: string | null;
  clients_managed: number;
}
export interface ReassignablePayload {
  source: { id: number; name: string; manager_type: string; email: string | null };
  role: 'am' | 'ccm';
  role_label: string;
  clients: ReassignClient[];
  targets: ReassignTarget[];
  summary: { clients: number; keys: number; key_types: number };
}
export const getReassignable = (staffId: number, role: 'am' | 'ccm') =>
  req<ReassignablePayload>(`/managers/${staffId}/reassignable?role=${role}`);

export const reassignManager = (data: {
  fromId: number;
  toId: number;
  clientIds: number[];
  role: 'am' | 'ccm';
  sendHandover: boolean;
}) =>
  req<{
    success: true; audit_id: number; from: string; to: string; role: 'am' | 'ccm';
    totalClients: number; totalKeys: number; keyTypesAffected: string[];
    pending_handover: boolean; email: MailOutcome | null;
  }>('/managers/reassign', { method: 'POST', body: JSON.stringify(data) });

export const undoReassignment = (auditId: number) =>
  req<{ success: true; restored: number; skipped: number; message: string }>(
    `/managers/reassign/${auditId}/undo`, { method: 'POST' }
  );

export interface PendingHandover {
  id: number;
  ic_company_name: string;
  bc_client_number: string | null;
  pending_handover_from: string | null;
  pending_handover_to: string | null;
  pending_handover_role: string | null;
  pending_handover_at: string | null;
}
export const getPendingHandovers = () =>
  req<{ pending: PendingHandover[]; count: number }>('/managers/handover/pending');

/** Set the AM or CCM on every selected client directly — one transaction, audited per client. */
export const bulkSetManager = (role: 'am' | 'ccm', staffId: number, accountIds: number[]) =>
  req<{
    success: true; role: 'am' | 'ccm'; to: string; changed: number; unchanged: number;
    clients: { id: number; name: string; old: string | null; new: string }[];
  }>('/managers/bulk-set', { method: 'POST', body: JSON.stringify({ role, staffId, accountIds }) });

export const confirmHandover = (clientIds: number[]) =>
  req<{ success: true; confirmed: number }>('/managers/handover/confirm', {
    method: 'POST', body: JSON.stringify({ clientIds }),
  });


// ── Manage Users (Owner and Admin) ───────────────────────────────────────────
// No password ever appears here: an invited user sets their own through a
// one-time emailed link.
export type UserRole = 'owner' | 'admin' | 'manager';
export interface AppUser {
  id: number; name: string; email: string; role: UserRole;
  status: 'active' | 'invited' | 'disabled';
  can_delete: boolean; invited_by: string | null; invited_at: string | null;
  invite_expires_at: string | null; last_login_at: string | null;
  disabled_at: string | null; disabled_by: string | null; is_test: boolean;
  invite_delivery: import('../components/DeliveryBadge').DeliveryStatus | null;
}
type InviteMail = { ok: boolean; recipients: string[]; error: string | null; message_id: string | null };
export const getUsers = () => req<{ users: AppUser[] }>('/users');
export const inviteAppUser = (data: { name: string; email: string; role: UserRole }) =>
  req<{ user: AppUser; invite_email: InviteMail }>('/users', { method: 'POST', body: JSON.stringify(data) });
export const resendAppUserInvite = (id: number) =>
  req<{ user: AppUser; invite_email: InviteMail }>(`/users/${id}/resend-invite`, { method: 'POST', body: '{}' });
/** The current one-time invite link (audit-logged on the server). */
export const copyAppUserInviteLink = (id: number) =>
  req<{ link: string; expires_at: string }>(`/users/${id}/invite-link`, { method: 'POST', body: '{}' });
export const setAppUserRole = (id: number, role: UserRole) =>
  req<{ user: AppUser }>(`/users/${id}/role`, { method: 'PATCH', body: JSON.stringify({ role }) });
export const setAppUserDisabled = (id: number, disabled: boolean) =>
  req<{ user: AppUser }>(`/users/${id}/${disabled ? 'disable' : 'enable'}`, { method: 'POST', body: '{}' });

/** Public — the set-password page reached from an invite email. */
export const getInvite = (token: string) =>
  fetch(`${API_ORIGIN}/api/auth/invite/${token}`).then(async (r) => ({ status: r.status, body: await r.json() }));
export const acceptInvite = (token: string, password: string) =>
  fetch(`${API_ORIGIN}/api/auth/invite/${token}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
