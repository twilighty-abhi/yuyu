"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import type { ActionResult } from "./org";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import {
  createSpeakerCall,
  deleteSpeakerCallField,
  removeSpeakerCallFormat,
  reorderSpeakerCallFields,
  reorderSpeakerCallFormats,
  restoreSpeakerCallFormat,
  saveSpeakerCallField,
  saveSpeakerCallFormat,
  saveSpeakerCallSettings,
  setSpeakerCallStatus,
} from "@/lib/core/speakerCalls";
import type { SpeakerCallStatus } from "@prisma/client";

/*
 * Organiser Server Actions for the call for speakers (docs/SPEAKER_CALL.md).
 * Thin wrappers: authorisation (`events.manage`), validation and audit live
 * in lib/core/speakerCalls.ts; these add the per-user rate limit and refresh
 * the dashboard page and the public call page.
 */

const TOO_MANY = "Too many changes. Please try again in a minute.";

async function actor(): Promise<{ userId: string | null; limited: boolean }> {
  const userId = (await auth())?.user?.id ?? null;
  if (!userId) return { userId, limited: false };
  return { userId, limited: await isActionRateLimited("action", userId) };
}

function refresh(input: unknown) {
  const target = input as { organisationSlug?: unknown; eventId?: unknown } | null;
  if (target && typeof target.organisationSlug === "string" && typeof target.eventId === "string") {
    revalidatePath(`/dashboard/${target.organisationSlug}/event/${target.eventId}/speaker-call`);
  }
  // The public call page renders per request; nothing cached to clear there.
}

async function run<T>(input: unknown, fn: (userId: string | null, input: unknown) => Promise<ActionResult<T>>): Promise<ActionResult<T>> {
  const { userId, limited } = await actor();
  if (limited) return { ok: false, error: TOO_MANY };
  const result = await fn(userId, input);
  if (result.ok) refresh(input);
  return result;
}

export async function createSpeakerCallAction(input: unknown) {
  return run(input, createSpeakerCall);
}

export async function saveSpeakerCallSettingsAction(input: unknown) {
  return run(input, saveSpeakerCallSettings);
}

export async function setSpeakerCallStatusAction(input: unknown): Promise<ActionResult<{ status: SpeakerCallStatus }>> {
  return run(input, setSpeakerCallStatus);
}

export async function saveSpeakerCallFormatAction(input: unknown) {
  return run(input, saveSpeakerCallFormat);
}

export async function removeSpeakerCallFormatAction(input: unknown) {
  return run(input, removeSpeakerCallFormat);
}

export async function restoreSpeakerCallFormatAction(input: unknown) {
  return run(input, restoreSpeakerCallFormat);
}

export async function reorderSpeakerCallFormatsAction(input: unknown) {
  return run(input, reorderSpeakerCallFormats);
}

export async function saveSpeakerCallFieldAction(input: unknown) {
  return run(input, saveSpeakerCallField);
}

export async function deleteSpeakerCallFieldAction(input: unknown) {
  return run(input, deleteSpeakerCallField);
}

export async function reorderSpeakerCallFieldsAction(input: unknown) {
  return run(input, reorderSpeakerCallFields);
}
