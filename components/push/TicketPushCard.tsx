"use client";

import { useEffect, useState, useTransition } from "react";
import { BellOff, BellRing } from "lucide-react";
import { removeTicketPush, setTicketPushDeviceCategories, subscribeTicketPush, ticketPushState } from "@/app/actions/push";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";
import { PushCategoryChoices } from "@/components/push/PushCategoryChoices";
import { currentBrowserSubscription, useBrowserPushSupport, subscribeThisBrowser, subscriptionInput, type BrowserPushSupport } from "@/lib/push/browser.client";
import { TICKET_PUSH_CATEGORIES, type PushCategory } from "@/lib/push/categories";

/*
 * Notifications from the ticket page (docs/PUSH_NOTIFICATIONS.md): a guest
 * without an account turns on notifications about this one registration in
 * this browser. The ticket link is the only credential, as for the ticket
 * itself; the browser's endpoint goes to the server and nowhere else.
 */

const UNSUPPORTED: Record<Exclude<BrowserPushSupport, "supported">, string> = {
  unsupported: "This browser can't show notifications from websites. You'll still get emails.",
  "needs-install": "On iPhone and iPad, notifications work after you add this page to your Home Screen (Share, then Add to Home Screen) and open it from there.",
  denied: "Notifications are blocked for this site in your browser settings.",
};

export function TicketPushCard({ ticketToken, publicKey }: { ticketToken: string; publicKey: string }) {
  const { showToast } = useToast();
  const detected = useBrowserPushSupport();
  const [denied, setDenied] = useState(false);
  const support: BrowserPushSupport | null = denied ? "denied" : detected;
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [muted, setMuted] = useState<PushCategory[]>([]);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    if (detected !== "supported") return;
    let current = true;
    void (async () => {
      const subscription = await currentBrowserSubscription().catch(() => null);
      if (!subscription || !current) return;
      const result = await ticketPushState(ticketToken, { endpoint: subscription.endpoint }).catch(() => null);
      if (!current || !result?.ok || !result.data?.subscribed) return;
      setEndpoint(subscription.endpoint);
      setMuted(result.data.mutedCategories);
    })();
    return () => {
      current = false;
    };
  }, [ticketToken, detected]);

  const turnOn = () =>
    startTransition(async () => {
      const outcome = await subscribeThisBrowser(publicKey);
      if (!outcome.ok) {
        if (outcome.reason === "denied") setDenied(true);
        showToast(outcome.reason === "denied" ? UNSUPPORTED.denied : "Notifications could not be turned on in this browser.", "error");
        return;
      }
      const input = subscriptionInput(outcome.subscription);
      const result = await subscribeTicketPush(ticketToken, { subscription: input });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      setEndpoint(input.endpoint);
      setMuted(result.data?.mutedCategories ?? []);
      showToast("Notifications are on for this ticket", "success");
    });

  const turnOff = () =>
    startTransition(async () => {
      if (!endpoint) return;
      const result = await removeTicketPush(ticketToken, { endpoint });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      setEndpoint(null);
      showToast("Notifications are off for this ticket", "success");
    });

  const choose = (next: PushCategory[]) =>
    startTransition(async () => {
      if (!endpoint) return;
      const previous = muted;
      setMuted(next);
      const result = await setTicketPushDeviceCategories(ticketToken, { endpoint, mutedCategories: next });
      if (!result.ok) {
        setMuted(previous);
        showToast(result.error, "error");
      }
    });

  if (support === null) return null;
  return (
    <section aria-labelledby="ticket-push-title" className="flex flex-col gap-3 rounded-xl border border-line bg-canvas p-5" data-testid="ticket-push">
      <div className="flex items-start gap-3">
        <BellRing aria-hidden className="mt-0.5 size-5 shrink-0 text-ink-muted" />
        <div className="min-w-0">
          <h2 id="ticket-push-title" className="text-h4 text-ink">Notifications</h2>
          <p className="text-body-ui text-ink-secondary">
            {endpoint
              ? "This browser will tell you when your registration is approved, the event is cancelled or moved, or a session you starred changes."
              : "Get a notification in this browser if your registration is approved, the event is cancelled or moved, or a session you starred changes."}
          </p>
        </div>
      </div>
      {support !== "supported" ? (
        <Callout tone="info">{UNSUPPORTED[support]}</Callout>
      ) : endpoint ? (
        <>
          <PushCategoryChoices idPrefix="ticket-push" categories={TICKET_PUSH_CATEGORIES} muted={muted} disabled={pending} onChange={choose} />
          <Button variant="secondary" size="sm" loading={pending} onClick={turnOff} className="self-start">
            <BellOff aria-hidden className="size-4" /> Turn off notifications
          </Button>
        </>
      ) : (
        <Button variant="secondary" size="md" loading={pending} onClick={turnOn} className="self-start">
          <BellRing aria-hidden className="size-4" /> Turn on notifications
        </Button>
      )}
    </section>
  );
}
