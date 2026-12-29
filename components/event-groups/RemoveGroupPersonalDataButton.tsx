"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Eraser } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/feedback/ToastProvider";
import { useActionErrorToast } from "@/components/auth/useActionErrorToast";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { removeGroupPersonalDataAction } from "@/app/actions/event-groups";

function plural(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}`;
}

/** What a run removed, in words. Exported for tests. */
export function describeRemoval(removed: { guardianDetails: number; consents: number; answers: number }) {
  const parts = [
    removed.guardianDetails > 0 ? plural(removed.guardianDetails, "person's minor and guardian details", "people's minor and guardian details") : null,
    removed.consents > 0 ? plural(removed.consents, "guardian consent record", "guardian consent records") : null,
    removed.answers > 0 ? plural(removed.answers, "answer", "answers") : null,
  ].filter(Boolean);
  return parts.length > 0 ? `Removed ${parts.join(", ")}. Attendance and check-ins are kept.` : "Nothing left to remove. Attendance and check-ins are kept.";
}

/**
 * Removes guardian details, minor flags, consent records and question answers
 * from every booking in an ended group, after a confirmation. Owners and
 * admins only, after a recent sign-in.
 */
export function RemoveGroupPersonalDataButton({ organisationSlug, groupId, disabled }: { organisationSlug: string; groupId: string; disabled?: boolean }) {
  const router = useRouter();
  const { showToast } = useToast();
  // A stale sign-in gets "Sign in again" (the action needs a recent one).
  const showActionError = useActionErrorToast();
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  return (
    <>
      <Button variant="danger" startIcon={<Eraser />} disabled={disabled || pending} onClick={() => setOpen(true)}>
        Remove personal details
      </Button>
      <ConfirmationDialog
        open={open}
        title="Remove personal details?"
        message="This permanently deletes, for everyone who registered through this group: whether they were a minor, their parent or guardian's name and phone number, the guardian consent records and every answer to the group's questions. Names, registrations, attendance counts and check-ins are kept. This can't be undone."
        confirmLabel="Remove details"
        loading={pending}
        onCancel={() => setOpen(false)}
        onConfirm={() =>
          startTransition(async () => {
            const res = await removeGroupPersonalDataAction({ organisationSlug, groupId });
            setOpen(false);
            if (!res.ok) {
              showActionError(res);
              return;
            }
            showToast(describeRemoval(res.data), "success");
            router.refresh();
          })
        }
      />
    </>
  );
}
