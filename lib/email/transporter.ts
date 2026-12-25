import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";
import nodemailer from "nodemailer";
import type Mail from "nodemailer/lib/mailer";
import { getEmailSettings } from "@/lib/instanceSettings";
import { mergeHeaders, referenceHeadersFor } from "@/lib/email/messageReference";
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
  return { from: settings.from, source: settings.source, transporter };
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
