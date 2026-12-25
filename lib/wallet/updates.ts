import "server-only";

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { logOpsError } from "@/lib/opsAlerts";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { decryptWalletPushToken } from "@/lib/wallet/pushTokens";
import { buildGoogleClass, buildGoogleObject, googleClassId, googleObjectId, type GoogleWalletIdentity } from "@/lib/wallet/google";
import { googlePassImages } from "@/lib/wallet/images";
import { passStateVersion, type WalletPassContent, type WalletPassStatus } from "@/lib/wallet/content";
import { nextChangedAt, snapshotContent, type WalletPassSnapshot } from "@/lib/wallet/live";
import { groupPassWalletState, ticketWalletState, type WalletPassState } from "@/lib/wallet/source";
import { availabilityOf, isWalletLiveUpdatesEnabled, loadAppleWallet, loadGoogleWallet, type ApplePushIdentity } from "@/lib/wallet/settings";
import { sendWalletPushes, type ApnsPushResult } from "@/lib/wallet/apns";
import { patchGoogleWalletResource, type GooglePatchOutcome } from "@/lib/wallet/googleApi";

/*
 * The wallet update worker (docs/WALLET_PASSES.md, "Live updates"). Runs
 * beside the outbox drain (lib/outboxWorker.ts) every minute, only while the
 * super admin's live-updates switch is on.
 *
 * Database triggers mark a WalletPass due (`refreshAt`) when something it
 * shows may have changed. Each pass claims due rows with FOR UPDATE SKIP
 * LOCKED under a five-minute lease, rebuilds each pass, and compares a digest
 * of what it shows (status included) with the stored version. Only a real
 * change moves `changedAt` forward and is delivered: an empty APNs push to
 * every registered Apple device (which then downloads the pass from the
 * PassKit web service) and a PATCH of the Google class and object. Failed
 * deliveries are retried with backoff; Apple's "gone" answers remove the
 * device registration. Nothing here logs a QR value, token or push token.
 */

const BATCH_SIZE = 50;
const LEASE_MS = 5 * 60_000;
export const WALLET_UPDATE_BUDGET_MS = 40_000;
export const WALLET_UPDATE_MAX_ATTEMPTS = 6;
/** Nominal wait after failed attempt n (1-based): 1 m, 5 m, 15 m, 1 h, 3 h. */
export const WALLET_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 3 * 60 * 60_000] as const;

export function walletRetryDelayMs(failedAttempt: number): number {
  const index = Math.min(Math.max(failedAttempt, 1), WALLET_RETRY_DELAYS_MS.length) - 1;
  return WALLET_RETRY_DELAYS_MS[index]!;
}

export type ApplePusher = (input: { identity: ApplePushIdentity; pushTokens: string[] }) => Promise<ApnsPushResult>;
export type GooglePatcher = (input: { identity: GoogleWalletIdentity; resource: "eventTicketClass" | "eventTicketObject"; id: string; body: Record<string, unknown> }) => Promise<GooglePatchOutcome>;

export type WalletUpdateOptions = {
  now?: () => Date;
  budgetMs?: number;
  batchSize?: number;
  applePusher?: ApplePusher;
  googlePatcher?: GooglePatcher;
};

export type WalletUpdateResult = { checked: number; changed: number; pushed: number; patched: number; failed: number };

const defaultApplePusher: ApplePusher = ({ identity, pushTokens }) =>
  sendWalletPushes({ topic: identity.topic, certificatePem: identity.certificatePem, keyPem: identity.keyPem, pushTokens });
const defaultGooglePatcher: GooglePatcher = (input) => patchGoogleWalletResource(input);

type ClaimedRow = WalletPassSnapshot & {
  id: string;
  rsvpId: string | null;
  passId: string | null;
  contentVersion: string;
  deliveredVersion: string | null;
  changedAt: Date;
  refreshAttempts: number;
  googleIssued: boolean;
  lease: Date;
};

async function claimDue(now: Date, limit: number): Promise<ClaimedRow[]> {
  const lease = new Date(now.getTime() + LEASE_MS);
  return prisma.$queryRaw<ClaimedRow[]>(Prisma.sql`
    UPDATE "WalletPass" w SET "refreshAt" = ${sqlUtcTimestamp(lease)}
    FROM (
      SELECT "id" FROM "WalletPass"
      WHERE "refreshAt" <= ${sqlUtcTimestamp(now)}
      ORDER BY "refreshAt", "id"
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    ) due
    WHERE w."id" = due."id"
    RETURNING w."id", w."serialNumber", w."organisationId", w."rsvpId", w."passId", w."classKey", w."title",
      w."startsAt", w."endsAt", w."timeZone", w."contentVersion", w."deliveredVersion", w."changedAt",
      w."refreshAttempts", w."googleIssued", w."refreshAt" AS "lease"
  `);
}

type Plan = {
  row: ClaimedRow;
  /** Null: the organisation turned wallet passes off, so nothing is delivered. */
  content: WalletPassContent | null;
  status: WalletPassStatus;
  version: string;
  deliver: boolean;
  retry: boolean;
  gave: boolean;
};

/**
 * A recorded pass as it stands now, or null when its organisation turned
 * wallet passes off (nothing is delivered then). A pass whose ticket or
 * group pass is gone is shown as cancelled from its stored snapshot.
 */
export async function currentWalletPassState(row: WalletPassSnapshot & { rsvpId: string | null; passId: string | null }): Promise<{ content: WalletPassContent; status: WalletPassStatus } | null> {
  let state: WalletPassState | null = null;
  if (row.rsvpId) state = await ticketWalletState(row.rsvpId);
  else if (row.passId) state = await groupPassWalletState(row.passId);
  if (state) return state.organisationEnabled ? { content: state.content, status: state.status } : null;
  const organisation = await prisma.organisation.findUnique({ where: { id: row.organisationId }, select: { name: true, walletPassesEnabled: true } });
  if (!organisation?.walletPassesEnabled) return null;
  return { content: snapshotContent(row, organisation.name), status: "cancelled" };
}

/** Store a new version: what it shows, and a later changedAt. */
async function recordVersion(plan: Plan, now: Date) {
  const { row, content, version } = plan;
  if (!content || version === row.contentVersion) return;
  const changedAt = nextChangedAt(row.changedAt, now);
  const fromSource = Boolean(row.rsvpId || row.passId);
  await prisma.walletPass.update({
    where: { id: row.id },
    data: {
      contentVersion: version,
      changedAt,
      ...(fromSource
        ? { classKey: content.classKey, title: content.title.slice(0, 500), startsAt: content.startsAt, endsAt: content.endsAt, timeZone: content.timeZone }
        : {}),
    },
  });
  row.changedAt = changedAt;
}

/** Finish a row: clear the lease (unless a trigger marked it again meanwhile) or schedule a retry. */
async function finish(plan: Plan, now: Date) {
  const { row } = plan;
  const retry = plan.retry && row.refreshAttempts + 1 < WALLET_UPDATE_MAX_ATTEMPTS;
  if (plan.retry && !retry) plan.gave = true;
  const delivered = plan.content && !retry ? { deliveredVersion: plan.version } : {};
  const next = retry
    ? { refreshAt: new Date(now.getTime() + walletRetryDelayMs(row.refreshAttempts + 1)), refreshAttempts: row.refreshAttempts + 1 }
    : { refreshAt: null, refreshAttempts: 0 };
  const done = await prisma.walletPass.updateMany({ where: { id: row.id, refreshAt: row.lease }, data: { ...delivered, ...next } });
  // Marked again by a trigger while we worked: keep that mark, record only what was delivered.
  if (done.count === 0 && plan.content && !retry) await prisma.walletPass.updateMany({ where: { id: row.id }, data: delivered });
}

/**
 * One wallet update pass. Never throws for a single pass's failure; returns
 * counts only (no identifiers), like the other worker passes.
 */
export async function runWalletUpdates(options: WalletUpdateOptions = {}): Promise<WalletUpdateResult> {
  const result: WalletUpdateResult = { checked: 0, changed: 0, pushed: 0, patched: 0, failed: 0 };
  if (!(await isWalletLiveUpdatesEnabled())) return result;
  const clock = options.now ?? (() => new Date());
  const deadline = Date.now() + (options.budgetMs ?? WALLET_UPDATE_BUDGET_MS);
  const batchSize = options.batchSize ?? BATCH_SIZE;
  const applePusher = options.applePusher ?? defaultApplePusher;
  const googlePatcher = options.googlePatcher ?? defaultGooglePatcher;

  const settings = await prisma.instanceSetting.findUnique({
    where: { id: INSTANCE_SETTINGS_ID },
    select: {
      appleWalletPassTypeId: true, appleWalletTeamId: true, appleWalletKeysEncrypted: true, appleWalletCertExpiresAt: true,
      googleWalletIssuerId: true, googleWalletAccountEmail: true, googleWalletKeyEncrypted: true, walletLiveUpdatesEnabled: true,
    },
  });
  const available = availabilityOf(settings);
  let applePush: ApplePushIdentity | null | undefined;
  let google: GoogleWalletIdentity | null | undefined;
  const alerted = new Set<string>();
  const alert = (provider: "apple" | "google", reason: string) => {
    if (alerted.has(`${provider}:${reason}`)) return;
    alerted.add(`${provider}:${reason}`);
    logOpsError("[wallet] Could not update wallet passes.", {
      level: "error",
      source: "wallet",
      title: `Could not update ${provider === "apple" ? "Apple" : "Google"} Wallet passes`,
      context: { provider, reason },
    });
  };

  let gaveUp = 0;
  for (;;) {
    const now = clock();
    const rows = await claimDue(now, batchSize);
    if (rows.length === 0) break;
    const plans: Plan[] = [];
    for (const row of rows) {
      result.checked += 1;
      const state = await currentWalletPassState(row).catch(() => undefined);
      if (state === undefined) {
        plans.push({ row, content: null, status: "active", version: row.contentVersion, deliver: false, retry: true, gave: false });
        continue;
      }
      const version = state ? passStateVersion(state.content, state.status) : row.contentVersion;
      const plan: Plan = { row, content: state?.content ?? null, status: state?.status ?? "active", version, deliver: false, retry: false, gave: false };
      if (state) {
        if (version !== row.contentVersion) result.changed += 1;
        await recordVersion(plan, now);
        plan.deliver = version !== row.deliveredVersion;
      }
      plans.push(plan);
    }

    // Apple: one empty push to every registered device of each changed pass.
    const toPush = plans.filter((plan) => plan.deliver);
    if (toPush.length > 0 && available.apple) {
      const registrations = await prisma.walletDeviceRegistration.findMany({
        where: { walletPassId: { in: toPush.map((plan) => plan.row.id) } },
        select: { id: true, walletPassId: true, pushTokenEncrypted: true },
      });
      if (registrations.length > 0) {
        if (applePush === undefined) applePush = await loadAppleWallet().then((wallet) => wallet.push).catch(() => null);
        if (!applePush) {
          alert("apple", "credentials unreadable");
          for (const plan of toPush) if (registrations.some((registration) => registration.walletPassId === plan.row.id)) plan.retry = true;
        } else {
          const tokens = new Map<string, { id: string; walletPassId: string }[]>();
          const unreadable: string[] = [];
          for (const registration of registrations) {
            const token = decryptWalletPushToken(registration.pushTokenEncrypted);
            if (!token) {
              unreadable.push(registration.id);
              continue;
            }
            tokens.set(token, [...(tokens.get(token) ?? []), { id: registration.id, walletPassId: registration.walletPassId }]);
          }
          const { outcomes, reasons } = await applePusher({ identity: applePush, pushTokens: [...tokens.keys()] });
          const gone: string[] = [...unreadable];
          for (const [token, entries] of tokens) {
            const outcome = outcomes.get(token) ?? "retry";
            if (outcome === "sent") result.pushed += entries.length;
            if (outcome === "gone") gone.push(...entries.map((entry) => entry.id));
            if (outcome === "retry") for (const entry of entries) toPush.find((plan) => plan.row.id === entry.walletPassId)!.retry = true;
            if (outcome === "rejected") result.failed += entries.length;
          }
          if ([...outcomes.values()].includes("rejected")) alert("apple", reasons.has("ClientCertificate") ? "certificate refused" : "push refused");
          if (gone.length > 0) await prisma.walletDeviceRegistration.deleteMany({ where: { id: { in: gone } } });
        }
      }
    }

    // Google: patch each changed class once, then each object that was handed out.
    const toPatch = toPush.filter((plan) => plan.row.googleIssued && plan.content);
    if (toPatch.length > 0 && available.google) {
      if (google === undefined) google = await loadGoogleWallet().catch(() => null);
      if (!google) {
        alert("google", "credentials unreadable");
        for (const plan of toPatch) plan.retry = true;
      } else {
        const classOutcome = new Map<string, GooglePatchOutcome>();
        for (const plan of toPatch) {
          const content = plan.content!;
          const images = googlePassImages(content);
          const classId = googleClassId(google.issuerId, content, true);
          if (!classOutcome.has(classId)) {
            classOutcome.set(classId, await googlePatcher({ identity: google, resource: "eventTicketClass", id: classId, body: buildGoogleClass(content, google.issuerId, images, { live: true }) }));
          }
          const objectOutcome = await googlePatcher({
            identity: google,
            resource: "eventTicketObject",
            id: googleObjectId(google.issuerId, content, true),
            body: buildGoogleObject(content, google.issuerId, images, { live: true, status: plan.status }),
          });
          for (const outcome of [classOutcome.get(classId)!, objectOutcome]) {
            if (outcome === "retry") plan.retry = true;
            if (outcome === "rejected") {
              result.failed += 1;
              alert("google", "update refused");
            }
          }
          if (objectOutcome === "ok") result.patched += 1;
        }
      }
    }

    for (const plan of plans) {
      await finish(plan, now).catch(() => undefined);
      if (plan.gave) {
        result.failed += 1;
        gaveUp += 1;
      }
    }
    if (rows.length < batchSize || Date.now() >= deadline) break;
  }
  if (gaveUp > 0) {
    logOpsError("[wallet] Gave up updating some wallet passes.", {
      level: "warning",
      source: "wallet",
      title: "Some wallet pass updates could not be delivered",
      context: { passes: gaveUp, attempts: WALLET_UPDATE_MAX_ATTEMPTS },
    });
  }
  return result;
}
