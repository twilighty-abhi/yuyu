import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { INVALID_CLIENT, normaliseIpAddress, rateLimitAddress, resolveClientIp, trustedProxyHops, UNKNOWN_CLIENT } from "@/lib/clientIp";
import { getClientIp, getClientIpFromHeaders } from "@/lib/rateLimit";

/** `TRUSTED_PROXY_IP_HEADER`/`TRUSTED_PROXY_HOPS` as an operator would set them. */
function env(header?: string, hops?: string): NodeJS.ProcessEnv {
  return { NODE_ENV: "test", ...(header === undefined ? {} : { TRUSTED_PROXY_IP_HEADER: header }), ...(hops === undefined ? {} : { TRUSTED_PROXY_HOPS: hops }) };
}

function resolve(headers: Record<string, string>, header?: string, hops?: string) {
  return resolveClientIp(new Headers(headers), env(header, hops));
}

describe("X-Forwarded-For behind one trusted proxy (the default)", () => {
  it("uses the entry the proxy appended, whatever the client put in front of it", () => {
    // The proxy saw 203.0.113.9 and appended it. Everything before it was sent by the client.
    for (const chain of [
      "203.0.113.9",
      "6.6.6.6, 203.0.113.9",
      "6.6.6.6,203.0.113.9",
      "198.51.100.7, 198.51.100.8, 10.0.0.1, 203.0.113.9",
      "unknown, 203.0.113.9",
      "::1, 203.0.113.9",
      ", , 203.0.113.9",
      "<script>, 203.0.113.9",
      `${"9".repeat(5000)}, 203.0.113.9`,
      "  6.6.6.6  ,   203.0.113.9  ",
    ]) {
      expect(resolve({ "x-forwarded-for": chain }, "x-forwarded-for"), chain).toBe("203.0.113.9");
      expect(resolve({ "x-forwarded-for": chain }, "x-forwarded-for", "1"), chain).toBe("203.0.113.9");
    }
  });

  it("gives every forged value of one client the same identity", () => {
    const identities = new Set<string>();
    for (let i = 1; i <= 50; i += 1) {
      identities.add(resolve({ "x-forwarded-for": `198.51.100.${i}, 203.0.113.9` }, "x-forwarded-for"));
      identities.add(resolve({ "x-forwarded-for": `2001:db8::${i.toString(16)}, 10.0.0.${i}, 203.0.113.9` }, "x-forwarded-for"));
      identities.add(resolve({ "x-forwarded-for": `not-an-ip-${i}, 203.0.113.9` }, "x-forwarded-for"));
    }
    expect([...identities]).toEqual(["203.0.113.9"]);
  });

  it("treats a second header line like an appended entry", () => {
    const headers = new Headers();
    headers.append("x-forwarded-for", "6.6.6.6");
    headers.append("x-forwarded-for", "203.0.113.9");
    expect(resolveClientIp(headers, env("x-forwarded-for"))).toBe("203.0.113.9");
  });
});

describe("X-Forwarded-For behind several trusted proxies", () => {
  // client 203.0.113.9 -> edge 192.0.2.10 -> ingress -> application
  const honest = "203.0.113.9, 192.0.2.10";
  const forged = "6.6.6.6, 198.51.100.7, 203.0.113.9, 192.0.2.10";

  it("counts the configured number of hops from the right", () => {
    expect(resolve({ "x-forwarded-for": honest }, "x-forwarded-for", "2")).toBe("203.0.113.9");
    expect(resolve({ "x-forwarded-for": forged }, "x-forwarded-for", "2")).toBe("203.0.113.9");
    expect(resolve({ "x-forwarded-for": "6.6.6.6, 203.0.113.9, 192.0.2.10, 10.42.0.5" }, "x-forwarded-for", "3")).toBe("203.0.113.9");
  });

  it("with too few hops configured, groups everyone under the inner proxy's peer instead of trusting the client", () => {
    expect(resolve({ "x-forwarded-for": forged }, "x-forwarded-for")).toBe("192.0.2.10");
  });

  it("never falls back to a client-written entry when the chain is shorter than the hop count", () => {
    expect(resolve({ "x-forwarded-for": "6.6.6.6" }, "x-forwarded-for", "2")).toBe(INVALID_CLIENT);
    expect(resolve({ "x-forwarded-for": "6.6.6.6, 203.0.113.9" }, "x-forwarded-for", "3")).toBe(INVALID_CLIENT);
    expect(resolve({ "x-forwarded-for": "" }, "x-forwarded-for", "2")).toBe(UNKNOWN_CLIENT);
    expect(resolve({}, "x-forwarded-for", "2")).toBe(UNKNOWN_CLIENT);
  });

  it("puts a selected entry that is not an address into one shared invalid identity", () => {
    expect(resolve({ "x-forwarded-for": "not-an-ip, 192.0.2.10" }, "x-forwarded-for", "2")).toBe(INVALID_CLIENT);
    expect(resolve({ "x-forwarded-for": ", 192.0.2.10" }, "x-forwarded-for", "2")).toBe(INVALID_CLIENT);
    expect(resolve({ "x-forwarded-for": "6.6.6.6, unknown" }, "x-forwarded-for")).toBe(INVALID_CLIENT);
  });
});

describe("TRUSTED_PROXY_HOPS", () => {
  it("accepts whole numbers from 1 to 10", () => {
    expect(trustedProxyHops("1")).toBe(1);
    expect(trustedProxyHops(" 2 ")).toBe(2);
    expect(trustedProxyHops("10")).toBe(10);
  });

  it("falls back to 1 for anything else, so a bad value cannot widen trust", () => {
    for (const raw of [undefined, "", " ", "0", "-1", "11", "1.5", "2e0", "0x2", "+2", "02", "two", "2,3", "Infinity"]) {
      expect(trustedProxyHops(raw), String(raw)).toBe(1);
      expect(resolve({ "x-forwarded-for": "6.6.6.6, 203.0.113.9" }, "x-forwarded-for", raw), String(raw)).toBe("203.0.113.9");
    }
  });

  it("does not apply to single-address headers", () => {
    expect(resolve({ "x-real-ip": "203.0.113.9" }, "x-real-ip", "3")).toBe("203.0.113.9");
  });
});

describe("single-address headers (x-real-ip, cf-connecting-ip)", () => {
  it("accept exactly one address", () => {
    expect(resolve({ "x-real-ip": " 203.0.113.9 " }, "x-real-ip")).toBe("203.0.113.9");
    expect(resolve({ "cf-connecting-ip": "2001:DB8::9" }, "cf-connecting-ip")).toBe("2001:db8:0:0::/64");
  });

  it("refuse a list: an edge that overwrites the header never produces one", () => {
    expect(resolve({ "x-real-ip": "6.6.6.6, 203.0.113.9" }, "x-real-ip")).toBe(INVALID_CLIENT);
    const appended = new Headers();
    appended.append("cf-connecting-ip", "6.6.6.6");
    appended.append("cf-connecting-ip", "203.0.113.9");
    expect(resolveClientIp(appended, env("cf-connecting-ip"))).toBe(INVALID_CLIENT);
  });

  it("ignore every header other than the configured one", () => {
    const headers = { "x-forwarded-for": "6.6.6.6", "x-real-ip": "6.6.6.7", "cf-connecting-ip": "6.6.6.8", "true-client-ip": "6.6.6.9", forwarded: "for=6.6.6.10" };
    expect(resolve(headers, "x-real-ip")).toBe("6.6.6.7");
    expect(resolve(headers, "cf-connecting-ip")).toBe("6.6.6.8");
    expect(resolve({ "x-forwarded-for": "6.6.6.6", forwarded: "for=6.6.6.10" }, "x-real-ip")).toBe(UNKNOWN_CLIENT);
  });
});

describe("no or unsupported trusted header", () => {
  it("answers unknown whatever the request carries", () => {
    const headers = { "x-forwarded-for": "6.6.6.6", "x-real-ip": "6.6.6.7", "cf-connecting-ip": "6.6.6.8" };
    for (const header of [undefined, "", "X-Forwarded-For", "forwarded", "true-client-ip"]) {
      expect(resolve(headers, header), String(header)).toBe(UNKNOWN_CLIENT);
    }
  });
});

describe("address normalisation", () => {
  it("keeps IPv4 and strips a port", () => {
    expect(normaliseIpAddress("203.0.113.9")).toBe("203.0.113.9");
    expect(normaliseIpAddress("203.0.113.9:51234")).toBe("203.0.113.9");
  });

  it("writes every spelling of one IPv6 address the same way", () => {
    for (const spelling of [
      "2001:db8::1",
      "2001:DB8::1",
      "2001:0db8:0000:0000:0000:0000:0000:0001",
      "2001:db8:0:0:0:0:0:1",
      "[2001:db8::1]",
      "[2001:db8::1]:443",
      "2001:db8::1%eth0",
      " 2001:db8::1 ",
    ]) {
      expect(normaliseIpAddress(spelling), spelling).toBe("2001:db8::1");
    }
  });

  it("turns an IPv4-mapped IPv6 address into the IPv4 address", () => {
    for (const spelling of ["::ffff:203.0.113.9", "::FFFF:203.0.113.9", "0:0:0:0:0:ffff:203.0.113.9", "::ffff:cb00:7109", "[::ffff:203.0.113.9]:8443"]) {
      expect(normaliseIpAddress(spelling), spelling).toBe("203.0.113.9");
    }
  });

  it("refuses everything that is not one address", () => {
    for (const value of [
      null, undefined, "", " ", "unknown", "localhost", "example.test",
      "203.0.113", "203.0.113.256", "203.0.113.09", "010.008.005.001", "203.0.113.9.1", "203.0.113.9/24",
      "203.0.113.9:", "203.0.113.9:port", "203.0.113.9 203.0.113.10", "203.0.113.9, 203.0.113.10",
      "0xcb.0.113.9", "3405803785", "2001:db8::g", "2001:db8:::1", "[2001:db8::1", "2001:db8::1]",
      "[203.0.113.9]", "[2001:db8::1]:port", "for=203.0.113.9", "\"203.0.113.9\"", "203.0.113.9\u0000",
      "１.２.３.４", "a".repeat(65),
    ]) {
      expect(normaliseIpAddress(value), JSON.stringify(value)).toBeNull();
    }
  });
});

describe("rate-limit address", () => {
  it("groups IPv6 by /64 after normalising, so spellings and interface ids share one key", () => {
    const key = rateLimitAddress("2001:db8:1:2:3:4:5:6");
    expect(key).toBe("2001:db8:1:2::/64");
    for (const spelling of ["2001:db8:1:2::1", "2001:DB8:1:2:ffff:ffff:ffff:ffff", "[2001:db8:1:2::9]:443", "2001:0db8:0001:0002::9", "2001:db8:1:2::9%eth0"]) {
      expect(rateLimitAddress(spelling), spelling).toBe(key);
    }
    expect(rateLimitAddress("2001:db8:1:3::1")).not.toBe(key);
    expect(rateLimitAddress("::1")).toBe("0:0:0:0::/64");
  });

  it("keys IPv4 and IPv4-mapped IPv6 by the IPv4 address", () => {
    expect(rateLimitAddress("203.0.113.9")).toBe("203.0.113.9");
    expect(rateLimitAddress("203.0.113.9:4711")).toBe("203.0.113.9");
    expect(rateLimitAddress("::ffff:192.0.2.1")).toBe("192.0.2.1");
    expect(rateLimitAddress("::ffff:c000:201")).toBe("192.0.2.1");
  });

  it("puts anything else into one shared invalid key instead of keying it verbatim", () => {
    for (const value of ["1:2:3:4:5:6:7:8:9", "garbage:zz", "1::2::3", "unknown", "010.008.005.001", "2001:db8:8:1::1:"]) {
      expect(rateLimitAddress(value), value).toBe(INVALID_CLIENT);
    }
  });
});

describe("rate-limit entry points", () => {
  it("read the process environment and share the derivation", () => {
    const before = { header: process.env.TRUSTED_PROXY_IP_HEADER, hops: process.env.TRUSTED_PROXY_HOPS };
    try {
      process.env.TRUSTED_PROXY_IP_HEADER = "x-forwarded-for";
      delete process.env.TRUSTED_PROXY_HOPS;
      const headers = { "x-forwarded-for": "6.6.6.6, 203.0.113.9, 192.0.2.10" };
      expect(getClientIpFromHeaders(new Headers(headers))).toBe("192.0.2.10");
      expect(getClientIp(new NextRequest("https://events.example.test/api/rsvp", { headers }))).toBe("192.0.2.10");
      process.env.TRUSTED_PROXY_HOPS = "2";
      expect(getClientIpFromHeaders(new Headers(headers))).toBe("203.0.113.9");
      expect(getClientIp(new NextRequest("https://events.example.test/api/rsvp", { headers }))).toBe("203.0.113.9");
      delete process.env.TRUSTED_PROXY_IP_HEADER;
      expect(getClientIpFromHeaders(new Headers(headers))).toBe(UNKNOWN_CLIENT);
    } finally {
      if (before.header === undefined) delete process.env.TRUSTED_PROXY_IP_HEADER; else process.env.TRUSTED_PROXY_IP_HEADER = before.header;
      if (before.hops === undefined) delete process.env.TRUSTED_PROXY_HOPS; else process.env.TRUSTED_PROXY_HOPS = before.hops;
    }
  });
});
