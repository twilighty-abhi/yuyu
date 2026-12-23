import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { downloadFile, getPublicUrl, uploadFile } from "@/lib/storage";
import { updateAccountProfileForUser } from "@/lib/core/accountProfile";
import { referencedUploadKeys, releaseUploads, resetOrphanUploadSweep, sweepOrphanUploads } from "@/lib/uploadCleanup";

/*
 * Uploaded images are deleted once nothing uses them (lib/uploadCleanup.ts):
 * at once when a save replaces or clears them, and by the retention sweep
 * when they are unused and more than a day old. A file still used by another
 * record (a cloned event, an issued certificate) is never deleted.
 * Without S3 settings the test stores files in the database, as development does.
 */

const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
let userId = "";
let organisationId = "";
const webp = Buffer.from("RIFF0000WEBPVP8 test-bytes");

async function store(key: string, options: { organisationId?: string; userId?: string; createdAt?: Date } = {}) {
  await uploadFile({ key, body: webp, contentType: "image/webp", organisationId: options.organisationId, userId: options.userId });
  if (options.createdAt) await prisma.asset.update({ where: { key }, data: { createdAt: options.createdAt } });
  return key;
}
const profileKey = () => `users/${userId}/profile-images/${randomUUID()}.webp`;
const orgKey = (category: string) => `organisations/${organisationId}/${category}/${randomUUID()}.webp`;
const exists = async (key: string) => (await downloadFile(key)) !== null;

describe.sequential("uploaded images are deleted once nothing uses them", () => {
  beforeAll(async () => {
    // Files go to the database, as in development, instead of the CI bucket.
    vi.stubEnv("S3_BUCKET", "");
    vi.stubEnv("S3_REGION", "");
    userId = (await prisma.user.create({ data: { name: "Upload Owner", email: `uploads-${suffix}@example.test`, emailVerified: new Date() } })).id;
    organisationId = (await prisma.organisation.create({ data: { name: "Uploads", slug: `uploads-${suffix}` } })).id;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await prisma.asset.deleteMany({ where: { key: { startsWith: `users/${userId}/` } } });
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    if (userId) await prisma.user.delete({ where: { id: userId } });
    await prisma.$disconnect();
  });

  it("stops serving a replaced profile photo and keeps the new one", async () => {
    const first = await store(profileKey(), { userId });
    const second = await store(profileKey(), { userId });
    await expect(updateAccountProfileForUser(userId, { name: "Upload Owner", profileImageUrl: getPublicUrl(first) })).resolves.toMatchObject({ ok: true });
    await expect(updateAccountProfileForUser(userId, { name: "Upload Owner", profileImageUrl: getPublicUrl(second) })).resolves.toMatchObject({ ok: true });
    await expect(exists(first)).resolves.toBe(false);
    await expect(exists(second)).resolves.toBe(true);
    // Removing the photo deletes it too.
    await expect(updateAccountProfileForUser(userId, { name: "Upload Owner", profileImageUrl: "" })).resolves.toMatchObject({ ok: true });
    await expect(exists(second)).resolves.toBe(false);
  });

  it("keeps a file another record still uses, whatever form its URL was saved in", async () => {
    const cover = await store(orgKey("event-covers"), { organisationId });
    const event = await prisma.event.create({
      data: {
        organisationId, title: "Clone", slug: `clone-${suffix}`, timezone: "UTC",
        startDateTime: new Date("2030-01-01T10:00:00Z"), endDateTime: new Date("2030-01-01T11:00:00Z"),
        // Saved under an earlier public address.
        coverImageUrl: `https://old-address.example.test/api/uploads/${cover}`,
      },
    });
    await releaseUploads([getPublicUrl(cover)]);
    await expect(exists(cover)).resolves.toBe(true);
    await prisma.event.update({ where: { id: event.id }, data: { coverImageUrl: null } });
    await releaseUploads([getPublicUrl(cover)]);
    await expect(exists(cover)).resolves.toBe(false);
  });

  it("counts a key inside a certificate design or an issued certificate's snapshot as a use", async () => {
    const background = await store(orgKey("certificate-backgrounds"), { organisationId });
    const event = await prisma.event.create({
      data: {
        organisationId, title: "Certificates", slug: `certs-${suffix}`, timezone: "UTC",
        startDateTime: new Date("2030-01-01T10:00:00Z"), endDateTime: new Date("2030-01-01T11:00:00Z"),
        feedbackForm: { create: { certificateEnabled: true, certificateTemplate: { version: 2, backgroundKey: background, elements: [] } } },
      },
    });
    await expect(referencedUploadKeys([background])).resolves.toEqual(new Set([background]));
    await prisma.eventFeedbackForm.update({ where: { eventId: event.id }, data: { certificateTemplate: { version: 2, backgroundKey: "organisations/other/certificate-backgrounds/x.webp", elements: [] } } });
    await expect(referencedUploadKeys([background])).resolves.toEqual(new Set());
  });

  it("sweeps unused uploads older than a day, and only those", async () => {
    const dayAndAHourAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
    const orphan = await store(orgKey("event-speakers"), { organisationId, createdAt: dayAndAHourAgo });
    const fresh = await store(orgKey("event-speakers"), { organisationId });
    const used = await store(orgKey("organisation-logos"), { organisationId, createdAt: dayAndAHourAgo });
    await prisma.organisation.update({ where: { id: organisationId }, data: { logoUrl: getPublicUrl(used) } });
    resetOrphanUploadSweep();
    // Walk the whole table in batches until the sweep wraps around.
    for (let pass = 0; pass < 50; pass += 1) {
      await sweepOrphanUploads(new Date(), { force: true });
      if (!(await exists(orphan))) break;
    }
    await expect(exists(orphan)).resolves.toBe(false);
    await expect(exists(fresh)).resolves.toBe(true);
    await expect(exists(used)).resolves.toBe(true);
  });
});
