/*
 * Sample reports for the bounce mailbox tests (docs/EMAIL_BOUNCES.md,
 * source 2), shaped like the ones common mail servers send: a delivery
 * status notification (RFC 3464) with the returned headers, and a complaint
 * report (ARF, RFC 5965) with the reported message. Fictional addresses only.
 */

type DsnOptions = {
  /** The address the report is delivered to: the VERP envelope sender. */
  to: string;
  recipient: string;
  action?: string;
  status?: string;
  diagnostic?: string;
  /** Put the delivery-status part in base64, as some servers do. */
  base64?: boolean;
  /** Leave the Final-Recipient field out. */
  noFinalRecipient?: boolean;
  originalRecipient?: string;
  extraRecipients?: Array<{ recipient: string; action: string; status: string }>;
};

export function sampleDsn(options: DsnOptions): string {
  const boundary = "dsn-boundary-1";
  const recipientGroup = (recipient: string, action: string, status: string, original?: string) => [
    ...(options.noFinalRecipient ? [] : [`Final-Recipient: rfc822; ${recipient}`]),
    ...(original ? [`Original-Recipient: rfc822;${original}`] : []),
    `Action: ${action}`,
    `Status: ${status}`,
    `Remote-MTA: dns; mx.example.net`,
    `Diagnostic-Code: smtp; ${options.diagnostic ?? `550 ${status} The email account that you tried to reach does not exist`}`,
  ].join("\r\n");
  const status = [
    "Reporting-MTA: dns; mail.example.org",
    "Arrival-Date: Fri, 25 Dec 2026 10:00:00 +0000",
    "",
    recipientGroup(options.recipient, options.action ?? "failed", options.status ?? "5.1.1", options.originalRecipient),
    ...(options.extraRecipients ?? []).flatMap((extra) => ["", recipientGroup(extra.recipient, extra.action, extra.status)]),
    "",
  ].join("\r\n");
  const statusPart = options.base64
    ? ["Content-Type: message/delivery-status", "Content-Transfer-Encoding: base64", "", Buffer.from(status).toString("base64").replace(/(.{76})/g, "$1\r\n")].join("\r\n")
    : ["Content-Type: message/delivery-status", "", status].join("\r\n");
  return [
    "Return-Path: <>",
    `Delivered-To: ${options.to}`,
    "From: Mail Delivery Subsystem <mailer-daemon@example.org>",
    `To: ${options.to}`,
    "Subject: Delivery Status Notification (Failure)",
    "Date: Fri, 25 Dec 2026 10:00:05 +0000",
    "Message-ID: <dsn-1@example.org>",
    "MIME-Version: 1.0",
    `Content-Type: multipart/report; report-type=delivery-status; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    `Your message to ${options.recipient} could not be delivered.`,
    "",
    `--${boundary}`,
    statusPart,
    "",
    `--${boundary}`,
    "Content-Type: text/rfc822-headers",
    "",
    "From: Example Events <events@example.org>",
    `To: ${options.recipient}`,
    "Subject: Your ticket",
    "Message-ID: <yuyu-sample@outbox.invalid>",
    "",
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

type ArfOptions = {
  /** The VERP envelope sender, carried in the reported message's Return-Path. */
  returnPath?: string;
  /** The same, in the report's Original-Mail-From field. */
  originalMailFrom?: string;
  feedbackType?: string;
  to?: string;
};

export function sampleArf(options: ArfOptions): string {
  const boundary = "arf-boundary-1";
  return [
    "From: Feedback Loop <fbl@isp.example.net>",
    `To: ${options.to ?? "abuse@example.org"}`,
    "Subject: Complaint about message",
    "Date: Fri, 25 Dec 2026 11:00:00 +0000",
    "Message-ID: <arf-1@isp.example.net>",
    "MIME-Version: 1.0",
    `Content-Type: multipart/report; report-type=feedback-report; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    "This is an email abuse report.",
    "",
    `--${boundary}`,
    "Content-Type: message/feedback-report",
    "",
    `Feedback-Type: ${options.feedbackType ?? "abuse"}`,
    "User-Agent: SampleFBL/1.0",
    "Version: 1",
    ...(options.originalMailFrom ? [`Original-Mail-From: <${options.originalMailFrom}>`] : []),
    "Original-Rcpt-To: <redacted@isp.example.net>",
    "Source-IP: 192.0.2.10",
    "",
    `--${boundary}`,
    "Content-Type: message/rfc822",
    "Content-Disposition: inline",
    "",
    ...(options.returnPath ? [`Return-Path: <${options.returnPath}>`] : []),
    "From: Example Events <events@example.org>",
    "To: redacted@isp.example.net",
    "Subject: News from Example Events",
    "Message-ID: <yuyu-sample@outbox.invalid>",
    "",
    "Hello",
    "",
    `--${boundary}--`,
    "",
  ].join("\r\n");
}
