import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import nodemailer from "nodemailer";
import {
  mergeHeaders,
  outboxMessageIdHeader,
  providerReferenceHeaders,
  referenceHeadersFor,
  sesReferenceTags,
  setCurrentMessageReference,
  setReferenceProviders,
  signMessageReference,
  verifyMessageReference,
  withMessageReferences,
} from "@/lib/email/messageReference";
import { MESSAGE_REFERENCE_MAX_LENGTH } from "@/lib/email/messageReferenceShape";
import { addMessageReference } from "@/lib/email/transporter";
import { parsePostmark } from "@/lib/email/providerEvents/postmark";
import { parseSesNotification } from "@/lib/email/providerEvents/ses";

/*
 * The signed message reference (docs/EMAIL_BOUNCES.md, "Provider webhooks"):
 * it names the outbox message, organisation and broadcast, is bound to its
 * recipient, and reaches the mail only through the transport's compile step
 * for the outbox message being sent now.
 */

vi.mock("@/lib/instanceSettings", () => ({ getEmailSettings: vi.fn() }));

const KEY = Buffer.alloc(32, 9).toString("base64");
const ADDRESS = "asha@example.test";
const REFERENCE = { outboxMessageId: "cmsg0000000000000000000001", organisationId: "corg0000000000000000000001", broadcastId: "cbro0000000000000000000001" };

beforeAll(() => vi.stubEnv("MFA_ENCRYPTION_KEY", KEY));
afterAll(() => vi.unstubAllEnvs());

describe("signing and checking", () => {
  it("round-trips for its own recipient, case and spaces aside", () => {
    const signed = signMessageReference(REFERENCE, ADDRESS)!;
    expect(signed).toMatch(/^cmsg\w+\.corg\w+\.cbro\w+\.[A-Za-z0-9_-]{22}$/);
    expect(signed.length).toBeLessThanOrEqual(MESSAGE_REFERENCE_MAX_LENGTH);
    expect(signed).not.toContain("asha");
    expect(verifyMessageReference(signed, ADDRESS)).toEqual(REFERENCE);
    expect(verifyMessageReference(signed, " Asha@Example.test ")).toEqual(REFERENCE);
  });

  it("keeps empty parts for mail without an organisation or broadcast", () => {
    const signed = signMessageReference({ outboxMessageId: "cmsg1", organisationId: null, broadcastId: null }, ADDRESS)!;
    expect(signed.startsWith("cmsg1...")).toBe(true);
    expect(verifyMessageReference(signed, ADDRESS)).toEqual({ outboxMessageId: "cmsg1", organisationId: null, broadcastId: null });
  });

  it("refuses a reference for another recipient, a changed id, another key or a malformed value", () => {
    const signed = signMessageReference(REFERENCE, ADDRESS)!;
    expect(verifyMessageReference(signed, "someone@example.test")).toBeNull();
    expect(verifyMessageReference(signed.replace("corg0000000000000000000001", "corg0000000000000000000002"), ADDRESS)).toBeNull();
    expect(verifyMessageReference(signed.replace(".cbro0000000000000000000001.", ".."), ADDRESS)).toBeNull();
    for (const value of [undefined, null, 42, "", "a.b.c", `${signed}.x`, "x".repeat(MESSAGE_REFERENCE_MAX_LENGTH + 1), "c$m.org..AAAAAAAAAAAAAAAAAAAAAA"]) {
      expect(verifyMessageReference(value, ADDRESS)).toBeNull();
    }
    vi.stubEnv("MFA_ENCRYPTION_KEY", Buffer.alloc(32, 10).toString("base64"));
    try {
      expect(verifyMessageReference(signed, ADDRESS)).toBeNull();
    } finally {
      vi.stubEnv("MFA_ENCRYPTION_KEY", KEY);
    }
  });

  it("signs nothing without email keys", () => {
    vi.stubEnv("MFA_ENCRYPTION_KEY", "");
    try {
      expect(signMessageReference(REFERENCE, ADDRESS)).toBeNull();
      expect(verifyMessageReference("cmsg1...AAAAAAAAAAAAAAAAAAAAAA", ADDRESS)).toBeNull();
    } finally {
      vi.stubEnv("MFA_ENCRYPTION_KEY", KEY);
    }
  });
});

describe("headers", () => {
  it("adds only our header when no provider is turned on, and each provider's field when it is", () => {
    const signed = signMessageReference(REFERENCE, ADDRESS)!;
    expect(providerReferenceHeaders(signed, [])).toEqual({ "X-Yuyu-Ref": signed });
    const all = providerReferenceHeaders(signed, ["SES", "POSTMARK", "SENDGRID", "MAILGUN", "BREVO"]);
    const [m, o, b, mac] = signed.split(".");
    expect(all["X-SES-MESSAGE-TAGS"]).toBe(`yuyu_ref_m=${m}, yuyu_ref_o=${o}, yuyu_ref_b=${b}, yuyu_ref_s=${mac}`);
    expect(JSON.parse(all["X-SMTPAPI"]!)).toEqual({ unique_args: { yuyu_ref: signed } });
    expect(JSON.parse(all["X-Mailgun-Variables"]!)).toEqual({ yuyu_ref: signed });
    expect(all["X-Mailin-custom"]).toBe(signed);
    // Postmark caps a metadata value at 80 characters: split, and joined again by the parser.
    expect(all["X-PM-Metadata-yuyu-ref-a"]!.length).toBeLessThanOrEqual(80);
    const reports = parsePostmark({ RecordType: "Bounce", Type: "HardBounce", Email: ADDRESS, Metadata: { "yuyu-ref-a": all["X-PM-Metadata-yuyu-ref-a"], "yuyu-ref-b": all["X-PM-Metadata-yuyu-ref-b"] } });
    expect(reports[0]!.reference).toBe(signed);
  });

  it("gives SES only tag values it accepts, one tag per part, and joins them back into a reference that verifies", () => {
    // SES message tags: names and values of ASCII letters, digits, `_` and `-`, at most 256 characters.
    const SES_TAG = /^[A-Za-z0-9_-]{1,256}$/;
    const references = [
      REFERENCE,
      { outboxMessageId: "cmsg1", organisationId: null, broadcastId: null },
      { outboxMessageId: "cmsg2", organisationId: "corg2", broadcastId: null },
      { outboxMessageId: "m".repeat(64), organisationId: "o".repeat(64), broadcastId: "b".repeat(64) },
    ];
    for (const reference of references) {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const recipient = `guest${attempt}@example.test`;
        const signed = signMessageReference(reference, recipient)!;
        const header = providerReferenceHeaders(signed, ["SES"])["X-SES-MESSAGE-TAGS"]!;
        const tags = header.split(", ").map((tag) => tag.split("="));
        expect(tags).toHaveLength(4);
        for (const [name, value, ...rest] of tags) {
          expect(rest).toEqual([]);
          expect(name).toMatch(SES_TAG);
          expect(value).toMatch(SES_TAG);
        }
        // SES returns each tag as a list of strings in `mail.tags`.
        const returned = Object.fromEntries(tags.map(([name, value]) => [name, [value]]));
        const reports = parseSesNotification({ eventType: "Bounce", bounce: { bounceType: "Permanent", bounceSubType: "General", bouncedRecipients: [{ emailAddress: recipient }] }, mail: { tags: { "ses:configuration-set": ["example"], ...returned } } });
        expect(reports[0]!.reference).toBe(signed);
        expect(verifyMessageReference(reports[0]!.reference, recipient)).toEqual(reference);
      }
    }
    expect(sesReferenceTags("a.b")).toBeNull();
    expect(sesReferenceTags("a.b c..AAAA")).toBeNull();
  });

  it("merges into object and list headers without replacing one already set", () => {
    expect(mergeHeaders(undefined, { "X-Yuyu-Ref": "r" })).toEqual({ "X-Yuyu-Ref": "r" });
    expect(mergeHeaders({ "List-Unsubscribe": "<x>", "x-yuyu-ref": "kept" }, { "X-Yuyu-Ref": "r", "X-Other": "o" })).toEqual({ "List-Unsubscribe": "<x>", "x-yuyu-ref": "kept", "X-Other": "o" });
    expect(mergeHeaders([{ key: "List-Unsubscribe", value: "<x>" }], { "X-Yuyu-Ref": "r" })).toEqual([{ key: "List-Unsubscribe", value: "<x>" }, { key: "X-Yuyu-Ref", value: "r" }]);
  });

  it("tags only the outbox message being sent now, to one plain address", async () => {
    await withMessageReferences(async () => {
      expect(referenceHeadersFor({ messageId: outboxMessageIdHeader(REFERENCE.outboxMessageId), to: ADDRESS })).toBeNull();
      setCurrentMessageReference(REFERENCE);
      setReferenceProviders(["BREVO"]);
      const headers = referenceHeadersFor({ messageId: outboxMessageIdHeader(REFERENCE.outboxMessageId), to: ADDRESS })!;
      expect(verifyMessageReference(headers["X-Yuyu-Ref"], ADDRESS)).toEqual(REFERENCE);
      expect(headers["X-Mailin-custom"]).toBe(headers["X-Yuyu-Ref"]);
      expect(referenceHeadersFor({ messageId: outboxMessageIdHeader("cother"), to: ADDRESS })).toBeNull();
      expect(referenceHeadersFor({ messageId: undefined, to: ADDRESS })).toBeNull();
      expect(referenceHeadersFor({ messageId: outboxMessageIdHeader(REFERENCE.outboxMessageId), to: "a@example.test, b@example.test" })).toBeNull();
      expect(referenceHeadersFor({ messageId: outboxMessageIdHeader(REFERENCE.outboxMessageId), to: ["a@example.test"] })).toBeNull();
    });
    // Outside an outbox batch nothing is tagged.
    expect(referenceHeadersFor({ messageId: outboxMessageIdHeader(REFERENCE.outboxMessageId), to: ADDRESS })).toBeNull();
  });

  it("puts the header in the message Nodemailer builds, through the transport's compile step", async () => {
    const transporter = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "unix" });
    transporter.use("compile", addMessageReference);
    const send = (messageId: string) => transporter.sendMail({ from: "events@example.test", to: ADDRESS, subject: "Hello", text: "Hi", messageId, headers: { "List-Unsubscribe": "<https://events.example.test/u>" } });

    const raw = await withMessageReferences(async () => {
      setCurrentMessageReference(REFERENCE);
      const info = await send(outboxMessageIdHeader(REFERENCE.outboxMessageId));
      // Unfolded: a long header value continues on the next line.
      return String(info.message).replace(/\n[ \t]+/g, " ");
    });
    const header = /^X-Yuyu-Ref: +(.+)$/m.exec(raw)?.[1];
    expect(verifyMessageReference(header, ADDRESS)).toEqual(REFERENCE);
    expect(raw).toMatch(/^List-Unsubscribe: <https:\/\/events\.example\.test\/u>$/m);

    const untagged = String((await send(outboxMessageIdHeader(REFERENCE.outboxMessageId))).message);
    expect(untagged).not.toMatch(/X-Yuyu-Ref/i);
  });
});
