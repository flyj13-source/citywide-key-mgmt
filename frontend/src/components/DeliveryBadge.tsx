// What became of the latest email — from Resend's delivery webhook. Sits
// beside "Sent to", so "they never got it" has an answer on the screen.

export type DeliveryEvent = 'sent' | 'delivered' | 'delivery_delayed' | 'bounced' | 'complained' | 'failed';
export interface DeliveryStatus {
  event: DeliveryEvent;
  at: string;
  detail: string | null;
  recipients: string[];
  provider_id: string | null;
}

const STYLE: Record<DeliveryEvent, { label: string; cls: string; hint: string }> = {
  sent: { label: 'Sent', cls: 'bg-[#eeeeec] text-[#6b6b68] border-[#d5d5d1]', hint: 'Accepted by the mail service; no delivery report yet' },
  delivered: { label: 'Delivered', cls: 'bg-[#e8f5ea] text-[#2d7a3a] border-[#2d7a3a]', hint: 'Delivered to the recipient’s mail server' },
  delivery_delayed: { label: 'Delayed', cls: 'bg-[#fff8e6] text-[#7a5a00] border-[#e8cf8a]', hint: 'Delivery is being retried' },
  bounced: { label: 'Bounced', cls: 'bg-[#fbeaea] text-[#C0272D] border-[#C0272D]', hint: 'The recipient’s server refused it — check the address' },
  complained: { label: 'Marked spam', cls: 'bg-[#fbeaea] text-[#C0272D] border-[#C0272D]', hint: 'The recipient reported it as spam' },
  failed: { label: 'Failed', cls: 'bg-[#fbeaea] text-[#C0272D] border-[#C0272D]', hint: 'The mail service could not send it' },
};

export default function DeliveryBadge({ status }: { status: DeliveryStatus | null | undefined }) {
  if (!status) return null;
  const s = STYLE[status.event] ?? STYLE.sent;
  const when = status.at ? new Date(status.at).toLocaleString('en-US', {
    timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }) : '';
  return (
    <span
      title={[s.hint, when && `as of ${when}`, status.detail].filter(Boolean).join(' · ')}
      className={`inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-semibold border whitespace-nowrap ${s.cls}`}
    >
      {s.label}
    </span>
  );
}
