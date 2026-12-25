"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { Megaphone } from "lucide-react";
import { createSpeakerCallAction } from "@/app/actions/speaker-call";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";

/** Starts the event's call for speakers as a draft (docs/SPEAKER_CALL.md). */
export function StartSpeakerCall({ organisationSlug, eventId }: { organisationSlug: string; eventId: string }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  return (
    <Button
      startIcon={<Megaphone />}
      loading={pending}
      onClick={() =>
        startTransition(async () => {
          const result = await createSpeakerCallAction({ organisationSlug, eventId });
          if (!result.ok) { showToast(result.error, "error"); return; }
          router.refresh();
        })
      }
    >
      Start a call for speakers
    </Button>
  );
}
