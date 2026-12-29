import "server-only";

import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { encryptInstanceConfigSecret } from "@/lib/instanceConfigSecrets";
import {
  GOOGLE_ISSUER_ID_ERROR,
  isGoogleIssuerId,
  parseAppleWalletCredentials,
  parseGoogleWalletCredentials,
  type AppleWalletCredentialInput,
} from "@/lib/wallet/credentials";

/*
 * Saving and removing wallet credentials (docs/WALLET_PASSES.md). The caller
 * (app/actions/wallet-settings.ts) has already checked super-admin MFA, the
 * rate limit and the input shape. Signing material is encrypted with the
 * domain-separated instance key before it is written; the results carry only
 * non-secret identifiers for the audit log.
 */

export type WalletSaveResult<T> = { ok: true; audit: T } | { ok: false; error: string };

export async function saveAppleWalletSettings(input: AppleWalletCredentialInput): Promise<WalletSaveResult<{ passTypeId: string; teamId: string; expiresAt: string }>> {
  const parsed = parseAppleWalletCredentials(input);
  if (!parsed.ok) return parsed;
  const { passTypeId, teamId, certificatePem, keyPem, wwdrPem, expiresAt } = parsed.value;
  const data = {
    appleWalletPassTypeId: passTypeId,
    appleWalletTeamId: teamId,
    appleWalletKeysEncrypted: encryptInstanceConfigSecret(JSON.stringify({ certificatePem, keyPem, wwdrPem }), "appleWalletKeys"),
    appleWalletCertExpiresAt: expiresAt,
  };
  await prisma.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID, ...data }, update: data });
  return { ok: true, audit: { passTypeId, teamId, expiresAt: expiresAt.toISOString() } };
}

export async function removeAppleWalletSettings(): Promise<void> {
  await prisma.instanceSetting.updateMany({
    where: { id: INSTANCE_SETTINGS_ID },
    data: { appleWalletPassTypeId: null, appleWalletTeamId: null, appleWalletKeysEncrypted: null, appleWalletCertExpiresAt: null },
  });
}

/**
 * Saves the issuer ID, and the service account when one is given. Without a
 * new key file the saved one is kept, so the issuer ID can be corrected alone.
 */
export async function saveGoogleWalletSettings(input: { issuerId: string; serviceAccountJson?: string }): Promise<WalletSaveResult<{ issuerId: string; serviceAccountChanged: boolean }>> {
  const json = input.serviceAccountJson?.trim() ?? "";
  if (!json) {
    const issuerId = input.issuerId.trim();
    const existing = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { googleWalletKeyEncrypted: true } });
    if (!existing?.googleWalletKeyEncrypted) return { ok: false, error: "Paste the service account key file (JSON)." };
    if (!isGoogleIssuerId(issuerId)) return { ok: false, error: GOOGLE_ISSUER_ID_ERROR };
    await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { googleWalletIssuerId: issuerId } });
    return { ok: true, audit: { issuerId, serviceAccountChanged: false } };
  }
  const parsed = parseGoogleWalletCredentials({ issuerId: input.issuerId, serviceAccountJson: json });
  if (!parsed.ok) return parsed;
  const { issuerId, clientEmail, privateKey } = parsed.value;
  const data = {
    googleWalletIssuerId: issuerId,
    googleWalletAccountEmail: clientEmail,
    googleWalletKeyEncrypted: encryptInstanceConfigSecret(JSON.stringify({ clientEmail, privateKey }), "googleWalletKey"),
  };
  await prisma.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID, ...data }, update: data });
  return { ok: true, audit: { issuerId, serviceAccountChanged: true } };
}

export async function removeGoogleWalletSettings(): Promise<void> {
  await prisma.instanceSetting.updateMany({
    where: { id: INSTANCE_SETTINGS_ID },
    data: { googleWalletIssuerId: null, googleWalletAccountEmail: null, googleWalletKeyEncrypted: null },
  });
}

/**
 * The live-updates switch (docs/WALLET_PASSES.md, "Live updates"). Turning it
 * off stops new live passes, the web service and the worker; rows already
 * recorded stay until their event has ended, so turning it back on resumes.
 */
export async function setWalletLiveUpdates(enabled: boolean): Promise<void> {
  await prisma.instanceSetting.upsert({
    where: { id: INSTANCE_SETTINGS_ID },
    create: { id: INSTANCE_SETTINGS_ID, walletLiveUpdatesEnabled: enabled },
    update: { walletLiveUpdatesEnabled: enabled },
  });
}
