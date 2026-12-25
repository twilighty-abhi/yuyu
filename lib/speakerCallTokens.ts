import "server-only";
import crypto from "node:crypto";

/**
 * Proposal manage links (`/proposal/{token}`, docs/SPEAKER_CALL.md). The raw
 * token is 256 random bits in base64url (43 characters), emailed once in the
 * proposal-received receipt to the address on the proposal; only its SHA-256
 * digest is stored in `SpeakerProposal.manageTokenHash`. A lost link is
 * replaced, never recovered. Never log, audit, webhook or show the raw value
 * in an error.
 */
const TOKEN_BYTES = 32;

/** Hex SHA-256 of a raw manage token, as stored. */
export function hashProposalManageToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

/** A fresh manage token and the digest to persist. Never store `raw`. */
export function generateProposalManageToken(): { raw: string; hash: string } {
  const raw = crypto.randomBytes(TOKEN_BYTES).toString("base64url");
  return { raw, hash: hashProposalManageToken(raw) };
}

export { isProposalTokenShape, proposalManagePath } from "@/lib/speakerCall";
