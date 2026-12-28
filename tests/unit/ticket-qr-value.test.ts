import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { isPassScanCodeShape, isPassTokenShape, isScanCodeShape, isTicketScanCodeShape, TICKET_SCAN_CODE_PREFIX } from "@/lib/passPaths";
import { generateScanCode } from "@/lib/passTokens";

/*
 * Ticket check-in codes (docs/SECURITY.md, "Ticket check-in codes"): what is
 * shown or printed for scanning holds `RSVP.scanCode` (or a pass's scan
 * code), never `RSVP.checkInToken`, the guest's own ticket link.
 */

const root = resolve(import.meta.dirname, "../..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" || name.startsWith(".") ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

describe("ticket check-in code shape", () => {
  it("is told apart from pass codes and from ticket tokens", () => {
    const code = `${TICKET_SCAN_CODE_PREFIX}${"A".repeat(27)}`;
    expect(isTicketScanCodeShape(code)).toBe(true);
    // Check-in apps released before these codes treat any `yyp_` code as a pass code and match its hash.
    expect(isScanCodeShape(code)).toBe(true);
    // …but the server never takes it for a pass (walk-in entry, pass lookup).
    expect(isPassScanCodeShape(code)).toBe(false);
    for (let i = 0; i < 200; i += 1) {
      const pass = generateScanCode();
      expect(isTicketScanCodeShape(pass)).toBe(false);
      expect(isPassScanCodeShape(pass)).toBe(true);
    }
    // Ticket tokens: 64 hex characters from the database rotation, or a cuid2.
    for (const token of ["a".repeat(64), "tz4a98xxat96iws9zmbrgj3a"]) {
      expect(isTicketScanCodeShape(token)).toBe(false);
      expect(isScanCodeShape(token)).toBe(false);
    }
    // Too short to be read as a pass view token.
    expect(isPassTokenShape(code)).toBe(false);
    for (const bad of [`${TICKET_SCAN_CODE_PREFIX}${"A".repeat(26)}`, `${TICKET_SCAN_CODE_PREFIX}${"A".repeat(28)}`, `yyp_x_${"A".repeat(27)}`, `${code} `, null, 7]) {
      expect(isTicketScanCodeShape(bad)).toBe(false);
    }
  });
});

describe("what is drawn as a QR or handed to the badge printer", () => {
  const files = ["app", "components", "lib"].flatMap((dir) => sourceFiles(join(root, dir)));

  it("never takes the ticket token", () => {
    const offenders: string[] = [];
    // A QR component or generator call, a wallet barcode value, or the desk's badge value, fed from the ticket token.
    const drawn = /(<TicketQrPanel\b[^>]*|<QRCode\b[^>]*|QRCode\.to[A-Za-z]+\([^)]*|\bqrValue\s*:[^,\n]*|\bcheckInQrToken\s*:[^,\n]*)/g;
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(drawn)) {
        if (/checkInToken|safeToken|ticketToken/.test(match[0])) offenders.push(`${relative(root, file)}: ${match[0].slice(0, 120)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("is the registration's check-in code on the ticket page, its download and its wallet pass", () => {
    const read = (path: string) => readFileSync(join(root, path), "utf8");
    expect(read("app/ticket/[token]/page.tsx")).toContain("<TicketQrPanel token={rsvp.scanCode} />");
    expect(read("app/api/ticket/[token]/download/route.tsx")).toContain("QRCode.toString(qrValue,");
    expect(read("app/api/ticket/[token]/download/route.tsx")).toContain("const qrValue = rsvp.scanCode;");
    expect(read("lib/wallet/source.ts").match(/qrValue: rsvp\.scanCode,/g)).toHaveLength(2);
    expect(read("lib/core/passScan.ts")).toContain("return rsvp.pass?.scanCode ?? rsvp.scanCode;");
  });

  it("reaches the ticket page and ticket actions through the ticket token only", () => {
    // `scannedTicketWhere` accepts the check-in code; only the places staff check someone in may use it.
    const allowed = new Set(["lib/core/passScan.ts", "lib/core/checkin.ts", "lib/core/checkinLists.ts", "lib/core/crewShifts.ts", "app/api/check-in/station/route.ts"]);
    const users = files.filter((file) => readFileSync(file, "utf8").includes("scannedTicketWhere")).map((file) => relative(root, file));
    expect(users.filter((file) => !allowed.has(file))).toEqual([]);
    // No other lookup finds a registration by its check-in code.
    const byCode = files.filter((file) => /where:\s*\{[^}]*\bscanCode\b/.test(readFileSync(file, "utf8"))).map((file) => relative(root, file));
    expect(byCode.filter((file) => !["lib/core/passScan.ts", "lib/core/walkInEntry.ts"].includes(file))).toEqual([]);
  });
});
