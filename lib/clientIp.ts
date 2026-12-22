import { isIP } from "node:net";

/**
 * The client address for per-address rate limits (docs/CONFIGURATION.md,
 * "Client address behind proxies").
 *
 * The application never sees the visitor's network connection, only request
 * headers, and a client can send any header it likes. The address is
 * therefore taken only from the part of a header that a trusted proxy wrote:
 *
 * - `x-forwarded-for`: every proxy appends the address it received the
 *   request from, so the right-most entries are the trustworthy ones. With
 *   `TRUSTED_PROXY_HOPS` proxies in front of the application (default 1) the
 *   client is the entry that many places from the right. Everything to its
 *   left came from the client and is ignored.
 * - `x-real-ip`, `cf-connecting-ip`: exactly one address, set by an edge that
 *   overwrites whatever the client sent. A list is not accepted.
 *
 * A missing header gives `UNKNOWN_CLIENT`. A chain shorter than the hop
 * count, a list in a single-address header, or anything that is not an IPv4
 * or IPv6 address gives `INVALID_CLIENT`. Each is one shared identity, which
 * is the safe direction: limits become stricter, never avoidable.
 */
export const UNKNOWN_CLIENT = "unknown";
export const INVALID_CLIENT = "invalid";

export const TRUSTED_PROXY_IP_HEADERS = ["cf-connecting-ip", "x-forwarded-for", "x-real-ip"] as const;
export type TrustedProxyIpHeader = (typeof TRUSTED_PROXY_IP_HEADERS)[number];

export const DEFAULT_TRUSTED_PROXY_HOPS = 1;
/** A whole number from 1 to 10, written plainly. Repeated in lib/env.ts and scripts/check-production-env.mjs. */
export const TRUSTED_PROXY_HOPS_PATTERN = /^(?:[1-9]|10)$/;

/** Longer than any textual IPv6 address in bracket-and-port form. */
const MAX_ENTRY_LENGTH = 64;

export function isTrustedProxyIpHeader(value: string | undefined): value is TrustedProxyIpHeader {
  return (TRUSTED_PROXY_IP_HEADERS as readonly string[]).includes(value ?? "");
}

/**
 * `TRUSTED_PROXY_HOPS` as a number. A missing or invalid value gives 1, the
 * setting that can never select an entry the client wrote. Production
 * start-up and `npm run production:check` refuse invalid values.
 */
export function trustedProxyHops(raw: string | undefined = process.env.TRUSTED_PROXY_HOPS): number {
  const value = raw?.trim() ?? "";
  return TRUSTED_PROXY_HOPS_PATTERN.test(value) ? Number(value) : DEFAULT_TRUSTED_PROXY_HOPS;
}

/**
 * One address in canonical text form, or null. Accepts what proxies write:
 * IPv4, IPv6, `IPv4:port`, `[IPv6]` and `[IPv6]:port` (a zone index is
 * dropped). IPv6 is lower-cased and compressed (RFC 5952) and an IPv4-mapped
 * address becomes plain IPv4, so one client has one spelling. IPv4 with
 * leading zeros, lists and any other text are refused.
 */
export function normaliseIpAddress(raw: string | null | undefined): string | null {
  let value = raw?.trim() ?? "";
  if (!value || value.length > MAX_ENTRY_LENGTH) return null;

  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(value);
  if (bracketed) {
    // Brackets belong to IPv6 only.
    value = bracketed[1]!;
    if (!value.includes(":")) return null;
  } else {
    const withPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(value);
    if (withPort) value = withPort[1]!;
  }
  value = value.split("%")[0] ?? "";

  const family = isIP(value);
  if (family === 4) return value;
  if (family !== 6 || !/^[0-9A-Fa-f:.]+$/.test(value)) return null;

  try {
    // The URL parser writes IPv6 in its canonical form.
    const canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1);
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
    if (!mapped) return canonical;
    const high = parseInt(mapped[1]!, 16);
    const low = parseInt(mapped[2]!, 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  } catch {
    return null;
  }
}

/** Eight 16-bit groups of a canonical (URL-serialised) IPv6 address. */
function ipv6Groups(canonical: string): number[] {
  const [head = "", tail] = canonical.split("::");
  const parse = (part: string) => (part ? part.split(":").map((group) => parseInt(group, 16)) : []);
  const front = parse(head);
  const back = tail === undefined ? [] : parse(tail);
  return [...front, ...Array<number>(8 - front.length - back.length).fill(0), ...back];
}

/**
 * The rate-limit subject for one client address. IPv4 is used as is. An IPv6
 * client usually controls a whole /64 (one home or phone network), so it is
 * grouped by that prefix after normalising; otherwise one client could rotate
 * through millions of addresses, or spellings of one address, to dodge every
 * per-IP limit. Anything that is not an address gives `INVALID_CLIENT`.
 */
export function rateLimitAddress(value: string): string {
  const address = normaliseIpAddress(value);
  if (!address) return INVALID_CLIENT;
  if (isIP(address) === 4) return address;
  return `${ipv6Groups(address).slice(0, 4).map((group) => group.toString(16)).join(":")}::/64`;
}

/** The client's rate-limit address under the configured trust settings. */
export function resolveClientIp(headers: Headers, env: NodeJS.ProcessEnv = process.env): string {
  const header = env.TRUSTED_PROXY_IP_HEADER;
  if (!isTrustedProxyIpHeader(header)) return UNKNOWN_CLIENT;
  const value = headers.get(header);
  if (!value?.trim()) return UNKNOWN_CLIENT;
  if (header !== "x-forwarded-for") return rateLimitAddress(value);
  // Several header lines arrive joined with commas in the order they were
  // sent, so an appended line counts like an appended entry.
  const entries = value.split(",");
  const entry = entries[entries.length - trustedProxyHops(env.TRUSTED_PROXY_HOPS)];
  // A chain shorter than the hop count means a proxy was bypassed or the
  // count is too high. Falling back to the left-most entry would hand the
  // choice to the client.
  return entry === undefined ? INVALID_CLIENT : rateLimitAddress(entry);
}
