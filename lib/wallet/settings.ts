import "server-only";

import crypto from "node:crypto";
import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { decryptInstanceConfigSecret } from "@/lib/instanceConfigSecrets";
import { readAppleKeyBundle, readGoogleKeyBundle } from "@/lib/wallet/credentials";
import type { CmsSigner } from "@/lib/wallet/cms";
import type { AppleWalletIdentity } from "@/lib/wallet/apple";
import type { GoogleWalletIdentity } from "@/lib/wallet/google";

/*
 * Wallet credentials saved in Super admin → Settings (docs/WALLET_PASSES.md).
 * Read at request time, so every replica applies a change at once. The
 * signing material is decrypted only to sign a pass and never returned to a
 * browser, logged or audited.
 */

export type WalletAvailability = { apple: boolean; google: boolean };

const SELECT = {
  appleWalletPassTypeId: true,
  appleWalletTeamId: true,
  appleWalletKeysEncrypted: true,
  appleWalletCertExpiresAt: true,
  googleWalletIssuerId: true,
  googleWalletAccountEmail: true,
  googleWalletKeyEncrypted: true,
} as const;

type WalletRow = {
  appleWalletPassTypeId: string | null;
  appleWalletTeamId: string | null;
  appleWalletKeysEncrypted: string | null;
  appleWalletCertExpiresAt: Date | null;
  googleWalletIssuerId: string | null;
  googleWalletAccountEmail: string | null;
  googleWalletKeyEncrypted: string | null;
};

async function loadRow(): Promise<WalletRow | null> {
  return prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: SELECT });
}

/** Which buttons to show: a provider needs a complete, unexpired set. */
export function availabilityOf(row: WalletRow | null, now = new Date()): WalletAvailability {
  return {
    apple: Boolean(
      row?.appleWalletPassTypeId && row.appleWalletTeamId && row.appleWalletKeysEncrypted
        && row.appleWalletCertExpiresAt && row.appleWalletCertExpiresAt > now,
    ),
    google: Boolean(row?.googleWalletIssuerId && row.googleWalletKeyEncrypted),
  };
}

export async function getWalletAvailability(): Promise<WalletAvailability> {
  return availabilityOf(await loadRow());
}

const NONE: WalletAvailability = { apple: false, google: false };

/**
 * The buttons for one organisation's tickets: none unless the organisation
 * turned wallet passes on (Organisation.walletPassesEnabled) and the
 * instance holds the provider's credentials.
 */
export async function getOrganisationWalletAvailability(organisationId: string | null | undefined): Promise<WalletAvailability> {
  if (!organisationId) return NONE;
  const organisation = await prisma.organisation.findUnique({ where: { id: organisationId }, select: { walletPassesEnabled: true } });
  if (!organisation?.walletPassesEnabled) return NONE;
  return getWalletAvailability();
}

/** Thrown when saved wallet material cannot be read (a changed key, a corrupt row). */
export class WalletUnavailableError extends Error {
  override name = "WalletUnavailableError";

  constructor(readonly reason: "not-configured" | "unreadable") {
    super(reason === "not-configured" ? "This wallet is not configured." : "The saved wallet credentials cannot be read.");
  }
}

export async function loadAppleWallet(): Promise<{ identity: AppleWalletIdentity; signer: CmsSigner }> {
  const row = await loadRow();
  if (!availabilityOf(row).apple) throw new WalletUnavailableError("not-configured");
  let bundle: ReturnType<typeof readAppleKeyBundle>;
  try {
    bundle = readAppleKeyBundle(decryptInstanceConfigSecret(row!.appleWalletKeysEncrypted!));
  } catch {
    bundle = null;
  }
  if (!bundle) throw new WalletUnavailableError("unreadable");
  try {
    return {
      identity: { passTypeId: row!.appleWalletPassTypeId!, teamId: row!.appleWalletTeamId! },
      signer: {
        certificate: Buffer.from(new crypto.X509Certificate(bundle.certificatePem).raw),
        chain: [Buffer.from(new crypto.X509Certificate(bundle.wwdrPem).raw)],
        privateKey: crypto.createPrivateKey(bundle.keyPem),
      },
    };
  } catch {
    throw new WalletUnavailableError("unreadable");
  }
}

export async function loadGoogleWallet(): Promise<GoogleWalletIdentity> {
  const row = await loadRow();
  if (!availabilityOf(row).google) throw new WalletUnavailableError("not-configured");
  let bundle: ReturnType<typeof readGoogleKeyBundle>;
  try {
    bundle = readGoogleKeyBundle(decryptInstanceConfigSecret(row!.googleWalletKeyEncrypted!));
  } catch {
    bundle = null;
  }
  if (!bundle) throw new WalletUnavailableError("unreadable");
  return { issuerId: row!.googleWalletIssuerId!, clientEmail: bundle.clientEmail, privateKey: bundle.privateKey };
}

/** Secret-free status for the super-admin settings page. */
export type WalletSettingsStatus = {
  apple: { configured: boolean; passTypeId: string | null; teamId: string | null; expiresAt: Date | null; expired: boolean; unreadable: boolean };
  google: { configured: boolean; issuerId: string | null; serviceAccountEmail: string | null; unreadable: boolean };
};

function readable(encrypted: string | null): boolean {
  if (!encrypted) return false;
  try {
    decryptInstanceConfigSecret(encrypted);
    return true;
  } catch {
    return false;
  }
}

export async function getWalletSettingsStatus(now = new Date()): Promise<WalletSettingsStatus> {
  const row = await loadRow();
  const appleSaved = Boolean(row?.appleWalletKeysEncrypted);
  const googleSaved = Boolean(row?.googleWalletKeyEncrypted);
  return {
    apple: {
      configured: appleSaved,
      passTypeId: row?.appleWalletPassTypeId ?? null,
      teamId: row?.appleWalletTeamId ?? null,
      expiresAt: row?.appleWalletCertExpiresAt ?? null,
      expired: Boolean(row?.appleWalletCertExpiresAt && row.appleWalletCertExpiresAt <= now),
      unreadable: appleSaved && !readable(row!.appleWalletKeysEncrypted),
    },
    google: {
      configured: googleSaved,
      issuerId: row?.googleWalletIssuerId ?? null,
      serviceAccountEmail: row?.googleWalletAccountEmail ?? null,
      unreadable: googleSaved && !readable(row!.googleWalletKeyEncrypted),
    },
  };
}
