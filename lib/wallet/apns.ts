import http2 from "node:http2";
import type tls from "node:tls";

/*
 * Apple Push Notification service for wallet passes (docs/WALLET_PASSES.md,
 * "Live updates"). A pass update is an empty push to the device's pass push
 * token with the pass type ID as the topic, sent over HTTP/2 with the pass
 * type certificate as the TLS client certificate (Wallet does not use token
 * authentication). The push carries nothing: the device then asks the PassKit
 * web service which passes changed and downloads them.
 *
 * Push tokens are bearer values for this pass type: they go only into the
 * request path to Apple and are never logged, audited or returned.
 */

export const APNS_ORIGIN = "https://api.push.apple.com";
export const APNS_TIMEOUT_MS = 10_000;
const CONCURRENCY = 20;
const PUSH_TOKEN_SHAPE = /^[0-9A-Fa-f]{16,200}$/;

export function isApnsPushTokenShape(value: unknown): value is string {
  return typeof value === "string" && PUSH_TOKEN_SHAPE.test(value);
}

/**
 * - `sent`: Apple accepted the push.
 * - `gone`: the device no longer has the pass or the token is bad; forget the registration.
 * - `retry`: Apple or the network failed for now; try again later.
 * - `rejected`: Apple refused the certificate or topic; an operator has to fix the settings.
 */
export type ApnsOutcome = "sent" | "gone" | "retry" | "rejected";

const GONE_REASONS = new Set(["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered", "ExpiredToken"]);

/** What a reply from APNs means, from its status and `reason`. */
export function classifyApnsReply(status: number, reason: string | null): ApnsOutcome {
  if (status === 200) return "sent";
  if (status === 410) return "gone";
  if (status === 400 && reason && GONE_REASONS.has(reason)) return "gone";
  if (status === 429 || status >= 500) return "retry";
  return "rejected";
}

function reasonOf(body: string): string | null {
  try {
    const value = JSON.parse(body) as { reason?: unknown };
    return typeof value.reason === "string" && /^[A-Za-z]{1,60}$/.test(value.reason) ? value.reason : null;
  } catch {
    return null;
  }
}

export type ApnsPushInput = {
  /** The pass type ID. */
  topic: string;
  /** PEM certificate chain and key of the pass type certificate. */
  certificatePem: string;
  keyPem: string;
  pushTokens: readonly string[];
  /** Tests only: a local server, and how to trust it. */
  origin?: string;
  tls?: Pick<tls.ConnectionOptions, "ca" | "checkServerIdentity">;
  timeoutMs?: number;
};

export type ApnsPushResult = { outcomes: Map<string, ApnsOutcome>; reasons: Set<string> };

/**
 * Sends one empty push per token over a single HTTP/2 connection and reports
 * each token's outcome. Never throws: a connection that cannot be opened
 * marks every token `retry` (or `rejected` for a TLS refusal of the client
 * certificate, which retrying cannot fix).
 */
export async function sendWalletPushes(input: ApnsPushInput): Promise<ApnsPushResult> {
  const outcomes = new Map<string, ApnsOutcome>();
  const reasons = new Set<string>();
  const tokens = [...new Set(input.pushTokens)].filter((token) => {
    if (isApnsPushTokenShape(token)) return true;
    outcomes.set(token, "gone");
    return false;
  });
  if (tokens.length === 0) return { outcomes, reasons };
  const timeoutMs = input.timeoutMs ?? APNS_TIMEOUT_MS;

  let session: http2.ClientHttp2Session;
  try {
    session = http2.connect(input.origin ?? APNS_ORIGIN, {
      cert: input.certificatePem,
      key: input.keyPem,
      ...(input.tls ?? {}),
    });
  } catch {
    for (const token of tokens) outcomes.set(token, "rejected");
    reasons.add("ClientCertificate");
    return { outcomes, reasons };
  }
  let sessionFailure: ApnsOutcome | null = null;
  session.on("error", (error: NodeJS.ErrnoException) => {
    const code = typeof error?.code === "string" ? error.code : "";
    sessionFailure = /^(ERR_SSL|ERR_TLS|ERR_OSSL)/.test(code) && /CERT|KEY|ALERT_BAD/.test(code) ? "rejected" : "retry";
    if (sessionFailure === "rejected") reasons.add("ClientCertificate");
  });
  session.setTimeout(timeoutMs * 3, () => session.destroy());

  const pushOne = (token: string) =>
    new Promise<void>((resolve) => {
      let settled = false;
      const done = (outcome: ApnsOutcome, reason: string | null = null) => {
        if (settled) return;
        settled = true;
        outcomes.set(token, outcome);
        if (reason) reasons.add(reason);
        resolve();
      };
      let request: http2.ClientHttp2Stream;
      try {
        request = session.request({
          ":method": "POST",
          ":path": `/3/device/${token}`,
          "apns-topic": input.topic,
          "content-type": "application/json",
        });
      } catch {
        done(sessionFailure ?? "retry");
        return;
      }
      let status = 0;
      const chunks: Buffer[] = [];
      let size = 0;
      request.setTimeout(timeoutMs, () => {
        request.close(http2.constants.NGHTTP2_CANCEL);
        done("retry");
      });
      request.on("response", (headers) => {
        status = Number(headers[":status"] ?? 0);
      });
      request.on("data", (chunk: Buffer) => {
        if (size < 1024) chunks.push(chunk);
        size += chunk.length;
      });
      request.on("end", () => {
        const reason = status === 200 ? null : reasonOf(Buffer.concat(chunks).toString("utf8").slice(0, 1024));
        done(classifyApnsReply(status, reason), reason);
      });
      request.on("error", () => done(sessionFailure ?? "retry"));
      request.on("close", () => done(sessionFailure ?? (status ? classifyApnsReply(status, null) : "retry")));
      request.end("{}");
    });

  try {
    for (let index = 0; index < tokens.length; index += CONCURRENCY) {
      await Promise.all(tokens.slice(index, index + CONCURRENCY).map(pushOne));
    }
  } finally {
    session.close();
  }
  return { outcomes, reasons };
}
