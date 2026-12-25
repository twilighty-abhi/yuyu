import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { handleProviderRequest, type Fetcher } from "@/lib/email/providerEvents";
import { parseBrevo, verifyBrevo } from "@/lib/email/providerEvents/brevo";
import { parseMailgun, verifyMailgun } from "@/lib/email/providerEvents/mailgun";
import { parsePostmark, verifyPostmark } from "@/lib/email/providerEvents/postmark";
import { parseSendgrid, sendgridPublicKey, verifySendgrid } from "@/lib/email/providerEvents/sendgrid";
import { isSnsTopicArn, parseSesNotification, parseSnsMessage, signingCertUrl, snsStringToSign, subscribeUrl, type SnsMessage } from "@/lib/email/providerEvents/ses";
import { bounceKind, MAX_REPORTS_PER_REQUEST, recipientOf } from "@/lib/email/providerEvents/shared";
import { classifyEnhancedStatusCode } from "@/lib/email/bounceClassification";
import { makeWalletTestCertificates } from "../helpers/walletTestCertificates";

/*
 * Email-provider webhooks (docs/EMAIL_BOUNCES.md, "Provider webhooks"):
 * each provider's request check, with real signatures made by throwaway keys,
 * and each parser's mapping to hard bounces, soft bounces and complaints.
 * Fictional addresses only.
 */

const NOW = new Date("2030-04-02T10:00:00.000Z");
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const ADDRESS = "ravi@example.test";
const REF = "cmsg1.corg1.cbro1.AAAAAAAAAAAAAAAAAAAAAA";
const SECRET = "a-long-random-webhook-secret-0123456789";

const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

describe("status codes", () => {
  it("uses the send-time table for codes on their own", () => {
    expect(classifyEnhancedStatusCode("5.1.1")).toEqual({ kind: "hard", status: "5.1.1" });
    expect(classifyEnhancedStatusCode(" 5.1.10 ")).toEqual({ kind: "hard", status: "5.1.10" });
    expect(classifyEnhancedStatusCode("5.2.2")).toEqual({ kind: "soft", status: "5.2.2" });
    expect(classifyEnhancedStatusCode("4.2.2")).toEqual({ kind: "soft", status: "4.2.2" });
    for (const value of ["5.7.1", "5.0.0", "4.4.7", "4.1.1", "550", "smtp; 550 5.1.1 user unknown", "", null, 5.11]) {
      expect(classifyEnhancedStatusCode(value)).toBeNull();
    }
  });

  it("lets a code decide over the provider's verdict, and the verdict decide only without one", () => {
    expect(bounceKind("5.7.1", "hard")).toBeNull();
    expect(bounceKind("5.2.2", "hard")).toBe("soft");
    expect(bounceKind(undefined, "hard")).toBe("hard");
    expect(bounceKind("", "soft")).toBe("soft");
  });

  it("accepts one plain recipient address only", () => {
    expect(recipientOf(` ${ADDRESS} `)).toBe(ADDRESS);
    for (const value of ["Ravi <ravi@example.test>", "a@b@c", "no-at", "a@example.test,b@example.test", 7, null, `${"a".repeat(65)}@example.test`]) {
      expect(recipientOf(value)).toBeNull();
    }
  });
});

describe("Postmark", () => {
  it("needs the saved password in Basic credentials", () => {
    expect(verifyPostmark(basic("postmark", SECRET), SECRET)).toBe(true);
    expect(verifyPostmark(basic("anyone", SECRET), SECRET)).toBe(true);
    expect(verifyPostmark(basic("postmark", `${SECRET}x`), SECRET)).toBe(false);
    expect(verifyPostmark(basic("postmark", ""), SECRET)).toBe(false);
    expect(verifyPostmark(`Bearer ${SECRET}`, SECRET)).toBe(false);
    expect(verifyPostmark(null, SECRET)).toBe(false);
    expect(verifyPostmark("Basic !!!", SECRET)).toBe(false);
  });

  it("maps bounce types and spam complaints, and ignores the rest", () => {
    const meta = { "yuyu-ref-a": REF.slice(0, 20), "yuyu-ref-b": REF.slice(20) };
    expect(parsePostmark({ RecordType: "Bounce", Type: "HardBounce", Email: ADDRESS, Metadata: meta, Details: "smtp; 550 5.1.1 unknown" })).toEqual([{ kind: "hard", recipient: ADDRESS, reference: REF }]);
    expect(parsePostmark({ RecordType: "Bounce", Type: "BadEmailAddress", Email: ADDRESS })).toEqual([{ kind: "hard", recipient: ADDRESS, reference: null }]);
    expect(parsePostmark({ RecordType: "Bounce", Type: "SoftBounce", Email: ADDRESS })[0]!.kind).toBe("soft");
    expect(parsePostmark({ RecordType: "Bounce", Type: "SpamComplaint", Email: ADDRESS })[0]!.kind).toBe("complaint");
    expect(parsePostmark({ RecordType: "SpamComplaint", Type: "SpamComplaint", Email: ADDRESS })[0]!.kind).toBe("complaint");
    for (const body of [{ RecordType: "Bounce", Type: "Transient", Email: ADDRESS }, { RecordType: "Bounce", Type: "Blocked", Email: ADDRESS }, { RecordType: "Delivery", Email: ADDRESS }, { RecordType: "Open" }, [], null, "x"]) {
      expect(parsePostmark(body)).toEqual([]);
    }
  });
});

describe("Brevo", () => {
  it("needs the saved token as a bearer token or Basic password", () => {
    expect(verifyBrevo(`Bearer ${SECRET}`, SECRET)).toBe(true);
    expect(verifyBrevo(basic("brevo", SECRET), SECRET)).toBe(true);
    expect(verifyBrevo(`Bearer ${SECRET.slice(1)}`, SECRET)).toBe(false);
    expect(verifyBrevo(null, SECRET)).toBe(false);
  });

  it("maps hard and soft bounces and spam, singly or batched", () => {
    expect(parseBrevo({ event: "hard_bounce", email: ADDRESS, "X-Mailin-custom": REF, reason: "unknown user" })).toEqual([{ kind: "hard", recipient: ADDRESS, reference: REF }]);
    expect(parseBrevo([{ event: "soft_bounce", email: ADDRESS }, { event: "spam", email: ADDRESS }, { event: "delivered", email: ADDRESS }, { event: "blocked", email: ADDRESS }]).map((report) => report.kind)).toEqual(["soft", "complaint"]);
    expect(parseBrevo({ event: "constructor", email: ADDRESS })).toEqual([]);
    expect(parseBrevo(Array.from({ length: MAX_REPORTS_PER_REQUEST + 5 }, () => ({ event: "spam", email: ADDRESS })))).toHaveLength(MAX_REPORTS_PER_REQUEST);
  });
});

describe("Mailgun", () => {
  const KEY = "mailgun-signing-key-0123456789abcdef";
  function signed(eventData: Record<string, unknown>, timestamp = String(NOW_SECONDS), key = KEY) {
    const token = "0123456789abcdef0123456789abcdef0123456789abcdef00";
    return { signature: { timestamp, token, signature: crypto.createHmac("sha256", key).update(timestamp + token).digest("hex") }, "event-data": eventData };
  }

  it("checks the HMAC of timestamp and token, and that the timestamp is recent", () => {
    expect(verifyMailgun(signed({}), KEY, NOW)).toBe(true);
    expect(verifyMailgun(signed({}, String(NOW_SECONDS), "another-key-0123456789"), KEY, NOW)).toBe(false);
    expect(verifyMailgun(signed({}, String(NOW_SECONDS - 2 * 86_400)), KEY, NOW)).toBe(false);
    expect(verifyMailgun(signed({}, String(NOW_SECONDS + 3600)), KEY, NOW)).toBe(false);
    const body = signed({});
    body.signature.token = "fedcba9876543210fedcba9876543210fedcba9876543210ff";
    expect(verifyMailgun(body, KEY, NOW)).toBe(false);
    expect(verifyMailgun({}, KEY, NOW)).toBe(false);
  });

  it("maps failures by code or reason and complaints", () => {
    const failed = (extra: Record<string, unknown>) => parseMailgun(signed({ event: "failed", recipient: ADDRESS, "user-variables": { yuyu_ref: REF }, ...extra }));
    expect(failed({ severity: "permanent", reason: "bounce", "delivery-status": { code: 550, "enhanced-code": "5.1.1", message: "no such user" } })).toEqual([{ kind: "hard", recipient: ADDRESS, reference: REF }]);
    expect(failed({ severity: "permanent", reason: "bounce", "delivery-status": { code: 550 } })[0]!.kind).toBe("hard");
    expect(failed({ severity: "permanent", reason: "suppress-bounce" })[0]!.kind).toBe("hard");
    expect(failed({ severity: "permanent", reason: "bounce", "delivery-status": { "enhanced-code": "5.7.1" } })).toEqual([]);
    expect(failed({ severity: "permanent", reason: "generic" })).toEqual([]);
    expect(failed({ severity: "temporary", reason: "generic", "delivery-status": { "enhanced-code": "4.2.2" } })[0]!.kind).toBe("soft");
    expect(failed({ severity: "temporary", reason: "generic" })).toEqual([]);
    expect(parseMailgun(signed({ event: "complained", recipient: ADDRESS }))[0]!.kind).toBe("complaint");
    expect(parseMailgun(signed({ event: "delivered", recipient: ADDRESS }))).toEqual([]);
  });
});

describe("SendGrid", () => {
  const keys = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const publicKey = keys.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const sign = (timestamp: string, rawBody: string, key = keys.privateKey) => crypto.sign("sha256", Buffer.from(timestamp + rawBody), key).toString("base64");

  it("accepts SendGrid's key forms and only P-256 keys", () => {
    expect(sendgridPublicKey(publicKey)).not.toBeNull();
    expect(sendgridPublicKey(keys.publicKey.export({ format: "pem", type: "spki" }).toString())).not.toBeNull();
    const other = crypto.generateKeyPairSync("ec", { namedCurve: "secp384r1" }).publicKey.export({ format: "der", type: "spki" }).toString("base64");
    expect(sendgridPublicKey(other)).toBeNull();
    expect(sendgridPublicKey("not a key")).toBeNull();
  });

  it("checks the ECDSA signature over timestamp and body, and that the timestamp is recent", () => {
    const rawBody = JSON.stringify([{ event: "bounce", email: ADDRESS }]);
    const timestamp = String(NOW_SECONDS);
    expect(verifySendgrid({ signature: sign(timestamp, rawBody), timestamp, rawBody }, publicKey, NOW)).toBe(true);
    expect(verifySendgrid({ signature: sign(timestamp, rawBody), timestamp, rawBody: `${rawBody} ` }, publicKey, NOW)).toBe(false);
    const stranger = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
    expect(verifySendgrid({ signature: sign(timestamp, rawBody, stranger), timestamp, rawBody }, publicKey, NOW)).toBe(false);
    const old = String(NOW_SECONDS - 2 * 86_400);
    expect(verifySendgrid({ signature: sign(old, rawBody), timestamp: old, rawBody }, publicKey, NOW)).toBe(false);
    expect(verifySendgrid({ signature: null, timestamp, rawBody }, publicKey, NOW)).toBe(false);
    expect(verifySendgrid({ signature: "AAAA", timestamp, rawBody }, publicKey, NOW)).toBe(false);
  });

  it("maps bounces by code or classification, soft-only deferrals and blocks, and spam reports", () => {
    const reports = parseSendgrid([
      { event: "bounce", type: "bounce", email: ADDRESS, status: "5.1.1", yuyu_ref: REF },
      { event: "bounce", type: "bounce", email: "a@example.test" },
      { event: "bounce", type: "bounce", email: "b@example.test", status: "5.0.0", bounce_classification: "Invalid Address" },
      { event: "bounce", type: "bounce", email: "c@example.test", status: "5.7.1", bounce_classification: "Reputation" },
      { event: "bounce", type: "blocked", email: "d@example.test", status: "4.2.2" },
      { event: "bounce", type: "blocked", email: "e@example.test", status: "5.7.1" },
      { event: "deferred", email: "f@example.test", status: "4.2.2" },
      { event: "deferred", email: "g@example.test", status: "4.4.7" },
      { event: "dropped", email: "h@example.test" },
      { event: "spamreport", email: "i@example.test" },
      { event: "delivered", email: "j@example.test" },
    ]);
    expect(reports).toEqual([
      { kind: "hard", recipient: ADDRESS, reference: REF },
      { kind: "hard", recipient: "a@example.test", reference: null },
      { kind: "hard", recipient: "b@example.test", reference: null },
      { kind: "soft", recipient: "d@example.test", reference: null },
      { kind: "soft", recipient: "f@example.test", reference: null },
      { kind: "complaint", recipient: "i@example.test", reference: null },
    ]);
    expect(parseSendgrid({ event: "bounce" })).toEqual([]);
  });
});

// The throwaway certificates are valid around the real time, so SNS checks use it.
const SNS_NOW = new Date();
const TOPIC = "arn:aws:sns:eu-west-1:123456789012:yuyu-email-events";
const CERT_URL = "https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-0123456789abcdef.pem";

function snsMessage(certs: { keyPem: string }, overrides: Partial<SnsMessage> = {}, version: "1" | "2" = "2"): SnsMessage {
  const message: SnsMessage = {
    Type: "Notification",
    MessageId: "11111111-2222-3333-4444-555555555555",
    TopicArn: TOPIC,
    Message: JSON.stringify({ notificationType: "Bounce", bounce: { bounceType: "Permanent", bounceSubType: "General", bouncedRecipients: [{ emailAddress: ADDRESS, status: "5.1.1", diagnosticCode: "smtp; 550 5.1.1" }] }, mail: { headers: [{ name: "X-Yuyu-Ref", value: REF }] } }),
    Timestamp: SNS_NOW.toISOString(),
    SignatureVersion: version,
    Signature: "",
    SigningCertURL: CERT_URL,
    ...overrides,
  };
  const signer = crypto.createSign(version === "2" ? "RSA-SHA256" : "RSA-SHA1");
  signer.update(snsStringToSign(message));
  return { ...message, Signature: signer.sign(certs.keyPem, "base64") };
}

describe("Amazon SES through SNS", () => {
  const certs = makeWalletTestCertificates();
  const fetcher = (pem = certs.certificatePem): Fetcher & { urls: string[] } => {
    const urls: string[] = [];
    const fn = Object.assign(async (url: string) => {
      urls.push(url);
      return { ok: true, text: pem };
    }, { urls });
    return fn;
  };
  const request = (body: unknown, fetch: Fetcher) => handleProviderRequest({ provider: "SES", topicArn: TOPIC }, { headers: new Headers({ "content-type": "text/plain" }), rawBody: JSON.stringify(body), now: SNS_NOW, fetcher: fetch });

  it("knows a topic ARN's shape", () => {
    expect(isSnsTopicArn(TOPIC)).toBe(true);
    expect(isSnsTopicArn("arn:aws-cn:sns:cn-north-1:123456789012:t")).toBe(true);
    for (const value of ["arn:aws:sqs:eu-west-1:123456789012:t", "arn:aws:sns:eu-west-1:1234:t", "arn:aws:sns:eu-west-1:123456789012:t.fifo", ""]) expect(isSnsTopicArn(value)).toBe(false);
  });

  it("fetches the certificate only from the topic's own regional SNS host", () => {
    const base = snsMessage(certs);
    expect(signingCertUrl(base)).toBe(CERT_URL);
    for (const url of [
      "http://sns.eu-west-1.amazonaws.com/SimpleNotificationService-0123.pem",
      "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0123.pem",
      "https://sns.eu-west-1.amazonaws.com.evil.example/SimpleNotificationService-0123.pem",
      "https://evil.example/sns.eu-west-1.amazonaws.com/SimpleNotificationService-0123.pem",
      "https://sns.eu-west-1.amazonaws.com:8443/SimpleNotificationService-0123.pem",
      "https://user@sns.eu-west-1.amazonaws.com/SimpleNotificationService-0123.pem",
      "https://sns.eu-west-1.amazonaws.com/other.pem",
      "https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-0123.pem?x=1",
      "not a url",
    ]) {
      expect(signingCertUrl({ ...base, SigningCertURL: url })).toBeNull();
    }
  });

  it("accepts a correctly signed notification (both signature versions) and returns its reports", async () => {
    for (const version of ["1", "2"] as const) {
      const result = await request(snsMessage(certs, {}, version), fetcher());
      expect(result).toEqual({ outcome: "reports", reports: [{ kind: "hard", recipient: ADDRESS, reference: REF }] });
    }
  });

  it("refuses another topic, a changed message, a stale timestamp, another key or a bad certificate URL without fetching anything it should not", async () => {
    const other = makeWalletTestCertificates();
    const tampered = { ...snsMessage(certs), Message: JSON.stringify({ notificationType: "Complaint", complaint: { complainedRecipients: [{ emailAddress: ADDRESS }] } }) };
    const cases: unknown[] = [
      snsMessage(certs, { TopicArn: "arn:aws:sns:eu-west-1:123456789012:another-topic" }),
      tampered,
      snsMessage(certs, { Timestamp: new Date(SNS_NOW.getTime() - 2 * 86_400_000).toISOString() }),
      snsMessage(other),
      snsMessage(certs, { SigningCertURL: "https://attacker.example/SimpleNotificationService-0123.pem" }),
      { Type: "Notification" },
      "not json at all",
    ];
    for (const body of cases) {
      const fetch = fetcher();
      expect(await request(body, fetch)).toEqual({ outcome: "unauthorised" });
      for (const url of fetch.urls) expect(new URL(url).hostname).toBe("sns.eu-west-1.amazonaws.com");
    }
  });

  it("refuses an expired signing certificate", async () => {
    const expired = makeWalletTestCertificates({ notAfter: new Date(Date.now() - 3600_000) });
    const url = CERT_URL.replace("0123456789abcdef", "00000000000000ee");
    expect(await request(snsMessage(expired, { SigningCertURL: url }), fetcher(expired.certificatePem)).then((r) => r.outcome)).toBe("unauthorised");
  });

  it("confirms a verified subscription only through the same SNS host", async () => {
    const subscribe = `https://sns.eu-west-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${encodeURIComponent(TOPIC)}&Token=abc`;
    const confirmation = snsMessage(certs, { Type: "SubscriptionConfirmation", Message: "You have chosen to subscribe", SubscribeURL: subscribe, Token: "abc" });
    expect(parseSnsMessage(confirmation)).not.toBeNull();
    expect(await request(confirmation, fetcher())).toEqual({ outcome: "confirm", url: subscribe });
    const elsewhere = snsMessage(certs, { Type: "SubscriptionConfirmation", Message: "x", SubscribeURL: "https://attacker.example/?Action=ConfirmSubscription", Token: "abc" });
    expect(subscribeUrl(elsewhere)).toBeNull();
    expect(await request(elsewhere, fetcher())).toEqual({ outcome: "invalid" });
  });

  it("maps SES bounces and complaints, by code first", () => {
    const bounce = (bounceType: string, bounceSubType: string, recipient: Record<string, unknown>) => parseSesNotification({ notificationType: "Bounce", bounce: { bounceType, bounceSubType, bouncedRecipients: [{ emailAddress: ADDRESS, ...recipient }] }, mail: { tags: { yuyu_ref: [REF] } } });
    expect(bounce("Permanent", "General", { status: "5.1.1" })).toEqual([{ kind: "hard", recipient: ADDRESS, reference: REF }]);
    expect(bounce("Permanent", "NoEmail", {})[0]!.kind).toBe("hard");
    expect(bounce("Permanent", "General", { status: "5.7.1" })).toEqual([]);
    expect(bounce("Permanent", "UnsubscribedRecipient", {})).toEqual([]);
    expect(bounce("Transient", "MailboxFull", {})[0]!.kind).toBe("soft");
    expect(bounce("Transient", "General", { status: "4.4.7" })).toEqual([]);
    expect(bounce("Transient", "General", {})).toEqual([]);
    expect(bounce("Undetermined", "Undetermined", { status: "5.1.1" })).toEqual([]);
    expect(parseSesNotification({ eventType: "Complaint", complaint: { complainedRecipients: [{ emailAddress: ADDRESS }] }, mail: { headers: [{ name: "x-yuyu-ref", value: REF }] } })).toEqual([{ kind: "complaint", recipient: ADDRESS, reference: REF }]);
    expect(parseSesNotification({ notificationType: "Complaint", complaint: { complaintFeedbackType: "not-spam", complainedRecipients: [{ emailAddress: ADDRESS }] } })).toEqual([]);
    expect(parseSesNotification({ notificationType: "Delivery", delivery: {} })).toEqual([]);
  });
});

describe("request dispatch", () => {
  it("refuses an unsigned or wrongly signed request for every secret provider", async () => {
    const headers = new Headers();
    const rawBody = JSON.stringify({ RecordType: "Bounce", Type: "HardBounce", Email: ADDRESS });
    expect(await handleProviderRequest({ provider: "POSTMARK", secret: SECRET }, { headers, rawBody, now: NOW })).toEqual({ outcome: "unauthorised" });
    expect(await handleProviderRequest({ provider: "BREVO", secret: SECRET }, { headers, rawBody, now: NOW })).toEqual({ outcome: "unauthorised" });
    expect(await handleProviderRequest({ provider: "MAILGUN", secret: SECRET }, { headers, rawBody, now: NOW })).toEqual({ outcome: "unauthorised" });
    expect(await handleProviderRequest({ provider: "SENDGRID", publicKey: "x" }, { headers, rawBody, now: NOW })).toEqual({ outcome: "unauthorised" });
  });

  it("reads a verified body, and calls an authorised body that is not JSON invalid", async () => {
    const headers = new Headers({ authorization: basic("postmark", SECRET) });
    expect(await handleProviderRequest({ provider: "POSTMARK", secret: SECRET }, { headers, rawBody: JSON.stringify({ RecordType: "Bounce", Type: "HardBounce", Email: ADDRESS }), now: NOW })).toEqual({ outcome: "reports", reports: [{ kind: "hard", recipient: ADDRESS, reference: null }] });
    expect(await handleProviderRequest({ provider: "POSTMARK", secret: SECRET }, { headers, rawBody: "{", now: NOW })).toEqual({ outcome: "invalid" });
  });
});
