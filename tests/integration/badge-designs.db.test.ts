import { randomUUID } from "node:crypto";
import { EventPermission, EventPrivacyType, EventStatus, MembershipRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const limits = vi.hoisted(() => {
  // Store background images in the database provider: CI sets S3_* for the build, with no bucket behind it.
  delete process.env.S3_BUCKET;
  delete process.env.S3_REGION;
  return { limited: false };
});
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => limits.limited, isUserRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { defaultIdCardPrintSettings, normalizeIdCardPrintSettings, type IdCardPrintSettings } from "@/lib/idCardPrint";
import sharp from "sharp";
import { BADGE_DESIGN_CONFLICT_MESSAGE, loadSharedBadgeDesign, saveBadgeDesignForUser, uploadBadgeBackgroundForUser } from "@/lib/core/badgeDesigns";
import { referencedUploadKeys } from "@/lib/uploadCleanup";
import { BADGE_DESIGN_MAX_BYTES, badgeDesignStoredBytes } from "@/lib/badgeDesignSchema";

/*
 * Shared badge designs (docs/FEATURES.md, "Badge printing"): who may save,
 * tenant isolation, the version check between desks, normalisation, the
 * audit row and what deleting an event or the last saver does.
 */

const suffix = randomUUID().replace(/-/g, "");
const ids = {
  orgA: "", orgB: "", eventA: "", eventA2: "", eventB: "",
  owner: "", admin: "", member: "", checker: "", editor: "", otherChecker: "", ownerB: "", outsider: "",
};
let orgASlug = "";
let orgBSlug = "";
const userIds: string[] = [];
const eventTitle = "Badge Day";
const orgName = "Badges A";

async function makeEvent(organisationId: string, label: string) {
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: eventTitle,
      slug: `badges-${label}-${suffix}`,
      startDateTime: new Date("2035-01-01T10:00:00.000Z"),
      endDateTime: new Date("2035-01-01T18:00:00.000Z"),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
    },
  });
  return event.id;
}

async function makeUser(label: string, membership?: { organisationId: string; role: MembershipRole }) {
  const user = await prisma.user.create({
    data: {
      email: `badges-${label}-${suffix}@example.test`,
      name: `Badges ${label}`,
      emailVerified: new Date(),
      ...(membership ? { memberships: { create: membership } } : {}),
    },
  });
  userIds.push(user.id);
  return user.id;
}

const design = (patch: Partial<IdCardPrintSettings> = {}) => normalizeIdCardPrintSettings({ ...defaultIdCardPrintSettings(eventTitle, orgName), ...patch }, eventTitle, orgName);
const save = (actor: string | null, patch: Partial<IdCardPrintSettings>, expectedVersion: number, target: Record<string, unknown> = {}) =>
  saveBadgeDesignForUser(actor, { organisationSlug: orgASlug, eventId: ids.eventA, design: design(patch), expectedVersion, ...target });

beforeAll(async () => {
  orgASlug = `badges-a-${suffix}`;
  orgBSlug = `badges-b-${suffix}`;
  ids.orgA = (await prisma.organisation.create({ data: { name: orgName, slug: orgASlug } })).id;
  ids.orgB = (await prisma.organisation.create({ data: { name: "Badges B", slug: orgBSlug } })).id;
  ids.owner = await makeUser("owner", { organisationId: ids.orgA, role: MembershipRole.OWNER });
  ids.admin = await makeUser("admin", { organisationId: ids.orgA, role: MembershipRole.ADMIN });
  ids.member = await makeUser("member", { organisationId: ids.orgA, role: MembershipRole.MEMBER });
  ids.checker = await makeUser("checker");
  ids.editor = await makeUser("editor");
  ids.otherChecker = await makeUser("other-checker");
  ids.outsider = await makeUser("outsider");
  ids.ownerB = await makeUser("owner-b", { organisationId: ids.orgB, role: MembershipRole.OWNER });
  ids.eventA = await makeEvent(ids.orgA, "a");
  ids.eventA2 = await makeEvent(ids.orgA, "a2");
  ids.eventB = await makeEvent(ids.orgB, "b");
  await prisma.eventCollaborator.create({ data: { eventId: ids.eventA, userId: ids.checker, permissions: [EventPermission.CHECK_IN] } });
  await prisma.eventCollaborator.create({ data: { eventId: ids.eventA, userId: ids.editor, permissions: [EventPermission.EDIT_DETAILS, EventPermission.MANAGE_REGISTRATIONS] } });
  // CHECK_IN on a different event of the same organisation only.
  await prisma.eventCollaborator.create({ data: { eventId: ids.eventA2, userId: ids.otherChecker, permissions: [EventPermission.CHECK_IN] } });
});

afterAll(async () => {
  await prisma.organisation.deleteMany({ where: { id: { in: [ids.orgA, ids.orgB] } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe.sequential("shared badge designs", () => {
  it("has no shared design until someone saves one", async () => {
    await expect(loadSharedBadgeDesign({ id: ids.eventA, title: eventTitle }, orgName)).resolves.toBeNull();
  });

  it("refuses people without check-in access, without revealing other organisations' events", async () => {
    for (const actor of [ids.member, ids.editor]) {
      expect(await save(actor, { heading: "Nope" }, 0)).toEqual({ ok: false, error: "You do not have permission to change the badge design." });
    }
    // Check-in access to another event of the organisation, or none at all: the event stays hidden.
    for (const actor of [ids.otherChecker, ids.outsider]) {
      expect(await save(actor, { heading: "Nope" }, 0)).toEqual({ ok: false, error: "Event not found." });
    }
    expect(await save(null, { heading: "Nope" }, 0)).toEqual({ ok: false, error: "You must be signed in." });
    // Another organisation's owner, through either organisation's slug.
    expect(await save(ids.ownerB, { heading: "Cross" }, 0)).toEqual({ ok: false, error: "Event not found." });
    expect(await save(ids.ownerB, { heading: "Cross" }, 0, { organisationSlug: orgBSlug })).toEqual({ ok: false, error: "Event not found." });
    // An owner of A naming B's event through A's slug.
    expect(await save(ids.owner, { heading: "Cross" }, 0, { eventId: ids.eventB })).toEqual({ ok: false, error: "Event not found." });
    expect(await save(ids.owner, { heading: "Cross" }, 0, { organisationSlug: `missing-${suffix}` })).toEqual({ ok: false, error: "Event not found." });
    expect(await prisma.eventBadgeDesign.count({ where: { eventId: { in: [ids.eventA, ids.eventB] } } })).toBe(0);
    expect(await prisma.auditEvent.count({ where: { action: "BADGE_DESIGN_SAVED", organisationId: { in: [ids.orgA, ids.orgB] } } })).toBe(0);
  });

  it("refuses malformed designs and rate-limited callers before touching the event", async () => {
    expect(await saveBadgeDesignForUser(ids.owner, { organisationSlug: orgASlug, eventId: ids.eventA, design: { ...design(), extra: 1 }, expectedVersion: 0 }))
      .toEqual({ ok: false, error: "Check the badge design and try again." });
    expect(await saveBadgeDesignForUser(ids.owner, { organisationSlug: orgASlug, eventId: ids.eventA, design: design(), expectedVersion: 0, organisationId: ids.orgA }))
      .toEqual({ ok: false, error: "Check the badge design and try again." });
    // Control characters would outgrow the database's size check as JSON escapes: refused cleanly instead.
    const keys = Array.from({ length: 16 }, (_, index) => `${"\u0001".repeat(158)}${String(index).padStart(2, "0")}`);
    expect(await save(ids.owner, { heading: "\u001f".repeat(120), printFieldKeys: keys, printFieldLabels: Object.fromEntries(keys.map((key) => [key, "\u0002".repeat(60)])) }, 0))
      .toEqual({ ok: false, error: "Check the badge design and try again." });
    limits.limited = true;
    try {
      expect(await save(ids.owner, {}, 0)).toEqual({ ok: false, error: "Too many badge design saves. Try again shortly." });
    } finally {
      limits.limited = false;
    }
    expect(await prisma.eventBadgeDesign.count({ where: { eventId: ids.eventA } })).toBe(0);
  });

  it("lets a CHECK_IN co-organiser save the first design, normalised and audited without its text", async () => {
    const result = await save(ids.checker, { heading: "Welcome, makers", template: "bold", elementPositions: { ...design().elementPositions, qr: { xMm: 299, yMm: 299 } } }, 0);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.version).toBe(1);
    expect(result.data.settings.heading).toBe("Welcome, makers");
    expect(result.data.settings.template).toBe("bold");
    // Positions are clamped onto the card, exactly as the designer would.
    expect(result.data.settings.elementPositions.qr.xMm).toBeLessThan(105);
    expect(result.data.settings.elementPositions.qr.yMm).toBeLessThan(148);
    const row = await prisma.eventBadgeDesign.findUniqueOrThrow({ where: { eventId: ids.eventA } });
    expect(row.version).toBe(1);
    expect(row.updatedByUserId).toBe(ids.checker);
    expect(row.design).toEqual(result.data.settings);
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "BADGE_DESIGN_SAVED", targetId: row.id } });
    expect(audit).toMatchObject({ actorUserId: ids.checker, organisationId: ids.orgA, targetType: "EventBadgeDesign" });
    expect(audit.metadata).toEqual({ eventId: ids.eventA, version: 1, template: "bold", stock: "blank", background: false, widthMm: 105, heightMm: 148 });
    expect(JSON.stringify(audit.metadata)).not.toContain("Welcome");
    await expect(loadSharedBadgeDesign({ id: ids.eventA, title: eventTitle }, orgName)).resolves.toMatchObject({ version: 1, settings: { heading: "Welcome, makers" } });
  });

  it("refuses a save made on an older version and hands back the newer design", async () => {
    // A second desk still thinks nothing is shared.
    const stale = await save(ids.owner, { heading: "Desk two" }, 0);
    expect(stale).toMatchObject({ ok: false, error: BADGE_DESIGN_CONFLICT_MESSAGE, conflict: { version: 1, settings: { heading: "Welcome, makers" } } });
    // Choosing "Save mine instead" names the version it now replaces.
    const replaced = await save(ids.owner, { heading: "Desk two" }, 1);
    expect(replaced).toMatchObject({ ok: true, data: { version: 2, settings: { heading: "Desk two" } } });
    const again = await save(ids.admin, { heading: "Desk three" }, 1);
    expect(again).toMatchObject({ ok: false, conflict: { version: 2 } });
    const row = await prisma.eventBadgeDesign.findUniqueOrThrow({ where: { eventId: ids.eventA } });
    expect(row).toMatchObject({ version: 2, updatedByUserId: ids.owner });
    expect(await prisma.auditEvent.count({ where: { action: "BADGE_DESIGN_SAVED", organisationId: ids.orgA } })).toBe(2);
  });

  it("lets exactly one of two desks saving on the same version win", async () => {
    const results = await Promise.all([
      save(ids.owner, { heading: "Race one" }, 2),
      save(ids.admin, { heading: "Race two" }, 2),
      save(ids.checker, { heading: "Race three" }, 2),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok && result.conflict?.version === 3)).toHaveLength(2);
    const row = await prisma.eventBadgeDesign.findUniqueOrThrow({ where: { eventId: ids.eventA } });
    expect(row.version).toBe(3);
  });

  it("lets exactly one of two first saves win on a fresh event", async () => {
    const target = { eventId: ids.eventA2 };
    const results = await Promise.all([
      save(ids.owner, { heading: "First one" }, 0, target),
      save(ids.admin, { heading: "First two" }, 0, target),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toMatchObject({ ok: false, error: BADGE_DESIGN_CONFLICT_MESSAGE, conflict: { version: 1 } });
    expect(await prisma.eventBadgeDesign.count({ where: { eventId: ids.eventA2 } })).toBe(1);
  });

  it("keeps the database CHECKs behind the application's validation", async () => {
    const row = await prisma.eventBadgeDesign.findUniqueOrThrow({ where: { eventId: ids.eventA } });
    await expect(prisma.$executeRaw`UPDATE "EventBadgeDesign" SET "version" = 0 WHERE "id" = ${row.id}`).rejects.toThrow();
    await expect(prisma.$executeRaw`UPDATE "EventBadgeDesign" SET "design" = '[]'::jsonb WHERE "id" = ${row.id}`).rejects.toThrow();
    await expect(prisma.$executeRaw`UPDATE "EventBadgeDesign" SET "design" = jsonb_build_object('x', repeat('a', 40000)) WHERE "id" = ${row.id}`).rejects.toThrow();
    // The application's byte estimate never falls below what the CHECK measures.
    const keys = Array.from({ length: 16 }, (_, index) => `${"\u20ac\"\\".repeat(52)}${String(index).padStart(4, "0")}`);
    const largest = design({ heading: "\u20ac".repeat(120), printFieldKeys: keys, printFieldLabels: Object.fromEntries(keys.map((key) => [key, "\u20ac".repeat(60)])) });
    const [measured] = await prisma.$queryRaw<Array<{ bytes: number }>>`SELECT octet_length(${JSON.stringify(largest)}::jsonb::text)::int AS "bytes"`;
    expect(badgeDesignStoredBytes(largest)).toBeGreaterThanOrEqual(measured.bytes);
    expect(badgeDesignStoredBytes(largest)).toBeLessThanOrEqual(BADGE_DESIGN_MAX_BYTES);
  });

  it("normalises a stored design again when a desk loads it", async () => {
    await prisma.eventBadgeDesign.update({ where: { eventId: ids.eventA }, data: { design: { heading: "Old release", widthMm: 1000 } } });
    const loaded = await loadSharedBadgeDesign({ id: ids.eventA, title: eventTitle }, orgName);
    expect(loaded?.settings.heading).toBe("Old release");
    expect(loaded?.settings.widthMm).toBe(300);
    expect(loaded?.settings.template).toBe("classic");
  });

  it("keeps the design when its last saver's account is deleted, and drops it with the event", async () => {
    const before = await prisma.eventBadgeDesign.findUniqueOrThrow({ where: { eventId: ids.eventA2 } });
    expect(before.updatedByUserId).not.toBeNull();
    await prisma.user.delete({ where: { id: before.updatedByUserId! } });
    userIds.splice(userIds.indexOf(before.updatedByUserId!), 1);
    await expect(prisma.eventBadgeDesign.findUniqueOrThrow({ where: { eventId: ids.eventA2 } })).resolves.toMatchObject({ updatedByUserId: null });
    await prisma.event.delete({ where: { id: ids.eventA2 } });
    expect(await prisma.eventBadgeDesign.count({ where: { eventId: ids.eventA2 } })).toBe(0);
  });
});

describe.sequential("badge backgrounds", () => {
  let eventId = "";
  // Its own owner: an earlier test deletes whichever of the shared owner and admin won a race.
  let owner = "";
  const png = async (width = 200, height = 300) => new File([new Uint8Array(await sharp({ create: { width, height, channels: 3, background: "#f80" } }).png().toBuffer())], "card.png", { type: "image/png" });
  const upload = async (actor: string | null, file: unknown, target: { organisationSlug?: string; eventId?: string } = {}) =>
    uploadBadgeBackgroundForUser(actor, { organisationSlug: target.organisationSlug ?? orgASlug, eventId: target.eventId ?? eventId, file });
  const saveOn = (actor: string, patch: Partial<IdCardPrintSettings>, expectedVersion: number) =>
    saveBadgeDesignForUser(actor, { organisationSlug: orgASlug, eventId, design: design(patch), expectedVersion });

  beforeAll(async () => {
    eventId = await makeEvent(ids.orgA, "backgrounds");
    owner = await makeUser("backgrounds-owner", { organisationId: ids.orgA, role: MembershipRole.OWNER });
    await prisma.eventCollaborator.create({ data: { eventId, userId: ids.checker, permissions: [EventPermission.CHECK_IN] } });
  });

  it("uploads a re-encoded WebP under the organisation for someone with check-in access, and audits it", async () => {
    const result = await upload(ids.checker, await png());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.url).toMatch(new RegExp(`^/api/uploads/organisations/${ids.orgA}/badge-backgrounds/[0-9a-f-]{36}\\.webp$`));
    const key = result.data.url.slice("/api/uploads/".length);
    await expect(prisma.asset.findUniqueOrThrow({ where: { key } })).resolves.toMatchObject({ organisationId: ids.orgA, contentType: "image/webp" });
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "BADGE_BACKGROUND_UPLOADED", organisationId: ids.orgA }, orderBy: { createdAt: "desc" } });
    expect(audit).toMatchObject({ actorUserId: ids.checker, targetType: "Event", targetId: eventId });
  });

  it("refuses uploads from people who cannot change the design, without revealing other organisations' events", async () => {
    const file = await png();
    expect(await upload(null, file)).toEqual({ ok: false, error: "You must be signed in." });
    expect(await upload(ids.member, file)).toEqual({ ok: false, error: "You do not have permission to change the badge design." });
    for (const actor of [ids.otherChecker, ids.outsider, ids.ownerB]) {
      expect(await upload(actor, file)).toEqual({ ok: false, error: "Event not found." });
    }
    expect(await upload(owner, file, { eventId: ids.eventB })).toEqual({ ok: false, error: "Event not found." });
    expect(await prisma.asset.count({ where: { organisationId: ids.orgB, key: { contains: "badge-backgrounds" } } })).toBe(0);
  });

  it("refuses files that are not a single safe image, and rate-limited callers", async () => {
    expect(await upload(owner, null)).toEqual({ ok: false, error: "Choose a JPEG, PNG, or WebP up to 5 MB." });
    expect(await upload(owner, new File([new Uint8Array(6 * 1024 * 1024)], "big.png", { type: "image/png" }))).toEqual({ ok: false, error: "Choose a JPEG, PNG, or WebP up to 5 MB." });
    const notImage = await upload(owner, new File([new TextEncoder().encode("<svg onload=alert(1)>")], "card.png", { type: "image/png" }));
    expect(notImage.ok).toBe(false);
    limits.limited = true;
    try {
      expect(await upload(owner, await png())).toEqual({ ok: false, error: "Too many uploads. Try again shortly." });
    } finally {
      limits.limited = false;
    }
  });

  it("saves a design only with a background this organisation uploaded, and keeps it from the sweep", async () => {
    const uploaded = await upload(owner, await png());
    if (!uploaded.ok) throw new Error(uploaded.error);
    const missing = `/api/uploads/organisations/${ids.orgA}/badge-backgrounds/123e4567-e89b-42d3-a456-426614174000.webp`;
    const otherOrg = uploaded.data.url.replace(ids.orgA, ids.orgB);
    for (const backgroundImageUrl of [missing, otherOrg]) {
      expect(await saveOn(owner, { stock: "preprinted", backgroundImageUrl }, 0)).toEqual({ ok: false, error: "The background image is no longer available. Upload it again, or remove it." });
    }
    const saved = await saveOn(owner, { stock: "preprinted", backgroundImageUrl: uploaded.data.url }, 0);
    expect(saved).toMatchObject({ ok: true, data: { version: 1, settings: { stock: "preprinted", template: "minimal", backgroundImageUrl: uploaded.data.url } } });
    const key = uploaded.data.url.slice("/api/uploads/".length);
    expect(await referencedUploadKeys([key])).toEqual(new Set([key]));
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "BADGE_DESIGN_SAVED", organisationId: ids.orgA }, orderBy: { createdAt: "desc" } });
    expect(audit.metadata).toMatchObject({ stock: "preprinted", background: true });
    expect(JSON.stringify(audit.metadata)).not.toContain("badge-backgrounds");
  });

  it("deletes the background a save replaces or removes, unless something still uses it", async () => {
    const current = await loadSharedBadgeDesign({ id: eventId, title: eventTitle }, orgName);
    const firstKey = current!.settings.backgroundImageUrl!.slice("/api/uploads/".length);
    const next = await upload(owner, await png(300, 200));
    if (!next.ok) throw new Error(next.error);
    expect(await saveOn(owner, { stock: "preprinted", backgroundImageUrl: next.data.url }, 1)).toMatchObject({ ok: true });
    expect(await prisma.asset.count({ where: { key: firstKey } })).toBe(0);
    const nextKey = next.data.url.slice("/api/uploads/".length);
    expect(await saveOn(owner, { stock: "preprinted", backgroundImageUrl: null }, 2)).toMatchObject({ ok: true, data: { settings: { backgroundImageUrl: null } } });
    expect(await prisma.asset.count({ where: { key: nextKey } })).toBe(0);
  });
});
