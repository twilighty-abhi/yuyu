"use client";

import { useState, useTransition } from "react";
import { publishEvent } from "@/app/actions/event";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/choice";
import { ConfirmDialog } from "@/components/ui/dialog";

/**
 * Followers who could hear about this event when it goes live
 * (docs/FOLLOWERS.md). Present only when the event qualifies (listed
 * publicly, not announced before) and the organiser may email followers.
 */
export type PublishFollowerOffer = { followers: number };

const followersLabel = (count: number) => `${count} ${count === 1 ? "follower" : "followers"}`;

export function PublishEventButton(props: {
  organisationSlug: string;
  eventSlug: string;
  followerOffer?: PublishFollowerOffer | null;
}) {
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [open, setOpen] = useState(false);
  const [notifyFollowers, setNotifyFollowers] = useState(false);
  const offer = props.followerOffer && props.followerOffer.followers > 0 ? props.followerOffer : null;

  const publish = (notify: boolean) => {
    startTransition(async () => {
      const result = await publishEvent({
        organisationSlug: props.organisationSlug,
        eventSlug: props.eventSlug,
        ...(notify ? { notifyFollowers: true } : {}),
      });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      setOpen(false);
      if (result.data?.followersError) showToast(`Event published. Followers weren't emailed: ${result.data.followersError}`, "error");
      else if (result.data?.followersQueued != null) showToast(`Event published. Emailing ${followersLabel(result.data.followersQueued)}.`, "success");
    });
  };

  return (
    <>
      <Button
        size="sm"
        variant="primary"
        loading={pending && !open}
        loadingLabel="Publishing…"
        onClick={() => {
          if (offer) {
            setNotifyFollowers(false);
            setOpen(true);
          } else publish(false);
        }}
      >
        Publish event
      </Button>
      {offer ? (
        <ConfirmDialog
          open={open}
          destructive={false}
          title="Publish this event?"
          message="It goes live on your organisation page, Discover and search straight away."
          confirmLabel="Publish event"
          loading={pending}
          onCancel={() => setOpen(false)}
          onConfirm={() => publish(notifyFollowers)}
        >
          <CheckboxField
            label={`Email ${followersLabel(offer.followers)} about this event`}
            description="One email with the event's title, date, place and link. You can do this once per event, now or later from the Emails tab."
            checked={notifyFollowers}
            onCheckedChange={(value) => setNotifyFollowers(value === true)}
          />
        </ConfirmDialog>
      ) : null}
    </>
  );
}
