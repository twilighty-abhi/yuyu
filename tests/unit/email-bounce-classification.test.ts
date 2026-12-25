import { describe, expect, it } from "vitest";
import { classifySmtpRejection, hardBounceLastError } from "@/lib/email/bounceClassification";
import { bounceRateBasisPoints, formatBasisPoints, formatRate, overThreshold, parsePercentToBasisPoints, utcDay } from "@/lib/email/deliveryRates";

/*
 * Send-time bounce classification (docs/EMAIL_BOUNCES.md). Only a refusal
 * about the recipient's mailbox, identified by its RFC 3463 enhanced status
 * code in a reply to RCPT TO or DATA, is a bounce. The error shapes are the
 * ones Nodemailer's SMTP connection produces.
 */

/** A single-recipient rejection as Nodemailer throws it ("all recipients were rejected"). */
function rcptRejected(response: string) {
  const recipientError = Object.assign(new Error(`Recipient command failed: ${response}`), { code: "EENVELOPE", response, responseCode: Number(response.slice(0, 3)), command: "RCPT TO", recipient: "guest@example.test" });
  return Object.assign(new Error(`Can't send mail - all recipients were rejected: ${response}`), { code: "EENVELOPE", response, responseCode: Number(response.slice(0, 3)), command: "RCPT TO", rejected: ["guest@example.test"], rejectedErrors: [recipientError] });
}

describe("classifySmtpRejection", () => {
  it.each([
    ["550 5.1.1 The email account that you tried to reach does not exist", "5.1.1"],
    ["550-5.1.1 <guest@example.test>: Recipient address rejected: User unknown", "5.1.1"],
    ["550 5.1.2 Host unknown", "5.1.2"],
    ["553 5.1.3 Bad recipient address syntax", "5.1.3"],
    ["550 5.1.6 Recipient mailbox has moved", "5.1.6"],
    ["556 5.1.10 Recipient address has null MX", "5.1.10"],
    ["550 5.2.1 The email account that you tried to reach is disabled", "5.2.1"],
  ])("treats %s as a hard bounce", (response, status) => {
    expect(classifySmtpRejection(rcptRejected(response))).toEqual({ kind: "hard", status });
  });

  it.each([
    ["452 4.2.2 The recipient's inbox is out of storage space", "4.2.2"],
    ["552 5.2.2 Mailbox full", "5.2.2"],
    ["450 4.2.1 The user you are trying to contact is receiving mail too quickly", "4.2.1"],
  ])("treats %s as a soft bounce", (response, status) => {
    expect(classifySmtpRejection(rcptRejected(response))).toEqual({ kind: "soft", status });
  });

  it.each([
    // Policy, spam and reputation refusals are about the message or the sender, not the mailbox.
    "550 5.7.1 Message rejected as spam",
    "554 5.7.1 Relay access denied",
    "550 5.7.26 Unauthenticated email is not accepted",
    // Without an enhanced code the reply's wording would be the only clue: never guessed.
    "550 No such user here",
    "550 Requested action not taken: mailbox unavailable",
    // A temporary refusal that is not about the mailbox (greylisting, too many recipients).
    "451 4.7.1 Greylisted, try again later",
    "452 4.5.3 Too many recipients",
    // The enhanced class disagrees with the reply.
    "550 4.1.1 contradictory",
    "250 2.1.5 Ok",
  ])("does not classify %s", (response) => {
    expect(classifySmtpRejection(rcptRejected(response))).toBeNull();
  });

  it("accepts a per-message refusal after DATA (one recipient per message)", () => {
    const error = Object.assign(new Error("Message failed: 550 5.1.1 unknown user"), { code: "EMESSAGE", response: "550 5.1.1 unknown user", responseCode: 550, command: "DATA" });
    expect(classifySmtpRejection(error)).toEqual({ kind: "hard", status: "5.1.1" });
  });

  it("ignores refusals to other commands: the sender, the login, the connection", () => {
    expect(classifySmtpRejection(Object.assign(new Error("x"), { code: "EENVELOPE", response: "550 5.1.1 sender rejected", responseCode: 550, command: "MAIL FROM" }))).toBeNull();
    expect(classifySmtpRejection(Object.assign(new Error("x"), { code: "EAUTH", response: "535 5.7.8 bad credentials", responseCode: 535, command: "AUTH PLAIN" }))).toBeNull();
    expect(classifySmtpRejection(Object.assign(new Error("x"), { code: "ECONNECTION", response: "421 4.7.0 try later", responseCode: 421, command: "CONN" }))).toBeNull();
    expect(classifySmtpRejection(Object.assign(new Error("x"), { code: "ETIMEDOUT" }))).toBeNull();
  });

  it("never reads the error message, which may contain the address", () => {
    expect(classifySmtpRejection(Object.assign(new Error("550 5.1.1 guest@example.test unknown"), { code: "EENVELOPE", responseCode: 550, command: "RCPT TO" }))).toBeNull();
  });

  it("is safe on anything thrown", () => {
    for (const value of [null, undefined, "550 5.1.1", 42, {}, { response: 550 }, { command: "RCPT TO", response: null }]) {
      expect(classifySmtpRejection(value)).toBeNull();
    }
  });

  it("stores only the status code as the outbox error", () => {
    expect(hardBounceLastError("5.1.1")).toBe("Hard bounce (5.1.1)");
  });
});

describe("delivery rates", () => {
  it("compares rates exactly, in basis points", () => {
    expect(overThreshold(5, 100, 500)).toBe(false);
    expect(overThreshold(6, 100, 500)).toBe(true);
    expect(overThreshold(3, 1000, 30)).toBe(false);
    expect(overThreshold(4, 1000, 30)).toBe(true);
    expect(overThreshold(1, 0, 30)).toBe(false);
    expect(bounceRateBasisPoints(1, 3)).toBe(3333);
    expect(bounceRateBasisPoints(0, 0)).toBe(0);
  });

  it("formats rates and thresholds for people", () => {
    expect(formatBasisPoints(500)).toBe("5%");
    expect(formatBasisPoints(30)).toBe("0.3%");
    expect(formatBasisPoints(1)).toBe("0.01%");
    expect(formatRate(1, 8)).toBe("12.5%");
    expect(formatRate(0, 0)).toBe("–");
  });

  it("parses a typed percentage, or refuses it", () => {
    expect(parsePercentToBasisPoints("5")).toBe(500);
    expect(parsePercentToBasisPoints(" 0.3 %")).toBe(30);
    expect(parsePercentToBasisPoints("0.25%")).toBe(25);
    expect(parsePercentToBasisPoints("100")).toBe(10_000);
    for (const bad of ["", "0", "0.001", "101", "-1", "5,5", "abc", "1e2"]) expect(parsePercentToBasisPoints(bad), bad).toBeNull();
  });

  it("counts in UTC days", () => {
    expect(utcDay(new Date("2030-03-01T23:30:00+05:30"))).toBe("2030-03-01");
    expect(utcDay(new Date("2030-03-02T03:00:00+05:30"))).toBe("2030-03-01");
  });
});
