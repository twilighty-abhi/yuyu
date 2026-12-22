import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { createOrgInvite } from "@/app/actions/org-invites";
import { acceptOrganisationInviteToken } from "@/lib/inviteAcceptance";
import { hashOrganisationInviteToken, organisationInviteTokenPlaceholder } from "@/lib/organisationInviteToken";

/*
 * Organisation invite links are stored only as a SHA-256 digest (audit
 * 2026-12, Y-95), like every other bearer link: the raw token exists only in
 * the create action's response, so a database or backup copy yields no
 * usable invite.
 */

const suffix = randomUUID().replace(/-/g, "");
let organisationId = "";
let orgSlug = "";
let ownerId = "";
let joinerId = "";

describe.sequential("organisation invite tokens are stored hashed", () => {
  beforeAll(async () => {
    const [owner, joiner, organisation] = await Promise.all([
      prisma.user.create({ data: { name: "Hash owner", email: `org-invite-hash-owner-${suffix}@example.test`, emailVerified: new Date() } }),
      prisma.user.create({ data: { name: "Hash joiner", email: `org-invite-hash-joiner-${suffix}@example.test`, emailVerified: new Date() } }),
      prisma.organisation.create({ data: { name: "Invite hash org", slug: `org-invite-hash-${suffix}` } }),
    ]);
    ownerId = owner.id;
    joinerId = joiner.id;
    organisationId = organisation.id;
    orgSlug = organisation.slug;
    await prisma.membership.create({ data: { userId: ownerId, organisationId, role: "OWNER" } });
  });

  afterAll(async () => {
    identity.id = "";
    if (organisationId) await prisma.organisation.deleteMany({ where: { id: organisationId } });
    await prisma.user.deleteMany({ where: { id: { in: [ownerId, joinerId].filter(Boolean) } } });
    await prisma.$disconnect();
  });

  it("stores only the digest of a new link, which is returned once and works", async () => {
    identity.id = ownerId;
    const created = await createOrgInvite({ organisationSlug: orgSlug });
    expect(created.ok).toBe(true);
    const { token, inviteId } = created.ok ? created.data! : { token: "", inviteId: "" };
    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);

    const row = await prisma.organisationInvite.findUniqueOrThrow({ where: { id: inviteId } });
    // The legacy column holds only a placeholder, never the link.
    expect(row.token).toMatch(/^hashed:/);
    expect(row.tokenHash).toBe(hashOrganisationInviteToken(token));
    expect(JSON.stringify(row)).not.toContain(token);

    // A copy of the stored digest is not a working link.
    expect(await acceptOrganisationInviteToken(row.tokenHash!, joinerId)).toEqual({ ok: false, reason: "unavailable" });
    // Nor is the placeholder: it is refused before any lookup and never matches a raw-token lookup.
    expect(await acceptOrganisationInviteToken(row.token, joinerId)).toEqual({ ok: false, reason: "unavailable" });
    await expect(acceptOrganisationInviteToken(token, joinerId)).resolves.toEqual({ ok: true, href: `/dashboard/${orgSlug}` });
    await expect(prisma.membership.count({ where: { organisationId, userId: joinerId } })).resolves.toBe(1);
  });

  it("refuses a digest that is not 64 lowercase hex characters", async () => {
    await expect(
      prisma.organisationInvite.create({ data: { organisationId, tokenHash: "not-a-digest", token: organisationInviteTokenPlaceholder(), role: "MEMBER", createdByUserId: ownerId } }),
    ).rejects.toThrow();
  });

  it("the placeholder can never be a link token", () => {
    for (let i = 0; i < 50; i += 1) expect(organisationInviteTokenPlaceholder()).not.toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("a raw-token invite stored by a previous-release replica works once, and is hashed and cleared on use", async () => {
    // What the previous release writes during a rolling deploy: the raw token, no digest.
    const raw = `legacy_${suffix}_raw_invite_token`;
    const legacy = await prisma.organisationInvite.create({ data: { organisationId, token: raw, role: "MEMBER", createdByUserId: ownerId, expiresAt: new Date(Date.now() + 86_400_000) } });
    const second = await prisma.user.create({ data: { name: "Legacy joiner", email: `org-invite-hash-legacy-${suffix}@example.test`, emailVerified: new Date() } });
    try {
      await expect(acceptOrganisationInviteToken(raw, second.id)).resolves.toEqual({ ok: true, href: `/dashboard/${orgSlug}` });
      const after = await prisma.organisationInvite.findUniqueOrThrow({ where: { id: legacy.id } });
      expect(after.tokenHash).toBe(hashOrganisationInviteToken(raw));
      expect(after.token).toMatch(/^hashed:/);
      expect(after.usedByUserId).toBe(second.id);
    } finally {
      await prisma.membership.deleteMany({ where: { userId: second.id } });
      await prisma.organisationInvite.deleteMany({ where: { id: legacy.id } });
      await prisma.user.delete({ where: { id: second.id } });
    }
  });
});
