"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { unfollowOrganisation } from "@/app/actions/followers";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";

/** Account → Organisations: stop following one organisation (docs/FOLLOWERS.md). */
export function UnfollowButton({ organisationSlug, organisationName }: { organisationSlug: string; organisationName: string }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  return (
    <Button
      size="sm"
      variant="secondary"
      loading={pending}
      onClick={() =>
        startTransition(async () => {
          const result = await unfollowOrganisation({ organisationSlug });
          if (!result.ok) {
            showToast(result.error, "error");
            return;
          }
          showToast(`You no longer follow ${organisationName}`, "success");
          router.refresh();
        })
      }
    >
      Unfollow
      <span className="sr-only"> {organisationName}</span>
    </Button>
  );
}
