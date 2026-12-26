"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Send } from "lucide-react";
import { submitSpeakerProfileAction } from "@/app/actions/speaker-portal";
import { RichTextEditor } from "@/components/editor/RichTextEditor";
import { useToast } from "@/components/feedback/ToastProvider";
import { Avatar, Callout } from "@/components/ui/display";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { SPEAKER_HEADLINE_MAX, SPEAKER_NAME_MAX, SPEAKER_ORGANISATION_MAX } from "@/lib/speakerPortal";
import { setCredential, type PortalCredential } from "./credential";

export type SpeakerProfileValues = {
  name: string;
  headline: string;
  organisation: string;
  bioHtml: string;
  photoUrl: string | null;
  websiteUrl: string;
  linkedinUrl: string;
  xUrl: string;
};

/**
 * The speaker's profile form in the portal (docs/SPEAKER_PORTAL.md). It starts
 * from the change waiting for approval, if any, otherwise from what the event
 * page shows. When the event's speaker edits go live at once, saving changes
 * the public profile now; otherwise it is sent for approval and replaces a
 * waiting change.
 */
export function SpeakerProfileForm({ credential, live, pending, editsLive }: { credential: PortalCredential; live: SpeakerProfileValues; pending: (SpeakerProfileValues & { submittedAt: string }) | null; editsLive: boolean }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [busy, startTransition] = useTransition();
  const start = pending ?? live;
  const [photoName, setPhotoName] = useState<string | null>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const shownPhoto = pending?.photoUrl ?? live.photoUrl;

  function send(formData: FormData) {
    startTransition(async () => {
      setCredential(formData, credential);
      const result = await submitSpeakerProfileAction(formData);
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      showToast(result.data?.live ? "Your profile is updated" : "Sent to the organisers for approval", "success");
      setPhotoName(null);
      if (photoInput.current) photoInput.current.value = "";
      router.refresh();
    });
  }

  return (
    <form action={send} className="flex flex-col gap-4" aria-busy={busy || undefined}>
      {pending ? (
        <Callout tone="info" title="Waiting for approval" role="status">
          You sent a change on {new Date(pending.submittedAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}. The event page shows your
          current profile until the organisers approve it. Sending again replaces the waiting change.
        </Callout>
      ) : null}
      <div className="flex flex-wrap items-center gap-4">
        <Avatar name={start.name || "Speaker"} src={shownPhoto} size="lg" tone="accent" />
        <Field label="New photo" optional helperText={photoName ?? "PNG, JPEG, WebP or GIF up to 5 MB. It is cropped to a square."}>
          <Input ref={photoInput} type="file" name="photo" accept="image/png,image/jpeg,image/webp,image/gif" onChange={(event) => setPhotoName(event.currentTarget.files?.[0]?.name ?? null)} />
        </Field>
      </div>
      <Field label="Name">
        <Input name="name" required maxLength={SPEAKER_NAME_MAX} defaultValue={start.name} autoComplete="name" />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Headline" optional helperText="Your role, as the programme shows it.">
          <Input name="headline" maxLength={SPEAKER_HEADLINE_MAX} defaultValue={start.headline} />
        </Field>
        <Field label="Organisation" optional>
          <Input name="organisation" maxLength={SPEAKER_ORGANISATION_MAX} defaultValue={start.organisation} autoComplete="organization" />
        </Field>
      </div>
      <RichTextEditor name="bioHtml" label="Bio" defaultValue={start.bioHtml} minHeight={120} helperText="A few sentences about you for your speaker page." />
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Website" optional>
          <Input name="websiteUrl" type="url" inputMode="url" placeholder="https://" defaultValue={start.websiteUrl} />
        </Field>
        <Field label="LinkedIn" optional>
          <Input name="linkedinUrl" type="url" inputMode="url" placeholder="https://" defaultValue={start.linkedinUrl} />
        </Field>
        <Field label="X" optional>
          <Input name="xUrl" type="url" inputMode="url" placeholder="https://" defaultValue={start.xUrl} />
        </Field>
      </div>
      <Button type="submit" startIcon={<Send />} loading={busy} className="self-start">
        {editsLive ? "Save profile" : "Send for approval"}
      </Button>
    </form>
  );
}
