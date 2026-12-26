import crypto from "node:crypto";
import nodemailer, { type SendMailOptions } from "nodemailer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isVerpOutboxId, outboxIdFromMessageId, outboxIdFromVerpAddress, parseBounceAddress, verpAddress } from "@/lib/email/verp";
import { addVerpSenderFallback, clearVerpSenderRefusal, isEnvelopeSenderRefusal, isVerpSenderRefused, VERP_SENDER_REFUSED_MS, verpEnvelopePlugin } from "@/lib/email/transporter";

const alerts = vi.hoisted(() => ({ report: vi.fn() }));
vi.mock("@/lib/opsAlerts", () => ({ reportOpsAlert: alerts.report }));

/*
 * VERP envelope senders for the bounce mailbox (docs/EMAIL_BOUNCES.md,
 * source 2): the bounce address rules, the address shape (lower case, at
 * most 64 characters before the @), the mac that makes a report unforgeable,
 * and the Nodemailer plugin that sets the envelope sender of outbox mail only.
 */

const KEY = Buffer.alloc(32, 5).toString("base64");
const OUTBOX_ID = "cm5x8k2p90000abcdqrstuvwx"; // a 25-character cuid

beforeEach(() => {
  vi.stubEnv("MFA_ENCRYPTION_KEY", KEY);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** The documented derivation: HMAC-SHA256 under the HKDF subkey "yuyu-bounce-verp-v1", 64 bits in lower-case base32. */
function expectedMac(outboxId: string, rootKey = KEY) {
  const subkey = Buffer.from(crypto.hkdfSync("sha256", Buffer.from(rootKey, "base64"), Buffer.alloc(0), "yuyu-bounce-verp-v1", 32));
  const bytes = crypto.createHmac("sha256", subkey).update(outboxId).digest().subarray(0, 8);
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = "";
  for (const byte of bytes) bits += byte.toString(2).padStart(8, "0");
  bits = bits.padEnd(65, "0");
  let out = "";
  for (let index = 0; index < 65; index += 5) out += alphabet[Number.parseInt(bits.slice(index, index + 5), 2)];
  return out;
}

describe("the bounce address", () => {
  it("accepts a plain address and lowers its case", () => {
    expect(parseBounceAddress(" Bounces@Mail.Example.org ")).toEqual({ local: "bounces", domain: "mail.example.org" });
    expect(parseBounceAddress("yuyu.bounces_1-a@example.org")).toEqual({ local: "yuyu.bounces_1-a", domain: "example.org" });
    expect(parseBounceAddress("a".repeat(24) + "@example.org")).not.toBeNull();
  });

  it("refuses what cannot carry a VERP tag", () => {
    for (const value of ["bounces+x@example.org", "a".repeat(25) + "@example.org", "bounces", "@example.org", "bounces@", "bou nces@example.org", "bounces@exa mple.org", ".bounces@example.org", "bounces.@example.org", "bou..nces@example.org", "bounces@-example.org", "bounces@example.org\r\nBcc: x@y.z"]) {
      expect(parseBounceAddress(value), value).toBeNull();
    }
  });
});

describe("VERP addresses", () => {
  const base = parseBounceAddress("bounces@mail.example.org")!;

  it("builds <local>+<outboxId>.<mac>@<domain> in lower case, within 64 characters before the @", () => {
    const address = verpAddress(base, OUTBOX_ID)!;
    expect(address).toBe(`bounces+${OUTBOX_ID}.${expectedMac(OUTBOX_ID)}@mail.example.org`);
    expect(address).toBe(address.toLowerCase());
    const longest = verpAddress(parseBounceAddress(`${"b".repeat(24)}@example.org`)!, OUTBOX_ID)!;
    expect(longest.split("@")[0]!.length).toBe(64);
  });

  it("reads the outbox id back only when the mac, the local part and the domain all match", () => {
    const address = verpAddress(base, OUTBOX_ID)!;
    expect(outboxIdFromVerpAddress(base, address)).toBe(OUTBOX_ID);
    expect(outboxIdFromVerpAddress(base, address.toUpperCase())).toBe(OUTBOX_ID);
    expect(outboxIdFromVerpAddress(base, `Mail Delivery <${address}>`)).toBe(OUTBOX_ID);
    expect(outboxIdFromVerpAddress(base, address.replace(/\.[a-z2-7]{13}@/, ".aaaaaaaaaaaaa@"))).toBeNull();
    expect(outboxIdFromVerpAddress(base, address.replace(OUTBOX_ID, "cm5x8k2p90000abcdqrstuvwy"))).toBeNull();
    expect(outboxIdFromVerpAddress(base, address.replace("@mail.example.org", "@example.org"))).toBeNull();
    expect(outboxIdFromVerpAddress(base, address.replace("bounces+", "other+"))).toBeNull();
    expect(outboxIdFromVerpAddress(base, "bounces@mail.example.org")).toBeNull();
    expect(outboxIdFromVerpAddress(base, "")).toBeNull();
  });

  it("stops matching under another MFA_ENCRYPTION_KEY", () => {
    const address = verpAddress(base, OUTBOX_ID)!;
    vi.stubEnv("MFA_ENCRYPTION_KEY", Buffer.alloc(32, 6).toString("base64"));
    expect(outboxIdFromVerpAddress(base, address)).toBeNull();
  });

  it("only carries outbox ids that fit", () => {
    expect(isVerpOutboxId(OUTBOX_ID)).toBe(true);
    expect(isVerpOutboxId("UPPER")).toBe(false);
    expect(isVerpOutboxId("a".repeat(26))).toBe(false);
    expect(verpAddress(base, "has-dash")).toBeNull();
  });

  it("finds the outbox id in the outbox's own Message-ID only", () => {
    expect(outboxIdFromMessageId(`<yuyu-${OUTBOX_ID}@outbox.invalid>`)).toBe(OUTBOX_ID);
    expect(outboxIdFromMessageId(`<yuyu-${OUTBOX_ID}@example.org>`)).toBeNull();
    expect(outboxIdFromMessageId("<abc@example.org>")).toBeNull();
    expect(outboxIdFromMessageId(undefined)).toBeNull();
  });
});

describe("the envelope plugin", () => {
  const base = parseBounceAddress("bounces@mail.example.org")!;

  async function send(message: SendMailOptions) {
    const transport = nodemailer.createTransport({ jsonTransport: true });
    transport.use("compile", verpEnvelopePlugin(base));
    const info = await transport.sendMail({ from: "Example Events <events@example.org>", to: "guest@example.net", subject: "Hi", text: "Hello", ...message });
    return { envelope: info.envelope, message: JSON.parse(String(info.message)) as { from: { address: string }; headers?: Record<string, string> } };
  }

  it("gives an outbox message the VERP envelope sender and keeps the From header and recipient", async () => {
    const { envelope, message } = await send({ messageId: `<yuyu-${OUTBOX_ID}@outbox.invalid>` });
    expect(envelope).toEqual({ from: verpAddress(base, OUTBOX_ID), to: ["guest@example.net"] });
    expect(message.from.address).toBe("events@example.org");
  });

  it("leaves other mail, such as the super-admin test email, with the plain envelope sender", async () => {
    expect((await send({})).envelope).toEqual({ from: "events@example.org", to: ["guest@example.net"] });
    expect((await send({ messageId: "<other@example.org>" })).envelope).toEqual({ from: "events@example.org", to: ["guest@example.net"] });
  });
});

describe("a mail server that refuses the VERP envelope sender", () => {
  const base = parseBounceAddress("bounces@mail.example.org")!;
  const refusal = () => Object.assign(new Error("Mail command failed: 553 5.7.1 Sender address rejected"), { code: "EENVELOPE", command: "MAIL FROM", responseCode: 553 });

  beforeEach(() => {
    clearVerpSenderRefusal();
    alerts.report.mockClear();
  });
  afterEach(() => {
    clearVerpSenderRefusal();
    vi.useRealTimers();
  });

  /** A transport whose server refuses some envelope senders at MAIL FROM, recording every attempt. */
  function fakeServer(refuses: (from: string) => boolean) {
    const attempts: string[] = [];
    const transport = nodemailer.createTransport({
      name: "fake",
      version: "1",
      send(mail: { message: { getEnvelope(): { from: string; to: string[] } } }, callback: (error: Error | null, info?: unknown) => void) {
        const envelope = mail.message.getEnvelope();
        attempts.push(envelope.from);
        if (refuses(envelope.from)) callback(refusal());
        else callback(null, { envelope, accepted: envelope.to, rejected: [] });
      },
    } as unknown as Parameters<typeof nodemailer.createTransport>[0]);
    transport.use("compile", verpEnvelopePlugin(base));
    addVerpSenderFallback(transport, base);
    const send = (message: SendMailOptions = {}) => transport.sendMail({ from: "Example Events <events@example.org>", to: "guest@example.net", subject: "Hi", text: "Hello", messageId: `<yuyu-${OUTBOX_ID}@outbox.invalid>`, ...message });
    return { attempts, send };
  }

  it("recognises a MAIL FROM refusal and nothing else", () => {
    expect(isEnvelopeSenderRefusal(refusal())).toBe(true);
    expect(isEnvelopeSenderRefusal(Object.assign(new Error("x"), { code: "EENVELOPE", command: "RCPT TO" }))).toBe(false);
    expect(isEnvelopeSenderRefusal(Object.assign(new Error("x"), { code: "EMESSAGE", command: "MAIL FROM" }))).toBe(false);
    expect(isEnvelopeSenderRefusal(null)).toBe(false);
  });

  it("sends the message again with the plain sender, alerts once and keeps the plain sender for a while", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const server = fakeServer((from) => from.includes("+"));
    await expect(server.send()).resolves.toMatchObject({ envelope: { from: "events@example.org" } });
    expect(server.attempts).toEqual([verpAddress(base, OUTBOX_ID), "events@example.org"]);
    expect(isVerpSenderRefused(base)).toBe(true);
    expect(alerts.report).toHaveBeenCalledTimes(1);
    expect(alerts.report).toHaveBeenCalledWith(expect.objectContaining({ level: "warning", source: "email", context: { responseCode: 553 } }));
    expect(JSON.stringify(alerts.report.mock.calls)).not.toContain("@");

    // The next message goes straight out with the plain sender: one attempt, no alert.
    await server.send({ messageId: "<yuyu-cm5x8k2p90000abcdqrstuvwy@outbox.invalid>" });
    expect(server.attempts.slice(2)).toEqual(["events@example.org"]);
    expect(alerts.report).toHaveBeenCalledTimes(1);

    // After the back-off, VERP is tried again.
    vi.setSystemTime(Date.now() + VERP_SENDER_REFUSED_MS + 1);
    expect(isVerpSenderRefused(base)).toBe(false);
    await server.send();
    expect(server.attempts.slice(3)).toEqual([verpAddress(base, OUTBOX_ID), "events@example.org"]);
  });

  it("fails as usual when the plain sender is refused too, without marking VERP as refused", async () => {
    const server = fakeServer(() => true);
    await expect(server.send()).rejects.toMatchObject({ code: "EENVELOPE", command: "MAIL FROM" });
    expect(server.attempts).toHaveLength(2);
    expect(isVerpSenderRefused(base)).toBe(false);
    expect(alerts.report).not.toHaveBeenCalled();
  });

  it("never retries mail that did not use the VERP sender, or a refusal of something else", async () => {
    const plainRefused = fakeServer(() => true);
    await expect(plainRefused.send({ messageId: "<other@example.org>" })).rejects.toMatchObject({ code: "EENVELOPE" });
    expect(plainRefused.attempts).toEqual(["events@example.org"]);
    expect(isVerpSenderRefused(base)).toBe(false);
  });
});
