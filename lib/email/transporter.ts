import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import nodemailer, { type SendMailOptions, type Transporter } from "nodemailer";
import type Mail from "nodemailer/lib/mailer";
import { getEmailSettings } from "@/lib/instanceSettings";
import { reportOpsAlert } from "@/lib/opsAlerts";
import { getBounceEnvelopeAddress } from "@/lib/email/bounceMailboxSettings";
import { mergeHeaders, referenceHeadersFor } from "@/lib/email/messageReference";
import { outboxIdFromMessageId, verpAddress, type BounceAddress } from "@/lib/email/verp";
import { plaintextAllowedFor } from "../../scripts/transport-relaxations.mjs";

const SMTP_CONNECTION_TIMEOUT_MS = 30_000;
const SMTP_GREETING_TIMEOUT_MS = 30_000;
const SMTP_SOCKET_TIMEOUT_MS = 60_000;

export class EmailTransportUnavailableError extends Error {
  override name = "EmailTransportUnavailableError";

  constructor() {
    super("Transactional email transport is not configured.");
  }
}

export class EmailRecipientRejectedError extends Error {
  override name = "EmailRecipientRejectedError";

  constructor() {
    super("SMTP rejected the recipient.");
  }
}

export function assertEmailAccepted(result: { accepted?: unknown; rejected?: unknown }) {
  if (
    (Array.isArray(result.rejected) && result.rejected.length > 0) ||
    (Array.isArray(result.accepted) && result.accepted.length === 0)
  ) {
    throw new EmailRecipientRejectedError();
  }
}

type EmailTransport = Awaited<ReturnType<typeof buildEmailTransport>>;
type PooledScope = { transport?: Promise<EmailTransport> };

const SCOPE_KEY = Symbol.for("yuyu.emailTransportScope");

/** Shared across Next.js bundles (AGENTS.md), so every copy of this module sees one scope. */
function scopeStorage(): AsyncLocalStorage<PooledScope> {
  const store = globalThis as typeof globalThis & { [SCOPE_KEY]?: AsyncLocalStorage<PooledScope> };
  store[SCOPE_KEY] ??= new AsyncLocalStorage<PooledScope>();
  return store[SCOPE_KEY]!;
}

/**
 * Run one outbox pass over a single pooled SMTP connection: every
 * getEmailTransport() call inside `fn` shares one transport, built from
 * settings read when the pass starts, and it is closed when `fn` ends. One
 * login per pass instead of one per email (docs/DECISIONS.md, 2026-12-22).
 */
export async function withPooledEmailTransport<T>(fn: () => Promise<T>): Promise<T> {
  const scope: PooledScope = {};
  try {
    return await scopeStorage().run(scope, fn);
  } finally {
    const transport = await scope.transport?.catch(() => null);
    transport?.transporter?.close();
  }
}

/**
 * Inside an outbox pass (withPooledEmailTransport), the pass's pooled
 * transport. Otherwise a fresh transport for each send from settings read at
 * send time. There is deliberately no module-level cache: a super-admin change
 * applies on the next send or pass on every replica and worker without a restart.
 */
export async function getEmailTransport(options: { timeoutMs?: number } = {}): Promise<EmailTransport> {
  const scope = options.timeoutMs === undefined ? scopeStorage().getStore() : undefined;
  if (scope) {
    scope.transport ??= buildEmailTransport({ pool: true });
    return scope.transport;
  }
  return buildEmailTransport({ timeoutMs: options.timeoutMs });
}

async function buildEmailTransport(options: { timeoutMs?: number; pool?: boolean }) {
  const settings = await getEmailSettings();
  const production = process.env.NODE_ENV === "production";
  // Production always requires verified TLS 1.2+, with two explicit
  // exceptions (scripts/transport-relaxations.mjs): the CI-only test mode, and
  // ALLOW_PLAINTEXT_LOCAL_SERVICES=1 for a relay on the same host or container
  // network (e.g. Mailpit on plain port 1025 in the staging stack). A relay on
  // another machine never qualifies for the second one.
  const plaintextAllowed = plaintextAllowedFor(settings.service ? "" : settings.host ?? "");
  const enforceTls = production && !plaintextAllowed;
  const tls = enforceTls ? { minVersion: "TLSv1.2" as const, rejectUnauthorized: true } : undefined;
  const requireTLS = enforceTls && !settings.secure;
  if (!settings.service && !settings.host) {
    if (production) throw new EmailTransportUnavailableError();
    return { from: settings.from, transporter: null, source: settings.source };
  }
  const auth = settings.user && settings.password ? { user: settings.user, pass: settings.password } : undefined;
  // Production SMTP is authenticated unless a private relay was explicitly allowed.
  if (production && !auth && !settings.allowUnauthenticated) throw new EmailTransportUnavailableError();
  const timeouts = {
    connectionTimeout: Math.min(options.timeoutMs ?? SMTP_CONNECTION_TIMEOUT_MS, SMTP_CONNECTION_TIMEOUT_MS),
    greetingTimeout: Math.min(options.timeoutMs ?? SMTP_GREETING_TIMEOUT_MS, SMTP_GREETING_TIMEOUT_MS),
    socketTimeout: Math.min(options.timeoutMs ?? SMTP_SOCKET_TIMEOUT_MS, SMTP_SOCKET_TIMEOUT_MS),
  };
  // A pass's pooled transport keeps one connection (one login) open and reuses it.
  const pooling = options.pool ? { pool: true as const, maxConnections: 1 } : {};
  const common = { auth, disableFileAccess: true, disableUrlAccess: true, requireTLS, tls, ...timeouts, ...pooling };
  const transporter = settings.service
    ? nodemailer.createTransport({ service: settings.service, ...common })
    : nodemailer.createTransport({ host: settings.host, port: settings.port, secure: settings.secure, ...common });
  transporter.use("compile", addMessageReference);
  // A settings read that fails must not stop email: the plain envelope sender is used.
  const bounceAddress = await getBounceEnvelopeAddress().catch(() => null);
  if (bounceAddress) {
    transporter.use("compile", verpEnvelopePlugin(bounceAddress));
    addVerpSenderFallback(transporter, bounceAddress);
  }
  return { from: settings.from, source: settings.source, transporter };
}

/** How long a process sends with the plain envelope sender after the mail server refused the VERP one. */
export const VERP_SENDER_REFUSED_MS = 60 * 60_000;

/** A send option that keeps the plain envelope sender for one message (the retry after a refusal). */
const PLAIN_ENVELOPE_OPTION = "yuyuPlainEnvelope";

const VERP_REFUSALS_KEY = Symbol.for("yuyu.verpSenderRefusals");

/** Per bounce address, until when this process sends with the plain envelope sender. Shared across Next.js bundles. */
function verpRefusals(): Map<string, number> {
  const store = globalThis as typeof globalThis & { [VERP_REFUSALS_KEY]?: Map<string, number> };
  store[VERP_REFUSALS_KEY] ??= new Map<string, number>();
  return store[VERP_REFUSALS_KEY]!;
}

const refusalKey = (bounceAddress: BounceAddress) => `${bounceAddress.local}@${bounceAddress.domain}`;

/** Whether the mail server recently refused this bounce address's VERP envelope sender (so outbox mail uses the plain one for now). */
export function isVerpSenderRefused(bounceAddress: BounceAddress, now = Date.now()): boolean {
  const until = verpRefusals().get(refusalKey(bounceAddress));
  return until !== undefined && until > now;
}

/** Forgets a refusal: after a successful test email with the VERP sender, or in tests. */
export function clearVerpSenderRefusal(bounceAddress?: BounceAddress) {
  if (bounceAddress) verpRefusals().delete(refusalKey(bounceAddress));
  else verpRefusals().clear();
}

/**
 * While the bounce mailbox is on, the envelope for the super-admin's test
 * email: a VERP sender built for a made-up id that names no outbox message
 * (a report about it is ignored), so the test shows at once whether the mail
 * server accepts VERP senders. Null while the mailbox is off.
 */
export async function bounceTestEnvelope(to: string): Promise<{ envelope: { from: string; to: string[] }; bounceAddress: BounceAddress } | null> {
  const bounceAddress = await getBounceEnvelopeAddress().catch(() => null);
  if (!bounceAddress) return null;
  // Outbox ids are cuids starting with "c"; this one never is one.
  const from = verpAddress(bounceAddress, `test${crypto.randomBytes(10).toString("hex")}`);
  return from ? { envelope: { from, to: [to] }, bounceAddress } : null;
}

/** Whether a send failed because the mail server refused the envelope sender (SMTP MAIL FROM), not a recipient. */
export function isEnvelopeSenderRefusal(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as Record<string, unknown>;
  return value.code === "EENVELOPE" && value.command === "MAIL FROM";
}

/** Whether the plugin gives this message a VERP envelope sender. */
function getsVerpSender(mail: Pick<SendMailOptions, "messageId" | "envelope"> & { [PLAIN_ENVELOPE_OPTION]?: unknown }, bounceAddress: BounceAddress): boolean {
  if (mail.envelope || mail[PLAIN_ENVELOPE_OPTION] === true || isVerpSenderRefused(bounceAddress)) return false;
  const outboxId = outboxIdFromMessageId(mail.messageId);
  return outboxId !== null && verpAddress(bounceAddress, outboxId) !== null;
}

/**
 * Many authenticated relays refuse a MAIL FROM the account may not send as.
 * Without this, every outbox message would use up its retries and email
 * would stop. When the mail server refuses the VERP envelope sender, the
 * message is sent again at once with the plain sender; when that works, this
 * process keeps the plain sender for VERP_SENDER_REFUSED_MS (reports about
 * those messages are not matched) and one operational alert goes out. A
 * refusal of the plain sender too is not about VERP and fails as usual.
 */
export function addVerpSenderFallback(transporter: Transporter, bounceAddress: BounceAddress) {
  const sendMail = transporter.sendMail.bind(transporter) as (mail: SendMailOptions, callback?: unknown) => Promise<unknown> | void;
  const withFallback = (mail: SendMailOptions, callback?: unknown) => {
    // Every caller awaits the promise; the callback form is left as it was.
    if (typeof callback === "function") return sendMail(mail, callback);
    const verp = getsVerpSender(mail, bounceAddress);
    const first = sendMail(mail) as Promise<unknown>;
    if (!verp) return first;
    return first.catch(async (error: unknown) => {
      if (!isEnvelopeSenderRefusal(error)) throw error;
      const result = await (sendMail({ ...mail, [PLAIN_ENVELOPE_OPTION]: true } as SendMailOptions) as Promise<unknown>);
      const newlyRefused = !isVerpSenderRefused(bounceAddress);
      verpRefusals().set(refusalKey(bounceAddress), Date.now() + VERP_SENDER_REFUSED_MS);
      if (newlyRefused) {
        const responseCode = (error as { responseCode?: unknown }).responseCode;
        reportOpsAlert({
          level: "warning",
          source: "email",
          title: "The mail server refused the bounce mailbox's envelope sender; email goes out with the plain sender for now",
          context: { responseCode: typeof responseCode === "number" ? responseCode : null },
        });
      }
      return result;
    });
  };
  transporter.sendMail = withFallback as typeof transporter.sendMail;
}

/**
 * While the bounce mailbox is on (docs/EMAIL_BOUNCES.md, source 2), gives
 * every outbox message (recognised by its `<yuyu-<id>@outbox.invalid>`
 * Message-ID) a VERP envelope sender, so a bounce or complaint names the
 * message. The From header and the recipients do not change. Other mail
 * keeps the plain envelope sender (the super-admin's test email sets its
 * own VERP envelope, app/actions/instance-settings.ts), and so does all mail
 * for a while after the mail server refused the VERP sender
 * (`addVerpSenderFallback`).
 */
export function verpEnvelopePlugin(bounceAddress: BounceAddress) {
  return (mail: { data: Pick<SendMailOptions, "messageId" | "to" | "cc" | "bcc" | "envelope"> & { [PLAIN_ENVELOPE_OPTION]?: unknown } }, done: (error?: Error | null) => void) => {
    try {
      const outboxId = getsVerpSender(mail.data, bounceAddress) ? outboxIdFromMessageId(mail.data.messageId) : null;
      const from = outboxId ? verpAddress(bounceAddress, outboxId) : null;
      if (from) {
        mail.data.envelope = { from, to: mail.data.to, cc: mail.data.cc, bcc: mail.data.bcc };
      }
      done();
    } catch {
      // Never fail a send over its envelope: the plain sender still works.
      done();
    }
  };
}

/**
 * Nodemailer compile step: an outbox message gets its signed message
 * reference headers (lib/email/messageReference.ts), so a provider's or
 * mailbox's later bounce report can be matched to it. Never fails a send.
 */
export function addMessageReference(mail: { data: Mail.Options }, done: (error?: Error | null) => void) {
  try {
    const headers = referenceHeadersFor(mail.data);
    if (headers) mail.data.headers = mergeHeaders(mail.data.headers, headers) as Mail.Options["headers"];
  } catch {
    // A message without the reference is still sent; its bounces are recorded without an organisation.
  }
  done();
}
