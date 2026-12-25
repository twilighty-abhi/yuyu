import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { cancelEmailChange, confirmEmailChange, requestEmailChange } from "@/lib/core/accountEmail";
import { deliverAccountLifecycleMessage } from "@/lib/accountLifecycleMail";

/*
 * Changing the account email (docs/ACCOUNT_DELETION.md): the new address gets
 * a one-hour link stored only as a digest; an address another account uses
 * gets the same answer and no email; confirming swaps the address, marks it
 * verified, signs out everywhere and tells the old address (masked); links
 * are single use; a race for the same address is refused.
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
    expect(await confirmEmailChange(token)).toEqual({ ok: true, data: { email: address("new") } });
    const after = await prisma.user.findUniqueOrThrow({ where: { id: person.id }, select: { email: true, pendingEmail: true, emailVerified: true, sessionVersion: true } });
    expect(after).toMatchObject({ email: address("new"), pendingEmail: null });
    expect(after.emailVerified).not.toBeNull();
    expect(after.sessionVersion).toBe(before.sessionVersion + 1);
    expect(await prisma.session.count({ where: { userId: person.id } })).toBe(0);
    // The personal calendar feed link is a user-bound credential too: it ends with the sessions.
    expect(await prisma.personalCalendarFeed.count({ where: { userId: person.id } })).toBe(0);
    expect((await confirmEmailChange(token)).ok).toBe(false);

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
    expect((await confirmEmailChange(token)).ok).toBe(false);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: person.id } })).email).toBe(person.email);

    await requestEmailChange(person.id, { email: address("later") });
    const later = await linkTokenFor(person.id);
    await cancelEmailChange(person.id);
    expect(await deliverAccountLifecycleMessage(later.message.kind, later.message.payload, "<test@example.test>")).toBe("drop");
    expect((await confirmEmailChange(later.token)).ok).toBe(false);
    expect(message.id).not.toBe(later.message.id);
  });
});
