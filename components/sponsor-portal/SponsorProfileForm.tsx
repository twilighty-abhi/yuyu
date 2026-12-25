"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Send } from "lucide-react";
import { submitSponsorProfile } from "@/app/actions/sponsor-portal";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";
import { Field, Input, Textarea } from "@/components/ui/field";
import { SPONSOR_DESCRIPTION_MAX } from "@/lib/sponsorPortal";

type Profile = { logoUrl: string | null; description: string; websiteUrl: string };

/**
 * The sponsor's profile form in the portal (docs/SPONSOR_PORTAL.md). It
 * starts from the change waiting for approval, if any, otherwise from what
 * the event page shows. Sending replaces a waiting change; nothing public
 * changes until an organiser approves it.
 */
export function SponsorProfileForm({ token, live, pending }: { token: string; live: Profile; pending: (Profile & { submittedAt: string }) | null }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [busy, startTransition] = useTransition();
  const start = pending ?? live;
  const [description, setDescription] = useState(start.description);
  const [websiteUrl, setWebsiteUrl] = useState(start.websiteUrl);
  const [logoName, setLogoName] = useState<string | null>(null);
  const logoInput = useRef<HTMLInputElement>(null);
  const shownLogo = pending?.logoUrl ?? live.logoUrl;

  function send(formData: FormData) {
    startTransition(async () => {
      formData.set("token", token);
      const result = await submitSponsorProfile(formData);
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      showToast("Sent to the organisers for approval", "success");
      setLogoName(null);
      if (logoInput.current) logoInput.current.value = "";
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
      <div className="flex flex-col gap-2">
        <span className="text-label text-ink">Logo</span>
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex size-24 items-center justify-center overflow-hidden rounded-lg border border-line bg-canvas">
            {shownLogo ? (
              // A plain img: the logo comes from the application's own upload route.
              // eslint-disable-next-line @next/next/no-img-element
              <img src={shownLogo} alt={pending?.logoUrl ? "Your new logo, waiting for approval" : "Your logo"} className="max-h-full max-w-full object-contain" />
            ) : (
              <span className="text-caption text-ink-muted">No logo</span>
            )}
          </div>
          <Field label="New logo" optional helperText={logoName ?? "PNG, JPEG, WebP or GIF up to 5 MB. Send a vector file as a deliverable if the organisers ask for one."}>
            <Input ref={logoInput} type="file" name="logo" accept="image/png,image/jpeg,image/webp,image/gif" onChange={(event) => setLogoName(event.currentTarget.files?.[0]?.name ?? null)} />
          </Field>
        </div>
      </div>
      <Field label="Description" optional helperText={`${description.length} / ${SPONSOR_DESCRIPTION_MAX}`}>
        <Textarea name="description" rows={5} maxLength={SPONSOR_DESCRIPTION_MAX} value={description} onChange={(event) => setDescription(event.target.value)} />
      </Field>
      <Field label="Website" optional>
        <Input name="websiteUrl" type="url" inputMode="url" placeholder="https://" value={websiteUrl} onChange={(event) => setWebsiteUrl(event.target.value)} />
      </Field>
      <Button type="submit" startIcon={<Send />} loading={busy} className="self-start">
        Send for approval
      </Button>
    </form>
  );
}
