"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Globe, EyeOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/feedback/ToastProvider";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { setEventGroupPublishedAction } from "@/app/actions/event-groups";

/**
 * Publishes or unpublishes the public group page (docs/EVENT_GROUPS.md).
 * Unpublishing closes the page, new bookings and lost-pass requests; existing passes keep working.
 */
export function PublishEventGroupButton({ organisationSlug, groupId, isPublished }: { organisationSlug: string; groupId: string; isPublished: boolean }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const next = !isPublished;
  return (
    <>
      <Button variant={isPublished ? "secondary" : "primary"} startIcon={isPublished ? <EyeOff /> : <Globe />} disabled={pending} onClick={() => setOpen(true)}>
        {isPublished ? "Unpublish group" : "Publish group"}
      </Button>
      <ConfirmationDialog
        open={open}
        title={isPublished ? "Unpublish this group?" : "Publish this group?"}
        message={
          isPublished
            ? "The group page closes: nobody new can register, and lost-pass requests stop sending links. Existing passes still work at every event, and their manage links keep working."
            : "The group page opens and people can register for its published events. Each person gets one pass with one QR code for every event in the group."
        }
        confirmLabel={isPublished ? "Unpublish" : "Publish"}
        loading={pending}
        onCancel={() => setOpen(false)}
        onConfirm={() =>
          startTransition(async () => {
            const res = await setEventGroupPublishedAction({ organisationSlug, groupId, published: next });
            setOpen(false);
            if (!res.ok) {
              showToast(res.error, "error");
              return;
            }
            showToast(next ? "Group published" : "Group unpublished", "success");
            router.refresh();
          })
        }
      />
    </>
  );
}
