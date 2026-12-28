import DeliveryBadge from './DeliveryBadge';
import { downloadReceipt, resendSignoff, type Assignment, type SignoffKind } from '../lib/api';
import { useState } from 'react';

// ── Custody tables (Checked Out / Checked In registry tabs) ─────────────────
// Sorting is server-side (the API exposes the same sortable columns) so it
// spans the whole result set, not just the page on screen.

export type SortState = { key: string; dir: 'asc' | 'desc' };

// Timestamps arrive as ISO strings from new rows and as SQLite 'YYYY-MM-DD
// HH:MM:SS' (UTC, no zone) from older ones. Normalize both; a bare date
// (due_at) is read at midday UTC so it never slips a day in local time.
const hasZone = (s: string) => /[Tt]/.test(s) || /[Zz]$/.test(s) || /[+-]\d{2}:?\d{2}$/.test(s);
const parseStamp = (iso: string | null): Date | null => {
  if (!iso) return null;
  const d = new Date(hasZone(iso) ? iso : `${iso.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
};
const fmtDateTime = (iso: string | null): string => {
  const d = parseStamp(iso);
  if (!d) return iso || '—';
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
};
const fmtDate = (iso: string | null): string => {
  if (!iso) return '—';
  const d = hasZone(iso) ? parseStamp(iso) : parseStamp(`${iso}T12:00:00Z`);
  if (!d) return iso;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
};

const CONDITION_LABEL: Record<string, string> = {
  good: 'Good', damaged: 'Damaged', missing_copy: 'Missing copy',
};

function HolderTypeBadge({ type }: { type: 'employee' | 'ic' | null }) {
  if (type === 'ic') {
    return <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium border border-[#C0272D] text-[#C0272D]">IC</span>;
  }
  if (type === 'employee') {
    return <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-[#1a1a1a] text-white">Employee</span>;
  }
  return <span className="text-gray-300">—</span>;
}

/** Key type + qty chips — the visible proof a transaction carried several types. */
function KeyChips({ a }: { a: Assignment }) {
  if (!a.keys.length) {
    return <span className="text-xs text-gray-500 italic">{a.keys_summary || '—'}</span>;
  }
  return (
    <span className="inline-flex flex-wrap gap-1">
      {a.keys.map((k) => (
        <span key={k.type} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#f0f0ee] border border-cw-border text-[11px] text-[#1a1a1a] whitespace-nowrap">
          {k.label}
          <span className="font-bold text-[#C0272D]">×{k.qty}</span>
        </span>
      ))}
    </span>
  );
}

function StatusPill({ overdue, voided }: { overdue: boolean; voided?: boolean }) {
  // A voided record is not overdue and not on time — it should not exist.
  if (voided) {
    return (
      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold whitespace-nowrap bg-[#eeeeec] text-[#6b6b68] border border-[#d5d5d1] line-through">
        Voided
      </span>
    );
  }
  return overdue
    ? <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold whitespace-nowrap bg-[#fbeaea] text-[#C0272D] border border-[#f0c9cb]">Overdue</span>
    : <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium whitespace-nowrap bg-[#eaf5ec] text-[#2d7a3a] border border-[#c9e4d0]">On time</span>;
}

/**
 * Signature state for ONE direction. The colour carries the meaning:
 *   green — signed (with the receipt download)
 *   amber — awaiting: a link is out and may still come back
 *   RED   — no email on file, or the send failed after retries. Nothing will
 *           resolve these without a person, so they must never be mistaken for
 *           something pending. Both offer "Sign now" — the on-device fallback.
 *
 * The red states come from signature_status, which tracks DELIVERABILITY of the
 * check-out request; the check-in direction has no such gate, so it falls
 * through to the ordinary awaiting/signed pair.
 */
function SignaturePill({ a, kind, onResent, onSignInPerson }: {
  a: Assignment;
  kind: SignoffKind;
  onResent: (msg: string) => void;
  onSignInPerson: (a: Assignment, kind: SignoffKind) => void;
}) {
  const [busy, setBusy] = useState(false);

  // Settled by hand. Amber-grey, its own words, and NEVER the green "Signed"
  // pill — the whole point of the state is that no signature exists.
  if (a.signature_status === 'acknowledged_unsigned') {
    return (
      <span
        className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold whitespace-nowrap bg-[#f2efe6] text-[#7a6a45] border border-[#ddd2b6]"
        title={
          `Acknowledged without a signature${a.acknowledged_by ? ` by ${a.acknowledged_by}` : ''}`
          + `${a.acknowledge_reason ? ` — ${a.acknowledge_reason}` : ''}`
        }
      >
        Acknowledged · unsigned
      </span>
    );
  }

  const signedAt = kind === 'checkin' ? a.checkin_signed_at : a.signed_at;
  const hasPdf = kind === 'checkin' ? a.has_checkin_pdf : a.has_pdf;
  const witnessed = kind === 'checkout' ? a.signed_in_person_by : null;

  const signNow = (
    <button
      onClick={() => onSignInPerson(a, kind)}
      className="text-[11px] text-[#C0272D] hover:underline whitespace-nowrap font-semibold"
      title="Capture a wet signature on this device"
    >
      Sign now
    </button>
  );

  const resend = (label: string) => (
    <button
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          const r = await resendSignoff(a.id, kind);
          onResent(r.email.ok
            ? `Signature link re-sent to ${r.email.recipients.join(', ')}`
            : `Could not re-send the signature email${r.email.error ? `: ${r.email.error}` : ''}`);
        } catch (e: any) {
          onResent(e?.message || 'Could not re-send the signature email');
        } finally { setBusy(false); }
      }}
      className="text-[11px] text-[#C0272D] hover:underline whitespace-nowrap disabled:opacity-50"
      title="Mint a fresh 5-day link and email it again"
    >
      {busy ? '…' : label}
    </button>
  );

  if (signedAt) {
    return (
      <span className="inline-flex items-center gap-2">
        <span
          className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold whitespace-nowrap bg-[#eaf5ec] text-[#2d7a3a] border border-[#c9e4d0]"
          title={witnessed
            ? `Signed ${fmtDateTime(signedAt)} — in person, witnessed by ${witnessed}`
            : `Signed ${fmtDateTime(signedAt)}`}
        >
          Signed{witnessed ? ' in person' : ''}
        </span>
        {hasPdf && (
          <button onClick={() => downloadReceipt(a.id, kind)} className="text-[11px] text-[#C0272D] hover:underline whitespace-nowrap">PDF</button>
        )}
      </span>
    );
  }

  // ── RED: a person has to act; this will not resolve itself ────────────────
  if (kind === 'checkout' && a.signature_status === 'signature_unavailable') {
    return (
      <span className="inline-flex items-center gap-2">
        <span
          className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-bold whitespace-nowrap bg-[#fbeaea] text-[#C0272D] border-2 border-[#C0272D]"
          title={a.no_email_reason ? `Reason given: ${a.no_email_reason}` : 'No email on file for this holder'}
        >
          No signature — no email on file
        </span>
        {signNow}
      </span>
    );
  }

  if (kind === 'checkout' && a.signature_status === 'signature_send_failed') {
    return (
      <span className="inline-flex items-center gap-2">
        <span
          className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-bold whitespace-nowrap bg-[#fbeaea] text-[#C0272D] border-2 border-[#C0272D]"
          title={a.signature_send_error
            ? `Failed after ${a.signature_send_attempts} attempt(s): ${a.signature_send_error}`
            : 'The signature request could not be delivered'}
        >
          Send failed
        </span>
        {resend('Retry')}
        {signNow}
      </span>
    );
  }

  // ── Amber: genuinely pending ──────────────────────────────────────────────
  // Never emailed (signed-in-person mode with the pad closed, or recorded
  // before emails were tracked): the holder has not been asked at all.
  const emailedAt = kind === 'checkin' ? a.checkin_signoff_emailed_at : a.signoff_emailed_at;
  const delivery = kind === 'checkin' ? a.checkin_signoff_delivery : a.signoff_delivery;
  const neverEmailed = !emailedAt && !!a.holder_email;
  return (
    <span className="inline-flex items-center gap-2">
      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold whitespace-nowrap bg-[#fff8e6] text-[#7a5a00] border border-[#e8cf8a]">
        Awaiting signature
      </span>
      {neverEmailed ? (
        <>
          <span className="text-[11px] font-semibold text-[#C0272D] whitespace-nowrap" title="The holder has not been emailed a signing link for this">
            Not sent
          </span>
          {resend('Send signing email')}
        </>
      ) : (
        <>
          <DeliveryBadge status={delivery} />
          {resend('Resend')}
        </>
      )}
      {signNow}
    </span>
  );
}

/**
 * Amber "Awaiting signatures (1 of 2)" while a transfer is incomplete. A
 * transfer only counts as done once BOTH people have signed — the giver for
 * the return and the taker for the receipt.
 */
function TransferPill({ a }: { a: Assignment }) {
  if (!a.transfer_id || !a.transfer_signatures) return null;
  const t = a.transfer_signatures;
  const role = a.transfer_role === 'to' ? 'received' : 'handed over';
  if (t.complete) {
    return (
      <span
        title={`Transfer complete — both signatures on file (keys ${role})`}
        className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold whitespace-nowrap bg-[#eaf5ec] text-[#2d7a3a] border border-[#c9e4d0]"
      >
        Transfer signed
      </span>
    );
  }
  return (
    <span
      title="A transfer is incomplete until both the releasing and the receiving holder have signed"
      className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold whitespace-nowrap bg-[#fff8e6] text-[#7a5a00] border border-[#e8cf8a]"
    >
      Awaiting signatures ({t.signed} of {t.total})
    </span>
  );
}

function SortHeader({
  label, sortKey, sort, onSort, align = 'left',
}: {
  label: string; sortKey: string; sort: SortState; onSort: (k: string) => void; align?: 'left' | 'center';
}) {
  const arrow = sort.key === sortKey ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : '';
  return (
    <th
      className={`text-${align} px-3 py-3 font-medium whitespace-nowrap cursor-pointer select-none`}
      onClick={() => onSort(sortKey)}
    >
      {label}{arrow}
    </th>
  );
}

export function CheckedOutTable({
  rows, loading, sort, onSort, onCheckIn, onTransfer, onNotice, onSignInPerson,
  onCorrect, canCorrect = false, selected, onToggleRow, onToggleAll,
}: {
  rows: Assignment[];
  loading: boolean;
  sort: SortState;
  onSort: (k: string) => void;
  onCheckIn: (a: Assignment) => void;
  onTransfer: (a: Assignment) => void;
  onNotice: (msg: string) => void;
  onSignInPerson: (a: Assignment, kind: SignoffKind) => void;
  /** Corrections — gated to can_delete, so absent for most users. */
  onCorrect?: (a: Assignment, action: 'void' | 'acknowledge') => void;
  canCorrect?: boolean;
  /** Bulk selection. Only rendered when corrections are available at all. */
  selected?: Set<number>;
  onToggleRow?: (id: number) => void;
  onToggleAll?: () => void;
}) {
  const selectable = canCorrect && !!selected && !!onToggleRow;
  const selectableRows = rows.filter((r) => !r.voided);
  const allSelected = selectable && selectableRows.length > 0
    && selectableRows.every((r) => selected!.has(r.id));
  return (
    <div className="card overflow-x-auto max-w-full">
      <table className="w-full text-sm border-collapse">
        <thead>
          <tr className="bg-[#1a1a1a] text-white text-xs">
            {selectable && (
              <th className="w-10 px-2 py-3">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-[#C0272D] cursor-pointer"
                  checked={!!allSelected}
                  onChange={() => onToggleAll?.()}
                  aria-label="Select all correctable rows"
                />
              </th>
            )}
            <SortHeader label="Holder" sortKey="holder" sort={sort} onSort={onSort} />
            <th className="text-left px-3 py-3 font-medium whitespace-nowrap">Type</th>
            <SortHeader label="Client" sortKey="account_name" sort={sort} onSort={onSort} />
            <th className="text-left px-3 py-3 font-medium whitespace-nowrap">Keys</th>
            <SortHeader label="Checked In" sortKey="checked_out_at" sort={sort} onSort={onSort} />
            <SortHeader label="Due" sortKey="due_at" sort={sort} onSort={onSort} />
            <th className="text-center px-3 py-3 font-medium whitespace-nowrap">Status</th>
            <th className="text-left px-3 py-3 font-medium whitespace-nowrap">Signature</th>
            <th className="px-3 py-3"></th>
          </tr>
        </thead>
        <tbody>
          {loading ? (
            <tr><td colSpan={selectable ? 10 : 9} className="px-4 py-8 text-center text-cw-muted">Loading…</td></tr>
          ) : rows.length === 0 ? (
            <tr><td colSpan={selectable ? 10 : 9} className="px-4 py-8 text-center text-cw-muted">Nothing here</td></tr>
          ) : rows.map((a, i) => (
            <tr
              key={a.id}
              className={`border-b border-gray-100 ${
                a.voided ? 'bg-[#f6f6f4] text-gray-400' : i % 2 === 0 ? 'bg-white' : 'bg-[#f4f4f2]'
              }`}
            >
              {selectable && (
                <td className="px-2 py-3 text-center">
                  {/* A voided row has nothing left to correct. */}
                  {!a.voided && (
                    <input
                      type="checkbox"
                      className="h-4 w-4 accent-[#C0272D] cursor-pointer"
                      checked={selected!.has(a.id)}
                      onChange={() => onToggleRow!(a.id)}
                      aria-label={`Select ${a.holder}`}
                    />
                  )}
                </td>
              )}
              <td className="px-3 py-3 font-medium text-[#1a1a1a] whitespace-nowrap">
                {a.holder}
                {a.recorded_by && a.recorded_by !== a.holder && (
                  <div className="text-[10px] text-gray-400 font-normal">recorded by {a.recorded_by}</div>
                )}
              </td>
              <td className="px-3 py-3"><HolderTypeBadge type={a.holder_type} /></td>
              <td className="px-3 py-3 text-[#1a1a1a] whitespace-nowrap max-w-[220px] truncate">{a.account_name}</td>
              <td className="px-3 py-3 max-w-[320px]"><KeyChips a={a} /></td>
              <td className="px-3 py-3 text-xs text-gray-600 whitespace-nowrap">{fmtDateTime(a.checked_out_at)}</td>
              <td className="px-3 py-3 text-xs text-gray-600 whitespace-nowrap">{a.due_at ? fmtDate(a.due_at) : '—'}</td>
              <td className="px-3 py-3 text-center"><StatusPill overdue={a.overdue} voided={a.voided} /></td>
              <td className="px-3 py-3">
                <SignaturePill a={a} kind="checkout" onResent={onNotice} onSignInPerson={onSignInPerson} />
                {a.transfer_id && <div className="mt-1"><TransferPill a={a} /></div>}
              </td>
              <td className="px-3 py-3 text-right whitespace-nowrap">
                <div className="inline-flex gap-1.5">
                  <button
                    onClick={() => onCheckIn(a)}
                    className="text-xs border border-[#1a1a1a] text-[#1a1a1a] rounded px-2.5 py-1 hover:border-[#C0272D] hover:text-[#C0272D] transition-colors"
                  >
                    Check Out
                  </button>
                  <button
                    onClick={() => onTransfer(a)}
                    title={`Hand these keys directly to someone else`}
                    className="text-xs border border-cw-border text-cw-text rounded px-2.5 py-1 hover:border-[#C0272D] hover:text-[#C0272D] transition-colors"
                  >
                    Transfer
                  </button>
                  {/* Corrections sit apart from the everyday actions: they say
                      the record is wrong, not that custody moved. */}
                  {canCorrect && onCorrect && !a.voided && (
                    <>
                      {a.signature_status !== 'acknowledged_unsigned' && !a.signed_at && (
                        <button
                          onClick={() => onCorrect(a, 'acknowledge')}
                          title="The record is right, but no signature is coming"
                          className="text-xs text-[#7a6a45] rounded px-2 py-1 hover:bg-[#f2efe6] transition-colors"
                        >
                          Acknowledge
                        </button>
                      )}
                      <button
                        onClick={() => onCorrect(a, 'void')}
                        title="This record should not exist"
                        className="text-xs text-[#6b6b68] rounded px-2 py-1 hover:bg-[#fbeaea] hover:text-[#C0272D] transition-colors"
                      >
                        Void
                      </button>
                    </>
                  )}
                </div>
                {/* The reason travels with the record, so a corrected row
                    explains itself without a trip to the audit log. */}
                {a.voided && a.void_reason && (
                  <div className="text-[11px] text-cw-muted mt-1 max-w-[22rem] ml-auto">
                    Voided by {a.voided_by} — {a.void_reason}
                  </div>
                )}
                {!a.voided && a.acknowledge_reason && (
                  <div className="text-[11px] text-[#7a6a45] mt-1 max-w-[22rem] ml-auto">
                    Acknowledged by {a.acknowledged_by} — {a.acknowledge_reason}
                  </div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function CheckedInTable({
  rows, loading, sort, onSort, onNotice, onSignInPerson,
}: {
  rows: Assignment[];
  loading: boolean;
  sort: SortState;
  onSort: (k: string) => void;
  onNotice: (msg: string) => void;
  onSignInPerson: (a: Assignment, kind: SignoffKind) => void;
}) {
  return (
    <div className="card overflow-x-auto max-w-full">
      <table className="w-full text-sm border-collapse">
        <thead>
          <tr className="bg-[#1a1a1a] text-white text-xs">
            <SortHeader label="Holder" sortKey="holder" sort={sort} onSort={onSort} />
            <SortHeader label="Client" sortKey="account_name" sort={sort} onSort={onSort} />
            <th className="text-left px-3 py-3 font-medium whitespace-nowrap">Keys</th>
            <SortHeader label="Checked In" sortKey="checked_out_at" sort={sort} onSort={onSort} />
            <SortHeader label="Returned" sortKey="returned_at" sort={sort} onSort={onSort} />
            <SortHeader label="Condition" sortKey="condition" sort={sort} onSort={onSort} />
            <th className="text-left px-3 py-3 font-medium whitespace-nowrap">Signature</th>
            <SortHeader label="Recorded By" sortKey="recorded_by" sort={sort} onSort={onSort} />
          </tr>
        </thead>
        <tbody>
          {loading ? (
            <tr><td colSpan={8} className="px-4 py-8 text-center text-cw-muted">Loading…</td></tr>
          ) : rows.length === 0 ? (
            <tr><td colSpan={8} className="px-4 py-8 text-center text-cw-muted">No returned keys yet</td></tr>
          ) : rows.map((a, i) => (
            <tr key={a.id} className={`border-b border-gray-100 ${i % 2 === 0 ? 'bg-white' : 'bg-[#f4f4f2]'}`}>
              <td className="px-3 py-3 font-medium text-[#1a1a1a] whitespace-nowrap">
                {a.holder}
                <div className="mt-0.5"><HolderTypeBadge type={a.holder_type} /></div>
              </td>
              <td className="px-3 py-3 text-[#1a1a1a] whitespace-nowrap max-w-[220px] truncate">{a.account_name}</td>
              <td className="px-3 py-3 max-w-[320px]"><KeyChips a={a} /></td>
              <td className="px-3 py-3 text-xs text-gray-600 whitespace-nowrap">{fmtDateTime(a.checked_out_at)}</td>
              <td className="px-3 py-3 text-xs text-gray-600 whitespace-nowrap">{fmtDateTime(a.returned_at)}</td>
              <td className="px-3 py-3 text-xs text-gray-700 whitespace-nowrap">
                {a.return_reason === 'transferred'
                  ? <span className="text-[#1a1a1a] font-medium">Transferred</span>
                  : a.condition_on_return
                    ? CONDITION_LABEL[a.condition_on_return] || a.condition_on_return
                    : <span className="text-gray-300">—</span>}
              </td>
              <td className="px-3 py-3">
                <SignaturePill a={a} kind="checkin" onResent={onNotice} onSignInPerson={onSignInPerson} />
                {a.transfer_id && <div className="mt-1"><TransferPill a={a} /></div>}
              </td>
              <td className="px-3 py-3 text-xs text-gray-700 whitespace-nowrap">
                {a.checkin_recorded_by || a.recorded_by || <span className="text-gray-300">—</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
