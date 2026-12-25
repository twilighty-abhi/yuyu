"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Megaphone } from "lucide-react";
import { announceEventToFollowers } from "@/app/actions/followers";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { ANNOUNCEMENT_BLOCK_MESSAGES, type AnnouncementBlock } from "@/lib/followers/rules";

/*
 * "Tell your followers" on the event Emails tab (docs/FOLLOWERS.md): the
 * same announcement the publish dialog offers, for an event published from
 * the event form or before anyone followed. Only rendered for people who
 * hold `followers.email`; the server checks again. At most once per event,
 * and never automatic.
 */

export type AnnounceToFollowersData = {
  followers: number;
  block: AnnouncementBlock | null;
  /** Already sent: when, as a label, and how many were queued. */
  sent: { label: string; count: number } | null;
};

const followersLabel = (count: number) => `${count} ${count === 1 ? "follower" : "followers"}`;

export function AnnounceToFollowersCard({ organisationSlug, eventId, organisationName, data }: { organisationSlug: string; eventId: string; organisationName: string; data: AnnounceToFollowersData }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();

  const status = data.sent
    ? `Sent to ${followersLabel(data.sent.count)} ${data.sent.label}. Each event is announced once.`
    : data.block
      ? ANNOUNCEMENT_BLOCK_MESSAGES[data.block]
      : data.followers === 0
        ? `${organisationName} has no followers yet. People follow from your organisation page, your event pages and the registration confirmation.`
        : `${followersLabel(data.followers)} can hear about this event. Nothing is sent until you press the button.`;
  const canSend = !data.sent && !data.block && data.followers > 0;

  return (
    <section aria-labelledby="announce-followers-title" className="flex flex-col gap-3 rounded-xl border border-line bg-canvas p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <Megaphone aria-hidden className="mt-0.5 size-5 shrink-0 text-ink-muted" />
          <div className="min-w-0">
            <h2 id="announce-followers-title" className="text-h4 text-ink">Tell your followers</h2>
            <p className="text-body-ui text-ink-secondary" data-testid="announce-followers-status">{status}</p>
          </div>
        </div>
        {canSend ? (
          <Button variant="primary" size="sm" onClick={() => setOpen(true)}>
            Email {followersLabel(data.followers)}
          </Button>
        ) : null}
      </div>
      <ConfirmDialog
        open={open}
        destructive={false}
        title={`Email ${followersLabel(data.followers)} about this event?`}
        message={`Everyone who follows ${organisationName} gets one email with the event's title, date, place and link. You can do this once per event. You never see who follows.`}
        confirmLabel={`Email ${followersLabel(data.followers)}`}
        loading={pending}
        onCancel={() => setOpen(false)}
        onConfirm={() =>
          startTransition(async () => {
            const result = await announceEventToFollowers({ organisationSlug, eventId });
            if (!result.ok) {
              showToast(result.error, "error");
              return;
            }
            setOpen(false);
            showToast(`Emailing ${followersLabel(result.data?.queued ?? 0)}`, "success");
            router.refresh();
          })
        }
      />
    </section>
  );
}
