import { describe, expect, it } from "vitest";
import { bounceVerdictFor, parseBounceReport, parseFieldGroups, reportOutcome } from "@/lib/email/bounceReports";
import { canonicalEnhancedStatus, classifyEnhancedStatus } from "@/lib/email/bounceClassification";
import { sampleArf, sampleDsn } from "../helpers/bounceReportSamples";

/*
 * Reading reports from the bounce mailbox (docs/EMAIL_BOUNCES.md, source 2):
 * delivery status notifications (RFC 3464) and complaint reports (ARF,
 * RFC 5965), classified by the same enhanced codes as SMTP refusals; the
 * addresses that may carry the VERP envelope sender; and anything else left
 * alone without throwing.
 */

const VERP = "bounces+cm5x8k2p90000abcdqrstuvwx.abcdefghijklm@mail.example.org";

describe("enhanced status codes in reports", () => {
  it("uses the SMTP refusal rules", () => {
    expect(classifyEnhancedStatus("5.1.1")).toBe("hard");
    expect(classifyEnhancedStatus("5.1.10")).toBe("hard");
    expect(classifyEnhancedStatus("5.2.1")).toBe("hard");
    expect(classifyEnhancedStatus("5.2.2")).toBe("soft");
    expect(classifyEnhancedStatus("4.2.2")).toBe("soft");
    expect(classifyEnhancedStatus("4.1.1")).toBeNull();
    expect(classifyEnhancedStatus("5.7.1")).toBeNull();
    expect(classifyEnhancedStatus("2.0.0")).toBeNull();
    expect(classifyEnhancedStatus("5.1")).toBeNull();
    expect(canonicalEnhancedStatus("5.01.001")).toBe("5.1.1");
    expect(canonicalEnhancedStatus("550")).toBeNull();
  });
});

describe("field groups", () => {
  it("splits at blank lines, joins folded lines and keeps the first of a repeated field", () => {
    const groups = parseFieldGroups("Reporting-MTA: dns; a\r\n\r\nAction: failed\r\nDiagnostic-Code: smtp; 550\r\n  more text\r\nAction: delivered\r\n");
    expect(groups).toHaveLength(2);
    expect(groups[1]!.get("action")).toBe("failed");
    expect(groups[1]!.get("diagnostic-code")).toBe("smtp; 550 more text");
  });
});

describe("delivery status notifications", () => {
  it("reads a hard bounce with its recipient and the VERP address it was sent to", async () => {
    const report = await parseBounceReport(sampleDsn({ to: VERP, recipient: "Dead.Guest@Example.net" }));
    expect(report).toEqual({ kind: "dsn", recipients: [{ action: "failed", status: "5.1.1", finalRecipient: "dead.guest@example.net", originalRecipient: null, hasFinalRecipient: true }], envelopeAddresses: [VERP] });
    expect(reportOutcome(report)).toEqual({ type: "bounce", failures: [{ kind: "hard", status: "5.1.1", address: "dead.guest@example.net" }] });
  });

  it("reads a soft bounce in a base64 status part, about the final recipient and not the original one", async () => {
    const report = await parseBounceReport(sampleDsn({ to: VERP, recipient: "full@example.net", status: "5.2.2", base64: true, originalRecipient: "alias@example.net" }));
    expect(report.kind === "dsn" && report.recipients[0]).toMatchObject({ finalRecipient: "full@example.net", originalRecipient: "alias@example.net" });
    expect(reportOutcome(report)).toEqual({ type: "bounce", failures: [{ kind: "soft", status: "5.2.2", address: "full@example.net" }] });
  });

  it("ignores warnings, successes and refusals that are not about the mailbox", async () => {
    for (const options of [{ action: "delayed", status: "4.2.2" }, { action: "delivered", status: "2.0.0" }, { action: "failed", status: "5.7.1" }, { action: "failed", status: "nonsense" }]) {
      expect(reportOutcome(await parseBounceReport(sampleDsn({ to: VERP, recipient: "x@example.net", ...options }))), JSON.stringify(options)).toBeNull();
    }
  });

  it("never reads the diagnostic text", async () => {
    const report = await parseBounceReport(sampleDsn({ to: VERP, recipient: "x@example.net", status: "5.7.1", diagnostic: "550 5.1.1 user unknown" }));
    expect(reportOutcome(report)).toBeNull();
  });

  it("lists every failed recipient group with its own verdict", async () => {
    const report = await parseBounceReport(sampleDsn({ to: VERP, recipient: "a@example.net", status: "5.2.2", extraRecipients: [{ recipient: "b@example.net", action: "failed", status: "5.1.1" }] }));
    expect(reportOutcome(report)).toEqual({ type: "bounce", failures: [{ kind: "soft", status: "5.2.2", address: "a@example.net" }, { kind: "hard", status: "5.1.1", address: "b@example.net" }] });
  });

  it("gives no address when Final-Recipient is missing, and falls back to Original-Recipient only then", async () => {
    const report = await parseBounceReport(sampleDsn({ to: VERP, recipient: "a@example.net", noFinalRecipient: true }));
    expect(reportOutcome(report)).toEqual({ type: "bounce", failures: [{ kind: "hard", status: "5.1.1", address: null }] });
    const withOriginal = await parseBounceReport(sampleDsn({ to: VERP, recipient: "a@example.net", noFinalRecipient: true, originalRecipient: "sent-to@example.net" }));
    expect(reportOutcome(withOriginal)).toEqual({ type: "bounce", failures: [{ kind: "hard", status: "5.1.1", address: "sent-to@example.net" }] });
  });

  it("never falls back to Original-Recipient when Final-Recipient is not an email address", async () => {
    const raw = sampleDsn({ to: VERP, recipient: "a@example.net", originalRecipient: "sent-to@example.net" }).replace("Final-Recipient: rfc822; a@example.net", "Final-Recipient: x400; /C=XX/O=Example/");
    expect(reportOutcome(await parseBounceReport(raw))).toEqual({ type: "bounce", failures: [{ kind: "hard", status: "5.1.1", address: null }] });
  });
});

describe("the verdict for the message's recipient", () => {
  const isSentTo = (address: string) => address === "sent-to@example.net";

  it("ignores an alias expansion whose final mailbox failed (Final-Recipient another address, Original-Recipient the recipient)", async () => {
    const report = await parseBounceReport(sampleDsn({ to: VERP, recipient: "expanded@example.net", status: "5.1.1", originalRecipient: "sent-to@example.net" }));
    const outcome = reportOutcome(report);
    expect(outcome?.type).toBe("bounce");
    expect(bounceVerdictFor(outcome?.type === "bounce" ? outcome.failures : [], isSentTo)).toBeNull();
  });

  it("takes the verdict from the recipient's own group, not the hardest of all groups", async () => {
    const report = await parseBounceReport(sampleDsn({ to: VERP, recipient: "sent-to@example.net", status: "5.2.2", extraRecipients: [{ recipient: "other@example.net", action: "failed", status: "5.1.1" }] }));
    const outcome = reportOutcome(report);
    expect(bounceVerdictFor(outcome?.type === "bounce" ? outcome.failures : [], isSentTo)).toEqual({ kind: "soft", status: "5.2.2" });
  });

  it("takes the hardest of several groups about the recipient", () => {
    expect(bounceVerdictFor([{ kind: "soft", status: "5.2.2", address: "sent-to@example.net" }, { kind: "hard", status: "5.1.1", address: "sent-to@example.net" }, { kind: "hard", status: "5.1.1", address: null }], isSentTo)).toEqual({ kind: "hard", status: "5.1.1" });
    expect(bounceVerdictFor([{ kind: "hard", status: "5.1.1", address: null }], isSentTo)).toBeNull();
  });
});

describe("complaint reports", () => {
  it("reads an abuse report and the VERP addresses in Original-Mail-From and the reported message's Return-Path", async () => {
    const other = VERP.replace("abcdefghijklm", "nopqrstuvwxyz");
    const report = await parseBounceReport(sampleArf({ returnPath: VERP, originalMailFrom: other }));
    expect(report.kind).toBe("arf");
    expect(report.envelopeAddresses).toEqual(expect.arrayContaining([VERP, other]));
    expect(reportOutcome(report)).toEqual({ type: "complaint" });
  });

  it("counts only abuse reports", async () => {
    for (const feedbackType of ["not-spam", "fraud", "virus", "other"]) {
      expect(reportOutcome(await parseBounceReport(sampleArf({ returnPath: VERP, feedbackType }))), feedbackType).toBeNull();
    }
  });
});

describe("anything else", () => {
  it("is not a report and never throws", async () => {
    const plain = await parseBounceReport(`From: a@example.net\r\nTo: ${VERP}\r\nSubject: hello\r\n\r\nNot a report.`);
    expect(plain).toEqual({ kind: "other", envelopeAddresses: [VERP] });
    expect(reportOutcome(plain)).toBeNull();
    for (const raw of ["", "\u0000\u0001\u0002", "Content-Type: multipart/report; boundary=x\r\n\r\n--x\r\n", new Uint8Array([0xff, 0xfe, 0x00])]) {
      await expect(parseBounceReport(raw)).resolves.toMatchObject({ kind: "other" });
    }
  });

  it("reads a report cut off after its status part (the poll reads at most 256 KiB)", async () => {
    const raw = sampleDsn({ to: VERP, recipient: "cut@example.net" });
    const cut = raw.slice(0, raw.indexOf("Content-Type: text/rfc822-headers"));
    expect(reportOutcome(await parseBounceReport(cut))).toEqual({ type: "bounce", failures: [{ kind: "hard", status: "5.1.1", address: "cut@example.net" }] });
  });

  it("reads at most 40 addresses", async () => {
    const many = Array.from({ length: 100 }, (_, index) => `r${index}@example.net`).join(", ");
    const report = await parseBounceReport(`From: a@example.net\r\nTo: ${many}\r\nSubject: x\r\n\r\nx`);
    expect(report.envelopeAddresses).toHaveLength(40);
  });
});
