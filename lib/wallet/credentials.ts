import crypto from "node:crypto";

/*
 * Checks for the wallet credentials a super-admin saves (docs/WALLET_PASSES.md).
 * Pure apart from Node's crypto: no database, no network. Error messages
 * never repeat any part of a key, certificate or service account file.
 */

export const PEM_MAX_LENGTH = 20_000;
export const SERVICE_ACCOUNT_MAX_LENGTH = 20_000;
const PASS_TYPE_ID = /^pass\.[A-Za-z0-9][A-Za-z0-9.-]{0,200}$/;
const TEAM_ID = /^[A-Z0-9]{10}$/;
const ISSUER_ID = /^\d{6,25}$/;
export const GOOGLE_ISSUER_ID_ERROR = "Enter the numeric issuer ID from the Google Pay & Wallet Console.";

export function isGoogleIssuerId(value: string): boolean {
  return ISSUER_ID.test(value.trim());
}

export type AppleWalletCredentialInput = {
  passTypeId: string;
  teamId: string;
  certificatePem: string;
  keyPem: string;
  keyPassphrase?: string;
  wwdrPem: string;
};

export type AppleWalletCredentials = {
  passTypeId: string;
  teamId: string;
  certificatePem: string;
  /** Unencrypted PKCS #8: the passphrase is used once and not kept. */
  keyPem: string;
  wwdrPem: string;
  expiresAt: Date;
};

export type GoogleWalletCredentials = { issuerId: string; clientEmail: string; privateKey: string };

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

function certificate(pem: string): crypto.X509Certificate | null {
  if (!pem.includes("-----BEGIN CERTIFICATE-----")) return null;
  try {
    return new crypto.X509Certificate(pem);
  } catch {
    return null;
  }
}

/** Values of one attribute in a certificate subject such as "UID=pass.x\nOU=ABCDE12345". */
function subjectValues(subject: string, attribute: string): string[] {
  return subject
    .split("\n")
    .map((line) => line.split("="))
    .filter(([name]) => name?.trim().toUpperCase() === attribute)
    .map(([, ...rest]) => rest.join("=").trim());
}

export function parseAppleWalletCredentials(input: AppleWalletCredentialInput, now = new Date()): Result<AppleWalletCredentials> {
  const passTypeId = input.passTypeId.trim();
  const teamId = input.teamId.trim().toUpperCase();
  if (!PASS_TYPE_ID.test(passTypeId)) return { ok: false, error: "Enter the pass type ID as it appears in your Apple developer account, for example pass.org.example.events." };
  if (!TEAM_ID.test(teamId)) return { ok: false, error: "Enter the 10-character team ID from your Apple developer account." };
  if (!input.certificatePem.trim() || !input.keyPem.trim() || !input.wwdrPem.trim()) return { ok: false, error: "Enter the pass certificate, its private key and the Apple WWDR certificate." };
  if ([input.certificatePem, input.keyPem, input.wwdrPem].some((value) => value.length > PEM_MAX_LENGTH)) return { ok: false, error: "A certificate or key is too long. Paste a single PEM block for each." };

  const signer = certificate(input.certificatePem.trim());
  if (!signer) return { ok: false, error: "The pass certificate isn't a PEM certificate (it starts with BEGIN CERTIFICATE)." };
  const wwdr = certificate(input.wwdrPem.trim());
  if (!wwdr) return { ok: false, error: "The WWDR certificate isn't a PEM certificate (it starts with BEGIN CERTIFICATE)." };

  let key: crypto.KeyObject;
  try {
    key = crypto.createPrivateKey({ key: input.keyPem.trim(), format: "pem", ...(input.keyPassphrase ? { passphrase: input.keyPassphrase } : {}) });
  } catch {
    return { ok: false, error: "The private key could not be read. Check the PEM and its passphrase." };
  }
  if (key.asymmetricKeyType !== "rsa" && key.asymmetricKeyType !== "ec") return { ok: false, error: "The private key must be an RSA or EC key." };
  if (!signer.checkPrivateKey(key)) return { ok: false, error: "The private key doesn't belong to the pass certificate." };
  if (!signer.checkIssued(wwdr)) return { ok: false, error: "The pass certificate wasn't issued by this WWDR certificate. Download the matching Apple WWDR intermediate." };

  const expiresAt = new Date(signer.validTo);
  if (Number.isNaN(expiresAt.getTime()) || expiresAt <= now) return { ok: false, error: "The pass certificate has expired. Create a new one in your Apple developer account." };
  if (new Date(signer.validFrom) > now) return { ok: false, error: "The pass certificate isn't valid yet." };
  if (new Date(wwdr.validTo) <= now) return { ok: false, error: "The WWDR certificate has expired. Download the current one from Apple." };

  // Apple's pass certificates name the pass type (UID) and team (OU).
  const uids = subjectValues(signer.subject, "UID");
  if (uids.length > 0 && !uids.includes(passTypeId)) return { ok: false, error: "The pass certificate is for a different pass type ID." };
  const units = subjectValues(signer.subject, "OU");
  if (units.length > 0 && !units.includes(teamId)) return { ok: false, error: "The pass certificate is for a different team ID." };

  return {
    ok: true,
    value: {
      passTypeId,
      teamId,
      certificatePem: signer.toString(),
      keyPem: key.export({ type: "pkcs8", format: "pem" }).toString(),
      wwdrPem: wwdr.toString(),
      expiresAt,
    },
  };
}

export function parseGoogleWalletCredentials(input: { issuerId: string; serviceAccountJson: string }): Result<GoogleWalletCredentials> {
  const issuerId = input.issuerId.trim();
  if (!ISSUER_ID.test(issuerId)) return { ok: false, error: GOOGLE_ISSUER_ID_ERROR };
  const raw = input.serviceAccountJson.trim();
  if (!raw) return { ok: false, error: "Paste the service account key file (JSON)." };
  if (raw.length > SERVICE_ACCOUNT_MAX_LENGTH) return { ok: false, error: "The service account key file is too long." };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "The service account key file isn't valid JSON." };
  }
  const record = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  const clientEmail = typeof record?.client_email === "string" ? record.client_email.trim() : "";
  const privateKey = typeof record?.private_key === "string" ? record.private_key : "";
  if (record?.type !== "service_account" || !clientEmail || !privateKey) return { ok: false, error: "This isn't a service account key file. Create a JSON key for the service account in Google Cloud." };
  if (!/^[^\s@]{1,200}@[A-Za-z0-9.-]{1,200}$/.test(clientEmail)) return { ok: false, error: "The service account address in the key file isn't valid." };
  let key: crypto.KeyObject;
  try {
    key = crypto.createPrivateKey({ key: privateKey, format: "pem" });
  } catch {
    return { ok: false, error: "The private key in the service account file could not be read." };
  }
  if (key.asymmetricKeyType !== "rsa") return { ok: false, error: "The service account key must be an RSA key." };
  return { ok: true, value: { issuerId, clientEmail, privateKey: key.export({ type: "pkcs8", format: "pem" }).toString() } };
}

/** The stored JSON of decrypted Apple material, checked before use. */
export function readAppleKeyBundle(json: string): { certificatePem: string; keyPem: string; wwdrPem: string } | null {
  try {
    const value = JSON.parse(json) as Record<string, unknown>;
    if (typeof value.certificatePem !== "string" || typeof value.keyPem !== "string" || typeof value.wwdrPem !== "string") return null;
    return { certificatePem: value.certificatePem, keyPem: value.keyPem, wwdrPem: value.wwdrPem };
  } catch {
    return null;
  }
}

export function readGoogleKeyBundle(json: string): { clientEmail: string; privateKey: string } | null {
  try {
    const value = JSON.parse(json) as Record<string, unknown>;
    if (typeof value.clientEmail !== "string" || typeof value.privateKey !== "string") return null;
    return { clientEmail: value.clientEmail, privateKey: value.privateKey };
  } catch {
    return null;
  }
}
