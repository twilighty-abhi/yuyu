"use server";

import { auth } from "@/lib/auth";
import {
  deleteSpeakerQuestionForUser,
  emailSpeakerShareKitForUser,
  giveSpeakerTicketForUser,
  inviteSpeakerForUser,
  removeSpeakerTicketForUser,
  reorderSpeakerQuestionsForUser,
  reviewSpeakerRevisionForUser,
  revokeSpeakerAccessForUser,
  saveSpeakerPortalSettingsForUser,
  saveSpeakerQuestionForUser,
  setSlidesVisibilityForUser,
  setSpeakerEmailForUser,
} from "@/lib/core/speakerPortal";
import {
  confirmSpeakerSession,
  finishSlidesUpload,
  removeSlides,
  saveSpeakerAnswers,
  submitSpeakerProfile,
  uploadSlidesChunk,
  type SpeakerCredential,
} from "@/lib/core/speakerPortalPublic";
import { startOutboxWorker } from "@/lib/outboxWorker";
import type { ActionResult } from "./org";

/*
 * Speaker portal Server Actions (docs/SPEAKER_PORTAL.md). Thin wrappers: the
 * organiser actions resolve the signed-in user and call lib/core/speakerPortal.ts
 * (MANAGE_SPEAKERS on the event); the portal actions build the speaker's
 * credential (the `/speaker/{token}` link, or the signed-in user plus a
 * speaker id from Account → Speaking) and call lib/core/speakerPortalPublic.ts,
 * where it is checked on every call.
 */

async function currentUserId() {
  const session = await auth();
  return session?.user?.id ?? null;
}

/** The portal credential a request carries: `token`, or `speakerId` for a signed-in speaker. */
async function credentialOf(source: { token?: unknown; speakerId?: unknown }): Promise<SpeakerCredential | null> {
  if (typeof source.token === "string" && source.token) return { kind: "token", token: source.token };
  if (typeof source.speakerId === "string" && source.speakerId) {
    const userId = await currentUserId();
    return userId ? { kind: "account", userId, speakerId: source.speakerId } : null;
  }
  return null;
}

const CLOSED: ActionResult = { ok: false, error: "This speaker portal link no longer works. Ask the organisers for a new one." };

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

function upload(formData: FormData, name: string): File | null {
  const value = formData.get(name);
  return value instanceof File && value.size > 0 ? value : null;
}

function formCredential(formData: FormData) {
  return credentialOf({ token: text(formData, "token"), speakerId: text(formData, "speakerId") });
}

/* ---------- Organisers (Event page → Speakers) ---------- */

export async function setSpeakerEmail(input: unknown): Promise<ActionResult<{ changed: boolean }>> {
  return setSpeakerEmailForUser(await currentUserId(), input);
}

export async function inviteSpeaker(input: unknown): Promise<ActionResult<{ reissued: boolean }>> {
  const result = await inviteSpeakerForUser(await currentUserId(), input);
  if (result.ok) startOutboxWorker();
  return result;
}

export async function revokeSpeakerAccess(input: unknown): Promise<ActionResult> {
  return revokeSpeakerAccessForUser(await currentUserId(), input);
}

export async function saveSpeakerPortalSettings(input: unknown): Promise<ActionResult> {
  return saveSpeakerPortalSettingsForUser(await currentUserId(), input);
}

export async function reviewSpeakerRevision(input: unknown): Promise<ActionResult> {
  return reviewSpeakerRevisionForUser(await currentUserId(), input);
}

export async function setSlidesVisibility(input: unknown): Promise<ActionResult> {
  return setSlidesVisibilityForUser(await currentUserId(), input);
}

export async function giveSpeakerTicket(input: unknown): Promise<ActionResult> {
  const result = await giveSpeakerTicketForUser(await currentUserId(), input);
  if (result.ok) startOutboxWorker();
  return result;
}

export async function removeSpeakerTicket(input: unknown): Promise<ActionResult> {
  return removeSpeakerTicketForUser(await currentUserId(), input);
}

export async function emailSpeakerShareKit(input: unknown): Promise<ActionResult> {
  const result = await emailSpeakerShareKitForUser(await currentUserId(), input);
  if (result.ok) startOutboxWorker();
  return result;
}

/** The private question builder (components/registration/EventRegistrationFormEditor.tsx). */
export async function saveSpeakerQuestionAction(input: unknown): Promise<ActionResult<{ fieldId: string }>> {
  return saveSpeakerQuestionForUser(await currentUserId(), input);
}

export async function deleteSpeakerQuestionAction(input: unknown): Promise<ActionResult> {
  return deleteSpeakerQuestionForUser(await currentUserId(), input);
}

export async function reorderSpeakerQuestionsAction(input: unknown): Promise<ActionResult> {
  return reorderSpeakerQuestionsForUser(await currentUserId(), input);
}

/* ---------- Speakers (the portal) ---------- */

/** Portal → Profile: FormData with the credential, the profile fields and an optional `photo`. */
export async function submitSpeakerProfileAction(formData: FormData): Promise<ActionResult<{ live: boolean }>> {
  const credential = await formCredential(formData);
  if (!credential) return CLOSED as ActionResult<{ live: boolean }>;
  return submitSpeakerProfile(
    credential,
    {
      name: text(formData, "name"),
      headline: text(formData, "headline"),
      organisation: text(formData, "organisation"),
      bioHtml: text(formData, "bioHtml"),
      websiteUrl: text(formData, "websiteUrl"),
      linkedinUrl: text(formData, "linkedinUrl"),
      xUrl: text(formData, "xUrl"),
    },
    upload(formData, "photo"),
  );
}

/** Portal → Sessions: confirm one session (`token` or `speakerId`, and `sessionId`). */
export async function confirmSpeakerSessionAction(input: { token?: string; speakerId?: string; sessionId: string }): Promise<ActionResult<{ ticketSent: boolean }>> {
  const credential = await credentialOf(input ?? {});
  if (!credential) return CLOSED as ActionResult<{ ticketSent: boolean }>;
  const result = await confirmSpeakerSession(credential, { sessionId: input?.sessionId });
  if (result.ok && result.data?.ticketSent) startOutboxWorker();
  return result;
}

/** Portal → Questions: the speaker's answers by question key. */
export async function saveSpeakerAnswersAction(input: { token?: string; speakerId?: string; answers: Record<string, unknown> }): Promise<ActionResult> {
  const credential = await credentialOf(input ?? {});
  if (!credential) return CLOSED;
  return saveSpeakerAnswers(credential, input?.answers);
}

/** Portal → Slides: one part of a PDF (FormData with the credential, `sessionId`, `uploadId`, `index` and `chunk`). */
export async function uploadSlidesChunkAction(formData: FormData): Promise<ActionResult> {
  const credential = await formCredential(formData);
  if (!credential) return CLOSED;
  return uploadSlidesChunk(credential, { sessionId: text(formData, "sessionId"), uploadId: text(formData, "uploadId"), index: text(formData, "index") }, upload(formData, "chunk"));
}

/** Portal → Slides: join the parts into the session's slides. */
export async function finishSlidesUploadAction(input: { token?: string; speakerId?: string; sessionId: string; uploadId: string; parts: number; fileName: string }): Promise<ActionResult> {
  const credential = await credentialOf(input ?? {});
  if (!credential) return CLOSED;
  return finishSlidesUpload(credential, { sessionId: input?.sessionId, uploadId: input?.uploadId, parts: input?.parts, fileName: input?.fileName ?? "" });
}

/** Portal → Slides: remove the speaker's slides from one session. */
export async function removeSlidesAction(input: { token?: string; speakerId?: string; sessionId: string }): Promise<ActionResult> {
  const credential = await credentialOf(input ?? {});
  if (!credential) return CLOSED;
  return removeSlides(credential, { sessionId: input?.sessionId });
}
