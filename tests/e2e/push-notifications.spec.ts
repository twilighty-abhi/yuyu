import { randomUUID, createECDH, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, MembershipRole, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";
import { generateVapidKeys } from "../../lib/push/webPushCrypto";

/*
 * Push notifications, part 1 (docs/PUSH_NOTIFICATIONS.md): nothing shows
 * while push is off; a guest without an account turns notifications on and
 * off from the ticket page and chooses categories; a signed-in guest turns
 * them on in Account → Notifications; the organiser sees the reach and sends
 * a push from the Emails tab. The browser's push service is replaced by a
 * stand-in subscription (no real push is sent: the saved private key is a
 * placeholder, so the worker has nothing to sign with). Runs in the
 * instance-settings project because it turns an instance switch on.
 */
test.describe.configure({ mode: "serial" });
const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `push-${suffix.slice(0, 16)}`;
const eventSlug = `push-event-${suffix.slice(0, 12)}`;
const password = "push-notifications-browser-password";
const guestEmail = `push-guest-${suffix}@example.test`;
const ownerEmail = `push-owner-${suffix}@example.test`;
let organisationId = "";
let eventId = "";
let guestId = "";
let ownerId = "";
let guestTicket = "";
let previous: { webPushEnabled: boolean; webPushPublicKey: string | null; webPushPrivateKeyEncrypted: string | null } | null = null;

let ipCounter = 10;
const clientAddress = () => ({ "cf-connecting-ip": `198.18.71.${(ipCounter++ % 240) + 10}` });

function fakeSubscription() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { endpoint: `https://fcm.googleapis.com/fcm/send/e2e-${randomUUID()}`, p256dh: ecdh.getPublicKey(undefined, "uncompressed").toString("base64url"), auth: randomBytes(16).toString("base64url") };
}

/** Replaces the browser's push service: permission is granted and subscribe returns a stand-in that survives reloads. */
async function standInPushService(page: Page) {
  await page.addInitScript((subscription) => {
    const key = "yuyu-e2e-push";
    const make = () => ({
      endpoint: subscription.endpoint,
      options: { applicationServerKey: null as ArrayBuffer | null },
      toJSON: () => ({ endpoint: subscription.endpoint, expirationTime: null, keys: { p256dh: subscription.p256dh, auth: subscription.auth } }),
      unsubscribe: async () => {
        localStorage.removeItem(key);
        return true;
      },
    });
    Object.defineProperty(Notification, "permission", { get: () => "default", configurable: true });
    Notification.requestPermission = async () => "granted";
    PushManager.prototype.subscribe = async function (options?: PushSubscriptionOptionsInit) {
      localStorage.setItem(key, "1");
      const value = make();
      const serverKey = options?.applicationServerKey as Uint8Array;
      value.options.applicationServerKey = serverKey.slice().buffer as ArrayBuffer;
      return value as unknown as PushSubscription;
    };
    PushManager.prototype.getSubscription = async function () {
      return (localStorage.getItem(key) ? make() : null) as unknown as PushSubscription;
    };
  }, fakeSubscription());
}

async function signIn(page: Page, email: string, callbackUrl: string) {
  await page.context().setExtraHTTPHeaders(clientAddress());
  await page.request.get("/api/auth/csrf");
  await page.goto(`/login?callbackUrl=${encodeURIComponent(callbackUrl)}`);
  await page.getByRole("textbox", { name: /^Email/ }).fill(email);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${callbackUrl.replace(/[/?]/g, "\\$&")}$`));
}

test.beforeAll(async () => {
  previous = await prisma.instanceSetting.findUnique({ where: { id: "global" }, select: { webPushEnabled: true, webPushPublicKey: true, webPushPrivateKeyEncrypted: true } });
  await prisma.instanceSetting.upsert({ where: { id: "global" }, create: { id: "global", webPushEnabled: false }, update: { webPushEnabled: false, webPushPublicKey: null, webPushPrivateKeyEncrypted: null } });
  organisationId = (await prisma.organisation.create({ data: { name: `Example Makers ${suffix.slice(0, 6)}`, slug: orgSlug } })).id;
  const start = new Date(Date.now() + 10 * 24 * 60 * 60_000);
  eventId = (await prisma.event.create({
    data: { organisationId, title: `Repair Cafe ${suffix.slice(0, 6)}`, slug: eventSlug, startDateTime: start, endDateTime: new Date(start.getTime() + 3 * 3_600_000), timezone: "UTC", location: "Hall 1", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, page: { create: { isPublished: true } } },
  })).id;
  const hash = await bcrypt.hash(password, 10);
  guestId = (await prisma.user.create({ data: { email: guestEmail, name: "Push Guest", passwordHash: hash, emailVerified: new Date() } })).id;
  ownerId = (await prisma.user.create({ data: { email: ownerEmail, name: "Push Owner", passwordHash: hash, emailVerified: new Date() } })).id;
  await prisma.membership.create({ data: { userId: ownerId, organisationId, role: MembershipRole.OWNER } });
  await prisma.rSVP.create({ data: { eventId, userId: guestId, attendeeKey: `user:${guestId}`, status: RsvpStatus.CONFIRMED } });
  const anonymous = `push-anon-${suffix}@example.test`;
  guestTicket = (await prisma.rSVP.create({ data: { eventId, guestEmail: anonymous, guestName: "Grace", attendeeKey: `guest:${anonymous}`, status: RsvpStatus.WAITLISTED } })).checkInToken;
});

test.afterAll(async () => {
  await prisma.instanceSetting.updateMany({ where: { id: "global" }, data: previous ?? { webPushEnabled: false, webPushPublicKey: null, webPushPrivateKeyEncrypted: null } });
  if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
  const users = [guestId, ownerId].filter(Boolean);
  if (users.length) {
    await prisma.auditEvent.deleteMany({ where: { actorUserId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  }
  await prisma.$disconnect();
});

test("nothing offers notifications while push is off", async ({ page }) => {
  await page.context().setExtraHTTPHeaders(clientAddress());
  await page.goto(`/ticket/${guestTicket}`);
  await expect(page.getByText("Grace").first()).toBeVisible();
  await expect(page.getByTestId("ticket-push")).toHaveCount(0);
  // Turn it on for the rest of the file. The private key is a placeholder: pages
  // only need the public key, and the worker cannot sign, so nothing leaves the test.
  await prisma.instanceSetting.update({ where: { id: "global" }, data: { webPushEnabled: true, webPushPublicKey: generateVapidKeys().publicKey, webPushPrivateKeyEncrypted: "v1.placeholder.placeholder.placeholder" } });
});

test("a guest without an account turns notifications on from the ticket page, chooses and turns them off", async ({ page }) => {
  test.setTimeout(90_000);
  await standInPushService(page);
  await page.context().setExtraHTTPHeaders(clientAddress());
  await page.goto(`/ticket/${guestTicket}`);
  const card = page.getByTestId("ticket-push");
  await expect(card.getByRole("heading", { name: "Notifications" })).toBeVisible();
  await card.getByRole("button", { name: "Turn on notifications" }).click();
  await expect(page.getByText("Notifications are on for this ticket")).toBeVisible();
  const rsvp = await prisma.rSVP.findUniqueOrThrow({ where: { checkInToken: guestTicket }, select: { id: true } });
  await expect.poll(() => prisma.pushSubscription.count({ where: { rsvpId: rsvp.id } })).toBe(1);
  const stored = await prisma.pushSubscription.findFirstOrThrow({ where: { rsvpId: rsvp.id } });
  expect(stored.endpointEncrypted).not.toContain("fcm.googleapis.com");

  await card.getByRole("checkbox", { name: /Messages from organisers/ }).click();
  await expect.poll(async () => (await prisma.pushSubscription.findFirstOrThrow({ where: { rsvpId: rsvp.id } })).mutedCategories).toEqual(["event_messages"]);

  // A reload finds this browser's device again.
  await page.reload();
  await expect(card.getByRole("checkbox", { name: /Messages from organisers/ })).not.toBeChecked();
  await card.getByRole("button", { name: "Turn off notifications" }).click();
  await expect(page.getByText("Notifications are off for this ticket")).toBeVisible();
  await expect.poll(() => prisma.pushSubscription.count({ where: { rsvpId: rsvp.id } })).toBe(0);
});

test("a signed-in guest turns notifications on in Account → Notifications", async ({ page }) => {
  test.setTimeout(90_000);
  await standInPushService(page);
  await signIn(page, guestEmail, "/account/notifications");
  await expect(page.getByTestId("push-this-browser-state")).toHaveText("Notifications are off in this browser.");
  await page.getByRole("button", { name: "Turn on notifications" }).click();
  await expect(page.getByTestId("push-this-browser-state")).toContainText("Notifications are on in this browser.");
  const device = page.getByTestId("push-device");
  await expect(device).toHaveCount(1);
  await expect(device.getByText("This browser")).toBeVisible();
  await expect.poll(() => prisma.pushSubscription.count({ where: { userId: guestId } })).toBe(1);
  await device.getByRole("checkbox", { name: /For organisers/ }).click();
  await expect.poll(async () => (await prisma.pushSubscription.findFirstOrThrow({ where: { userId: guestId } })).mutedCategories).toEqual(["organiser"]);
  // The account's own ticket points here rather than offering a second device list.
  const ticket = await prisma.rSVP.findFirstOrThrow({ where: { eventId, userId: guestId }, select: { checkInToken: true } });
  await page.goto(`/ticket/${ticket.checkInToken}`);
  await expect(page.getByTestId("ticket-push")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Account → Notifications" })).toBeVisible();
  await page.context().clearCookies();
});

test("the organiser sees the reach and sends a push from the Emails tab", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page, ownerEmail, `/dashboard/${orgSlug}/event/${eventId}?tab=emails`);
  const card = page.getByTestId("send-push");
  await expect(card.getByTestId("send-push-reach")).toHaveText("Reaches 1 device.");
  await card.getByRole("checkbox", { name: "Waitlisted" }).click();
  await expect(card.getByTestId("send-push-reach")).toHaveText("Reaches 1 device.");
  await card.getByRole("textbox", { name: /Message/ }).fill("Doors open in 15 minutes at the main entrance.");
  await card.getByRole("button", { name: "Send push" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Send push" }).click();
  await expect(page.getByText("Sending to 1 device")).toBeVisible();
  await expect.poll(() => prisma.pushMessage.count({ where: { subscription: { userId: guestId }, kind: "event-message" } })).toBe(1);
  const message = await prisma.pushMessage.findFirstOrThrow({ where: { subscription: { userId: guestId } } });
  expect(message).toMatchObject({ title: `Repair Cafe ${suffix.slice(0, 6)}`, body: "Doors open in 15 minutes at the main entrance.", url: `/${orgSlug}/${eventSlug}` });
  await expect.poll(() => prisma.auditEvent.count({ where: { action: "EVENT_PUSH_QUEUED", actorUserId: ownerId } })).toBe(1);
});
