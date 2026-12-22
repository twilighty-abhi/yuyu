"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/feedback/ToastProvider";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { deleteEventGroupAction } from "@/app/actions/event-groups";

/** Deletes a group; its events stay and become ordinary events again. */
export function DeleteEventGroupButton({ organisationSlug, groupId, title, disabled }: { organisationSlug: string; groupId: string; title: string; disabled?: boolean }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  return (
    <>
      <Button variant="danger" startIcon={<Trash2 />} disabled={disabled || pending} onClick={() => setOpen(true)}>
        Delete group
      </Button>
      <ConfirmationDialog
        open={open}
        title="Delete event group?"
        message={`Delete “${title}”? Its events are not deleted: they become ordinary events again. Its questions are deleted.`}
        confirmLabel="Delete group"
        loading={pending}
        onCancel={() => setOpen(false)}
        onConfirm={() =>
          startTransition(async () => {
            const res = await deleteEventGroupAction({ organisationSlug, groupId });
            setOpen(false);
            if (!res.ok) {
              showToast(res.error, "error");
              return;
            }
            showToast(`Deleted “${title}”`, "success");
            router.push(`/dashboard/${organisationSlug}/groups`);
          })
        }
      />
    </>
  );
}
