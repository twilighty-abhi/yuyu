import crypto from "crypto";

/*
 * The signed venue check-in station proof (lib/checkInStation.ts), split out
 * without `server-only` so proxy.ts can recognise an unlocked station for
 * rate limiting (lib/rateLimitIdentity.ts). Signature and expiry only: the
 * event and PIN-version checks need the database and stay in the station
 * route and page.
 */

export const CHECK_IN_STATION_COOKIE = "yuyu.check-in-station.v2";

export type StationProofPayload = {
  eventId: string;
  version: number;
  expiresAt: number;
  /** Random per unlock, so each unlocked device has its own rate-limit bucket. Absent on proofs issued before it existed. */
  device?: string;
};

function signingKey() {
  const secret = process.env.AUTH_SECRET ?? "";
  if (secret.length < 32) throw new Error("AUTH_SECRET must be configured before verifying check-in station access.");
  return secret;
}

export function signStationProofPayload(payload: string) {
  return crypto.createHmac("sha256", signingKey()).update(`check-in-station:${payload}`).digest("base64url");
}

/**
 * The decoded proof when its signature is valid and it has not expired, else
 * null. Never throws: a missing or short AUTH_SECRET reads as "no proof".
 */
export function readSignedStationProof(value: string | undefined, now = Date.now()): { payload: string; proof: StationProofPayload } | null {
  if (!value) return null;
  const [payload, providedSignature, ...extra] = value.split(".");
  if (!payload || !providedSignature || extra.length > 0) return null;
  try {
    const provided = Buffer.from(providedSignature);
    const expected = Buffer.from(signStationProofPayload(payload));
    if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) return null;
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as StationProofPayload;
    if (typeof decoded?.eventId !== "string" || !Number.isSafeInteger(decoded.version) || !Number.isSafeInteger(decoded.expiresAt) || decoded.expiresAt <= now) return null;
    if (decoded.device !== undefined && (typeof decoded.device !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(decoded.device))) return null;
    return { payload, proof: decoded };
  } catch {
    return null;
  }
}

/**
 * The rate-limit subject for one unlocked station device. Proofs issued
 * before per-device ids share one key per event, as before.
 */
export function stationRateLimitKey(signed: { payload: string; proof: StationProofPayload }) {
  const device = signed.proof.device ?? crypto.createHash("sha256").update(signed.payload).digest("hex").slice(0, 32);
  return `station:${signed.proof.eventId}:${device}`;
}
