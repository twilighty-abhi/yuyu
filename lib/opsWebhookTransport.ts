import "server-only";

import http from "node:http";
import https from "node:https";
import net from "node:net";
import {
  parseIpv6,
  parseWebhookUrl,
  pinnedLookup,
  resolveWebhookTarget,
  webhookPrivateTargetsAllowed,
  WebhookTargetBlockedError,
} from "@/lib/webhooks/urlSafety";

/*
 * Where the operational alerts webhook may post (docs/SECURITY.md, "Data
 * privacy"; lib/opsAlerts.ts). The URL is entered by the super-admin, but a
 * signed-in session is not the server's network: the same rules as
 * organisation webhooks apply (lib/webhooks/urlSafety.ts): https on 443 or
 * 8443, no credentials in the URL, no local host names, every resolved
 * address public unicast, the socket pinned to the vetted address, no
 * redirects, and the response body never read.
 *
 * An alert channel on the operator's own network (a self-hosted Mattermost
 * on a private address) is a real setup, so the operator may lift the
 * address rules with OPS_WEBHOOK_ALLOW_PRIVATE_TARGETS=1. It is read from
 * the server's environment, which only the operator controls, and honoured
 * in production. WEBHOOKS_ALLOW_PRIVATE_TARGETS (development and tests)
 * lifts them too. Either switch lifts only what a chat server on a private
 * network needs: link-local addresses (169.254.0.0/16, which holds cloud
 * metadata services, and fe80::/10) stay refused, and so do loopback and
 * `localhost` in production (alwaysRefusedOpsAddress).
 */

const REQUEST_TIMEOUT_MS = 5_000;
const USER_AGENT = "Yuyu-Alerts/1";

export function opsWebhookPrivateTargetsAllowed(env: NodeJS.ProcessEnv = process.env) {
  return env.OPS_WEBHOOK_ALLOW_PRIVATE_TARGETS === "1" || webhookPrivateTargetsAllowed(env);
}

export type OpsWebhookUrlCheck = { ok: true; url: string } | { ok: false; error: string };

function ipv4Octets(address: string): number[] | null {
  if (net.isIP(address) !== 4) return null;
  return address.split(".").map(Number);
}

/**
 * Addresses the alerts webhook never reaches, even with private targets
 * allowed: link-local IPv4 and IPv6 (also IPv4-mapped), and in production
 * loopback and the unspecified address.
 */
export function alwaysRefusedOpsAddress(raw: string, production = process.env.NODE_ENV === "production"): boolean {
  const address = raw.trim().replace(/^\[|\]$/g, "").split("%")[0]!;
  let v4 = ipv4Octets(address);
  if (!v4) {
    const groups = parseIpv6(address);
    if (!groups) return false;
    const mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
    if (mapped) v4 = [groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff];
    else {
      if ((groups[0]! & 0xffc0) === 0xfe80) return true;
      const allZeroHead = groups.slice(0, 7).every((group) => group === 0);
      return production && allZeroHead && (groups[7] === 0 || groups[7] === 1);
    }
  }
  if (v4[0] === 169 && v4[1] === 254) return true;
  return production && (v4[0] === 127 || v4[0] === 0);
}

function alwaysRefusedOpsHost(host: string, production: boolean) {
  const name = host.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (net.isIP(name.split("%")[0]!)) return alwaysRefusedOpsAddress(name, production);
  return production && (name === "localhost" || name.endsWith(".localhost"));
}

const PRIVATE_TARGET_HINT = "For a chat server on your own network, set OPS_WEBHOOK_ALLOW_PRIVATE_TARGETS=1 on the server.";
export const OPS_WEBHOOK_PRIVATE_TARGET_ERROR = `Alerts can only be sent to a public host. ${PRIVATE_TARGET_HINT}`;
export const OPS_WEBHOOK_REFUSED_ADDRESS_ERROR = "Alerts are never sent to a link-local address, or to a loopback address in production.";

/**
 * Checks a webhook URL without touching the network: https (http only
 * outside production when private targets are allowed), no user info, and
 * unless the operator lifted them, the organisation-webhook host and port
 * rules.
 */
export function checkOpsWebhookUrl(value: string): OpsWebhookUrlCheck {
  const allowPrivate = opsWebhookPrivateTargetsAllowed();
  const production = process.env.NODE_ENV === "production";
  const invalid = production || !allowPrivate ? "Enter a valid https:// webhook URL." : "Enter a valid http(s):// webhook URL.";
  const parsed = parseWebhookUrl(value, { allowPrivate });
  if (!parsed.ok) {
    // The scheme, the URL itself or credentials in it: a plain "enter a valid URL".
    if (/https:\/\/|user name or password|2,048/.test(parsed.error)) return { ok: false, error: invalid };
    // A host or port only allowed on the operator's own network.
    return { ok: false, error: `${parsed.error} ${PRIVATE_TARGET_HINT}` };
  }
  if (production && !parsed.url.startsWith("https:")) return { ok: false, error: invalid };
  if (allowPrivate && alwaysRefusedOpsHost(parsed.host, production)) return { ok: false, error: OPS_WEBHOOK_REFUSED_ADDRESS_ERROR };
  return { ok: true, url: parsed.url };
}

export type OpsWebhookPostResult = { ok: true } | { ok: false; error: string };

/**
 * POSTs a JSON body to the webhook. The answer names only what an operator
 * can act on: the target is not allowed, the HTTP status the webhook gave,
 * or that it could not be reached (DNS, connection, TLS and timeouts are one
 * answer, so the test button is no probe of what lies behind a host). Never
 * throws.
 */
export async function postOpsWebhook(rawUrl: string, body: string): Promise<OpsWebhookPostResult> {
  const unreachable: OpsWebhookPostResult = { ok: false, error: "Could not reach the webhook." };
  const checked = checkOpsWebhookUrl(rawUrl);
  if (!checked.ok) return { ok: false, error: checked.error };
  const allowPrivate = opsWebhookPrivateTargetsAllowed();
  const started = Date.now();
  let addresses;
  try {
    addresses = await Promise.race([
      resolveWebhookTarget(checked.url, { allowPrivate }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), REQUEST_TIMEOUT_MS).unref?.()),
    ]);
  } catch (error) {
    return error instanceof WebhookTargetBlockedError ? { ok: false, error: OPS_WEBHOOK_PRIVATE_TARGET_ERROR } : unreachable;
  }
  // Private targets allowed: a name may still resolve to a link-local (or, in production, loopback) address.
  if (addresses.some((entry) => alwaysRefusedOpsAddress(entry.address))) return { ok: false, error: OPS_WEBHOOK_REFUSED_ADDRESS_ERROR };
  const target = new URL(checked.url);
  const hostname = target.hostname.replace(/^\[|\]$/g, "");
  const isHttps = target.protocol === "https:";
  const payload = Buffer.from(body, "utf8");
  const remaining = Math.max(1, REQUEST_TIMEOUT_MS - (Date.now() - started));

  return new Promise<OpsWebhookPostResult>((resolve) => {
    let settled = false;
    const finish = (result: OpsWebhookPostResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const request = (isHttps ? https : http).request(
      {
        protocol: target.protocol,
        hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: "POST",
        agent: false,
        lookup: pinnedLookup(addresses) as unknown as net.LookupFunction,
        ...(isHttps && !net.isIP(hostname) ? { servername: hostname } : {}),
        headers: { "content-type": "application/json", "content-length": String(payload.length), "user-agent": USER_AGENT },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        // Node's client never follows a redirect; a 3xx is a failure. The body is never read.
        response.destroy();
        finish(status >= 200 && status < 300 ? { ok: true } : { ok: false, error: `The webhook responded with HTTP ${status}.` });
      },
    );
    const timer = setTimeout(() => {
      finish(unreachable);
      request.destroy();
    }, remaining);
    request.on("error", () => finish(unreachable));
    request.end(payload);
  });
}
