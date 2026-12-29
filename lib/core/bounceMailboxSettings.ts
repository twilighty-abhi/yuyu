import "server-only";

import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { encryptInstanceConfigSecret } from "@/lib/instanceConfigSecrets";
import { emailKeysConfigured } from "@/lib/email/emailKey";
import { BOUNCE_ADDRESS_LOCAL_MAX, parseBounceAddress } from "@/lib/email/verp";
import { defaultBounceImapPort } from "@/lib/email/bounceMailboxSettings";

/*
 * Saving the bounce mailbox settings (docs/EMAIL_BOUNCES.md, source 2) from
 * Super admin → Email. The Server Action (app/actions/email-bounce-mailbox.ts)
 * checks the super-admin step-up, the rate limit and audits; this validates
 * and writes. The IMAP password is write-only: a blank field keeps the saved
 * one, but only while the host, port, TLS mode and user stay the same, so a
 * changed form can never send the saved password to another server.
 */

const optionalText = (max: number) => z.string().trim().max(max).optional().transform((value) => value || undefined);

export const bounceMailboxSettingsSchema = z.object({
  enabled: z.boolean(),
  address: optionalText(254).refine((value) => !value || parseBounceAddress(value) !== null, `Enter the bounce address as name@domain, with at most ${BOUNCE_ADDRESS_LOCAL_MAX} characters before the @ and no "+".`),
  host: optionalText(253).refine((value) => !value || /^[A-Za-z0-9.-]+$/.test(value), "Enter the IMAP host name only, without a scheme, port, path or credentials."),
  port: z.preprocess((value) => (value === "" || value === null ? undefined : value), z.coerce.number({ message: "Enter the port as a number." }).int().min(1, "Enter a port from 1 to 65535.").max(65535, "Enter a port from 1 to 65535.").optional()),
  secure: z.boolean(),
  user: optionalText(320),
  password: z.string().max(1024).optional(),
  folder: optionalText(200).refine((value) => !value || !/[\u0000-\u001f\u007f]/.test(value), "Enter the folder name on one line."),
  deleteReports: z.boolean(),
}).strict().superRefine((value, ctx) => {
  if (!value.enabled) return;
  if (!value.address) ctx.addIssue({ code: "custom", path: ["address"], message: "Enter the bounce address before turning the bounce mailbox on." });
  if (!value.host) ctx.addIssue({ code: "custom", path: ["host"], message: "Enter the IMAP host before turning the bounce mailbox on." });
  if (!value.user) ctx.addIssue({ code: "custom", path: ["user"], message: "Enter the IMAP username before turning the bounce mailbox on." });
});

export type BounceMailboxSettingsInput = z.infer<typeof bounceMailboxSettingsSchema>;

export const BOUNCE_PASSWORD_REENTRY_ERROR = "Enter the IMAP password again. The saved password is kept only while the host, port, TLS setting and username stay the same.";

type Destination = { host: string | null; port: number | null; secure: boolean; user: string | null };

/** Where the password is sent and for which account; an empty port means the default for the TLS mode. */
function destinationKey(value: Destination) {
  const host = value.host?.trim().toLowerCase() || null;
  return JSON.stringify([host, host ? value.port ?? defaultBounceImapPort(value.secure) : null, host ? value.secure : null, value.user?.trim() || null]);
}

export type SaveBounceMailboxResult =
  | { ok: true; audit: { enabled: boolean; passwordChanged: boolean; serverChanged: boolean; addressChanged: boolean; deleteReports: boolean } }
  | { ok: false; error: string };

export async function saveBounceMailboxSettings(value: BounceMailboxSettingsInput): Promise<SaveBounceMailboxResult> {
  if (value.enabled && !emailKeysConfigured()) return { ok: false, error: "The bounce mailbox needs MFA_ENCRYPTION_KEY on this server." };
  const password = value.password || undefined;
  const existing = await prisma.instanceSetting.findUnique({
    where: { id: INSTANCE_SETTINGS_ID },
    select: { bounceMailboxAddress: true, bounceImapHost: true, bounceImapPort: true, bounceImapSecure: true, bounceImapUser: true, bounceImapPasswordEncrypted: true },
  });
  const address = value.address ? `${parseBounceAddress(value.address)!.local}@${parseBounceAddress(value.address)!.domain}` : null;
  const next: Destination = { host: value.host?.toLowerCase() ?? null, port: value.host ? value.port ?? null : null, secure: value.secure, user: value.user ?? null };
  const previous: Destination = existing
    ? { host: existing.bounceImapHost, port: existing.bounceImapPort, secure: existing.bounceImapSecure, user: existing.bounceImapUser }
    : { host: null, port: null, secure: true, user: null };
  const serverChanged = destinationKey(previous) !== destinationKey(next);
  // A password belongs to a host and a user; without both there is nothing to keep it for.
  const keepsPassword = Boolean(next.host && next.user);
  if (keepsPassword && !password && existing?.bounceImapPasswordEncrypted && serverChanged) return { ok: false, error: BOUNCE_PASSWORD_REENTRY_ERROR };
  const hasPassword = keepsPassword && (Boolean(password) || Boolean(existing?.bounceImapPasswordEncrypted));
  if (value.enabled && !hasPassword) return { ok: false, error: "Enter the IMAP password before turning the bounce mailbox on." };

  const passwordUpdate = !keepsPassword
    ? { bounceImapPasswordEncrypted: null }
    : password ? { bounceImapPasswordEncrypted: encryptInstanceConfigSecret(password, "bounceImapPassword") } : {};
  const data = {
    bounceMailboxEnabled: value.enabled,
    bounceMailboxAddress: address,
    bounceImapHost: next.host,
    bounceImapPort: next.port,
    bounceImapSecure: value.secure,
    bounceImapUser: next.user,
    bounceImapFolder: value.folder ?? null,
    bounceMailboxDeleteReports: value.deleteReports,
  };
  await prisma.instanceSetting.upsert({
    where: { id: INSTANCE_SETTINGS_ID },
    // PostgreSQL checks the CHECKs on the insert row before it sees the
    // conflict, so the insert row carries the password that will be kept.
    create: { id: INSTANCE_SETTINGS_ID, ...data, bounceImapPasswordEncrypted: existing?.bounceImapPasswordEncrypted ?? null, ...passwordUpdate },
    update: { ...data, ...passwordUpdate },
  });
  return {
    ok: true,
    audit: {
      enabled: value.enabled,
      passwordChanged: Boolean(password) && keepsPassword,
      serverChanged,
      addressChanged: (existing?.bounceMailboxAddress ?? null) !== address,
      deleteReports: value.deleteReports,
    },
  };
}
