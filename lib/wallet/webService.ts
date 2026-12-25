import "server-only";

import { Prisma } from "@prisma/client";
import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { readBoundedJson, readBoundedText } from "@/lib/boundedBody";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { HeavyImageBusyError } from "@/lib/imageWork";
import { logOpsError } from "@/lib/opsAlerts";
import { buildApplePass } from "@/lib/wallet/apple";
import { isApnsPushTokenShape } from "@/lib/wallet/apns";
import { passStateVersion } from "@/lib/wallet/content";
import { applePassImages } from "@/lib/wallet/images";
import { appleWebServiceUrl, isWalletPassTokenShape, nextChangedAt, walletPassTokenHash } from "@/lib/wallet/live";
import { encryptWalletPushToken } from "@/lib/wallet/pushTokens";
import { availabilityOf, isWalletLiveUpdatesEnabled, loadAppleWallet, WalletUnavailableError } from "@/lib/wallet/settings";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { currentWalletPassState } from "@/lib/wallet/updates";

/*
 * The PassKit web service (docs/WALLET_PASSES.md, "Live updates"), under
 * /api/wallet/apple/v1/…, as Apple's Wallet expects it:
 *
 *   POST   devices/:device/registrations/:passType/:serial  register for pushes
 *   DELETE devices/:device/registrations/:passType/:serial  stop
 *   GET    devices/:device/registrations/:passType          serials changed since a tag
 *   GET    passes/:passType/:serial                         the latest pass
 *   POST   log                                              device error reports (discarded)
 *
 * Every request needs the live-updates switch on and Apple Wallet set up;
 * otherwise, and for an unknown pass type, pass or token, the answer is the
 * same as a wrong token (401, or 204 for the unauthenticated serials list),
 * so nothing reveals which passes exist. The authentication token arrives as
 * `Authorization: ApplePass <token>`, is compared by its SHA-256 digest and
 * must belong to the serial number in the path; a pass whose organisation
 * turned wallet passes off gets nothing. Tokens, push tokens and QR values
 * are never logged, audited or echoed in errors.
 */

const DEVICE_ID = /^[A-Za-z0-9._-]{1,128}$/;
const SERIAL = /^(?:ticket|pass)-[A-Za-z0-9_-]{1,64}$/;
const PASS_TYPE = /^pass\.[A-Za-z0-9][A-Za-z0-9.-]{0,200}$/;
const MAX_DEVICES_PER_PASS = 10;
/** Serials changed this long before the device's tag are listed again; the If-Modified-Since check makes repeats cheap. */
const SINCE_MARGIN_S = 60;
const MAX_SERIALS = 500;

const HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
} as const;

function reply(status: number, extra: Record<string, string> = {}) {
  return new Response(null, { status, headers: { ...HEADERS, ...extra } });
}

const UNAUTHORIZED = () => reply(401);

const registrationBody = z.object({ pushToken: z.string().max(256) });

type Gate = { passTypeId: string } | Response;

/** Live updates on, Apple Wallet set up, and within the per-address limit. */
async function gate(request: Request): Promise<Gate> {
  if (!(await checkRateLimitById("walletService", `ip:${getClientIpFromHeaders(request.headers)}`))) return reply(429, { "Retry-After": "60" });
  const row = await prisma.instanceSetting.findUnique({
    where: { id: INSTANCE_SETTINGS_ID },
    select: {
      appleWalletPassTypeId: true, appleWalletTeamId: true, appleWalletKeysEncrypted: true, appleWalletCertExpiresAt: true,
      googleWalletIssuerId: true, googleWalletAccountEmail: true, googleWalletKeyEncrypted: true, walletLiveUpdatesEnabled: true,
    },
  });
  if (!row?.walletLiveUpdatesEnabled || !availabilityOf(row).apple) return { passTypeId: "" };
  return { passTypeId: row.appleWalletPassTypeId! };
}

/** The token from `Authorization: ApplePass <token>`, when well formed. */
export function applePassAuthorization(header: string | null): string | null {
  const match = /^ApplePass ([A-Za-z0-9_-]{43})$/.exec(header?.trim() ?? "");
  return match && isWalletPassTokenShape(match[1]) ? match[1]! : null;
}

const PASS_SELECT = {
  id: true,
  serialNumber: true,
  organisationId: true,
  rsvpId: true,
  passId: true,
  classKey: true,
  title: true,
  startsAt: true,
  endsAt: true,
  timeZone: true,
  contentVersion: true,
  changedAt: true,
  organisation: { select: { walletPassesEnabled: true } },
} satisfies Prisma.WalletPassSelect;

type AuthenticatedPass = Prisma.WalletPassGetPayload<{ select: typeof PASS_SELECT }>;

/** The pass the token belongs to, if it is this serial's and its organisation still offers passes. */
async function authenticate(request: Request, serial: string): Promise<{ pass: AuthenticatedPass; token: string } | null> {
  const token = applePassAuthorization(request.headers.get("authorization"));
  if (!token) return null;
  const found = await prisma.walletPassToken.findUnique({
    where: { tokenHash: walletPassTokenHash(token) },
    select: { id: true, lastUsedAt: true, walletPass: { select: PASS_SELECT } },
  });
  if (!found || found.walletPass.serialNumber !== serial || !found.walletPass.organisation.walletPassesEnabled) return null;
  const hourAgo = new Date(Date.now() - 60 * 60_000);
  if (!found.lastUsedAt || found.lastUsedAt < hourAgo) {
    await prisma.walletPassToken.updateMany({ where: { id: found.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
  }
  return { pass: found.walletPass, token };
}

function validPath(params: { deviceId?: string; passTypeId: string; serial?: string }, passTypeId: string): boolean {
  if (!passTypeId || params.passTypeId !== passTypeId || !PASS_TYPE.test(params.passTypeId)) return false;
  if (params.deviceId !== undefined && !DEVICE_ID.test(params.deviceId)) return false;
  if (params.serial !== undefined && !SERIAL.test(params.serial)) return false;
  return true;
}

/** POST …/devices/:deviceId/registrations/:passTypeId/:serial */
export async function registerWalletDevice(request: Request, params: { deviceId: string; passTypeId: string; serial: string }): Promise<Response> {
  const gated = await gate(request);
  if (gated instanceof Response) return gated;
  if (!validPath(params, gated.passTypeId)) return UNAUTHORIZED();
  const auth = await authenticate(request, params.serial);
  if (!auth) return UNAUTHORIZED();
  const body = await readBoundedJson(request, 4096);
  if (!("value" in body)) return reply(400);
  const parsed = registrationBody.safeParse(body.value);
  if (!parsed.success || !isApnsPushTokenShape(parsed.data.pushToken)) return reply(400);
  const pushTokenEncrypted = encryptWalletPushToken(parsed.data.pushToken);
  const key = { deviceLibraryIdentifier: params.deviceId, walletPassId: auth.pass.id };
  const existing = await prisma.walletDeviceRegistration.findUnique({ where: { deviceLibraryIdentifier_walletPassId: key }, select: { id: true } });
  if (existing) {
    await prisma.walletDeviceRegistration.update({ where: { id: existing.id }, data: { pushTokenEncrypted } });
    return reply(200);
  }
  try {
    await prisma.walletDeviceRegistration.create({ data: { ...key, pushTokenEncrypted } });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return reply(200);
    throw error;
  }
  // A pass is on a handful of devices at most; drop the longest-quiet ones beyond the cap.
  const extra = await prisma.walletDeviceRegistration.findMany({
    where: { walletPassId: auth.pass.id },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    skip: MAX_DEVICES_PER_PASS,
    select: { id: true },
  });
  if (extra.length > 0) await prisma.walletDeviceRegistration.deleteMany({ where: { id: { in: extra.map((row) => row.id) } } });
  return reply(201);
}

/** DELETE …/devices/:deviceId/registrations/:passTypeId/:serial */
export async function unregisterWalletDevice(request: Request, params: { deviceId: string; passTypeId: string; serial: string }): Promise<Response> {
  const gated = await gate(request);
  if (gated instanceof Response) return gated;
  if (!validPath(params, gated.passTypeId)) return UNAUTHORIZED();
  const auth = await authenticate(request, params.serial);
  if (!auth) return UNAUTHORIZED();
  await prisma.walletDeviceRegistration.deleteMany({ where: { deviceLibraryIdentifier: params.deviceId, walletPassId: auth.pass.id } });
  return reply(200);
}

/** GET …/devices/:deviceId/registrations/:passTypeId?passesUpdatedSince=<tag> */
export async function listUpdatedWalletSerials(request: Request, params: { deviceId: string; passTypeId: string }): Promise<Response> {
  const gated = await gate(request);
  if (gated instanceof Response) return gated;
  if (!validPath(params, gated.passTypeId)) return reply(204);
  const since = new URL(request.url).searchParams.get("passesUpdatedSince");
  const sinceSeconds = since && /^\d{1,12}$/.test(since) ? Number(since) : null;
  const rows = await prisma.walletDeviceRegistration.findMany({
    where: {
      deviceLibraryIdentifier: params.deviceId,
      walletPass: {
        organisation: { walletPassesEnabled: true },
        ...(sinceSeconds !== null ? { changedAt: { gt: new Date(Math.max(0, sinceSeconds - SINCE_MARGIN_S) * 1000) } } : {}),
      },
    },
    select: { walletPass: { select: { serialNumber: true, changedAt: true } } },
    orderBy: { walletPassId: "asc" },
    take: MAX_SERIALS,
  });
  if (rows.length === 0) return reply(204);
  const lastUpdated = Math.max(...rows.map((row) => Math.floor(row.walletPass.changedAt.getTime() / 1000)), sinceSeconds ?? 0);
  return Response.json(
    { serialNumbers: [...new Set(rows.map((row) => row.walletPass.serialNumber))], lastUpdated: String(lastUpdated) },
    { headers: HEADERS },
  );
}

/** GET …/passes/:passTypeId/:serial: the latest pass, or 304 when it hasn't changed. */
export async function latestWalletPass(request: Request, params: { passTypeId: string; serial: string }): Promise<Response> {
  const gated = await gate(request);
  if (gated instanceof Response) return gated;
  if (!validPath(params, gated.passTypeId)) return UNAUTHORIZED();
  const auth = await authenticate(request, params.serial);
  if (!auth) return UNAUTHORIZED();
  const { pass } = auth;
  try {
    const state = await currentWalletPassState(pass);
    if (!state) return UNAUTHORIZED();
    let changedAt = pass.changedAt;
    const version = passStateVersion(state.content, state.status);
    if (version !== pass.contentVersion) {
      // Changed before the worker noticed: move the version on now (so this
      // answer is not a stale 304) and leave the pushes to the worker.
      changedAt = nextChangedAt(pass.changedAt);
      const fromSource = Boolean(pass.rsvpId || pass.passId);
      const moved = await prisma.walletPass.updateMany({
        where: { id: pass.id, contentVersion: pass.contentVersion },
        data: {
          contentVersion: version,
          changedAt,
          refreshAt: new Date(),
          ...(fromSource ? { classKey: state.content.classKey, title: state.content.title.slice(0, 500), startsAt: state.content.startsAt, endsAt: state.content.endsAt, timeZone: state.content.timeZone } : {}),
        },
      });
      if (moved.count === 0) changedAt = (await prisma.walletPass.findUnique({ where: { id: pass.id }, select: { changedAt: true } }))?.changedAt ?? changedAt;
    }
    const lastModified = changedAt.toUTCString();
    const since = Date.parse(request.headers.get("if-modified-since") ?? "");
    if (Number.isFinite(since) && changedAt.getTime() <= since) return reply(304, { "Last-Modified": lastModified });
    const { identity, signer } = await loadAppleWallet();
    const images = await applePassImages(state.content);
    const url = appleWebServiceUrl();
    const body = buildApplePass({
      content: state.content,
      identity,
      images,
      signer,
      options: { status: state.status, webService: url ? { url, authenticationToken: auth.token } : null },
    });
    return new Response(new Uint8Array(body), {
      headers: { ...HEADERS, "Content-Type": "application/vnd.apple.pkpass", "Last-Modified": lastModified },
    });
  } catch (error) {
    if (error instanceof HeavyImageBusyError) return reply(503, { "Retry-After": "60" });
    if (error instanceof WalletUnavailableError && error.reason === "not-configured") return UNAUTHORIZED();
    logOpsError("[wallet] Could not serve an updated wallet pass.", {
      level: "error",
      source: "wallet",
      title: "Could not serve an updated Apple Wallet pass",
      context: { provider: "apple", reason: error instanceof WalletUnavailableError ? "credentials unreadable" : "build failed" },
    });
    return reply(503, { "Retry-After": "300" });
  }
}

/** POST …/log: Wallet reports its own errors here. Read (bounded) and discarded; never logged, since it can name passes. */
export async function acceptWalletLog(request: Request): Promise<Response> {
  if (!(await checkRateLimitById("walletService", `ip:${getClientIpFromHeaders(request.headers)}`))) return reply(429, { "Retry-After": "60" });
  if (!(await isWalletLiveUpdatesEnabled())) return reply(200);
  await readBoundedText(request, 64 * 1024);
  return reply(200);
}
