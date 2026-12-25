import "server-only";

import crypto from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { INK_ACCENT } from "@/lib/theme/accent";
import { applePassSerial } from "@/lib/wallet/apple";
import { passStateVersion, type WalletPassContent, type WalletPassStatus } from "@/lib/wallet/content";

/*
 * Live wallet passes (docs/WALLET_PASSES.md, "Live updates"): the record
 * kept for each pass handed out while the super admin's live-updates switch
 * is on, and its authentication tokens.
 *
 * An Apple pass carries an authentication token that its devices send back
 * to the PassKit web service. Every download gets a new random 256-bit
 * token; only its SHA-256 digest is stored (WalletPassToken), and the newest
 * MAX_TOKENS_PER_PASS stay valid so a guest who added the pass on two phones
 * keeps both updating. A token is never logged, audited, put in a webhook or
 * an error, and the web service answers a pass request with the very token
 * the device sent, so a pass never needs a token Yuyu cannot recompute.
 */

export const MAX_TOKENS_PER_PASS = 10;
const TOKEN_BYTES = 32;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export function newWalletPassToken(): string {
  return crypto.randomBytes(TOKEN_BYTES).toString("base64url");
}

export function isWalletPassTokenShape(value: unknown): value is string {
  return typeof value === "string" && TOKEN_SHAPE.test(value);
}

export function walletPassTokenHash(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

/** The web service base Apple calls, only when the instance has a public https address. */
export function appleWebServiceUrl(): string | null {
  const base = process.env.NEXT_PUBLIC_BASE_URL?.trim().replace(/\/$/, "") ?? "";
  try {
    const url = new URL(base);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return `${url.origin}${url.pathname.replace(/\/$/, "")}/api/wallet/apple`;
  } catch {
    return null;
  }
}

/**
 * The next `changedAt`: whole seconds (HTTP dates have no milliseconds, and
 * Last-Modified must change with every version) and always later than the
 * previous one.
 */
export function nextChangedAt(previous: Date | null, now = new Date()): Date {
  const ceiled = Math.ceil(now.getTime() / 1000) * 1000;
  return new Date(previous ? Math.max(ceiled, Math.floor(previous.getTime() / 1000) * 1000 + 1000) : ceiled);
}

export function walletPassSerial(content: Pick<WalletPassContent, "kind" | "sourceId">): string {
  return applePassSerial(content);
}

function snapshot(content: WalletPassContent) {
  return {
    classKey: content.classKey,
    title: content.title.slice(0, 500),
    startsAt: content.startsAt,
    endsAt: content.endsAt,
    timeZone: content.timeZone,
  };
}

export type IssuedPass = { walletPassId: string; changedAt: Date };

/**
 * Records that a pass was handed out under live updates, creating the row on
 * the first download. A download of a pass whose details changed since the
 * last version brings `changedAt` forward and marks it due, so the guest's
 * other devices and Google hear about it too. Only usable passes are handed
 * out, so the status here is always `active`.
 */
export async function recordIssuedWalletPass(content: WalletPassContent, provider: "apple" | "google", now = new Date()): Promise<IssuedPass> {
  const version = passStateVersion(content, "active");
  const serialNumber = walletPassSerial(content);
  const source = content.kind === "groupPass" ? { passId: content.sourceId } : { rsvpId: content.sourceId };
  for (let attempt = 0; ; attempt += 1) {
    try {
      const existing = await prisma.walletPass.findUnique({ where: { serialNumber }, select: { id: true, contentVersion: true, changedAt: true, googleIssued: true } });
      if (!existing) {
        const changedAt = nextChangedAt(null, now);
        const created = await prisma.walletPass.create({
          data: {
            organisationId: content.organisationId,
            serialNumber,
            ...source,
            ...snapshot(content),
            contentVersion: version,
            deliveredVersion: version,
            changedAt,
            googleIssued: provider === "google",
          },
          select: { id: true, changedAt: true },
        });
        return { walletPassId: created.id, changedAt: created.changedAt };
      }
      const changed = existing.contentVersion !== version;
      if (!changed && (provider !== "google" || existing.googleIssued)) return { walletPassId: existing.id, changedAt: existing.changedAt };
      const changedAt = changed ? nextChangedAt(existing.changedAt, now) : existing.changedAt;
      await prisma.walletPass.update({
        where: { id: existing.id },
        data: {
          ...(changed ? { ...snapshot(content), contentVersion: version, changedAt, refreshAt: now } : {}),
          ...(provider === "google" ? { googleIssued: true } : {}),
        },
      });
      return { walletPassId: existing.id, changedAt };
    } catch (error) {
      // Two first downloads at once: the other one created the row.
      if (attempt === 0 && error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") continue;
      throw error;
    }
  }
}

/** A new authentication token for an Apple download; the oldest beyond the cap stop working. */
export async function issueWalletPassToken(walletPassId: string): Promise<string> {
  const token = newWalletPassToken();
  await prisma.walletPassToken.create({ data: { walletPassId, tokenHash: walletPassTokenHash(token) } });
  const stale = await prisma.walletPassToken.findMany({
    where: { walletPassId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: MAX_TOKENS_PER_PASS,
    select: { id: true },
  });
  if (stale.length > 0) await prisma.walletPassToken.deleteMany({ where: { id: { in: stale.map((row) => row.id) } } });
  return token;
}

export type WalletPassSnapshot = {
  serialNumber: string;
  organisationId: string;
  classKey: string;
  title: string;
  startsAt: Date;
  endsAt: Date;
  timeZone: string;
};

/**
 * What a pass shows once its ticket or group pass is gone (a cancellation
 * deletes the registration): the stored title and dates, the organisation's
 * name and no guest details or QR value. Always shown as cancelled.
 */
export function snapshotContent(row: WalletPassSnapshot, organisationName: string): WalletPassContent {
  const groupPass = row.serialNumber.startsWith("pass-");
  return {
    kind: groupPass ? "groupPass" : "ticket",
    sourceId: row.serialNumber.replace(/^(?:pass|ticket)-/, ""),
    organisationId: row.organisationId,
    classKey: row.classKey,
    qrValue: "",
    title: row.title,
    organisationName,
    holderName: "",
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    timeZone: row.timeZone,
    location: null,
    isOnline: false,
    accentColor: INK_ACCENT,
    coverKey: null,
    logoKey: null,
    coordinates: [],
    pageUrl: null,
    crew: false,
    events: [],
  };
}

export const GONE_STATUS: WalletPassStatus = "cancelled";
