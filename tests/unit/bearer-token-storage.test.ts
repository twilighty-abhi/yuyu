import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

/**
 * Bearer links are stored as SHA-256 digests unless Yuyu must show or send
 * them again from the stored value (docs/SECURITY.md, "Tokens and sensitive
 * links"). Every column that looks like a token or code is listed here, so a
 * new plaintext bearer column fails until someone decides how it is stored
 * and, if it is kept as is, says so in docs/SECURITY.md.
 */

/** Kept as is because the raw value is shown or sent again (documented in SECURITY.md). */
const STORED_AS_IS = [
  "RSVP.checkInToken",
  "RSVP.scanCode",
  "Pass.viewToken",
  "Pass.scanCode",
  "Team.joinToken",
  "EventCrewJoinLink.token",
  "EventSponsor.boothCode",
  "EventFeedbackResponse.certificateToken",
];

/** Named like a token or code, but never holds a usable raw secret. */
const NOT_A_RAW_SECRET: Record<string, string> = {
  "Account.refresh_token": "lib/authAdapter.ts never writes provider tokens",
  "Account.access_token": "lib/authAdapter.ts never writes provider tokens",
  "Account.id_token": "lib/authAdapter.ts never writes provider tokens",
  "Session.sessionToken": "a digest of the web session id (lib/webSession.ts)",
  "VerificationToken.token": "digests, keyed digests or ciphertext only",
  "OrganisationInvite.token": "legacy placeholder 'hashed:<id>'; the link is OrganisationInvite.tokenHash",
  "Event.shortCode": "a public short link",
  "EventGroup.shortCode": "a public short link",
};

function tokenLikeStringColumns(schema: string): string[] {
  const found: string[] = [];
  let model: string | null = null;
  for (const line of schema.split("\n")) {
    const header = /^model\s+(\w+)\s*\{/.exec(line);
    if (header) {
      model = header[1]!;
      continue;
    }
    if (/^\}/.test(line)) {
      model = null;
      continue;
    }
    const field = /^\s+(\w+)\s+String\??(\s|$)/.exec(line);
    if (model && field && /(token|Code)$/i.test(field[1]!)) found.push(`${model}.${field[1]}`);
  }
  return found.sort();
}

describe("bearer token storage", () => {
  const schema = readFileSync("prisma/schema.prisma", "utf8");

  it("knows how every token-like column is stored", () => {
    expect(tokenLikeStringColumns(schema)).toEqual([...STORED_AS_IS, ...Object.keys(NOT_A_RAW_SECRET)].sort());
  });

  it("documents every value kept as is in docs/SECURITY.md", () => {
    const security = readFileSync("docs/SECURITY.md", "utf8");
    const section = security.slice(security.indexOf("## Tokens and sensitive links"));
    for (const column of STORED_AS_IS) expect(section, column).toContain(`\`${column}\``);
  });
});
