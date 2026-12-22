import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, RsvpStatus, type EventGroup } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/*
 * "Activities need main entry" (docs/EVENT_GROUPS.md) holds under races and
 * on every cancel path: adding an activity and cancelling the main entry
 * serialise on the pass (lib/core/passMainEntry.ts), and the ordinary ticket
 * cancel refuses a main entry an activity still needs.
 */

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { flushWebhookEmits } from "@/lib/webhooks/emit";
import { addEventsWithManageToken, cancelEventWithManageToken, cancelManyWithManageToken } from "@/lib/core/groupPasses";
import { cancelRsvpForUser } from "@/lib/core/rsvpCancel";
import { generatePassManageToken, generateScanCode, generateViewToken } from "@/lib/passTokens";

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `main-entry-${suffix}`;
const startedAt = new Date();
let organisationId = "";
let sequence = 0;

async function makeGroup(): Promise<EventGroup> {
  sequence += 1;
  return prisma.eventGroup.create({
    data: { organisationId, title: `Main entry ${sequence}`, slug: `main-entry-${sequence}`, startDateTime: new Date(Date.now() - 3_600_000), endDateTime: new Date(Date.now() + 5 * 86_400_000), timezone: "UTC", isPublished: true, activitiesNeedMainEntry: true },
  });
}

async function makeEvent(group: EventGroup, role: EventGroupRole, start: Date) {
  sequence += 1;
  return prisma.event.create({
    data: { organisationId, title: `Event ${sequence}`, slug: `event-${sequence}-${suffix}`, startDateTime: start, endDateTime: new Date(start.getTime() + 3_600_000), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, eventGroupId: group.id, groupRole: role, page: { create: { isPublished: true } } },
  });
}

async function makePass(group: EventGroup) {
  sequence += 1;
  const manage = generatePassManageToken();
  const booking = await prisma.passBooking.create({ data: { eventGroupId: group.id, contactName: `Holder ${sequence}`, contactEmail: `holder-${sequence}-${suffix}@example.test`, manageTokenHash: manage.hash } });
  const pass = await prisma.pass.create({ data: { bookingId: booking.id, eventGroupId: group.id, name: `Holder ${sequence}`, scanCode: generateScanCode(), viewToken: generateViewToken() } });
  return { pass, manageToken: manage.raw };
}

function register(eventId: string, passId: string) {
  return prisma.rSVP.create({ data: { eventId, passId, attendeeKey: `pass:${passId}`, guestName: "Holder", guestEmail: `h-${passId}@example.test`, status: RsvpStatus.CONFIRMED } });
}

describe.sequential("activities need main entry", () => {
  let group: EventGroup;
  let main: { id: string };
  let activity: { id: string; title: string };

  beforeAll(async () => {
    organisationId = (await prisma.organisation.create({ data: { name: `Main entry ${suffix}`, slug: orgSlug } })).id;
    group = await makeGroup();
    const day = new Date(Date.now() + 2 * 86_400_000);
    day.setUTCHours(9, 0, 0, 0);
    main = await makeEvent(group, EventGroupRole.MAIN_ENTRY, day);
    activity = await makeEvent(group, EventGroupRole.ACTIVITY, new Date(day.getTime() + 3_600_000));
  });

  afterAll(async () => {
    await flushWebhookEmits();
    if (organisationId) {
      await prisma.rSVP.deleteMany({ where: { event: { organisationId } } });
      await prisma.organisation.delete({ where: { id: organisationId } });
    }
    await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
    await prisma.$disconnect();
  });

  it("adding an activity while cancelling the main entry never leaves the activity without it", async () => {
    let broken = 0;
    for (let round = 0; round < 15; round += 1) {
      const { pass, manageToken } = await makePass(group);
      await register(main.id, pass.id);
      await Promise.all([
        addEventsWithManageToken(manageToken, { passId: pass.id, eventIds: [activity.id] }),
        cancelEventWithManageToken(manageToken, { passId: pass.id, eventId: main.id }),
      ]);
      const held = await prisma.rSVP.findMany({ where: { passId: pass.id }, select: { eventId: true } });
      if (held.some((row) => row.eventId === activity.id) && !held.some((row) => row.eventId === main.id)) broken += 1;
    }
    expect(broken).toBe(0);
  });

  it("the ticket's own cancel refuses a main entry an activity still needs", async () => {
    const { pass } = await makePass(group);
    const entry = await register(main.id, pass.id);
    await register(activity.id, pass.id);
    expect(await cancelRsvpForUser(null, { checkInToken: entry.checkInToken })).toEqual({ ok: false, error: `Cancel “${activity.title}” first: activities need a main-entry event on the same day.` });
    expect(await prisma.rSVP.count({ where: { passId: pass.id } })).toBe(2);
  });

  it("cancelling a whole booking still works: activities first, then the main entry", async () => {
    const { pass, manageToken } = await makePass(group);
    await register(main.id, pass.id);
    await register(activity.id, pass.id);
    expect(await cancelManyWithManageToken(manageToken, {})).toEqual({ ok: true, data: { cancelled: 2, kept: [] } });
  });
});
