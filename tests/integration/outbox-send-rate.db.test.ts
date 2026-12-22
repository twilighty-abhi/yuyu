import { randomUUID } from "node:crypto";
import { OutboxStatus } from "@prisma/client";
import { afterAll, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ collaborator: vi.fn() }));
vi.mock("@/lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email")>()),
  sendCollaboratorInvitation: mocks.collaborator,
}));
vi.mock("@/lib/opsAlerts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/opsAlerts")>()),
  reportOpsAlert: vi.fn(),
}));

import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { getEmailSendRate } from "@/lib/email/sendRate";
import { deliverOutboxBatchWithCount } from "@/lib/outbox";

const suffix = randomUUID().replaceAll("-", "").slice(0, 10);
const createdIds: string[] = [];
let previousRate: number | null | undefined;

afterAll(async () => {
  if (createdIds.length) await prisma.outboxMessage.deleteMany({ where: { id: { in: createdIds } } });
  if (previousRate !== undefined) {
    await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { emailSendRatePerMinute: previousRate } });
  }
  await prisma.$disconnect();
});

describe("outbox send rate setting", () => {
  it("is read from instance settings, and the database keeps it within 1 to 600", async () => {
    const row = await prisma.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID }, update: {}, select: { emailSendRatePerMinute: true } });
    previousRate = row.emailSendRatePerMinute;

    await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { emailSendRatePerMinute: 240 } });
    await expect(getEmailSendRate()).resolves.toEqual({ perMinute: 240, source: "database" });

    await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { emailSendRatePerMinute: null } });
    vi.stubEnv("EMAIL_SEND_RATE_PER_MINUTE", "");
    await expect(getEmailSendRate()).resolves.toEqual({ perMinute: 20, source: "default" });
    vi.unstubAllEnvs();

    for (const bad of [0, 601, -5]) {
      await expect(prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { emailSendRatePerMinute: bad } })).rejects.toThrow();
    }
  });
});

describe("outbox batch on an SMTP login failure", () => {
  it("returns the message to the queue without using an attempt and leaves the rest unclaimed", async () => {
    // Older than anything else in the queue, so these three are claimed first.
    for (let i = 0; i < 3; i += 1) {
      const row = await prisma.outboxMessage.create({
        data: {
          kind: "collaborator-invite",
          payload: { to: `collab-${i}-${suffix}@example.test`, eventTitle: "Weekend workshop", inviteUrl: `https://events.example.test/invite/${suffix}-${i}` },
          attempts: 2,
          createdAt: new Date(Date.UTC(2000, 0, 1, 0, 0, i)),
        },
        select: { id: true },
      });
      createdIds.push(row.id);
    }
    mocks.collaborator.mockRejectedValueOnce(Object.assign(new Error("Invalid login: 454-4.7.0 Too many login attempts"), { code: "EAUTH", responseCode: 454 }));

    const result = await deliverOutboxBatchWithCount(3);
    expect(result).toMatchObject({ sent: 0, failed: 1, stopped: "connection" });
    expect(mocks.collaborator).toHaveBeenCalledTimes(1);

    const rows = await prisma.outboxMessage.findMany({ where: { id: { in: createdIds } }, orderBy: { createdAt: "asc" } });
    expect(rows.map((row) => [row.status, row.attempts, row.lockedAt])).toEqual([
      [OutboxStatus.PENDING, 2, null],
      [OutboxStatus.PENDING, 2, null],
      [OutboxStatus.PENDING, 2, null],
    ]);
    expect(rows[0]!.lastError).toContain("EAUTH");
    expect(rows[1]!.lastError).toBeNull();
  });
});
