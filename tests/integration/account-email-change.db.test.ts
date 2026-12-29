import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { cancelEmailChange, confirmEmailChange, EMAIL_CHANGE_OTHER_ACCOUNT, EMAIL_CHANGE_SIGN_IN_REQUIRED, emailChangeRefusal, requestEmailChange } from "@/lib/core/accountEmail";
import { deliverAccountLifecycleMessage } from "@/lib/accountLifecycleMail";

/*
 * Changing the account email (docs/ACCOUNT_DELETION.md): the new address gets
 * a one-hour link stored only as a digest; an address another account uses
 * gets the same answer and no email; confirming swaps the address, marks it
 * verified, signs out everywhere and tells the old address (masked); links
 * are single use; a race for the same address is refused. Confirming needs
 * the session of the account that asked as well as the link: signed out or
 * from another account it is refused and the link stays usable. The
 * configured super-admin address is never handed to an existing account.
 */

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const userIds: string[] = [];
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const address = (label: string) => `${label}-${suffix}@example.test`;

async function makeUser(label: string) {
  const user = await prisma.user.create({ data: { email: address(label), name: label, emailVerified: new Date() } });
  userIds.push(user.id);
  return user;
}

async function linkTokenFor(userId: string) {
  const message = await prisma.outboxMessage.findFirstOrThrow({ where: { kind: "email-change-verification", payload: { path: ["userId"], equals: userId } }, orderBy: { createdAt: "desc" } });
  return { message, token: new URL((message.payload as { confirmUrl: string }).confirmUrl).searchParams.get("token")! };
}

beforeAll(() => {
  process.env.NEXT_PUBLIC_BASE_URL = "https://events.example.test";
});

afterAll(async () => {
  await prisma.outboxMessage.deleteMany({ where: { kind: { in: ["email-change-verification", "email-changed-notice"] }, payload: { path: ["to"], string_contains: suffix } } });
  await prisma.verificationToken.deleteMany({ where: { identifier: { in: userIds.map((id) => `email-change:${id}`) } } });
  await prisma.auditEvent.deleteMany({ where: { targetId: { in: userIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe.sequential("account email change", () => {
  it("names the refusals that don't depend on the proof, the same way the change itself does", async () => {
    const person = await makeUser("precheck");
    const same = await emailChangeRefusal(person.id, ` ${person.email!.toUpperCase()} `);
    expect(same).toEqual(await requestEmailChange(person.id, { email: person.email }));
    expect(same?.ok).toBe(false);
    expect(await emailChangeRefusal(person.id, address("precheck-new"))).toBeNull();
    await prisma.user.update({ where: { id: person.id }, data: { deleteRequestedAt: new Date(), deleteScheduledAt: new Date(Date.now() + 86_400_000) } });
    const pending = await emailChangeRefusal(person.id, address("precheck-new"));
    expect(pending).toEqual(await requestEmailChange(person.id, { email: address("precheck-new") }));
    expect(pending?.ok).toBe(false);
  });

  it("sends a link to the new address, confirms once, signs out everywhere and tells the old address", async () => {
    const person = await makeUser("changer");
    await prisma.session.create({ data: { userId: person.id, sessionToken: `email-session-${suffix}`, expires: new Date(Date.now() + 86_400_000) } });
    await prisma.personalCalendarFeed.create({ data: { userId: person.id, tokenHash: sha256(`email-feed-${suffix}`) } });
    expect((await requestEmailChange(person.id, { email: person.email })).ok).toBe(false);
    expect(await requestEmailChange(person.id, { email: ` ${address("New").toUpperCase()} ` })).toEqual({ ok: true, data: { pendingEmail: address("new") } });
    const { message, token } = await linkTokenFor(person.id);
    expect((message.payload as { to: string }).to).toBe(address("new"));
    expect((await prisma.verificationToken.findFirstOrThrow({ where: { identifier: `email-change:${person.id}` } })).token).toBe(sha256(token));
    // Not the sign-in address until confirmed.
    expect((await prisma.user.findUniqueOrThrow({ where: { id: person.id } })).email).toBe(person.email);

    const before = await prisma.user.findUniqueOrThrow({ where: { id: person.id }, select: { sessionVersion: true } });
    expect(await confirmEmailChange(token, person.id)).toEqual({ ok: true, data: { email: address("new") } });
    const after = await prisma.user.findUniqueOrThrow({ where: { id: person.id }, select: { email: true, pendingEmail: true, emailVerified: true, sessionVersion: true } });
    expect(after).toMatchObject({ email: address("new"), pendingEmail: null });
    expect(after.emailVerified).not.toBeNull();
    expect(after.sessionVersion).toBe(before.sessionVersion + 1);
    expect(await prisma.session.count({ where: { userId: person.id } })).toBe(0);
    // The personal calendar feed link is a user-bound credential too: it ends with the sessions.
    expect(await prisma.personalCalendarFeed.count({ where: { userId: person.id } })).toBe(0);
    expect((await confirmEmailChange(token, person.id)).ok).toBe(false);

    const notice = await prisma.outboxMessage.findFirstOrThrow({ where: { kind: "email-changed-notice", payload: { path: ["to"], equals: person.email! } } });
    expect(JSON.stringify(notice.payload)).not.toContain(address("new"));
    expect(await prisma.auditEvent.count({ where: { targetId: person.id, action: { in: ["ACCOUNT_EMAIL_CHANGE_REQUESTED", "ACCOUNT_EMAIL_CHANGED"] } } })).toBe(2);
    const audits = await prisma.auditEvent.findMany({ where: { targetId: person.id }, select: { metadata: true } });
    expect(JSON.stringify(audits)).not.toContain(suffix);
  });

  it("answers the same for an address another account uses, but sends nothing there", async () => {
    const person = await makeUser("taker");
    const holder = await makeUser("holder");
    expect(await requestEmailChange(person.id, { email: holder.email })).toEqual({ ok: true, data: { pendingEmail: holder.email } });
    expect(await prisma.outboxMessage.count({ where: { kind: "email-change-verification", payload: { path: ["userId"], equals: person.id } } })).toBe(0);
    await cancelEmailChange(person.id);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: person.id } })).pendingEmail).toBeNull();
  });

  it("refuses a link whose address was taken meanwhile, and drops a cancelled change's email", async () => {
    const person = await makeUser("racer");
    await requestEmailChange(person.id, { email: address("contested") });
    const { message, token } = await linkTokenFor(person.id);
    const rival = await prisma.user.create({ data: { email: address("contested") } });
    userIds.push(rival.id);
    expect((await confirmEmailChange(token, person.id)).ok).toBe(false);
    // That refusal ends the request: the link is used up, so the account stops waiting for the address.
    expect(await prisma.user.findUniqueOrThrow({ where: { id: person.id }, select: { email: true, pendingEmail: true } })).toEqual({ email: person.email, pendingEmail: null });
    expect(await prisma.verificationToken.count({ where: { identifier: `email-change:${person.id}` } })).toBe(0);

    await requestEmailChange(person.id, { email: address("later") });
    const later = await linkTokenFor(person.id);
    await cancelEmailChange(person.id);
    expect(await deliverAccountLifecycleMessage(later.message.kind, later.message.payload, "<test@example.test>")).toBe("drop");
    expect((await confirmEmailChange(later.token, person.id)).ok).toBe(false);
    expect(message.id).not.toBe(later.message.id);
  });

  it("needs the session of the account that asked: signed out and other accounts are refused and the link stays usable", async () => {
    const person = await makeUser("asker");
    const other = await makeUser("bystander");
    await prisma.session.create({ data: { userId: person.id, sessionToken: `email-asker-session-${suffix}`, expires: new Date(Date.now() + 86_400_000) } });
    await requestEmailChange(person.id, { email: address("mailbox") });
    const { token } = await linkTokenFor(person.id);
    const unchanged = async () => {
      const row = await prisma.user.findUniqueOrThrow({ where: { id: person.id }, select: { email: true, pendingEmail: true, sessionVersion: true } });
      expect(row).toMatchObject({ email: person.email, pendingEmail: address("mailbox"), sessionVersion: person.sessionVersion });
      expect(await prisma.session.count({ where: { userId: person.id } })).toBe(1);
      expect(await prisma.verificationToken.count({ where: { identifier: `email-change:${person.id}`, token: sha256(token) } })).toBe(1);
    };

    // Signed out: the same answer for a real link and for one that never existed.
    const signedOut = await confirmEmailChange(token, null);
    expect(signedOut).toEqual({ ok: false, error: EMAIL_CHANGE_SIGN_IN_REQUIRED, reauthRequired: true });
    expect(await confirmEmailChange(token, undefined)).toEqual(signedOut);
    expect(await confirmEmailChange(token, "")).toEqual(signedOut);
    expect(await confirmEmailChange("0".repeat(64), null)).toEqual(signedOut);
    await unchanged();

    // Another signed-in account: refused, nothing about the requesting account, and nothing of its own changes.
    const refused = await confirmEmailChange(token, other.id);
    expect(refused).toEqual({ ok: false, error: EMAIL_CHANGE_OTHER_ACCOUNT });
    expect(JSON.stringify(refused)).not.toContain(suffix);
    expect(JSON.stringify(refused)).not.toContain(person.id);
    await unchanged();
    expect(await prisma.user.findUniqueOrThrow({ where: { id: other.id }, select: { email: true, pendingEmail: true } })).toEqual({ email: other.email, pendingEmail: null });
    expect(await prisma.auditEvent.count({ where: { targetId: person.id, action: "ACCOUNT_EMAIL_CHANGED" } })).toBe(0);

    // The account that asked can still confirm with the same link.
    expect(await confirmEmailChange(token, person.id)).toEqual({ ok: true, data: { email: address("mailbox") } });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: person.id } })).email).toBe(address("mailbox"));
    expect(await prisma.session.count({ where: { userId: person.id } })).toBe(0);
  });

  it("never hands the configured super-admin address to an existing account", async () => {
    const previous = process.env.SUPER_ADMIN_EMAIL;
    try {
      const person = await makeUser("climber");
      process.env.SUPER_ADMIN_EMAIL = address("Operator").toUpperCase();
      // The same answer as any other address, and no email.
      expect(await requestEmailChange(person.id, { email: address("operator") })).toEqual({ ok: true, data: { pendingEmail: address("operator") } });
      expect(await prisma.outboxMessage.count({ where: { kind: "email-change-verification", payload: { path: ["userId"], equals: person.id } } })).toBe(0);

      // A link issued before the address was reserved is refused too.
      delete process.env.SUPER_ADMIN_EMAIL;
      await requestEmailChange(person.id, { email: address("operator") });
      const { token } = await linkTokenFor(person.id);
      process.env.SUPER_ADMIN_EMAIL = address("operator");
      expect((await confirmEmailChange(token, person.id)).ok).toBe(false);
      expect(await prisma.user.findUniqueOrThrow({ where: { id: person.id }, select: { email: true, pendingEmail: true } })).toEqual({ email: person.email, pendingEmail: null });
      expect(await prisma.verificationToken.count({ where: { identifier: `email-change:${person.id}` } })).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.SUPER_ADMIN_EMAIL;
      else process.env.SUPER_ADMIN_EMAIL = previous;
    }
  });
});
