import crypto from "node:crypto";
import { SPONSOR_BOOTH_CODE_BYTES } from "@/lib/sponsorLeads";

/*
 * Sponsor booth codes (docs/SPONSOR_PORTAL.md, "Leads"): 128 random bits in
 * base64url (22 characters), printed as the sponsor's booth QR. The code is
 * stored as is (`EventSponsor.boothCode`) because organisers and the sponsor
 * show it again to reprint the sign; it lets a registered guest offer only
 * their own details to that sponsor, and replacing it retires the old one.
 * Never log, audit, webhook or show it in an error.
 */
export function generateSponsorBoothCode(): string {
  return crypto.randomBytes(SPONSOR_BOOTH_CODE_BYTES).toString("base64url");
}
