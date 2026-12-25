"use client";

import { useState, useTransition } from "react";
import { followOrganisation, unfollowOrganisation } from "@/app/actions/followers";
import { CheckboxField } from "@/components/ui/choice";
import { requestFollowByEmailClient } from "./followClient";

/*
 * "Hear about future events from <organisation>" on the registration
 * confirmation (docs/FOLLOWERS.md). Off until ticked. A signed-in person with
 * a verified address follows at once; a guest gets a confirmation email at
 * the address they registered with, so the tick alone never subscribes
 * anyone. Hidden when the signed-in person already follows.
 */

export type RegistrationFollowOffer = {
  organisationSlug: string;
  organisationName: string;
  signedIn: boolean;
  following: boolean;
};

export function FollowAfterRegistration({ offer, guestEmail }: { offer: RegistrationFollowOffer; guestEmail?: string }) {
  const [checked, setChecked] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);
  const [pending, startTransition] = useTransition();

  if (offer.following) return null;
  if (!offer.signedIn && !guestEmail?.trim()) return null;

  const change = (next: boolean) => {
    setError(null);
    setChecked(next);
    startTransition(async () => {
      if (!offer.signedIn) {
        const result = await requestFollowByEmailClient({ organisationSlug: offer.organisationSlug, email: guestEmail!.trim(), source: "registration" });
        if (!result.ok) {
          setChecked(false);
          setError(result.error);
          return;
        }
        // A guest can't take the request back here; the email says how to ignore it.
        setLocked(true);
        setMessage("Check your inbox for a link to confirm.");
        return;
      }
      const result = next
        ? await followOrganisation({ organisationSlug: offer.organisationSlug, source: "registration" })
        : await unfollowOrganisation({ organisationSlug: offer.organisationSlug });
      if (!result.ok) {
        setChecked(!next);
        setError(result.error);
        return;
      }
      if (!next) setMessage(null);
      else if (result.data && "status" in result.data && result.data.status === "confirmation_sent") {
        setLocked(true);
        setMessage("Check your inbox for a link to confirm your email address.");
      } else setMessage(`You're following ${offer.organisationName}.`);
    });
  };

  return (
    <div className="flex w-full flex-col gap-1.5 rounded-lg bg-canvas p-3 text-ink">
      <CheckboxField
        label={`Hear about future events from ${offer.organisationName}`}
        description="An email when they announce a new event. Stop at any time."
        checked={checked}
        disabled={pending || locked}
        onCheckedChange={(value) => change(value === true)}
      />
      <p role="status" aria-live="polite" className="text-caption text-ink-muted">
        {error ? <span className="text-danger-fg">{error}</span> : message}
      </p>
    </div>
  );
}
