import crypto, { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, PrismaClient } from "@prisma/client";
import { expect, test } from "@playwright/test";

/*
 * RFC 8058 one-click unsubscribe against the running server
 * (docs/EMAIL_PREFERENCES.md): a mail provider's POST arrives from another
 * server with no Origin, cookie or session and must get through the proxy;
 * the token alone records the opt-out, idempotently, with one answer; an
 * altered token is refused; GET only forwards to the preferences page.
 *
 * The token is built here from its documented format (AES-256-GCM under the
 * HKDF subkey "yuyu-email-unsubscribe-token-v1" of MFA_ENCRYPTION_KEY), which
 * also pins that format: links in emails already sent must keep working.
 */
test.describe.configure({ mode: "serial" });

const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const guest = `unsubscribe-${suffix}@example.test`;
let organisationId = "";
let eventId = "";
const rootKey = process.env.MFA_ENCRYPTION_KEY ?? "";

function subkey(label: string) {
  return Buffer.from(crypto.hkdfSync("sha256", Buffer.from(rootKey, "base64"), Buffer.alloc(0), label, 32));
}

function emailKey(address: string) {
  return crypto.createHmac("sha256", subkey("yuyu-email-key-v1")).update(address.trim().normalize("NFC").toLowerCase(), "utf8").digest("base64url");
}

function token(payload: Record<string, unknown>) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", subkey("yuyu-email-unsubscribe-token-v1"), iv);
  cipher.setAAD(Buffer.from("yuyu-unsubscribe-token:u1", "utf8"));
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return `u1.${Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64url")}`;
}

// Each request gets its own client address (CI trusts cf-connecting-ip).
let ipCounter = 10;
const fromMailProvider = () => ({ "cf-connecting-ip": `198.18.41.${(ipCounter++ % 240) + 10}`, "content-type": "application/x-www-form-urlencoded" });

test.beforeAll(async () => {
  test.skip(!rootKey, "MFA_ENCRYPTION_KEY is needed to make unsubscribe tokens");
  organisationId = (await prisma.organisation.create({ data: { name: `Unsubscribe ${suffix}`, slug: `unsubscribe-${suffix}` } })).id;
  eventId = (await prisma.event.create({
    data: { organisationId, title: `Unsubscribe ${suffix}`, slug: `unsubscribe-event-${suffix}`, startDateTime: new Date("2035-01-01T10:00:00.000Z"), endDateTime: new Date("2035-01-01T12:00:00.000Z"), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, page: { create: { isPublished: true } } },
  })).id;
});

test.afterAll(async () => {
  if (organisationId) await prisma.organisation.deleteMany({ where: { id: organisationId } });
  await prisma.$disconnect();
});

test("a mail provider's one-click POST unsubscribes the address from the event, once", async ({ request }) => {
  test.skip(!rootKey, "MFA_ENCRYPTION_KEY is needed to make unsubscribe tokens");
  const valid = token({ k: emailKey(guest), o: organisationId, e: eventId, c: "e", t: Math.floor(Date.now() / 1000) });
  const first = await request.post(`/api/email/unsubscribe?token=${valid}`, { headers: fromMailProvider(), data: "List-Unsubscribe=One-Click" });
  expect(first.status()).toBe(200);
  expect(first.headers()["cache-control"]).toBe("no-store");
  const again = await request.post(`/api/email/unsubscribe?token=${valid}`, { headers: fromMailProvider(), data: "List-Unsubscribe=One-Click" });
  expect(again.status()).toBe(200);
  expect(await again.text()).toBe(await first.text());
  expect(await prisma.emailPreference.findMany({ where: { emailKey: emailKey(guest) }, select: { organisationId: true, eventId: true, category: true } }))
    .toEqual([{ organisationId, eventId, category: "event_messages" }]);
});

test("an altered or made-up token changes nothing and gets one answer", async ({ request }) => {
  test.skip(!rootKey, "MFA_ENCRYPTION_KEY is needed to make unsubscribe tokens");
  const other = `unsubscribe-other-${suffix}@example.test`;
  const valid = token({ k: emailKey(other), o: organisationId, e: eventId, c: "e", t: 1 });
  const altered = `${valid.slice(0, -3)}${valid.endsWith("AAA") ? "BBB" : "AAA"}`;
  const answers = [];
  for (const value of [altered, `u1.${"A".repeat(120)}`, "nonsense"]) {
    const response = await request.post(`/api/email/unsubscribe?token=${value}`, { headers: fromMailProvider(), data: "List-Unsubscribe=One-Click" });
    expect(response.status()).toBe(400);
    answers.push(await response.text());
  }
  expect(new Set(answers).size).toBe(1);
  expect(await prisma.emailPreference.count({ where: { emailKey: emailKey(other) } })).toBe(0);
});

test("opening the address forwards to the preferences page without unsubscribing", async ({ request }) => {
  test.skip(!rootKey, "MFA_ENCRYPTION_KEY is needed to make unsubscribe tokens");
  const visitor = `unsubscribe-visitor-${suffix}@example.test`;
  const valid = token({ k: emailKey(visitor), o: organisationId, c: "e", t: 1 });
  const response = await request.get(`/api/email/unsubscribe?token=${valid}`, { maxRedirects: 0, headers: { "cf-connecting-ip": "198.18.41.250" } });
  expect(response.status()).toBe(303);
  expect(response.headers()["location"]).toMatch(new RegExp(`/email/preferences/${valid.replaceAll(".", "\\.")}$`));
  expect(await prisma.emailPreference.count({ where: { emailKey: emailKey(visitor) } })).toBe(0);
});
