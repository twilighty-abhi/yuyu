"use server";

import { revalidatePath } from "next/cache";
import { requireSuperAdminMfa } from "@/lib/permissions";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { bounceMailboxSettingsSchema, saveBounceMailboxSettings as saveSettings } from "@/lib/core/bounceMailboxSettings";
import { pollBounceMailbox, type BounceMailboxErrorCategory } from "@/lib/email/bounceMailbox";
import type { ActionResult } from "./org";

/*
 * Super admin → Email → Bounce mailbox (docs/EMAIL_BOUNCES.md, source 2).
 * Both actions need the fresh super-admin step-up (checked first, outside any
 * try, so its redirect is not swallowed) and the per-admin rate limit. The
 * IMAP password is write-only: it is never returned, and audits record only
 * whether it changed. A check reports counts and a fixed error category,
 * never the server's reply or anything from a message.
 */

const RATE_LIMITED = "Too many requests. Try again shortly.";

export async function saveBounceMailboxSettings(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: RATE_LIMITED };
  const parsed = bounceMailboxSettingsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid bounce mailbox settings." };
  let result: Awaited<ReturnType<typeof saveSettings>>;
  try {
    result = await saveSettings(parsed.data);
  } catch {
    return { ok: false, error: "Could not save the bounce mailbox settings. Try again." };
  }
  if (!result.ok) return result;
  await recordAuditEvent({
    action: "BOUNCE_MAILBOX_SETTINGS_UPDATED",
    actorUserId: session.user.id,
    targetType: "InstanceSetting",
    targetId: INSTANCE_SETTINGS_ID,
    metadata: result.audit,
  });
  revalidatePath("/super-admin/email");
  return { ok: true };
}

const CHECK_ERRORS: Record<BounceMailboxErrorCategory, string> = {
  auth: "The IMAP server rejected the username or password.",
  tls: "The TLS connection to the IMAP server failed. Check the port and TLS setting.",
  connection: "Could not connect to the IMAP server. Check the host, port and TLS setting.",
  mailbox: "The folder does not exist on the IMAP server.",
  password_unreadable: "The saved IMAP password cannot be decrypted with this server's MFA_ENCRYPTION_KEY. Enter it again.",
  other: "The IMAP server did not answer as expected.",
};

export type BounceMailboxCheckResult = { read: number; recorded: number };

/** Reads the bounce mailbox now (the scheduler does it every minute) and says what happened. */
export async function checkBounceMailboxNow(): Promise<ActionResult<BounceMailboxCheckResult>> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: RATE_LIMITED };
  const result = await pollBounceMailbox({ force: true });
  await recordAuditEvent({
    action: "BOUNCE_MAILBOX_CHECKED",
    actorUserId: session.user.id,
    targetType: "InstanceSetting",
    targetId: INSTANCE_SETTINGS_ID,
    metadata: {
      status: result.status,
      read: result.status === "ok" ? result.read : null,
      recorded: result.status === "ok" ? result.recorded : null,
      error: result.status === "error" ? result.error : null,
    },
  });
  revalidatePath("/super-admin/email");
  if (result.status === "disabled") return { ok: false, error: "Turn the bounce mailbox on and save its settings first." };
  if (result.status === "skipped") return { ok: false, error: "The mailbox is being read right now. Try again in a minute." };
  if (result.status === "error") return { ok: false, error: CHECK_ERRORS[result.error] };
  return { ok: true, data: { read: result.read, recorded: result.recorded } };
}
