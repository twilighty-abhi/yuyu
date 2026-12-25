"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Bell, BellRing } from "lucide-react";
import { followOrganisation, unfollowOrganisation } from "@/app/actions/followers";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/field";
import type { FollowSource } from "@/lib/followers/rules";
import { requestFollowByEmailClient } from "./followClient";

/*
 * The Follow button on an organisation page and an event page
 * (docs/FOLLOWERS.md). Signed in: follows or unfollows at once (or emails a
 * confirmation to an unverified address). Signed out: asks for an email
 * address and sends a confirmation link; nothing happens until it is opened.
 * The organiser never sees who follows, only how many.
 */

export type FollowViewer = { signedIn: boolean; following: boolean };

export function FollowOrganisationButton({
  organisationSlug,
  organisationName,
  source,
  viewer,
  size = "sm",
  fullWidth = false,
}: {
  organisationSlug: string;
  organisationName: string;
  source: FollowSource;
  viewer: FollowViewer;
  size?: "sm" | "md";
  fullWidth?: boolean;
}) {
  const router = useRouter();
  const { showToast } = useToast();
  const [following, setFollowing] = useState(viewer.following);
  const [pending, startTransition] = useTransition();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);

  const toggle = () => {
    startTransition(async () => {
      if (following) {
        const result = await unfollowOrganisation({ organisationSlug });
        if (!result.ok) return showToast(result.error, "error");
        setFollowing(false);
        showToast(`You no longer follow ${organisationName}`, "success");
      } else {
        const result = await followOrganisation({ organisationSlug, source });
        if (!result.ok) return showToast(result.error, "error");
        if (result.data?.status === "following") {
          setFollowing(true);
          showToast(`You're following ${organisationName}. We'll email you about new events.`, "success");
        } else {
          showToast("Check your inbox: confirm your email address to start following.", "success");
        }
      }
      router.refresh();
    });
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    startTransition(async () => {
      const result = await requestFollowByEmailClient({ organisationSlug, email, source });
      if (!result.ok) return setError(result.error);
      setSentTo(email.trim());
    });
  };

  if (viewer.signedIn) {
    return (
      <Button
        size={size}
        variant={following ? "secondary" : "primary"}
        fullWidth={fullWidth}
        loading={pending}
        aria-pressed={following}
        onClick={toggle}
      >
        {following ? <BellRing aria-hidden className="size-4" /> : <Bell aria-hidden className="size-4" />}
        {following ? "Following" : "Follow"}
        <span className="sr-only"> {organisationName}</span>
      </Button>
    );
  }

  return (
    <>
      <Button size={size} variant="primary" fullWidth={fullWidth} onClick={() => setDialogOpen(true)}>
        <Bell aria-hidden className="size-4" />
        Follow
        <span className="sr-only"> {organisationName}</span>
      </Button>
      <Dialog
        open={dialogOpen}
        onOpenChange={(open) => {
          setDialogOpen(open);
          if (!open) {
            setError(null);
            setSentTo(null);
          }
        }}
      >
        <DialogContent size="sm">
          <DialogHeader
            title={`Follow ${organisationName}`}
            description="Get an email when they announce a new event. You can stop at any time from the link in every email."
          />
          {sentTo ? (
            <>
              <DialogBody>
                <p role="status" className="text-body-ui text-ink">
                  Check your inbox. If {sentTo} isn&rsquo;t following yet, we&rsquo;ve sent it a link to confirm. Nothing happens until you open it.
                </p>
              </DialogBody>
              <DialogFooter>
                <Button variant="primary" onClick={() => setDialogOpen(false)}>Done</Button>
              </DialogFooter>
            </>
          ) : (
            <form onSubmit={submit} noValidate>
              <DialogBody>
                <Field label="Email address" error={error ?? undefined} helperText="We'll send a link to confirm it's you.">
                  <Input type="email" autoComplete="email" inputMode="email" value={email} onChange={(event) => setEmail(event.target.value)} required maxLength={254} />
                </Field>
              </DialogBody>
              <DialogFooter>
                <Button type="button" variant="secondary" onClick={() => setDialogOpen(false)}>Cancel</Button>
                <Button type="submit" variant="primary" loading={pending} loadingLabel="Sending…">Send confirmation link</Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
