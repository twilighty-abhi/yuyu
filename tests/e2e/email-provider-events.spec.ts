import crypto, { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test } from "@playwright/test";

/*
 * Email-provider webhooks against the running server
 * (docs/EMAIL_BOUNCES.md, "Provider webhooks"): unknown and turned-off
 * providers are a 404, a wrong password a 401 that records nothing, and a
 * Postmark hard-bounce report carrying the outbox's signed reference moves
 * the broadcast's recipient from delivered to bounced and suppresses the
 * address, once however often it is sent. The Postmark setting is written
 * here as the super-admin action would (the super-admin page's actions are
 * covered by tests/unit/email-provider-webhook-actions.test.ts, because the
 * one super-admin account of an e2e run belongs to legal-pages.spec.ts).
 * The secret's encryption, the reference and the email key are built from
 * their documented derivations, which also pins them.
 */
test.describe.configure({ mode: "serial", timeout: 120_000 });

const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const rootKey = process.env.MFA_ENCRYPTION_KEY ?? "";
const SECRET = `e2e-postmark-${suffix}-0123456789`;
const deadAddress = `provider-dead-${suffix}@example.test`;
let organisationId = "";
let broadcastId = "";
let createdSetting = false;
let ipCounter = 10;
const clientAddress = () => ({ "cf-connecting-ip": `198.18.48.${(ipCounter++ % 240) + 10}` });

function subkey(label: string) {
  return Buffer.from(crypto.hkdfSync("sha256", Buffer.from(rootKey, "base64"), Buffer.alloc(0), label, 32));
}

function emailKey(address: string) {
  return crypto.createHmac("sha256", subkey("yuyu-email-key-v1")).update(address.trim().normalize("NFC").toLowerCase(), "utf8").digest("base64url");
}

/** lib/instanceConfigSecrets.ts: AES-256-GCM under the instance settings subkey. */
function encryptSetting(value: string) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", subkey("yuyu-instance-service-settings-v1"), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), encrypted.toString("base64url")].join(".");
}

/** lib/email/messageReference.ts: the ids and a 22-character HMAC bound to the recipient's email key. */
function reference(outboxMessageId: string, organisation: string, broadcast: string, recipient: string) {
  const mac = crypto.createHmac("sha256", subkey("yuyu-email-message-reference-v1")).update(["v1", outboxMessageId, organisation, broadcast, emailKey(recipient)].join("\n"), "utf8").digest("base64url").slice(0, 22);
  return [outboxMessageId, organisation, broadcast, mac].join(".");
}

const basic = (password: string) => `Basic ${Buffer.from(`postmark:${password}`).toString("base64")}`;

test.beforeAll(async () => {
  test.skip(!rootKey, "MFA_ENCRYPTION_KEY is needed for the reference and the secret");
  organisationId = (await prisma.organisation.create({ data: { name: `Provider events ${suffix}`, slug: `provider-events-${suffix}` } })).id;
  const eventId = (await prisma.event.create({
    data: { organisationId, title: `Provider events ${suffix}`, slug: `provider-events-${suffix}`, startDateTime: new Date("2035-01-01T10:00:00.000Z"), endDateTime: new Date("2035-01-01T12:00:00.000Z"), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, page: { create: { isPublished: true } } },
  })).id;
  // A broadcast already delivered to two guests, one of whose mailboxes turns out not to exist.
  broadcastId = (await prisma.eventBroadcast.create({
    data: { eventId, statuses: [RsvpStatus.CONFIRMED], subject: `Doors ${suffix.slice(0, 6)}`, body: "<p>Hello</p>", recipientCount: 2, deliveredCount: 2, failedCount: 0, skippedCount: 0, bouncedCount: 0 },
  })).id;
  const existing = await prisma.emailProviderWebhook.findUnique({ where: { provider: "POSTMARK" } });
  test.skip(Boolean(existing), "another run has Postmark turned on");
  await prisma.emailProviderWebhook.create({ data: { provider: "POSTMARK", secretEncrypted: encryptSetting(SECRET) } });
  createdSetting = true;
});

test.afterAll(async () => {
  if (createdSetting) await prisma.emailProviderWebhook.deleteMany({ where: { provider: "POSTMARK" } });
  if (rootKey) await prisma.emailSuppression.deleteMany({ where: { emailKey: emailKey(deadAddress) } });
  await prisma.emailFeedbackReceipt.deleteMany({ where: { outboxMessageId: `e2emsg${suffix}` } });
  if (organisationId) await prisma.organisation.deleteMany({ where: { id: organisationId } });
  await prisma.$disconnect();
});

test("unknown and turned-off providers are a 404, and a wrong password a 401 that records nothing", async ({ request }) => {
  test.skip(!rootKey, "MFA_ENCRYPTION_KEY is needed for the reference and the secret");
  const body = { RecordType: "Bounce", Type: "HardBounce", Email: deadAddress };
  for (const provider of ["unknown", "mailgun", "Postmark"]) {
    const response = await request.post(`/api/email-events/${provider}`, { headers: { ...clientAddress(), authorization: basic(SECRET) }, data: body });
    expect(response.status()).toBe(404);
  }
  const refused = await request.post("/api/email-events/postmark", { headers: { ...clientAddress(), authorization: basic(`${SECRET}-wrong`) }, data: body });
  expect(refused.status()).toBe(401);
  expect(await refused.json()).toEqual({ error: "Unauthorized." });
  expect(refused.headers()["cache-control"]).toContain("no-store");
  expect(await prisma.emailSuppression.count({ where: { emailKey: emailKey(deadAddress) } })).toBe(0);
  expect((await request.get("/api/email-events/postmark", { headers: clientAddress() })).status()).toBe(405);
});

test("a signed Postmark hard bounce moves the recipient from delivered to bounced and suppresses the address, once", async ({ request }) => {
  test.skip(!rootKey, "MFA_ENCRYPTION_KEY is needed for the reference and the secret");
  const ref = reference(`e2emsg${suffix}`, organisationId, broadcastId, deadAddress);
  const body = { RecordType: "Bounce", Type: "HardBounce", Email: deadAddress, Metadata: { "yuyu-ref-a": ref.slice(0, 80), "yuyu-ref-b": ref.slice(80) } };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await request.post("/api/email-events/postmark", { headers: { ...clientAddress(), authorization: basic(SECRET) }, data: body });
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  }

  expect(await prisma.eventBroadcast.findUniqueOrThrow({ where: { id: broadcastId }, select: { deliveredCount: true, bouncedCount: true } })).toEqual({ deliveredCount: 1, bouncedCount: 1 });
  expect(await prisma.emailSuppression.findMany({ where: { emailKey: emailKey(deadAddress) }, select: { reason: true, source: true } })).toEqual([{ reason: "HARD_BOUNCE", source: "PROVIDER_WEBHOOK" }]);
});
