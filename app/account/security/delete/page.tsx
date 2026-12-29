import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { prisma } from "@/lib/db";
import { requireAuth } from "@/lib/permissions";
import { hasRecentAuthentication } from "@/lib/reauth";
import { ACCOUNT_DELETION_GRACE_DAYS, checkAccountDeletion } from "@/lib/core/accountDeletion";
import { DeleteAccountForm } from "@/components/account/DeleteAccountForm";

export const metadata: Metadata = { title: "Delete account" };

/**
 * Account → Security → Delete account (docs/ACCOUNT_DELETION.md): sign in
 * again, clear the blockers, read what happens, confirm. The server action
 * re-checks everything; this page only shows it.
 */
export default async function DeleteAccountPage() {
  const session = await requireAuth();
  const userId = session.user.id;
  const [user, check, recent] = await Promise.all([
    // Booleans only leave the server (passwordHash is read only to derive one).
    prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { mfaEnabledAt: true, emailVerified: true, passwordHash: true } }),
    checkAccountDeletion(userId),
    hasRecentAuthentication(),
  ]);
  return (
    <div className="flex flex-col gap-6">
      <Link href="/account/security" className="inline-flex w-fit items-center gap-1 text-sm text-ink-muted underline-offset-4 hover:text-ink hover:underline">
        <ArrowLeft aria-hidden className="size-4" />
        Security
      </Link>
      <DeleteAccountForm
        recentSignIn={recent}
        mfaEnabled={Boolean(user.mfaEnabledAt)}
        hasPassword={Boolean(user.passwordHash)}
        includesGuestRegistrations={Boolean(user.emailVerified)}
        graceDays={ACCOUNT_DELETION_GRACE_DAYS}
        blockers={check.blockers.map((blocker) =>
          blocker.kind === "sole-owner"
            ? { kind: blocker.kind, key: `owner-${blocker.organisationId}`, title: blocker.organisationName, otherMembers: blocker.otherMembers, href: `/dashboard/${blocker.organisationSlug}/members` }
            : { kind: blocker.kind, key: `review-${blocker.eventId}`, title: blocker.eventTitle, reviews: blocker.reviews, href: `/dashboard/${blocker.organisationSlug}/event/${blocker.eventId}?tab=judging` },
        )}
        organisationsToDelete={check.organisationsToDelete.map((org) => ({ id: org.organisationId, name: org.organisationName, slug: org.organisationSlug }))}
      />
    </div>
  );
}
