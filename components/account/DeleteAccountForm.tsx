"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { LogIn, Trash2 } from "lucide-react";
import { signOutAndClearDevice as signOut } from "@/lib/signOut.client";
import { Button, buttonClasses } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";
import { Field, Input } from "@/components/ui/field";
import { CheckboxField } from "@/components/ui/choice";
import { AccountCard } from "@/components/account/AccountCard";
import { reauthLoginHref } from "@/components/auth/useActionErrorToast";
import { requestAccountDeletionAction } from "@/app/actions/account-deletion";

export type DeleteAccountBlocker =
  | { kind: "sole-owner"; key: string; title: string; otherMembers: number; href: string }
  | { kind: "open-judging-review"; key: string; title: string; reviews: number; href: string };

type Props = {
  recentSignIn: boolean;
  mfaEnabled: boolean;
  /** A password account without two-step verification confirms with its current password (lib/accountProof.ts). */
  hasPassword: boolean;
  includesGuestRegistrations: boolean;
  graceDays: number;
  blockers: DeleteAccountBlocker[];
  organisationsToDelete: Array<{ id: string; name: string; slug: string }>;
};

const HERE = "/account/security/delete";

function blockerText(blocker: DeleteAccountBlocker) {
  if (blocker.kind === "sole-owner") {
    return `You're the only owner of ${blocker.title}, which has ${blocker.otherMembers === 1 ? "another member" : `${blocker.otherMembers} other members`}. Remove the other members, or delete the organisation from its settings, first.`;
  }
  return `You have ${blocker.reviews === 1 ? "a judging review" : `${blocker.reviews} judging reviews`} for ${blocker.title} that you haven't submitted. Submit ${blocker.reviews === 1 ? "it" : "them"}, or ask an organiser to remove you as a judge.`;
}

export function DeleteAccountForm({ recentSignIn, mfaEnabled, hasPassword, includesGuestRegistrations, graceDays, blockers, organisationsToDelete }: Props) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [needsSignIn, setNeedsSignIn] = useState(!recentSignIn);
  const [code, setCode] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const needsPassword = !mfaEnabled && hasPassword;
  const [names, setNames] = useState<Record<string, string>>({});
  const [acknowledged, setAcknowledged] = useState(false);

  const namesMatch = organisationsToDelete.every((org) => (names[org.id] ?? "").trim() === org.name.trim());
  const canSubmit = blockers.length === 0 && !needsSignIn && acknowledged && namesMatch && (!mfaEnabled || code.trim().length >= 6) && (!needsPassword || currentPassword.length > 0);

  return (
    <AccountCard
      id="delete-account"
      tone="danger"
      title="Delete your account"
      description={`Your account is deleted ${graceDays} days after you confirm. Until then you can't sign in, and a link in the email we send you keeps your account.`}
    >
      <div className="flex flex-col gap-6">
        {needsSignIn ? (
          <Callout
            tone="warning"
            title="Sign in again first"
            action={
              <Link href={reauthLoginHref(HERE)} className={buttonClasses({ variant: "secondary", size: "sm" })}>
                <LogIn aria-hidden />
                Sign in again
              </Link>
            }
          >
            For your security, sign in with your password or Google again before deleting your account. You&apos;ll come back here.
          </Callout>
        ) : null}

        {blockers.length > 0 ? (
          <section aria-labelledby="delete-blockers" className="flex flex-col gap-3">
            <h3 id="delete-blockers" className="text-h5 text-ink">Before you can delete your account</h3>
            <ul className="flex flex-col gap-2">
              {blockers.map((blocker) => (
                <li key={blocker.key} className="rounded-xl border border-line p-3 text-body-ui text-ink-secondary">
                  <p>{blockerText(blocker)}</p>
                  <Link href={blocker.href} className="mt-1 inline-block font-semibold text-ink underline underline-offset-4">
                    {blocker.kind === "sole-owner" ? "Open members" : "Open judging"}
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <section aria-labelledby="delete-what-happens" className="flex flex-col gap-2">
          <h3 id="delete-what-happens" className="text-h5 text-ink">What happens</h3>
          <ul className="list-disc space-y-1 pl-5 text-body-ui text-ink-secondary">
            <li>You&apos;re signed out everywhere straight away, including the Yuyu app, and can&apos;t sign in while the deletion is pending.</li>
            <li>We email you a <strong>Keep my account</strong> link. Use it within {graceDays} days to cancel the deletion.</li>
            <li>After {graceDays} days your upcoming registrations are cancelled, so your places go to the waitlist. Crew places are removed and the organisers are told.</li>
            <li>Past registrations stay in event numbers but are anonymised: your name becomes &ldquo;Deleted person&rdquo; and your answers and notes are deleted.</li>
            {includesGuestRegistrations ? <li>Registrations you made with this email address without signing in are included.</li> : null}
            <li>Your memberships, co-organiser roles, saved views, sign-in methods and two-step verification are deleted. Emails you stopped stay stopped.</li>
            <li>This can&apos;t be undone once the {graceDays} days are over. You may want to download your data first from <Link href="/account/registrations" className="underline underline-offset-4">Registrations</Link>.</li>
          </ul>
        </section>

        {organisationsToDelete.length > 0 ? (
          <section aria-labelledby="delete-organisations" className="flex flex-col gap-3">
            <h3 id="delete-organisations" className="text-h5 text-ink">Organisations deleted with your account</h3>
            <p className="text-body-ui text-ink-secondary">
              You&apos;re the only member of {organisationsToDelete.length === 1 ? "this organisation" : "these organisations"}. {organisationsToDelete.length === 1 ? "It is" : "They are"} deleted straight away with all events, registrations and uploads, and can&apos;t be restored even if you keep your account. Type each name to confirm.
            </p>
            {organisationsToDelete.map((org) => (
              <Field key={org.id} label={`Type ${org.name} to delete it`}>
                <Input value={names[org.id] ?? ""} onChange={(event) => setNames((current) => ({ ...current, [org.id]: event.target.value }))} autoComplete="off" maxLength={200} />
              </Field>
            ))}
          </section>
        ) : null}

        {mfaEnabled ? (
          <Field label="Authenticator or recovery code" helperText="Two-step verification is on, so enter a code to confirm.">
            <Input value={code} onChange={(event) => setCode(event.target.value)} inputMode="text" autoComplete="one-time-code" maxLength={32} />
          </Field>
        ) : needsPassword ? (
          <Field label="Current password" helperText="Enter your password to confirm it's you.">
            <Input type="password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} autoComplete="current-password" maxLength={128} />
          </Field>
        ) : null}

        <CheckboxField
          label="I understand that my account will be deleted and this can't be undone after the grace period."
          checked={acknowledged}
          onCheckedChange={(value) => setAcknowledged(value === true)}
          disabled={blockers.length > 0}
        />

        {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}

        <Button
          variant="danger"
          className="self-start"
          disabled={!canSubmit || pending}
          onClick={() => {
            setError(null);
            startTransition(async () => {
              let result;
              try {
                result = await requestAccountDeletionAction({
                  code: mfaEnabled ? code.trim() : undefined,
                  currentPassword: needsPassword ? currentPassword : undefined,
                  deleteOrganisations: organisationsToDelete.map((org) => ({ organisationId: org.id, confirmName: names[org.id] ?? "" })),
                  acknowledge: true,
                });
              } catch {
                setError("Account deletion is temporarily unavailable. Please try again.");
                return;
              }
              if (!result.ok) {
                if (result.reauthRequired) setNeedsSignIn(true);
                setError(result.error);
                return;
              }
              await signOut({ callbackUrl: "/login?notice=deletion-scheduled" });
            });
          }}
        >
          <Trash2 aria-hidden />
          {pending ? "Deleting…" : "Delete my account"}
        </Button>
      </div>
    </AccountCard>
  );
}
