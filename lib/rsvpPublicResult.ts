import type { RsvpStatus } from "@prisma/client";

/** What the public surfaces (`/api/rsvp`, the `submitRsvp` action, the mobile route) may return. */
export type PublicRsvpResult = { status: RsvpStatus; ticketToken: string | null; teamId: string | null };

/**
 * The public answer to a registration: named fields only, so the running
 * registration total never leaves the server (organisers may hide it). A
 * signed-out guest gets neither the ticket nor the team id: the ticket goes
 * only to the email address, so a guest form submitted with someone else's
 * address does not hand that person's ticket to the submitter, and a new
 * registration, an address that is already registered and an address that
 * belongs to an account all get the same answer (D1 option C, docs/SECURITY.md).
 */
export function publicRsvpResult(
  data: { status: RsvpStatus; ticketToken: string | null; teamId?: string | null } | undefined,
  opts: { signedIn: boolean },
): PublicRsvpResult | undefined {
  if (!data) return undefined;
  return opts.signedIn
    ? { status: data.status, ticketToken: data.ticketToken, teamId: data.teamId ?? null }
    : { status: data.status, ticketToken: null, teamId: null };
}
