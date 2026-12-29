import { createHash, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import * as OTPAuth from "otpauth";
import { EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, checkSignInRateLimit: async () => ({ limited: false, accountLimitTripped: false }) }));

import { prisma } from "@/lib/db";
import {
  ACCOUNT_DELETION_GRACE_DAYS,
  ACCOUNT_DELETION_RETRY_MS,
  ACCOUNT_DELETIONS_PER_PASS,
  cancelAccountDeletionForSupport,
  checkAccountDeletion,
  deleteAccountNow,
  keepAccount,
  processDueAccountDeletions,
  requestAccountDeletion,
  startAccountDeletionForSupport,
} from "@/lib/core/accountDeletion";
import { verifyPasswordCredentials } from "@/lib/credentialsAuth";
import { issueMobileSession } from "@/lib/mobileAuth";
import { createMfaEnrollment, encryptMfaSecret, hashRecoveryCode } from "@/lib/mfa";
import { deliverAccountLifecycleMessage } from "@/lib/accountLifecycleMail";
import { ANONYMISED_NAME, isAnonymisedEmail } from "@/lib/personalData/placeholder";
import { emailKey } from "@/lib/email/emailKey";

/*
 * Account deletion on PostgreSQL (docs/ACCOUNT_DELETION.md): blockers checked
 * under organisation locks, two co-owners racing, the second factor, sign-in
 * stopped at once, the Keep my account link (digest only, single use,
 * expiring), support start and cancel, and the scheduled deletion itself:
 * upcoming registrations cancelled with waitlist promotion, crew removed with
 * organisers told, past and signed-out registrations anonymised, nobody
 * else touched, the account gone with its audit trail kept.
 */

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const PASSWORD = "correct horse battery staple";
const DAY = 86_400_000;
const userIds: string[] = [];
const orgIds: string[] = [];
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

async function makeUser(label: string, extra: Record<string, unknown> = {}) {
  const user = await prisma.user.create({
    data: { email: `${label}-${suffix}@example.test`, name: `${label} Example`, emailVerified: new Date(), passwordHash: await bcrypt.hash(PASSWORD, 4), ...extra },
  });
  userIds.push(user.id);
  return user;
}

async function makeOrg(label: string, members: Array<{ userId: string; role: MembershipRole }>) {
  const org = await prisma.organisation.create({ data: { name: `${label} ${suffix}`, slug: `${label}-${suffix}`, memberships: { create: members } } });
  orgIds.push(org.id);
  return org;
}

async function makeEvent(organisationId: string, slug: string, when: "past" | "future", extra: Record<string, unknown> = {}) {
  const start = when === "future" ? new Date(Date.now() + 30 * DAY) : new Date(Date.now() - 30 * DAY);
  return prisma.event.create({
    data: {
      organisationId,
      title: `Event ${slug}`,
      slug: `${slug}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 3 * 3_600_000),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
      ...extra,
    },
  });
}

/** The keep token behind the queued email's link. */
async function keepTokenFor(userId: string) {
  const message = await prisma.outboxMessage.findFirstOrThrow({ where: { kind: "account-deletion-scheduled", payload: { path: ["userId"], equals: userId } }, orderBy: { createdAt: "desc" } });
  const url = new URL((message.payload as { keepUrl: string }).keepUrl);
  return url.searchParams.get("token")!;
}

// A password account confirms with its current password (lib/accountProof.ts).
const confirm = (extra: Record<string, unknown> = {}) => ({ acknowledge: true, currentPassword: PASSWORD, ...extra });

beforeAll(() => {
  process.env.AUTH_SECRET = "integration-auth-secret-with-at-least-32-characters";
  process.env.MFA_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
  process.env.NEXT_PUBLIC_BASE_URL = "https://events.example.test";
});

afterAll(async () => {
  await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
  await prisma.outboxMessage.deleteMany({ where: { kind: { in: ["account-deletion-scheduled", "crew-removed-notice"] }, payload: { path: ["to"], string_contains: suffix } } });
  await prisma.verificationToken.deleteMany({ where: { identifier: { in: userIds.map((id) => `keep-account:${id}`) } } });
  await prisma.auditEvent.deleteMany({ where: { targetId: { in: userIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe.sequential("account deletion", () => {
  it("lists blockers: sole owner with members, open judging reviews; organisations owned alone need their name", async () => {
    const owner = await makeUser("owner");
    const member = await makeUser("member");
    const crowded = await makeOrg("crowded", [{ userId: owner.id, role: MembershipRole.OWNER }, { userId: member.id, role: MembershipRole.MEMBER }]);
    const alone = await makeOrg("alone", [{ userId: owner.id, role: MembershipRole.OWNER }]);
    const hack = await makeEvent(crowded.id, "hack", "future", { submissionsEnabled: true, judgingStatus: "OPEN" });
    const entrant = await prisma.rSVP.create({ data: { eventId: hack.id, guestName: "Entrant", guestEmail: `entrant-${suffix}@example.test`, attendeeKey: `guest:entrant-${suffix}@example.test`, status: RsvpStatus.CONFIRMED } });
    const submission = await prisma.submission.create({ data: { eventId: hack.id, rsvpId: entrant.id, title: "Project", status: "SUBMITTED", submittedAt: new Date() } });
    await prisma.judgeReview.create({ data: { submissionId: submission.id, judgeUserId: owner.id } });

    const check = await checkAccountDeletion(owner.id);
    expect(check.blockers.map((blocker) => blocker.kind).sort()).toEqual(["open-judging-review", "sole-owner"]);
    expect(check.organisationsToDelete.map((org) => org.organisationId)).toEqual([alone.id]);
    const refused = await requestAccountDeletion(owner.id, confirm());
    expect(refused).toMatchObject({ ok: false });
    expect(refused.ok ? "" : refused.error).toContain(crowded.name);

    // Submitting the review and making the member an owner clears both; the alone org still needs its name.
    await prisma.judgeReview.updateMany({ where: { judgeUserId: owner.id }, data: { submittedAt: new Date() } });
    await prisma.membership.updateMany({ where: { organisationId: crowded.id, userId: member.id }, data: { role: MembershipRole.OWNER } });
    expect((await requestAccountDeletion(owner.id, confirm({ deleteOrganisations: [{ organisationId: alone.id, confirmName: "wrong" }] }))).ok).toBe(false);
    expect(await prisma.organisation.count({ where: { id: alone.id } })).toBe(1);
    const scheduled = await requestAccountDeletion(owner.id, confirm({ deleteOrganisations: [{ organisationId: alone.id, confirmName: alone.name }] }));
    expect(scheduled.ok).toBe(true);
    expect(await prisma.organisation.count({ where: { id: alone.id } })).toBe(0);
    expect(await prisma.organisation.count({ where: { id: crowded.id } })).toBe(1);
  });

  it("lets only one of two co-owners delete at once, and a pending co-owner never counts as an owner", async () => {
    const first = await makeUser("coowner-a");
    const second = await makeUser("coowner-b");
    const helper = await makeUser("helper");
    const org = await makeOrg("shared", [{ userId: first.id, role: MembershipRole.OWNER }, { userId: second.id, role: MembershipRole.OWNER }, { userId: helper.id, role: MembershipRole.MEMBER }]);
    const results = await Promise.all([requestAccountDeletion(first.id, confirm()), requestAccountDeletion(second.id, confirm())]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    const refused = results.find((result) => !result.ok);
    expect(refused && !refused.ok ? refused.error : "").toContain(org.name);
  });

  it("schedules the deletion, stops every sign-in at once and stores only a digest of the keep link", async () => {
    const person = await makeUser("person");
    await prisma.session.create({ data: { userId: person.id, sessionToken: `session-${suffix}`, expires: new Date(Date.now() + DAY) } });
    await prisma.personalCalendarFeed.create({ data: { userId: person.id, tokenHash: sha256(`feed-${suffix}`) } });
    const before = await prisma.user.findUniqueOrThrow({ where: { id: person.id }, select: { sessionVersion: true } });
    const result = await requestAccountDeletion(person.id, confirm());
    expect(result.ok).toBe(true);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: person.id }, select: { sessionVersion: true, deleteRequestedAt: true, deleteScheduledAt: true } });
    expect(after.sessionVersion).toBe(before.sessionVersion + 1);
    expect(after.deleteScheduledAt!.getTime() - after.deleteRequestedAt!.getTime()).toBe(ACCOUNT_DELETION_GRACE_DAYS * DAY);
    expect(await prisma.session.count({ where: { userId: person.id } })).toBe(0);
    // The personal calendar feed link lists the person's registrations: it stops at once, not after the grace period.
    expect(await prisma.personalCalendarFeed.count({ where: { userId: person.id } })).toBe(0);

    const token = await keepTokenFor(person.id);
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    const stored = await prisma.verificationToken.findFirstOrThrow({ where: { identifier: `keep-account:${person.id}` } });
    expect(stored.token).toBe(sha256(token));
    expect(stored.expires.toISOString()).toBe(after.deleteScheduledAt!.toISOString());
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "ACCOUNT_DELETION_REQUESTED", targetId: person.id } });
    expect(JSON.stringify(audit.metadata)).not.toContain(token);
    expect(JSON.stringify(audit.metadata)).not.toContain(stored.token);

    expect(await verifyPasswordCredentials({ email: person.email, password: PASSWORD })).toEqual({ ok: false, reason: "deletion_pending" });
    expect(await verifyPasswordCredentials({ email: person.email, password: "wrong password" })).toEqual({ ok: false, reason: "invalid" });
    expect(await issueMobileSession({ userId: person.id, verifiedSessionVersion: after.sessionVersion, method: "password" })).toBeNull();
    expect((await requestAccountDeletion(person.id, confirm())).ok).toBe(false);
  });

  it("asks a password account without MFA for its current password, and a Google-only account for nothing more", async () => {
    const person = await makeUser("password-proof");
    expect(await requestAccountDeletion(person.id, confirm({ currentPassword: undefined }))).toEqual({ ok: false, error: "Enter your current password." });
    expect(await requestAccountDeletion(person.id, confirm({ currentPassword: "not the password" }))).toEqual({ ok: false, error: "Current password is incorrect." });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: person.id }, select: { deleteScheduledAt: true } })).deleteScheduledAt).toBeNull();
    expect((await requestAccountDeletion(person.id, confirm())).ok).toBe(true);

    const google = await makeUser("google-only", { passwordHash: null });
    expect((await requestAccountDeletion(google.id, { acknowledge: true })).ok).toBe(true);
  });

  it("asks for a second-factor code when MFA is on and accepts a recovery code", async () => {
    const enrollment = createMfaEnrollment(`mfa-${suffix}@example.test`);
    const person = await makeUser("mfa");
    await prisma.user.update({
      where: { id: person.id },
      data: { mfaSecretEncrypted: encryptMfaSecret(enrollment.secret, { userId: person.id, purpose: "seed" }), mfaEnabledAt: new Date(), recoveryCodeHashes: [hashRecoveryCode(person.id, "AAAA-BBBB-CCCC")] },
    });
    expect((await requestAccountDeletion(person.id, confirm())).ok).toBe(false);
    const otp = OTPAuth.URI.parse(enrollment.uri) as OTPAuth.TOTP;
    const valid = new Set([-1, 0, 1].map((step) => otp.generate({ timestamp: Date.now() + step * 30_000 })));
    let wrong = 0;
    while (valid.has(String(wrong).padStart(6, "0"))) wrong += 1;
    expect(await requestAccountDeletion(person.id, confirm({ code: String(wrong).padStart(6, "0") }))).toEqual({ ok: false, error: "Invalid authenticator or recovery code." });
    expect((await requestAccountDeletion(person.id, confirm({ code: "AAAA-BBBB-CCCC" }))).ok).toBe(true);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: person.id }, select: { recoveryCodeHashes: true } })).recoveryCodeHashes).toEqual([]);
  });

  it("keeps the account with the link once, and refuses wrong, reused and expired links", async () => {
    const person = await makeUser("keeper");
    await requestAccountDeletion(person.id, confirm());
    const token = await keepTokenFor(person.id);
    expect((await keepAccount("0".repeat(64))).ok).toBe(false);
    expect((await keepAccount("not-a-token")).ok).toBe(false);
    // After the deletion time the link no longer works.
    expect((await keepAccount(token, new Date(Date.now() + (ACCOUNT_DELETION_GRACE_DAYS + 1) * DAY))).ok).toBe(false);
    expect(await keepAccount(token)).toEqual({ ok: true });
    expect((await keepAccount(token)).ok).toBe(false);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: person.id }, select: { deleteScheduledAt: true, deleteRequestedAt: true } });
    expect(user).toEqual({ deleteScheduledAt: null, deleteRequestedAt: null });
    expect((await verifyPasswordCredentials({ email: person.email, password: PASSWORD })).ok).toBe(true);
    // The queued email for the cancelled deletion is no longer sent.
    const message = await prisma.outboxMessage.findFirstOrThrow({ where: { kind: "account-deletion-scheduled", payload: { path: ["userId"], equals: person.id } } });
    expect(await deliverAccountLifecycleMessage(message.kind, message.payload, "<test@example.test>")).toBe("drop");
  });

  it("lets super-admin support start and cancel a deletion, never for their own account or once due", async () => {
    const admin = await makeUser("support");
    const person = await makeUser("supported");
    expect((await startAccountDeletionForSupport(admin.id, admin.id)).ok).toBe(false);
    expect((await startAccountDeletionForSupport(admin.id, person.id)).ok).toBe(true);
    const message = await prisma.outboxMessage.findFirstOrThrow({ where: { kind: "account-deletion-scheduled", payload: { path: ["userId"], equals: person.id } } });
    expect((message.payload as { startedBySupport: boolean }).startedBySupport).toBe(true);
    expect((await cancelAccountDeletionForSupport(admin.id, person.id, new Date(Date.now() + 8 * DAY))).ok).toBe(false);
    expect((await cancelAccountDeletionForSupport(admin.id, person.id)).ok).toBe(true);
    const audits = await prisma.auditEvent.findMany({ where: { targetId: person.id, action: { startsWith: "ACCOUNT_DELETION" } }, select: { action: true, actorUserId: true, metadata: true }, orderBy: { createdAt: "asc" } });
    expect(audits.map((audit) => [audit.action, audit.actorUserId, (audit.metadata as { source: string }).source])).toEqual([
      ["ACCOUNT_DELETION_REQUESTED", admin.id, "support"],
      ["ACCOUNT_DELETION_CANCELLED", admin.id, "support"],
    ]);
  });

  it("deletes a due account: cancels upcoming, removes crew and tells organisers, anonymises the rest, touches nobody else", async () => {
    const person = await makeUser("leaver");
    const other = await makeUser("stayer");
    const organiser = await makeUser("organiser");
    const org = await makeOrg("hosting", [{ userId: organiser.id, role: MembershipRole.OWNER }, { userId: person.id, role: MembershipRole.MEMBER }]);
    const future = await makeEvent(org.id, "future", "future", { capacity: 1 });
    const crewed = await makeEvent(org.id, "crewed", "future");
    const past = await makeEvent(org.id, "past", "past");
    const upcoming = await prisma.rSVP.create({ data: { eventId: future.id, userId: person.id, attendeeKey: `user:${person.id}`, status: RsvpStatus.CONFIRMED } });
    const waiting = await prisma.rSVP.create({ data: { eventId: future.id, userId: other.id, attendeeKey: `user:${other.id}`, status: RsvpStatus.WAITLISTED } });
    const crewTicket = await prisma.rSVP.create({ data: { eventId: crewed.id, userId: person.id, attendeeKey: `user:${person.id}`, status: RsvpStatus.CONFIRMED, isCrew: true } });
    await prisma.eventCrewMember.create({ data: { eventId: crewed.id, rsvpId: crewTicket.id, name: "Leaver Example", email: person.email!, role: "Stage lead" } });
    const attended = await prisma.rSVP.create({ data: { eventId: past.id, userId: person.id, attendeeKey: `user:${person.id}`, status: RsvpStatus.CONFIRMED, checkedInAt: past.startDateTime } });
    // Registered with the same verified address while signed out.
    const asGuest = await prisma.rSVP.create({ data: { eventId: past.id, guestName: "Leaver as guest", guestEmail: person.email!.toUpperCase(), attendeeKey: `guest:${person.email}`, status: RsvpStatus.CONFIRMED } });
    const othersPast = await prisma.rSVP.create({ data: { eventId: past.id, userId: other.id, attendeeKey: `user:${other.id}`, status: RsvpStatus.CONFIRMED } });
    await prisma.emailPreference.create({ data: { emailKey: emailKey(person.email!), organisationId: org.id, category: "event_messages" } });
    await prisma.auditEvent.create({ data: { action: "TEST_ACTION", actorUserId: person.id, targetType: "User", targetId: person.id } });

    expect((await requestAccountDeletion(person.id, confirm())).ok).toBe(true);
    expect(await deleteAccountNow(person.id)).toEqual({ status: "not-due" });

    const due = new Date(Date.now() + (ACCOUNT_DELETION_GRACE_DAYS + 1) * DAY);
    // The event dates are relative to now, not to `due`: the future events are still upcoming at `due`.
    const outcome = await deleteAccountNow(person.id, due);
    expect(outcome).toMatchObject({ status: "deleted", cancelled: 1, crewRemoved: 1 });

    expect(await prisma.user.count({ where: { id: person.id } })).toBe(0);
    expect(await prisma.membership.count({ where: { userId: person.id } })).toBe(0);
    expect(await prisma.rSVP.count({ where: { id: { in: [upcoming.id, crewTicket.id] } } })).toBe(0);
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: waiting.id } })).status).toBe(RsvpStatus.CONFIRMED);
    for (const id of [attended.id, asGuest.id]) {
      const row = await prisma.rSVP.findUniqueOrThrow({ where: { id } });
      expect(row.userId).toBeNull();
      expect(row.guestName).toBe(ANONYMISED_NAME);
      expect(isAnonymisedEmail(row.guestEmail)).toBe(true);
    }
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: attended.id } })).checkedInAt).not.toBeNull();
    expect(await prisma.rSVP.findUniqueOrThrow({ where: { id: othersPast.id } })).toMatchObject({ userId: other.id });
    expect(await prisma.user.count({ where: { id: { in: [other.id, organiser.id] } } })).toBe(2);

    const notices = await prisma.outboxMessage.findMany({ where: { kind: "crew-removed-notice", organisationId: org.id } });
    expect(notices.map((notice) => (notice.payload as { to: string }).to)).toEqual([organiser.email]);
    expect(JSON.stringify(notices[0]!.payload)).not.toContain("Leaver");

    const kept = await prisma.auditEvent.findFirstOrThrow({ where: { action: "TEST_ACTION", targetId: person.id } });
    expect(kept.actorUserId).toBeNull();
    expect(await prisma.auditEvent.count({ where: { action: "ACCOUNT_DELETED", targetId: person.id } })).toBe(1);
    expect(await prisma.emailPreference.count({ where: { emailKey: emailKey(person.email!) } })).toBe(1);
    expect(await prisma.outboxMessage.count({ where: { payload: { path: ["to"], equals: person.email! } } })).toBe(0);
    expect(await prisma.verificationToken.count({ where: { identifier: `keep-account:${person.id}` } })).toBe(0);
    await prisma.emailPreference.deleteMany({ where: { emailKey: emailKey(person.email!) } });
  });

  it("waits instead of leaving an organisation without an owner, and the scheduler pass never throws", async () => {
    const owner = await makeUser("lastowner");
    const coOwner = await makeUser("leavingowner");
    const member = await makeUser("remaining");
    const org = await makeOrg("handover", [{ userId: owner.id, role: MembershipRole.OWNER }, { userId: coOwner.id, role: MembershipRole.OWNER }, { userId: member.id, role: MembershipRole.MEMBER }]);
    expect((await requestAccountDeletion(owner.id, confirm())).ok).toBe(true);
    // The other owner left later (not possible in the app while this deletion is pending, forced here).
    await prisma.membership.deleteMany({ where: { organisationId: org.id, userId: coOwner.id } });
    const due = new Date(Date.now() + (ACCOUNT_DELETION_GRACE_DAYS + 1) * DAY);
    expect(await deleteAccountNow(owner.id, due)).toEqual({ status: "blocked" });
    const pass = await processDueAccountDeletions(due);
    expect(pass.failed).toBe(0);
    expect(await prisma.user.count({ where: { id: owner.id } })).toBe(1);
    await prisma.user.update({ where: { id: owner.id }, data: { deleteScheduledAt: null, deleteRequestedAt: null, deleteAttemptedAt: null } });
  });

  it("backs off from accounts that cannot be deleted yet, so they never hold up the others", async () => {
    // A full pass of stuck accounts (each the only owner of an organisation with another member),
    // due before an ordinary account.
    const stuck: string[] = [];
    for (let index = 0; index < ACCOUNT_DELETIONS_PER_PASS; index += 1) {
      const owner = await makeUser(`stuck-${index}`);
      const member = await makeUser(`stuck-member-${index}`);
      await makeOrg(`stuck-${index}`, [{ userId: owner.id, role: MembershipRole.OWNER }, { userId: member.id, role: MembershipRole.MEMBER }]);
      await prisma.user.update({ where: { id: owner.id }, data: { deleteRequestedAt: new Date(Date.UTC(2000, 0, 1)), deleteScheduledAt: new Date(Date.UTC(2000, 0, 8, 0, index)) } });
      stuck.push(owner.id);
    }
    const ordinary = await makeUser("ordinary");
    await prisma.user.update({ where: { id: ordinary.id }, data: { deleteRequestedAt: new Date(Date.UTC(2000, 0, 2)), deleteScheduledAt: new Date(Date.UTC(2000, 0, 9)) } });

    const due = new Date(Date.now() + (ACCOUNT_DELETION_GRACE_DAYS + 2) * DAY);
    const first = await processDueAccountDeletions(due);
    expect(first).toMatchObject({ blocked: ACCOUNT_DELETIONS_PER_PASS, failed: 0 });
    expect(await prisma.user.count({ where: { id: { in: stuck }, deleteAttemptedAt: due } })).toBe(ACCOUNT_DELETIONS_PER_PASS);
    expect(await prisma.user.count({ where: { id: ordinary.id } })).toBe(1);

    // The next pass skips the stuck accounts (tried moments ago) and reaches the ordinary one.
    const second = await processDueAccountDeletions(new Date(due.getTime() + 60_000));
    expect(second.blocked).toBe(0);
    expect(await prisma.user.count({ where: { id: ordinary.id } })).toBe(0);

    // After the back-off they are tried again (earlier tests' pending accounts are cleared so they don't come first).
    await prisma.user.updateMany({ where: { id: { in: userIds.filter((id) => !stuck.includes(id)) } }, data: { deleteScheduledAt: null, deleteRequestedAt: null, deleteAttemptedAt: null } });
    const later = new Date(due.getTime() + ACCOUNT_DELETION_RETRY_MS + 60_000);
    const third = await processDueAccountDeletions(later);
    expect(third.blocked).toBe(ACCOUNT_DELETIONS_PER_PASS);
    expect(await prisma.user.count({ where: { id: { in: stuck }, deleteAttemptedAt: later } })).toBe(ACCOUNT_DELETIONS_PER_PASS);
    await prisma.user.updateMany({ where: { id: { in: stuck } }, data: { deleteScheduledAt: null, deleteRequestedAt: null, deleteAttemptedAt: null } });
  });
});
