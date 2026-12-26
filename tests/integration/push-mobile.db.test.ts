import crypto, { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventStatus, MembershipRole, OutboxStatus, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Push notifications, part 2 (roadmap 5.4, docs/PUSH_NOTIFICATIONS.md) on
 * real PostgreSQL: the FCM and APNs instance settings (write-only,
 * encrypted, audited without secrets), app devices through the mobile API
 * (registration, ownership, cross-account refusals, token rotation and
 * takeover, sign-out), queueing only to channels that are on, delivery
 * routed to the app channels with each outcome, the clean-up and the
 * personal data contract.
 */

process.env.REDIS_URL = "";
process.env.MFA_ENCRYPTION_KEY ||= Buffer.alloc(32, 21).toString("base64");
process.env.NEXT_PUBLIC_BASE_URL = "https://events.example.test";
process.env.TRUSTED_PROXY_IP_HEADER = "x-real-ip";

const superAdmin = vi.hoisted(() => ({ id: "" }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-real-ip": `198.51.100.${Math.floor(Math.random() * 250)}` }), cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));
// The per-user device limit (30 a minute) is covered in unit tests; this suite registers many phones.
vi.mock("@/lib/actionRateLimit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/actionRateLimit")>()), isUserRateLimited: async () => false, isActionRateLimited: async () => false }));
vi.mock("@/lib/permissions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/permissions")>()),
  requireSuperAdminMfa: async () => ({ user: { id: superAdmin.id } }),
}));

import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { POST as login } from "@/app/api/mobile/v1/auth/login/route";
import { POST as logout } from "@/app/api/mobile/v1/auth/logout/route";
import { POST as logoutAll } from "@/app/api/mobile/v1/auth/logout-all/route";
import { GET as listDevices, POST as registerDevice } from "@/app/api/mobile/v1/me/push-devices/route";
import { DELETE as removeDevice, PATCH as patchDevice } from "@/app/api/mobile/v1/me/push-devices/[deviceId]/route";
import { removeApnsSettingsAction, saveApnsSettingsAction, saveFcmSettingsAction, setApnsEnabledAction, setFcmEnabledAction } from "@/app/actions/push-settings";
import { removeApnsSettings, removeFcmSettings, removeWebPushKeyPair, saveApnsSettings, saveFcmSettings, setApnsEnabled, setFcmEnabled } from "@/lib/core/pushSettings";
import { enabledPushPlatforms, getAppPushStatus, loadApnsIdentity, loadFcmIdentity } from "@/lib/push/appSettings";
import { decryptAppPushToken } from "@/lib/push/secrets";
import { queuePush } from "@/lib/push/queue";
import { deliverPushMessages, purgePushData, PUSH_SUBSCRIPTION_MAX_FAILURES } from "@/lib/push/worker";
import type { AppPushMessage, AppPushTransport } from "@/lib/push/appTransport";
import type { WebPushOutcome } from "@/lib/push/send";
import { countEventPushReachForUser, listAccountPushDevices } from "@/lib/core/push";
import { revokeAllSessionsForUser } from "@/lib/core/accountSecurity";
import { loadPersonalExport } from "@/lib/personalData/run";
import { pushDeviceResultDtoSchema, pushDevicesDtoSchema, successEnvelope } from "@/lib/mobile/schemas";

const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const PASSWORD = "correct horse battery staple";
const email = (name: string) => `${name}-${suffix}@example.test`;
const ids = { org: "", event: "", owner: "", attendee: "", other: "", admin: "" };
const orgSlug = `push-mobile-${suffix}`;

const rsaKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const ecKey = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const serviceAccount = (projectId = "example-events") => JSON.stringify({ type: "service_account", project_id: projectId, private_key: rsaKey, client_email: `sender@${projectId}.iam.gserviceaccount.com` });
const apnsInput = (overrides: Record<string, unknown> = {}) => ({ teamId: "A1B2C3D4E5", keyId: "K1L2M3N4O5", bundleId: "org.example.events", privateKeyPem: ecKey, sandbox: false, ...overrides });
const fcmToken = () => `f${crypto.randomBytes(24).toString("hex")}:APA91b${crypto.randomBytes(40).toString("base64url")}`;
const apnsToken = () => crypto.randomBytes(32).toString("hex").toUpperCase();

const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });
const none = params({});

function request(method: string, path: string, token?: string, body?: unknown) {
  return new Request(`https://events.example.test${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function createUser(name: string) {
  return (await prisma.user.create({ data: { email: email(name), name, emailVerified: new Date(), passwordHash: await bcrypt.hash(PASSWORD, 4) } })).id;
}

async function signIn(name: string, deviceName = "Pixel 8", platform: "android" | "ios" = "android") {
  const response = await login(request("POST", "/api/mobile/v1/auth/login", undefined, { email: email(name), password: PASSWORD, deviceName, platform }), none);
  expect(response.status).toBe(200);
  return ((await response.json()) as { data: { accessToken: string } }).data.accessToken;
}

async function register(token: string, body: unknown) {
  const response = await registerDevice(request("POST", "/api/mobile/v1/me/push-devices", token, body), none);
  return { status: response.status, body: (await response.json()) as { ok: boolean; data?: { device: { id: string; platform: string; label: string; mutedCategories: string[]; thisApp: boolean } }; error?: { code: string } } };
}

/** A fake app channel that records what it was asked to send. */
function fakeChannel(outcome: (message: AppPushMessage) => WebPushOutcome = () => ({ result: "sent" })) {
  const sent: AppPushMessage[] = [];
  let closed = 0;
  const transport: AppPushTransport = {
    async send(message) {
      sent.push(message);
      return outcome(message);
    },
    close() {
      closed++;
    },
  };
  return { transport, sent, closed: () => closed };
}

async function turnOnApps() {
  expect(await saveFcmSettings({ serviceAccountJson: serviceAccount() })).toMatchObject({ ok: true });
  expect(await setFcmEnabled(true)).toEqual({ ok: true });
  expect(await saveApnsSettings(apnsInput())).toMatchObject({ ok: true });
  expect(await setApnsEnabled(true)).toEqual({ ok: true });
}

beforeAll(async () => {
  ids.org = (await prisma.organisation.create({ data: { name: `Lakeside ${suffix}`, slug: orgSlug } })).id;
  ids.owner = await createUser("owner");
  ids.attendee = await createUser("attendee");
  ids.other = await createUser("other");
  ids.admin = await createUser("superadmin");
  superAdmin.id = ids.admin;
  await prisma.membership.create({ data: { userId: ids.owner, organisationId: ids.org, role: MembershipRole.OWNER } });
  const start = new Date(Date.now() + 5 * 86_400_000);
  ids.event = (await prisma.event.create({
    data: {
      organisationId: ids.org, title: `Lakeside meetup ${suffix}`, slug: `meetup-${suffix}`, startDateTime: start, endDateTime: new Date(start.getTime() + 7_200_000),
      timezone: "UTC", status: EventStatus.PUBLISHED, page: { create: { isPublished: true } },
    },
  })).id;
  await prisma.rSVP.create({ data: { eventId: ids.event, userId: ids.attendee, attendeeKey: `user:${ids.attendee}`, status: RsvpStatus.CONFIRMED } });
  // Web push stays off in this suite: only the app channels.
  await removeWebPushKeyPair();
});

beforeEach(async () => {
  await prisma.pushSubscription.deleteMany({});
  await prisma.pushMessage.deleteMany({});
  await removeFcmSettings();
  await removeApnsSettings();
});

afterAll(async () => {
  await removeFcmSettings();
  await removeApnsSettings();
  await prisma.auditEvent.deleteMany({ where: { actorUserId: { in: [ids.admin, ids.owner, ids.attendee, ids.other] } } });
  await prisma.organisation.deleteMany({ where: { id: ids.org } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `-${suffix}@example.test` } } });
  await prisma.$disconnect();
});

describe("app channel settings", () => {
  it("are off until credentials are saved and turned on, and keep the secrets encrypted", async () => {
    expect(await enabledPushPlatforms()).toEqual([]);
    expect(await setFcmEnabled(true)).toEqual({ ok: false, error: "Save the Firebase service account first." });
    expect(await setApnsEnabled(true)).toEqual({ ok: false, error: "Save the APNs key first." });
    expect(await saveApnsSettings({ ...apnsInput(), privateKeyPem: "" })).toEqual({ ok: false, error: "Paste the APNs signing key (the .p8 file's contents)." });

    await turnOnApps();
    expect(await enabledPushPlatforms()).toEqual(["android", "ios"]);
    const row = await prisma.instanceSetting.findUniqueOrThrow({ where: { id: INSTANCE_SETTINGS_ID } });
    const stored = JSON.stringify(row);
    for (const secret of [rsaKey, ecKey, rsaKey.split("\n")[1]!, ecKey.split("\n")[1]!, "sender@example-events"]) expect(stored).not.toContain(secret);
    expect(row.fcmProjectId).toBe("example-events");

    const status = await getAppPushStatus();
    expect(status).toEqual({
      android: { enabled: true, configured: true, projectId: "example-events", unreadable: false },
      ios: { enabled: true, configured: true, teamId: "A1B2C3D4E5", keyId: "K1L2M3N4O5", bundleId: "org.example.events", sandbox: false, unreadable: false },
    });
    expect(JSON.stringify(status)).not.toContain("PRIVATE KEY");
    expect((await loadFcmIdentity())?.clientEmail).toBe("sender@example-events.iam.gserviceaccount.com");
    expect((await loadApnsIdentity())?.privateKey).toContain("BEGIN PRIVATE KEY");

    // A blank key keeps the saved one.
    expect(await saveApnsSettings({ ...apnsInput(), privateKeyPem: "" })).toMatchObject({ ok: true, keyReplaced: false });
    expect((await loadApnsIdentity())?.privateKey).toContain("BEGIN PRIVATE KEY");
    // ...but only while the Team ID and Key ID stay the same: the key belongs to them.
    const keyNeeded = { ok: false, error: "Paste the signing key for this Key ID. A saved key can be kept only while the Team ID and Key ID stay the same." };
    expect(await saveApnsSettings(apnsInput({ keyId: "Z9Y8X7W6V5", privateKeyPem: "" }))).toEqual(keyNeeded);
    expect(await saveApnsSettings(apnsInput({ teamId: "Z9Y8X7W6V5", privateKeyPem: "" }))).toEqual(keyNeeded);
    expect(await loadApnsIdentity()).toMatchObject({ teamId: "A1B2C3D4E5", keyId: "K1L2M3N4O5" });

    // Turning a channel off keeps its credentials; the worker loads nothing.
    await setFcmEnabled(false);
    expect(await loadFcmIdentity()).toBeNull();
    expect(await enabledPushPlatforms()).toEqual(["ios"]);
  });

  it("forget a platform's phones when the project, bundle or environment changes, or the credentials are removed", async () => {
    await turnOnApps();
    const token = await signIn("attendee");
    const iosSession = await signIn("attendee", "iPhone", "ios");
    const android = await register(token, { platform: "android", token: fcmToken() });
    const ios = await register(iosSession, { platform: "ios", token: apnsToken() });
    expect(android.status).toBe(200);
    expect(ios.status).toBe(200);
    // The same project and app with a new key keep the phones.
    expect(await saveFcmSettings({ serviceAccountJson: serviceAccount() })).toMatchObject({ removedDevices: 0 });
    expect(await saveApnsSettings(apnsInput({ keyId: "Z9Y8X7W6V5" }))).toMatchObject({ removedDevices: 0 });
    expect(await prisma.pushSubscription.count()).toBe(2);
    expect(await saveApnsSettings(apnsInput({ sandbox: true }))).toMatchObject({ removedDevices: 1 });
    expect(await saveFcmSettings({ serviceAccountJson: serviceAccount("other-project") })).toMatchObject({ removedDevices: 1 });
    expect(await prisma.pushSubscription.count()).toBe(0);
    await register(token, { platform: "android", token: fcmToken() });
    expect(await removeFcmSettings()).toEqual({ removedDevices: 1 });
  });

  it("are changed only through the super-admin actions, audited without any secret", async () => {
    expect(await saveFcmSettingsAction({ serviceAccountJson: "{}" })).toMatchObject({ ok: false });
    expect(await saveFcmSettingsAction({ serviceAccountJson: serviceAccount() })).toMatchObject({ ok: true, data: { projectId: "example-events", removedDevices: 0 } });
    expect(await setFcmEnabledAction({ enabled: true })).toEqual({ ok: true });
    expect(await saveApnsSettingsAction(apnsInput())).toMatchObject({ ok: true });
    expect(await setApnsEnabledAction({ enabled: true })).toEqual({ ok: true });
    expect(await saveApnsSettingsAction({ ...apnsInput(), extra: "x" })).toMatchObject({ ok: false });
    expect(await removeApnsSettingsAction()).toMatchObject({ ok: true });
    const audits = await prisma.auditEvent.findMany({ where: { action: "APP_PUSH_SETTINGS_UPDATED", actorUserId: ids.admin }, orderBy: { createdAt: "asc" } });
    expect(audits.map((row) => (row.metadata as { change: string; channel: string }).change)).toEqual(["credentials_saved", "enabled", "credentials_saved", "enabled", "credentials_removed"]);
    const text = JSON.stringify(audits);
    for (const secret of ["PRIVATE KEY", rsaKey.split("\n")[1]!, ecKey.split("\n")[1]!, "sender@"]) expect(text).not.toContain(secret);
  });
});

describe("app devices through the mobile API", () => {
  it("registers this phone, encrypted and tied to the app session, and repeats are idempotent", async () => {
    await turnOnApps();
    const token = await signIn("attendee", "Pixel 8");
    const deviceToken = fcmToken();
    const first = await register(token, { platform: "android", token: deviceToken });
    expect(first.status).toBe(200);
    expect(successEnvelope(pushDeviceResultDtoSchema).safeParse(first.body).success).toBe(true);
    expect(first.body.data?.device).toMatchObject({ platform: "android", label: "Pixel 8 (Android app)", mutedCategories: [], thisApp: true });
    const row = await prisma.pushSubscription.findUniqueOrThrow({ where: { id: first.body.data!.device.id }, include: { mobileSession: true } });
    expect(row.userId).toBe(ids.attendee);
    expect(row.mobileSession?.userId).toBe(ids.attendee);
    expect(row.mobileSession?.revokedAt).toBeNull();
    expect(JSON.stringify(row)).not.toContain(deviceToken);
    expect(decryptAppPushToken(row.endpointEncrypted, "android")).toBe(deviceToken);
    expect(decryptAppPushToken(row.endpointEncrypted, "ios")).toBeNull();
    expect(row.endpointHash).toBe(crypto.createHash("sha256").update(`android:${deviceToken}`).digest("hex"));

    // The same token again: the same device, with its choices kept.
    await prisma.pushSubscription.update({ where: { id: row.id }, data: { mutedCategories: ["organiser"] } });
    const again = await register(token, { platform: "android", token: deviceToken, deviceName: "Work phone" });
    expect(again.body.data?.device).toMatchObject({ id: row.id, label: "Work phone (Android app)", mutedCategories: ["organiser"] });

    // A rotated token from the same app session replaces the old one.
    const rotated = await register(token, { platform: "android", token: fcmToken() });
    expect(rotated.body.data?.device.id).not.toBe(row.id);
    expect(await prisma.pushSubscription.findMany({ where: { userId: ids.attendee }, select: { id: true } })).toEqual([{ id: rotated.body.data!.device.id }]);

    const listed = await listDevices(request("GET", "/api/mobile/v1/me/push-devices", token), none);
    const body = await listed.json();
    expect(successEnvelope(pushDevicesDtoSchema).safeParse(body).success).toBe(true);
    expect(body.data.available).toEqual({ android: true, ios: true });
    expect(body.data.categories.map((category: { key: string }) => category.key)).toEqual(["essential", "event_messages", "org_announcements", "organiser"]);
    expect(body.data.devices).toEqual([expect.objectContaining({ id: rotated.body.data!.device.id, thisApp: true })]);
    expect(JSON.stringify(body)).not.toMatch(/endpoint|token/i);
  });

  it("refuses a platform that is off, a token of the wrong shape and a missing session", async () => {
    expect(await saveFcmSettings({ serviceAccountJson: serviceAccount() })).toMatchObject({ ok: true });
    await setFcmEnabled(true);
    const token = await signIn("attendee", "iPhone", "ios");
    const off = await register(token, { platform: "ios", token: apnsToken() });
    expect(off).toMatchObject({ status: 409, body: { error: { code: "CONFLICT" } } });
    expect((await register(token, { platform: "android", token: apnsToken().slice(0, 10) })).status).toBe(400);
    expect((await register(token, { platform: "android", token: "a".repeat(40) + "/../x" })).status).toBe(400);
    expect((await register(token, { platform: "android", token: fcmToken(), userId: ids.other })).status).toBe(400);
    expect((await register(token, { platform: "web", token: fcmToken() })).status).toBe(400);
    expect((await register("yma_" + "x".repeat(43), { platform: "android", token: fcmToken() })).status).toBe(401);
    expect(await prisma.pushSubscription.count()).toBe(0);
  });

  it("moves a phone to the account that signs in on it, and never reaches another account's devices", async () => {
    await turnOnApps();
    const attendee = await signIn("attendee");
    const other = await signIn("other");
    const shared = apnsToken();
    const mine = await register(attendee, { platform: "ios", token: shared });
    const theirs = await register(other, { platform: "ios", token: shared.toLowerCase() });
    expect(theirs.status).toBe(200);
    expect(await prisma.pushSubscription.findMany({ select: { userId: true } })).toEqual([{ userId: ids.other }]);
    const attendeePhone = await register(attendee, { platform: "android", token: fcmToken() });
    const deviceId = attendeePhone.body.data!.device.id;
    expect(mine.body.data!.device.id).not.toBe(deviceId);

    // Another account's device is NOT_FOUND for every change.
    expect((await patchDevice(request("PATCH", `/api/mobile/v1/me/push-devices/${deviceId}`, other, { mutedCategories: ["essential"] }), params({ deviceId }))).status).toBe(404);
    expect((await removeDevice(request("DELETE", `/api/mobile/v1/me/push-devices/${deviceId}`, other), params({ deviceId }))).status).toBe(404);
    expect((await prisma.pushSubscription.findUniqueOrThrow({ where: { id: deviceId } })).mutedCategories).toEqual([]);
    const otherList = await (await listDevices(request("GET", "/api/mobile/v1/me/push-devices", other), none)).json();
    expect(otherList.data.devices.map((device: { id: string }) => device.id)).not.toContain(deviceId);

    // The owner chooses categories and removes it.
    const patched = await patchDevice(request("PATCH", `/api/mobile/v1/me/push-devices/${deviceId}`, attendee, { mutedCategories: ["org_announcements", "event_messages"] }), params({ deviceId }));
    expect(patched.status).toBe(200);
    expect((await patched.json()).data.device.mutedCategories).toEqual(["event_messages", "org_announcements"]);
    expect((await patchDevice(request("PATCH", `/api/mobile/v1/me/push-devices/${deviceId}`, attendee, { mutedCategories: ["marketing"] }), params({ deviceId }))).status).toBe(400);
    expect((await removeDevice(request("DELETE", `/api/mobile/v1/me/push-devices/${deviceId}`, attendee), params({ deviceId }))).status).toBe(200);
    expect((await removeDevice(request("DELETE", `/api/mobile/v1/me/push-devices/${deviceId}`, attendee), params({ deviceId }))).status).toBe(404);
  });

  it("removes the phone when the app signs out, signs out everywhere or the password changes", async () => {
    await turnOnApps();
    const first = await signIn("attendee");
    await register(first, { platform: "android", token: fcmToken() });
    expect((await logout(request("POST", "/api/mobile/v1/auth/logout", first), none)).status).toBe(200);
    expect(await prisma.pushSubscription.count({ where: { userId: ids.attendee } })).toBe(0);

    const second = await signIn("attendee");
    const third = await signIn("attendee", "iPad", "ios");
    await register(second, { platform: "android", token: fcmToken() });
    await register(third, { platform: "ios", token: apnsToken() });
    expect(await prisma.pushSubscription.count({ where: { userId: ids.attendee } })).toBe(2);
    expect((await logoutAll(request("POST", "/api/mobile/v1/auth/logout-all", second), none)).status).toBe(200);
    expect(await prisma.pushSubscription.count({ where: { userId: ids.attendee } })).toBe(0);

    const fourth = await signIn("attendee");
    await register(fourth, { platform: "android", token: fcmToken() });
    await revokeAllSessionsForUser(ids.attendee);
    expect(await prisma.pushSubscription.count({ where: { userId: ids.attendee } })).toBe(0);
  });
});

describe("queueing and delivery on the app channels", () => {
  async function phones() {
    await turnOnApps();
    const token = await signIn("attendee");
    const iosToken = await signIn("attendee", "iPhone", "ios");
    const android = (await register(token, { platform: "android", token: fcmToken() })).body.data!.device.id;
    const ios = (await register(iosToken, { platform: "ios", token: apnsToken() })).body.data!.device.id;
    return { android, ios, token, iosToken };
  }

  const notice = (key: string) => ({ kind: "event-message" as const, organisationId: ids.org, title: "Lakeside meetup", body: "Doors open at 18:00.", url: `/${orgSlug}/meetup-${suffix}`, dedupeKey: key });

  it("queues for phones only while their channel is on, and an organiser's reach counts them with web push off", async () => {
    const { android, ios } = await phones();
    expect(await queuePush(prisma, { userIds: [ids.attendee] }, notice("a"))).toBe(2);
    await setFcmEnabled(false);
    expect(await queuePush(prisma, { userIds: [ids.attendee] }, notice("b"))).toBe(1);
    expect((await prisma.pushMessage.findMany({ where: { dedupeKey: "b" } })).map((row) => row.subscriptionId)).toEqual([ios]);
    expect(android).not.toBe(ios);
    const reach = await countEventPushReachForUser(ids.owner, { organisationSlug: orgSlug, eventId: ids.event, statuses: ["CONFIRMED"], attendance: "ANY" });
    expect(reach).toEqual({ ok: true, data: { devices: 1 } });
    await setApnsEnabled(false);
    expect(await queuePush(prisma, { userIds: [ids.attendee] }, notice("c"))).toBe(0);
    expect((await countEventPushReachForUser(ids.owner, { organisationSlug: orgSlug, eventId: ids.event, statuses: ["CONFIRMED"], attendance: "ANY" })).ok).toBe(false);
  });

  it("does not queue for, or deliver to, a phone whose app session was revoked", async () => {
    const { android, ios } = await phones();
    expect(await queuePush(prisma, { userIds: [ids.attendee] }, notice("before"))).toBe(2);
    // Revoked without the sign-out path (refresh-token reuse elsewhere, or an older release).
    const session = await prisma.pushSubscription.findUniqueOrThrow({ where: { id: android }, select: { mobileSessionId: true } });
    await prisma.mobileSession.update({ where: { id: session.mobileSessionId! }, data: { revokedAt: new Date() } });
    expect(await queuePush(prisma, { userIds: [ids.attendee] }, notice("after"))).toBe(1);
    expect(await listAccountPushDevices(ids.attendee)).toEqual([expect.objectContaining({ id: ios })]);
    const androidChannel = fakeChannel();
    const iosChannel = fakeChannel();
    const result = await deliverPushMessages({ sender: null, android: androidChannel.transport, ios: iosChannel.transport });
    expect(androidChannel.sent).toHaveLength(0);
    expect(iosChannel.sent).toHaveLength(2);
    expect(result).toMatchObject({ sent: 2, dropped: 1 });
    // The clean-up deletes the signed-out phone.
    expect((await purgePushData()).stalePushDevices).toBe(1);
    expect(await prisma.pushSubscription.findMany({ select: { id: true } })).toEqual([{ id: ios }]);
  });

  it("sends each phone its own decrypted token with the text and site path, and applies each outcome", async () => {
    const { android, ios } = await phones();
    const androidToken = decryptAppPushToken((await prisma.pushSubscription.findUniqueOrThrow({ where: { id: android } })).endpointEncrypted, "android");
    const iosToken = decryptAppPushToken((await prisma.pushSubscription.findUniqueOrThrow({ where: { id: ios } })).endpointEncrypted, "ios");
    expect(await queuePush(prisma, { userIds: [ids.attendee] }, notice("one"))).toBe(2);
    const androidChannel = fakeChannel(() => ({ result: "gone", status: 404 }));
    const iosChannel = fakeChannel(() => ({ result: "failed", reason: "HTTP 403 InvalidProviderToken", channelFault: true }));
    const result = await deliverPushMessages({ sender: null, android: androidChannel.transport, ios: iosChannel.transport });
    expect(result).toMatchObject({ removedDevices: 1, failed: 1 });
    expect(androidChannel.sent[0]).toMatchObject({ token: androidToken, title: "Lakeside meetup", body: "Doors open at 18:00.", url: `/${orgSlug}/meetup-${suffix}`, kind: "event-message", urgency: "normal" });
    expect(iosChannel.sent[0]?.token).toBe(iosToken);
    // Gone deletes the Android phone; our refused key never counts against the iPhone.
    expect(await prisma.pushSubscription.findMany({ select: { id: true, failureCount: true } })).toEqual([{ id: ios, failureCount: 0 }]);
    expect(await prisma.pushMessage.findFirst({ where: { subscriptionId: ios } })).toMatchObject({ status: OutboxStatus.FAILED, lastError: "HTTP 403 InvalidProviderToken" });

    // Device faults count, and enough of them in a row delete the phone.
    for (let index = 0; index < PUSH_SUBSCRIPTION_MAX_FAILURES; index++) {
      await queuePush(prisma, { userIds: [ids.attendee] }, notice(`bad-${index}`));
      await deliverPushMessages({ sender: null, android: null, ios: fakeChannel(() => ({ result: "failed", reason: "HTTP 400 BadDeviceToken" })).transport });
    }
    expect(await prisma.pushSubscription.count()).toBe(0);
  });

  it("leaves a channel's rows queued while it is off, and delivers them when it is back", async () => {
    const { android } = await phones();
    expect(await queuePush(prisma, { userIds: [ids.attendee] }, notice("wait"))).toBe(2);
    const iosChannel = fakeChannel();
    await deliverPushMessages({ sender: null, android: null, ios: iosChannel.transport });
    expect(iosChannel.sent).toHaveLength(1);
    expect(await prisma.pushMessage.findFirst({ where: { subscriptionId: android } })).toMatchObject({ status: OutboxStatus.PENDING, attempts: 0 });
    const androidChannel = fakeChannel();
    await deliverPushMessages({ sender: null, android: androidChannel.transport, ios: null });
    expect(androidChannel.sent).toHaveLength(1);
    expect(await prisma.pushMessage.findFirst({ where: { subscriptionId: android } })).toMatchObject({ status: OutboxStatus.SENT });
    // With every channel off nothing is claimed.
    expect(await deliverPushMessages({ sender: null, android: null, ios: null })).toMatchObject({ sent: 0 });
  });

  it("lists phones in the personal export without the token", async () => {
    const { android } = await phones();
    const row = await prisma.pushSubscription.findUniqueOrThrow({ where: { id: android } });
    const exported = await loadPersonalExport(prisma, ids.attendee);
    expect(exported?.pushDevices).toEqual(expect.arrayContaining([expect.objectContaining({ platform: "android", label: "Pixel 8 (Android app)" })]));
    const text = JSON.stringify(exported);
    expect(text).not.toContain(row.endpointEncrypted);
    expect(text).not.toContain(row.endpointHash);
    expect(text).not.toContain(decryptAppPushToken(row.endpointEncrypted, "android")!);
  });
});
