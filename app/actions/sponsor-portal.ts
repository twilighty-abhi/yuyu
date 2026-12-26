"use server";

import { auth } from "@/lib/auth";
import {
  addSponsorContactForUser,
  deleteSponsorDeliverableForUser,
  emailSponsorShareKitForUser,
  inviteSponsorContactForUser,
  removeSponsorContactForUser,
  reviewSponsorDeliverableForUser,
  reviewSponsorRevisionForUser,
  revokeSponsorContactAccessForUser,
  saveSponsorDeliverableForUser,
} from "@/lib/core/sponsorPortal";
import { submitSponsorDeliverableWithToken, submitSponsorProfileWithToken } from "@/lib/core/sponsorPortalPublic";
import { addSponsorStaffWithToken, removeSponsorStaffForUser, removeSponsorStaffWithToken, setSponsorStaffLimitForUser } from "@/lib/core/sponsorStaff";
import { startOutboxWorker } from "@/lib/outboxWorker";
import type { ActionResult } from "./org";

/*
 * Sponsor portal Server Actions (docs/SPONSOR_PORTAL.md). Thin wrappers: the
 * organiser actions resolve the signed-in user and call lib/core/sponsorPortal.ts
 * (MANAGE_SPONSORS on the event); the portal actions pass the link token to
 * lib/core/sponsorPortalPublic.ts, where it is the only credential. Staff
 * passes (lib/core/sponsorStaff.ts) follow the same split.
 */

async function currentUserId() {
  const session = await auth();
  return session?.user?.id ?? null;
}

export async function addSponsorContact(input: unknown): Promise<ActionResult<{ id: string }>> {
  return addSponsorContactForUser(await currentUserId(), input);
}

export async function removeSponsorContact(input: unknown): Promise<ActionResult> {
  return removeSponsorContactForUser(await currentUserId(), input);
}

export async function inviteSponsorContact(input: unknown): Promise<ActionResult<{ reissued: boolean }>> {
  const result = await inviteSponsorContactForUser(await currentUserId(), input);
  if (result.ok) startOutboxWorker();
  return result;
}

export async function revokeSponsorContactAccess(input: unknown): Promise<ActionResult> {
  return revokeSponsorContactAccessForUser(await currentUserId(), input);
}

export async function reviewSponsorRevision(input: unknown): Promise<ActionResult> {
  return reviewSponsorRevisionForUser(await currentUserId(), input);
}

export async function saveSponsorDeliverable(input: unknown): Promise<ActionResult<{ id: string }>> {
  return saveSponsorDeliverableForUser(await currentUserId(), input);
}

export async function deleteSponsorDeliverable(input: unknown): Promise<ActionResult> {
  return deleteSponsorDeliverableForUser(await currentUserId(), input);
}

export async function reviewSponsorDeliverable(input: unknown): Promise<ActionResult> {
  return reviewSponsorDeliverableForUser(await currentUserId(), input);
}

export async function emailSponsorShareKit(input: unknown): Promise<ActionResult<{ queued: number }>> {
  const result = await emailSponsorShareKitForUser(await currentUserId(), input);
  if (result.ok) startOutboxWorker();
  return result;
}

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

function upload(formData: FormData, name: string): File | null {
  const value = formData.get(name);
  return value instanceof File && value.size > 0 ? value : null;
}

/** Portal → Profile: FormData with `token`, `description`, `websiteUrl` and an optional `logo`. */
export async function submitSponsorProfile(formData: FormData): Promise<ActionResult> {
  return submitSponsorProfileWithToken(text(formData, "token"), { description: text(formData, "description"), websiteUrl: text(formData, "websiteUrl") }, upload(formData, "logo"));
}

/** Portal → Deliverables: FormData with `token`, `deliverableId`, `note` and an optional `file`. */
export async function submitSponsorDeliverable(formData: FormData): Promise<ActionResult> {
  return submitSponsorDeliverableWithToken(text(formData, "token"), { deliverableId: text(formData, "deliverableId"), note: text(formData, "note") }, upload(formData, "file"));
}

/** Event page → Sponsors: how many staff passes a sponsor may name. */
export async function setSponsorStaffLimit(input: unknown): Promise<ActionResult<{ limit: number }>> {
  return setSponsorStaffLimitForUser(await currentUserId(), input);
}

/** Event page → Sponsors: remove a staff pass. */
export async function removeSponsorStaff(input: unknown): Promise<ActionResult> {
  return removeSponsorStaffForUser(await currentUserId(), input);
}

/** Portal → Staff passes: name one person (`token`, `name`, `email`). */
export async function addSponsorStaff(input: { token: string; name: string; email: string }): Promise<ActionResult> {
  const { token, ...person } = input ?? ({} as { token: string; name: string; email: string });
  const result = await addSponsorStaffWithToken(token, person);
  if (result.ok) startOutboxWorker();
  return result;
}

/** Portal → Staff passes: remove one of the sponsor's own passes (`token`, `staffId`). */
export async function removeSponsorStaffFromPortal(input: { token: string; staffId: string }): Promise<ActionResult> {
  const { token, ...target } = input ?? ({} as { token: string; staffId: string });
  return removeSponsorStaffWithToken(token, target);
}
