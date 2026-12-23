import type { RsvpStatus } from "@prisma/client";

/** What the public surfaces (`/api/rsvp`, the `submitRsvp` action, the mobile route) may return. */
export type PublicRsvpResult = {
  status: RsvpStatus;
  ticketToken: string | null;
  teamId: string | null;
  emailDelayed?: true;
  /** Children registered with the parent (web form only); a guest gets names without tickets. */
  children?: Array<{ name: string; ticketToken: string | null }>;
};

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
  data: { status: RsvpStatus; ticketToken: string | null; teamId?: string | null; emailDelayed?: boolean; children?: Array<{ name: string; ticketToken: string | null }> } | undefined,
  opts: { signedIn: boolean },
): PublicRsvpResult | undefined {
  if (!data) return undefined;
  // A flooded event spreads out guests' ticket emails; the core gives every
  // address the same answer, so passing it on reveals nothing (lib/outbox.ts).
  const delayed = data.emailDelayed ? { emailDelayed: true as const } : {};
  // Children's tickets follow the same rule as the parent's.
  const children = data.children?.length
    ? { children: data.children.map((child) => ({ name: child.name, ticketToken: opts.signedIn ? child.ticketToken : null })) }
    : {};
  return opts.signedIn
    ? { status: data.status, ticketToken: data.ticketToken, teamId: data.teamId ?? null, ...delayed, ...children }
    : { status: data.status, ticketToken: null, teamId: null, ...delayed, ...children };
}
