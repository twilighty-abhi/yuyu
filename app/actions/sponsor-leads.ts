"use server";

import { auth } from "@/lib/auth";
import {
  boothStateForTicket,
  exportSponsorLeadsWithToken,
  replaceSponsorBoothCodeForUser,
  setSponsorLeadCaptureForUser,
  shareWithSponsorAtBooth,
  shareWithSponsorFromTicket,
  withdrawSponsorLead,
  type HolderShareState,
  type LeadActor,
  type SharedLead,
} from "@/lib/core/sponsorLeads";
import { z } from "@/lib/zod";
import type { ActionResult } from "./org";

/*
 * Sponsor leads (docs/SPONSOR_PORTAL.md, "Leads"). Thin wrappers over
 * lib/core/sponsorLeads.ts, which validates, rate limits and checks every
 * rule. Guests act with their ticket token (the ticket page, or a ticket
 * saved in this browser on the booth page) or, without one, as the signed-in
 * person for their own registration. Sponsors act with their portal link;
 * organisers need MANAGE_SPONSORS on the event.
 */

const tokenField = z.object({ ticketToken: z.string().trim().min(8).max(128).optional() }).passthrough();

async function viewerId() {
  const session = await auth();
  return session?.user?.id ?? null;
}

async function actorFor(input: unknown): Promise<{ actor: LeadActor; rest: Record<string, unknown> } | null> {
  const parsed = tokenField.safeParse(input);
  if (!parsed.success) return null;
  const { ticketToken, ...rest } = parsed.data;
  const userId = await viewerId();
  if (ticketToken) return { actor: { kind: "ticket", ticketToken, viewerUserId: userId }, rest };
  return userId ? { actor: { kind: "user", userId }, rest } : null;
}

/** Booth page: `{ boothCode, shareName, shareEmail, consentVersion }`, signed in or with `ticketToken`. */
export async function shareAtSponsorBooth(input: unknown): Promise<ActionResult<SharedLead>> {
  const resolved = await actorFor(input);
  if (!resolved) return { ok: false, error: "Sign in, or open your ticket, to share your details." };
  return shareWithSponsorAtBooth(resolved.actor, resolved.rest);
}

/** Ticket page: `{ ticketToken, sponsorId, shareName, shareEmail, consentVersion }`. */
export async function shareWithSponsorOnTicket(input: unknown): Promise<ActionResult<SharedLead>> {
  const resolved = await actorFor(input);
  if (!resolved || resolved.actor.kind !== "ticket") return { ok: false, error: "Open your ticket to share your details." };
  return shareWithSponsorFromTicket(resolved.actor, resolved.rest);
}

/** Ticket or booth page: withdraw one share (`{ leadId }`, signed in or with `ticketToken`). */
export async function withdrawSponsorShare(input: unknown): Promise<ActionResult> {
  const resolved = await actorFor(input);
  if (!resolved) return { ok: false, error: "Nothing to withdraw." };
  return withdrawSponsorLead(resolved.actor, resolved.rest);
}

/** Booth page: who a ticket saved in this browser would share as (`{ boothCode, ticketToken }`). */
export async function loadBoothTicketState(input: unknown): Promise<ActionResult<HolderShareState>> {
  return boothStateForTicket(input, await viewerId());
}

/** Portal → Leads → Download (`{ token }`). */
export async function exportSponsorLeads(input: { token: string }): Promise<ActionResult<{ filename: string; csv: string; count: number }>> {
  return exportSponsorLeadsWithToken(input?.token);
}

/** Event page → Sponsors: turn lead capture on or off for a sponsor. */
export async function setSponsorLeadCapture(input: unknown): Promise<ActionResult<{ enabled: boolean }>> {
  return setSponsorLeadCaptureForUser(await viewerId(), input);
}

/** Event page → Sponsors: replace a sponsor's booth code. */
export async function replaceSponsorBoothCode(input: unknown): Promise<ActionResult> {
  return replaceSponsorBoothCodeForUser(await viewerId(), input);
}
