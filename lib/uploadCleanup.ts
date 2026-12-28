import "server-only";

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { deleteFile, deleteOrganisationObjects, isPrivateFileKey, isPublicDerivativeKey, isStoredUploadKey } from "@/lib/storage";
import { uploadKeyFromUrl } from "@/lib/uploadUrl";

/*
 * Uploaded images are deleted once nothing uses them (docs/SECURITY.md,
 * "Uploads"; the privacy page states the retention):
 * - when a form replaces or clears an image, right after its save commits
 *   (`releaseUploads`);
 * - every other unused upload (never saved, or its record was deleted) by the
 *   hourly sweep in the retention pass, once it is more than a day old
 *   (`sweepOrphanUploads`);
 * - the S3 objects of a deleted organisation (`purgeOrganisationUploads`).
 *
 * The same image can be used by several records (a cloned event keeps the
 * cover, speakers and logos of the original; certificates keep the artwork
 * they were issued with), so a key is deleted only when no column refers to
 * it. Every image column that can hold an upload is listed here; a new one
 * must be added to `referencedUploadKeys`.
 */

const ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const SWEEP_BATCH = 200;

function keyOf(value: string | null | undefined) {
  if (!value) return null;
  // Private sponsor files and speaker slides are stored as bare keys, never as URLs.
  if (isPrivateFileKey(value)) return value;
  const key = isPublicDerivativeKey(value) ? value : uploadKeyFromUrl(value);
  return key && isPublicDerivativeKey(key) ? key : null;
}

/**
 * Every column that can hold an upload, as a URL (`/api/uploads/<key>`, or
 * absolute on whatever public address was configured when it was saved), a
 * bare key, or a key inside a certificate or badge design.
 */
const CERTIFICATE_KEY = /\/certificate-(backgrounds|assets)\//;
const BADGE_BACKGROUND_KEY = /\/badge-backgrounds\//;

const IMAGE_COLUMNS: ReadonlyArray<{ table: string; column: string; only?: RegExp }> = [
  { table: "User", column: "profileImageUrl" },
  { table: "User", column: "image" },
  { table: "Organisation", column: "logoUrl" },
  { table: "Event", column: "coverImageUrl" },
  { table: "EventGroup", column: "coverImageUrl" },
  { table: "EventPage", column: "logoUrl" },
  { table: "EventSpeaker", column: "photoUrl" },
  { table: "EventCrewMember", column: "photoUrl" },
  { table: "EventSponsor", column: "logoUrl" },
  // Sponsor portal (docs/SPONSOR_PORTAL.md): a logo waiting for approval, and
  // deliverable files (private keys, deleted by the same rules).
  { table: "EventSponsorRevision", column: "logoUrl" },
  { table: "EventSponsorDeliverableSubmission", column: "fileKey" },
  // Speaker portal (docs/SPEAKER_PORTAL.md): a photo waiting for approval,
  // and slides (private keys on session resources). Parts of an unfinished
  // upload are never referenced, so the sweep removes them.
  { table: "EventSpeakerRevision", column: "photoUrl" },
  { table: "EventResource", column: "assetKey" },
  { table: "InstanceSetting", column: "instanceLogoKey" },
  // The design, and the snapshot every issued certificate keeps.
  { table: "EventFeedbackForm", column: "certificateTemplate", only: CERTIFICATE_KEY },
  { table: "EventFeedbackResponse", column: "certificateTemplate", only: CERTIFICATE_KEY },
  // The shared badge design's background image (inside the design JSON).
  { table: "EventBadgeDesign", column: "design", only: BADGE_BACKGROUND_KEY },
];

/**
 * The subset of `keys` that some record still uses. Values are matched by
 * containment, not equality, so a URL saved under an older public address,
 * or with anything around the key, still counts as a use: an over-match only
 * keeps a file.
 */
export async function referencedUploadKeys(keys: string[]): Promise<Set<string>> {
  const unique = [...new Set(keys)];
  if (unique.length === 0) return new Set();
  const values = await Promise.all(IMAGE_COLUMNS.map(({ table, column, only }) => {
    const candidates = only ? unique.filter((key) => only.test(key)) : unique;
    if (candidates.length === 0) return Promise.resolve([] as Array<{ value: string }>);
    // Keys hold only [A-Za-z0-9/_.-]; "_" is a LIKE wildcard, which can only over-match.
    const patterns = candidates.map((key) => `%${key}%`);
    return prisma.$queryRaw<Array<{ value: string }>>`
      SELECT ${Prisma.raw(`"${column}"`)}::text AS "value" FROM ${Prisma.raw(`"${table}"`)}
      WHERE ${Prisma.raw(`"${column}"`)} IS NOT NULL AND ${Prisma.raw(`"${column}"`)}::text LIKE ANY(${patterns}::text[])`;
  }));
  const referenced = new Set<string>();
  for (const rows of values) {
    for (const { value } of rows) {
      for (const key of unique) if (value.includes(key)) referenced.add(key);
    }
  }
  return referenced;
}

/** Delete the uploads among `keys` that nothing uses any more. Returns how many were deleted. */
export async function deleteUnreferencedUploads(keys: string[]): Promise<number> {
  const candidates = [...new Set(keys.filter((key) => isStoredUploadKey(key)))];
  if (candidates.length === 0) return 0;
  const referenced = await referencedUploadKeys(candidates);
  let deleted = 0;
  let failed = 0;
  for (const key of candidates) {
    if (referenced.has(key)) continue;
    // One failure (for example a storage key without delete permission) must
    // not stop the rest of the batch; the next sweep tries again.
    try {
      await deleteFile(key);
      deleted += 1;
    } catch {
      failed += 1;
    }
  }
  if (failed > 0) console.error(`[uploads] ${failed} unused upload(s) could not be deleted; check that the storage credentials allow s3:DeleteObject`);
  return deleted;
}

/**
 * After a save has committed: delete the images it replaced or cleared, unless
 * the new values (or any other record) still use them. Accepts upload URLs or
 * storage keys. Never throws; a failure leaves the file for the sweep.
 */
export async function releaseUploads(previous: Array<string | null | undefined>, next: Array<string | null | undefined> = []): Promise<void> {
  const kept = new Set(next.map(keyOf).filter((key): key is string => Boolean(key)));
  const released = previous.map(keyOf).filter((key): key is string => Boolean(key) && !kept.has(key!));
  if (released.length === 0) return;
  try {
    await deleteUnreferencedUploads(released);
  } catch {
    console.error("[uploads] could not delete a replaced upload; the retention sweep will retry");
  }
}

type SweepState = { lastRunAt: number; cursor: string };
const SWEEP_STATE_KEY = Symbol.for("yuyu.orphanUploadSweep");

function sweepState(): SweepState {
  const holder = globalThis as typeof globalThis & { [SWEEP_STATE_KEY]?: SweepState };
  holder[SWEEP_STATE_KEY] ??= { lastRunAt: 0, cursor: "" };
  return holder[SWEEP_STATE_KEY]!;
}

/**
 * Delete uploads that nothing uses and that are more than a day old: images
 * uploaded but never saved, and those of deleted speakers, crew members,
 * events or accounts. Runs at most once an hour per process, one batch per
 * run, walking the `Asset` table so every row is eventually looked at.
 */
export async function sweepOrphanUploads(now = new Date(), options: { force?: boolean } = {}): Promise<number> {
  const state = sweepState();
  if (!options.force && now.getTime() - state.lastRunAt < SWEEP_INTERVAL_MS) return 0;
  state.lastRunAt = now.getTime();
  const assets = await prisma.asset.findMany({
    where: { createdAt: { lt: new Date(now.getTime() - ORPHAN_AGE_MS) }, id: { gt: state.cursor } },
    orderBy: { id: "asc" },
    take: SWEEP_BATCH,
    select: { id: true, key: true },
  });
  state.cursor = assets.length === SWEEP_BATCH ? assets[assets.length - 1]!.id : "";
  return deleteUnreferencedUploads(assets.map((asset) => asset.key));
}

/** After an organisation is deleted: remove its objects from S3. Never throws. */
export async function purgeOrganisationUploads(organisationId: string): Promise<void> {
  try {
    await deleteOrganisationObjects(organisationId);
  } catch {
    console.error("[uploads] could not delete a deleted organisation's files; check that the storage credentials allow s3:ListBucket and s3:DeleteObject");
  }
}

/** Test helper: run the next sweep from the start. */
export function resetOrphanUploadSweep() {
  const state = sweepState();
  state.lastRunAt = 0;
  state.cursor = "";
}
