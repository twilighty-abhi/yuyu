import "server-only";

import crypto from "crypto";
import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { decryptInstanceConfigSecret } from "@/lib/instanceConfigSecrets";
import { emailKeysConfigured } from "@/lib/email/emailKey";
import { parseBounceAddress, type BounceAddress } from "@/lib/email/verp";

/*
 * The bounce mailbox settings (docs/EMAIL_BOUNCES.md, source 2), saved by the
 * super-admin on the Email page and read fresh at use, so a change applies on
 * the next send or poll on every replica. The IMAP password is write-only:
 * it is decrypted only to log in, and the status shown in the browser says
 * whether one is saved, never what it is.
 */

export const DEFAULT_BOUNCE_IMAP_FOLDER = "INBOX";
export const BOUNCE_MAILBOX_STATE_ID = "global";

export function defaultBounceImapPort(secure: boolean) {
  return secure ? 993 : 143;
}

const SETTINGS_SELECT = {
  bounceMailboxEnabled: true,
  bounceMailboxAddress: true,
  bounceImapHost: true,
  bounceImapPort: true,
  bounceImapSecure: true,
  bounceImapUser: true,
  bounceImapPasswordEncrypted: true,
  bounceImapFolder: true,
  bounceMailboxDeleteReports: true,
} as const;

type SettingsRow = {
  bounceMailboxEnabled: boolean;
  bounceMailboxAddress: string | null;
  bounceImapHost: string | null;
  bounceImapPort: number | null;
  bounceImapSecure: boolean;
  bounceImapUser: string | null;
  bounceImapPasswordEncrypted: string | null;
  bounceImapFolder: string | null;
  bounceMailboxDeleteReports: boolean;
};

async function loadRow(): Promise<SettingsRow | null> {
  return prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: SETTINGS_SELECT });
}

/** The bounce address to build VERP envelope senders from, or null while the mailbox is off (or keys cannot be made). */
export async function getBounceEnvelopeAddress(): Promise<BounceAddress | null> {
  if (!emailKeysConfigured()) return null;
  const row = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { bounceMailboxEnabled: true, bounceMailboxAddress: true } });
  if (!row?.bounceMailboxEnabled || !row.bounceMailboxAddress) return null;
  return parseBounceAddress(row.bounceMailboxAddress);
}

export type BounceMailboxConfig = {
  address: BounceAddress;
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  folder: string;
  deleteReports: boolean;
};

/** Where the poll reads from: a change of any of these starts the poll's position over. */
export function bounceMailboxKey(config: Pick<BounceMailboxConfig, "host" | "port" | "user" | "folder">): string {
  return crypto.createHash("sha256").update(JSON.stringify([config.host.toLowerCase(), config.port, config.user, config.folder])).digest("hex");
}

/**
 * The full configuration for a poll, with the decrypted password, or null
 * while the mailbox is off or incomplete. Throws InstanceSecretUnreadableError
 * when the saved password cannot be decrypted with this replica's key.
 */
export async function getBounceMailboxConfig(): Promise<BounceMailboxConfig | null> {
  if (!emailKeysConfigured()) return null;
  const row = await loadRow();
  if (!row?.bounceMailboxEnabled) return null;
  const address = row.bounceMailboxAddress ? parseBounceAddress(row.bounceMailboxAddress) : null;
  const host = row.bounceImapHost?.trim();
  const user = row.bounceImapUser?.trim();
  if (!address || !host || !user || !row.bounceImapPasswordEncrypted) return null;
  return {
    address,
    host,
    port: row.bounceImapPort ?? defaultBounceImapPort(row.bounceImapSecure),
    secure: row.bounceImapSecure,
    user,
    password: decryptInstanceConfigSecret(row.bounceImapPasswordEncrypted, "bounceImapPassword"),
    folder: row.bounceImapFolder?.trim() || DEFAULT_BOUNCE_IMAP_FOLDER,
    deleteReports: row.bounceMailboxDeleteReports,
  };
}

/** Secret-free description for the super-admin Email page. */
export type BounceMailboxStatus = {
  enabled: boolean;
  address: string | null;
  host: string | null;
  port: number | null;
  secure: boolean;
  user: string | null;
  hasPassword: boolean;
  /** A saved password exists but cannot be decrypted with this replica's key. */
  passwordUnreadable: boolean;
  folder: string | null;
  deleteReports: boolean;
  /** MFA_ENCRYPTION_KEY is set, so VERP macs and email keys can be made. */
  keysConfigured: boolean;
  poll: {
    lastPolledAt: Date | null;
    lastSuccessAt: Date | null;
    lastErrorAt: Date | null;
    lastError: string | null;
    lastRead: number;
    lastRecorded: number;
  } | null;
};

function readable(encrypted: string | null) {
  if (!encrypted) return false;
  try {
    decryptInstanceConfigSecret(encrypted, "bounceImapPassword");
    return true;
  } catch {
    return false;
  }
}

export async function getBounceMailboxStatus(): Promise<BounceMailboxStatus> {
  const [row, state] = await Promise.all([
    loadRow(),
    prisma.emailBounceMailboxState.findUnique({
      where: { id: BOUNCE_MAILBOX_STATE_ID },
      select: { lastPolledAt: true, lastSuccessAt: true, lastErrorAt: true, lastError: true, lastRead: true, lastRecorded: true },
    }),
  ]);
  return {
    enabled: row?.bounceMailboxEnabled ?? false,
    address: row?.bounceMailboxAddress ?? null,
    host: row?.bounceImapHost ?? null,
    port: row?.bounceImapPort ?? null,
    secure: row?.bounceImapSecure ?? true,
    user: row?.bounceImapUser ?? null,
    hasPassword: Boolean(row?.bounceImapPasswordEncrypted),
    passwordUnreadable: Boolean(row?.bounceImapPasswordEncrypted) && !readable(row!.bounceImapPasswordEncrypted),
    folder: row?.bounceImapFolder ?? null,
    deleteReports: row?.bounceMailboxDeleteReports ?? true,
    keysConfigured: emailKeysConfigured(),
    poll: state,
  };
}
