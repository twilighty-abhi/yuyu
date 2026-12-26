import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { ContentVisibility, EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";

/*
 * Personal agenda (docs/FEATURES.md, "Personal agenda"): off until the
 * organiser turns it on on the schedule page; then a visitor stars
 * sessions in the browser and keeps them from their ticket after registering;
 * the ticket's agenda shows live times, delays and clashes; a signed-in guest's
 * stars are saved with their registration and listed in Account →
 * Registrations; the organiser sees counts per session only.
 */
test.describe.configure({ mode: "serial" });
const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `agenda-${suffix.slice(0, 16)}`;
const eventSlug = `agenda-event-${suffix.slice(0, 12)}`;
const password = "personal-agenda-browser-password";
const guestEmail = `agenda-guest-${suffix}@example.test`;
const ownerEmail = `agenda-owner-${suffix}@example.test`;
let organisationId = "";
let eventId = "";
let guestId = "";
let ownerId = "";
let anonymousTicket = "";
const sessionIds: Record<"keynote" | "workshop" | "talk", string> = { keynote: "", workshop: "", talk: "" };

let ipCounter = 10;
const clientAddress = () => ({ "cf-connecting-ip": `198.18.61.${(ipCounter++ % 240) + 10}` });

test.beforeAll(async () => {
  organisationId = (await prisma.organisation.create({ data: { name: `Example Makers ${suffix.slice(0, 6)}`, slug: orgSlug } })).id;
  const start = new Date(Date.now() + 14 * 24 * 60 * 60_000);
  start.setUTCHours(9, 0, 0, 0);
  const at = (minutes: number) => new Date(start.getTime() + minutes * 60_000);
  eventId = (await prisma.event.create({
    data: { organisationId, title: `Maker Day ${suffix.slice(0, 6)}`, slug: eventSlug, startDateTime: start, endDateTime: at(8 * 60), timezone: "UTC", location: "Hall 1", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, page: { create: { isPublished: true } } },
    // Personal agendas start off (EventPage.agendaEnabled defaults to false); the first test turns them on.
  })).id;
  const [main, side] = await Promise.all([
    prisma.eventScheduleTrack.create({ data: { eventId, name: "Main hall", sortOrder: 0 } }),
    prisma.eventScheduleTrack.create({ data: { eventId, name: "Workshop room", sortOrder: 1 } }),
  ]);
  // The keynote overran by 10 minutes, so the talk after it in the same track starts late.
  sessionIds.keynote = (await prisma.eventSession.create({ data: { eventId, trackId: main.id, title: "Opening keynote", slug: "opening-keynote", type: "Keynote", startDateTime: at(60), endDateTime: at(120), delayMinutes: 10, visibility: ContentVisibility.PUBLISHED } })).id;
  sessionIds.talk = (await prisma.eventSession.create({ data: { eventId, trackId: main.id, title: "Robots together", slug: "robots-together", type: "Talk", startDateTime: at(120), endDateTime: at(180), visibility: ContentVisibility.PUBLISHED } })).id;
  sessionIds.workshop = (await prisma.eventSession.create({ data: { eventId, trackId: side.id, title: "Soldering workshop", slug: "soldering-workshop", type: "Workshop", startDateTime: at(90), endDateTime: at(150), visibility: ContentVisibility.PUBLISHED } })).id;
  const hash = await bcrypt.hash(password, 10);
  guestId = (await prisma.user.create({ data: { email: guestEmail, name: "Agenda Guest", passwordHash: hash, emailVerified: new Date() } })).id;
  ownerId = (await prisma.user.create({ data: { email: ownerEmail, name: "Agenda Owner", passwordHash: hash, emailVerified: new Date() } })).id;
  await prisma.membership.create({ data: { userId: ownerId, organisationId, role: MembershipRole.OWNER } });
  await prisma.rSVP.create({ data: { eventId, userId: guestId, attendeeKey: `user:${guestId}`, status: RsvpStatus.CONFIRMED } });
  const anonymousEmail = `agenda-anon-${suffix}@example.test`;
  anonymousTicket = (await prisma.rSVP.create({ data: { eventId, guestEmail: anonymousEmail, guestName: "Grace", attendeeKey: `guest:${anonymousEmail}`, status: RsvpStatus.CONFIRMED } })).checkInToken;
});

test.afterAll(async () => {
  if (organisationId) {
    await prisma.eventSession.deleteMany({ where: { eventId } });
    await prisma.organisation.delete({ where: { id: organisationId } });
  }
  const users = [guestId, ownerId].filter(Boolean);
  if (users.length) {
    await prisma.auditEvent.deleteMany({ where: { actorUserId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  }
  await prisma.$disconnect();
});

async function signIn(page: Page, email: string, callbackUrl: string) {
  await page.context().setExtraHTTPHeaders(clientAddress());
  await page.request.get("/api/auth/csrf");
  await page.goto(`/login?callbackUrl=${encodeURIComponent(callbackUrl)}`);
  await page.getByRole("textbox", { name: /^Email/ }).fill(email);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${callbackUrl.replace(/\//g, "\\/")}$`));
}

test("agendas stay hidden until the organiser turns them on", async ({ page }) => {
  test.setTimeout(90_000);
  await page.context().setExtraHTTPHeaders(clientAddress());
  await page.goto(`/${orgSlug}/${eventSlug}/schedule`);
  await expect(page.getByText("Opening keynote").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Star Opening keynote" })).toHaveCount(0);
  await expect(page.getByTestId("agenda-note")).toHaveCount(0);
  await page.goto(`/ticket/${anonymousTicket}`);
  await expect(page.getByTestId("agenda-panel")).toHaveCount(0);

  await signIn(page, ownerEmail, `/dashboard/${orgSlug}/event/${eventId}/schedule`);
  const settings = page.getByTestId("agenda-settings");
  const toggle = settings.getByRole("switch", { name: /Offer personal agendas/ });
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect(page.getByText("Personal agendas turned on")).toBeVisible();
  await expect.poll(async () => (await prisma.eventPage.findUniqueOrThrow({ where: { eventId }, select: { agendaEnabled: true } })).agendaEnabled).toBe(true);
  await page.context().clearCookies();
});

test("a visitor stars in the browser, keeps the stars from their ticket, and sees delays and clashes", async ({ page }) => {
  test.setTimeout(90_000);
  await page.context().setExtraHTTPHeaders(clientAddress());
  await page.goto(`/${orgSlug}/${eventSlug}/schedule`);
  await expect(page.getByTestId("agenda-note")).toContainText("kept in this browser");
  const keynoteStar = page.getByRole("button", { name: "Star Opening keynote" });
  await expect(keynoteStar).toHaveAttribute("aria-pressed", "false");
  await keynoteStar.click();
  await expect(page.getByRole("button", { name: "Unstar Opening keynote" })).toHaveAttribute("aria-pressed", "true");

  // Kept in this browser across a reload, and on the session page.
  await page.reload();
  await expect(page.getByRole("button", { name: "Unstar Opening keynote" })).toBeVisible();
  await page.goto(`/${orgSlug}/${eventSlug}/sessions/soldering-workshop`);
  await page.getByRole("button", { name: "Star Soldering workshop" }).click();
  await expect(page.getByRole("button", { name: "Unstar Soldering workshop" })).toHaveAttribute("aria-pressed", "true");
  expect(await prisma.agendaItem.count({ where: { session: { eventId } } })).toBe(0);

  // The guest's ticket offers to keep them.
  await page.goto(`/ticket/${anonymousTicket}`);
  const panel = page.getByTestId("agenda-panel");
  await expect(panel.getByText("You starred 2 sessions in this browser")).toBeVisible();
  await panel.getByRole("button", { name: "Add to my agenda" }).click();
  await expect(panel.getByText("2 sessions added to your agenda.")).toBeVisible();
  const starred = panel.getByRole("list", { name: "Starred sessions" });
  await expect(starred.getByRole("listitem")).toHaveCount(2);
  // The workshop (10:30–11:30) overlaps the keynote (10:00–11:00).
  await expect(starred.getByText("Clashes with Soldering workshop")).toBeVisible();
  await expect(starred.getByText("Clashes with Opening keynote")).toBeVisible();
  await expect(starred.getByText("Running 10 min over")).toBeVisible();

  // Star the talk from the programme list: it runs 10 minutes late, into the workshop.
  await panel.getByText("Star more sessions").click();
  await panel.getByRole("button", { name: "Star Robots together" }).click();
  await expect(starred.getByRole("listitem")).toHaveCount(3);
  await expect(starred.getByText("Running 10 min late")).toBeVisible();
  await expect(starred.getByText("Clashes with Opening keynote, Robots together")).toBeVisible();

  // Unstar the workshop: no clashes left.
  await starred.getByRole("button", { name: "Unstar Soldering workshop" }).click();
  await expect(starred.getByRole("listitem")).toHaveCount(2);
  await expect(starred.getByText(/Clashes with/)).toHaveCount(0);

  // The star buttons update at once; wait for the server to save both changes before reloading.
  const savedStars = async () => (await prisma.agendaItem.findMany({ where: { rsvp: { is: { checkInToken: anonymousTicket } } }, select: { sessionId: true } })).map((row) => row.sessionId).sort();
  await expect.poll(savedStars).toEqual([sessionIds.keynote, sessionIds.talk].sort());
  await page.reload();
  await expect(page.getByTestId("agenda-panel")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("agenda-panel").getByRole("list", { name: "Starred sessions" }).getByRole("listitem")).toHaveCount(2);
  await expect(page.getByTestId("agenda-panel").getByText(/starred .* in this browser/)).toHaveCount(0);
  const rsvp = await prisma.rSVP.findUniqueOrThrow({ where: { checkInToken: anonymousTicket }, select: { id: true } });
  expect((await prisma.agendaItem.findMany({ where: { rsvpId: rsvp.id }, select: { sessionId: true } })).map((row) => row.sessionId).sort()).toEqual([sessionIds.keynote, sessionIds.talk].sort());
});

test("a signed-in guest's stars are saved with their registration and listed in Account → Registrations", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page, guestEmail, `/${orgSlug}/${eventSlug}/schedule`);
  await expect(page.getByTestId("agenda-note")).toContainText("Account → Registrations");
  await page.getByRole("button", { name: "Star Soldering workshop" }).click();
  await expect(page.getByRole("button", { name: "Unstar Soldering workshop" })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => prisma.agendaItem.count({ where: { sessionId: sessionIds.workshop, rsvp: { userId: guestId } } })).toBe(1);

  await page.goto("/account/registrations");
  const agenda = page.locator("#agenda");
  await expect(agenda.getByRole("heading", { name: "My agenda" })).toBeVisible();
  await expect(agenda.getByRole("link", { name: "Soldering workshop" })).toHaveAttribute("href", `/${orgSlug}/${eventSlug}/sessions/soldering-workshop`);
  await agenda.getByRole("button", { name: "Unstar Soldering workshop" }).click();
  await expect.poll(() => prisma.agendaItem.count({ where: { rsvp: { userId: guestId } } })).toBe(0);
});

test("the organiser sees how many guests starred each session, and nothing about who", async ({ page }) => {
  test.setTimeout(90_000);
  const guestRsvp = await prisma.rSVP.findFirstOrThrow({ where: { eventId, userId: guestId }, select: { id: true } });
  await prisma.agendaItem.create({ data: { rsvpId: guestRsvp.id, sessionId: sessionIds.keynote } });
  await signIn(page, ownerEmail, `/dashboard/${orgSlug}/event/${eventId}/schedule`);
  await expect(page.getByText("2 starred")).toBeVisible();
  await expect(page.getByText("1 starred")).toBeVisible();
  await expect(page.getByText("Agenda Guest")).toHaveCount(0);
  await expect(page.getByText("Grace")).toHaveCount(0);
});
