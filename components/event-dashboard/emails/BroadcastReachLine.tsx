import { deliveryLine, visitsLine, type BroadcastReach } from "./reach";

/*
 * One sent broadcast's reach in the Emails tab's "Sent before" list: delivery
 * counts and the visits and sign-ups its tagged event links brought. Plain
 * markup, rendered inside the client composer panel.
 */
export function BroadcastReachLine({ reach }: { reach: BroadcastReach | null | undefined }) {
  if (!reach) return null;
  if (!reach.tracked) {
    return <p className="text-[13px] text-ink-muted">Delivery not tracked: sent before Yuyu counted delivery.</p>;
  }
  return (
    <div className="mt-0.5 flex flex-col gap-0.5 text-[13px]" data-testid="broadcast-reach">
      <p className="font-semibold tabular-nums text-ink-secondary">{deliveryLine(reach)}</p>
      {reach.bounced > 0 ? <p className="text-ink-muted">Bounced: the address does not exist or no longer takes mail. Those guests are marked “Email bouncing” in Guests; correct the address with Edit.</p> : null}
      {reach.failed > 0 ? <p className="text-ink-muted">Failed: the mail server refused the message after every retry.</p> : null}
      {reach.skipped > 0 ? <p className="text-ink-muted">Skipped: cancelled, left the audience or changed address before it went out.</p> : null}
      <p className="tabular-nums text-ink-muted">{visitsLine(reach)}</p>
      <p className="text-[12px] text-ink-muted [overflow-wrap:anywhere]">
        Event page and programme links tagged <code className="font-mono">utm_campaign={reach.campaign}</code>
      </p>
    </div>
  );
}
