"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Copy, ExternalLink, Link2, Link2Off, RefreshCw } from "lucide-react";
import { createDisplayLink, revokeDisplayLink, setNowScreenNotice } from "@/app/actions/nowScreen";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button, buttonClasses } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/display";
import { Field, Input } from "@/components/ui/field";
import { HelpLink } from "@/components/help/HelpLink";
import { formatDate } from "@/lib/format/datetime";
import { NOW_SCREEN_NOTICE_MAX } from "@/lib/nowScreen";

type Props = {
  organisationSlug: string;
  eventId: string;
  /** Site-relative `/{org}/{event}/now`. */
  screenPath: string;
  trackNames: string[];
  notice: string;
  /** The event page is public (anyone may open the screen without a link). */
  eventPagePublic: boolean;
  /** Owner or admin: may create, replace and turn off the display link. */
  canManageLink: boolean;
  /** When the current display link was created (ISO), or null for none. */
  linkCreatedAt: string | null;
  timeZone: string;
};

/**
 * "Now and next" screen settings on the dashboard schedule page
 * (docs/FEATURES.md). The notice needs the programme permission; the display
 * link needs `events.publish` (owners and admins, or a custom role holding
 * it). Both are checked again on the server.
 */
export function NowScreenSettings({ organisationSlug, eventId, screenPath, trackNames, notice, eventPagePublic, canManageLink, linkCreatedAt, timeZone }: Props) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [draft, setDraft] = useState(notice);
  const [newUrl, setNewUrl] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"replace" | "revoke" | null>(null);
  const target = { organisationSlug, eventId };

  const saveNotice = (value: string) => {
    startTransition(async () => {
      const result = await setNowScreenNotice({ ...target, notice: value });
      if (!result.ok) { showToast(result.error, "error"); return; }
      setDraft(result.data?.notice ?? "");
      showToast(result.data?.notice ? "Notice shown on the screens" : "Notice removed", "success");
      router.refresh();
    });
  };

  const createLink = () => {
    setConfirm(null);
    startTransition(async () => {
      const result = await createDisplayLink(target);
      if (!result.ok || !result.data) { showToast(result.ok ? "Could not create the link." : result.error, "error"); return; }
      setNewUrl(result.data.url);
      showToast(result.data.replaced ? "New display link created. The old one no longer works." : "Display link created", "success");
      router.refresh();
    });
  };

  const revokeLink = () => {
    setConfirm(null);
    startTransition(async () => {
      const result = await revokeDisplayLink(target);
      if (!result.ok) { showToast(result.error, "error"); return; }
      setNewUrl(null);
      showToast("Display link turned off", "success");
      router.refresh();
    });
  };

  const copy = async () => {
    if (!newUrl) return;
    try {
      await navigator.clipboard.writeText(newUrl);
      showToast("Display link copied", "success");
    } catch {
      showToast("Could not copy", "error");
    }
  };

  return (
    <Card as="section" aria-labelledby="now-screen-title" aria-busy={pending || undefined} className="min-w-0">
      <CardHeader
        title={<span id="now-screen-title">Now and next screen</span>}
        titleAs="h3"
        action={<HelpLink article="event-page/now-and-next" />}
        description="A read-only screen for TVs and monitors at the venue: the time, what is on in each track with its progress, what is next, and live delays. It updates by itself every 30 seconds."
      />
      <div className="flex flex-col gap-5">
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap gap-2">
            <a className={buttonClasses({ variant: "secondary", size: "sm" })} href={screenPath} target="_blank" rel="noopener">
              <ExternalLink aria-hidden className="size-[18px]" /> Open screen
            </a>
          </div>
          {trackNames.length > 1 ? (
            <p className="text-sm text-ink-muted">
              One room only:{" "}
              {trackNames.map((name, index) => (
                <span key={name}>
                  {index > 0 ? " · " : ""}
                  <a className="font-semibold text-accent-text underline-offset-2 hover:underline" href={`${screenPath}?track=${encodeURIComponent(name)}`} target="_blank" rel="noopener">{name}</a>
                </span>
              ))}
            </p>
          ) : null}
          {!eventPagePublic ? (
            <p className="text-sm text-ink-muted">This event’s page isn’t public, so only people who can see it can open the screen. Use a display link for venue screens.</p>
          ) : null}
        </div>

        <form className="flex flex-col gap-2.5 sm:flex-row sm:items-end" onSubmit={(event: FormEvent<HTMLFormElement>) => { event.preventDefault(); saveNotice(draft); }}>
          <Field label="Notice on the screens" optional helperText={`One line, up to ${NOW_SCREEN_NOTICE_MAX} characters. Leave empty for none.`} className="flex-1">
            <Input name="notice" value={draft} maxLength={NOW_SCREEN_NOTICE_MAX} onChange={(event) => setDraft(event.target.value)} placeholder="Lunch is served in the foyer until 13:30" />
          </Field>
          <div className="flex gap-2 sm:pb-6">
            <Button type="submit" variant="primary" size="md" disabled={pending || draft === notice}>Save notice</Button>
            {notice ? (
              <Button type="button" variant="quiet" size="md" disabled={pending} onClick={() => { setDraft(""); saveNotice(""); }}>Remove</Button>
            ) : null}
          </div>
        </form>

        {canManageLink ? (
          <div className="flex flex-col gap-3 border-t border-line pt-4">
            <div>
              <h4 className="text-body-ui font-semibold text-ink">Display link</h4>
              <p className="mt-1 text-sm text-ink-muted">Opens the screen without signing in, even when the event isn’t public. Anyone with the link can see the programme, so put it only on venue screens. It works while the event is live.</p>
            </div>
            {newUrl ? (
              <div className="flex flex-col gap-2">
                <Field label="New display link" helperText="Copy it now: for safety it is shown only once.">
                  <Input value={newUrl} readOnly onFocus={(event) => event.currentTarget.select()} className="font-mono text-sm" />
                </Field>
                <div>
                  <Button size="sm" variant="secondary" startIcon={<Copy />} onClick={() => void copy()} disabled={pending}>Copy link</Button>
                </div>
              </div>
            ) : null}
            {linkCreatedAt ? (
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm text-ink-secondary">A display link is active (created {formatDate(linkCreatedAt, timeZone)}).</p>
                <Button size="sm" variant="secondary" startIcon={<RefreshCw />} onClick={() => setConfirm("replace")} disabled={pending}>Replace link</Button>
                <Button size="sm" variant="dangerQuiet" startIcon={<Link2Off />} onClick={() => setConfirm("revoke")} disabled={pending}>Turn off</Button>
              </div>
            ) : (
              <div>
                <Button size="sm" variant="secondary" startIcon={<Link2 />} loading={pending} onClick={createLink}>Create display link</Button>
              </div>
            )}
          </div>
        ) : null}
      </div>

      <ConfirmationDialog
        open={confirm === "replace"}
        title="Replace the display link?"
        message="Screens using the current link stop showing the programme at their next update. Open the new link on each screen."
        confirmLabel="Replace link"
        loading={pending}
        onCancel={() => setConfirm(null)}
        onConfirm={createLink}
      />
      <ConfirmationDialog
        open={confirm === "revoke"}
        title="Turn off the display link?"
        message="Screens using it stop showing the programme at their next update. You can create a new link later."
        confirmLabel="Turn off"
        loading={pending}
        onCancel={() => setConfirm(null)}
        onConfirm={revokeLink}
      />
    </Card>
  );
}
