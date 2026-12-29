"use server";

import { z } from "@/lib/zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID, isValidSenderAddress } from "@/lib/instanceSettings";
import { assertEmailAccepted, bounceTestEnvelope, clearVerpSenderRefusal, EmailRecipientRejectedError, EmailTransportUnavailableError, getEmailTransport, isEnvelopeSenderRefusal } from "@/lib/email/transporter";
import { describeOperationalError } from "@/lib/redactSensitiveText";
import { requireSuperAdminMfa } from "@/lib/permissions";
import { recordAuditEvent } from "@/lib/audit";
import { decryptInstanceConfigSecret, encryptInstanceConfigSecret, InstanceSecretUnreadableError } from "@/lib/instanceConfigSecrets";
import { invalidateOpsAlertSettings, reportOpsAlert, sendOpsWebhookTestMessage } from "@/lib/opsAlerts";
import { checkOpsWebhookUrl } from "@/lib/opsWebhookTransport";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { MAX_EMAIL_SEND_RATE_PER_MINUTE, MIN_EMAIL_SEND_RATE_PER_MINUTE } from "@/lib/email/sendRate";
import {
  HOSTING_CREDIT_DESCRIPTION_MAX,
  HOSTING_CREDIT_NAME_MAX,
  HOSTING_CREDIT_URL_MAX,
  isCustomHostingProviderName,
  isPlainHostingCreditText,
  parseHostingCreditUrl,
} from "@/lib/hostingCredit";
import { invalidateHostingCredit } from "@/lib/hostingCreditSettings";
import {
  PRIVACY_CHILDREN_TEXT_MAX,
  PRIVACY_CONTACT_EMAIL_MAX,
  PRIVACY_OPERATOR_NAME_MAX,
  isPlainPrivacyName,
  isPlainPrivacyText,
  parsePrivacyContactEmail,
} from "@/lib/privacyPolicy";
import { invalidatePrivacyPolicy } from "@/lib/privacySettings";
import { invalidatePageAnalyticsCache } from "@/lib/pageAnalytics/record";
import type { ActionResult } from "./org";

const signupSettingSchema = z.object({ allowNewUserSignups: z.boolean() });
const pageAnalyticsSettingSchema = z.object({ pageAnalyticsEnabled: z.boolean() }).strict();

const optionalText = (max: number) => z.string().trim().max(max).optional().transform((value) => value || undefined);
const optionalNumber = (min: number, max: number) => z.preprocess(
  (value) => (value === "" || value === null ? undefined : value),
  z.coerce.number().int().min(min).max(max).optional(),
);

const serviceSettingsSchema = z.object({
  emailFrom: optionalText(320).refine((value) => !value || isValidSenderAddress(value), "Enter the sender as an email address or as Name <address>."),
  smtpService: optionalText(120), smtpHost: optionalText(253),
  smtpPort: optionalNumber(1, 65535), smtpSecure: z.boolean(),
  smtpUser: optionalText(320), smtpPassword: z.string().max(1024).optional(), smtpAllowUnauthenticated: z.boolean(),
  emailSendRatePerMinute: z.preprocess(
    (value) => (value === "" || value === null ? undefined : value),
    z.coerce.number({ message: "Enter the sending rate as a whole number of emails per minute." }).int("Enter the sending rate as a whole number of emails per minute.").min(MIN_EMAIL_SEND_RATE_PER_MINUTE, `The sending rate must be at least ${MIN_EMAIL_SEND_RATE_PER_MINUTE} a minute.`).max(MAX_EMAIL_SEND_RATE_PER_MINUTE, `The sending rate can be at most ${MAX_EMAIL_SEND_RATE_PER_MINUTE} a minute.`).optional(),
  ),
  googleClientId: optionalText(320), googleClientSecret: z.string().max(1024).optional(),
  backupProvider: optionalText(80),
  backupLastSuccessAt: z.preprocess((value) => (value === "" || value === null ? undefined : value), z.string().datetime().optional()),
  backupRetentionDays: optionalNumber(1, 3650),
}).superRefine((value, ctx) => {
  if (value.smtpService && value.smtpHost) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["smtpHost"], message: "Choose either an SMTP service or a host, not both." });
  if (value.smtpHost && /[\s/@]/.test(value.smtpHost)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["smtpHost"], message: "Enter the SMTP host name only, without a scheme, path, or credentials." });
  if ((value.smtpService || value.smtpHost) && !value.smtpAllowUnauthenticated && !value.smtpUser) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["smtpUser"], message: "SMTP credentials are required unless using a private relay." });
  if (value.googleClientSecret && !value.googleClientId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["googleClientId"], message: "Enter the Google OAuth client ID for this secret." });
});

export async function setNewUserRegistrationEnabled(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many requests. Try again shortly." };
  const parsed = signupSettingSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid account creation setting." };

  await prisma.instanceSetting.upsert({
    where: { id: INSTANCE_SETTINGS_ID },
    create: { id: INSTANCE_SETTINGS_ID, allowNewUserSignups: parsed.data.allowNewUserSignups },
    update: { allowNewUserSignups: parsed.data.allowNewUserSignups },
  });
  await recordAuditEvent({
    action: "NEW_USER_REGISTRATION_SETTING_UPDATED",
    actorUserId: session.user.id,
    targetType: "InstanceSetting",
    targetId: INSTANCE_SETTINGS_ID,
    metadata: { allowNewUserSignups: parsed.data.allowNewUserSignups },
  });
  revalidatePath("/login");
  revalidatePath("/super-admin/auth");
  return { ok: true };
}

/**
 * Super admin → Settings → "Count page visits" (docs/FEATURES.md, "Page
 * visits"). Turning it off stops counting at once on this server and within
 * 30 seconds on the others; counts already made stay.
 */
export async function setPageAnalyticsEnabled(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many requests. Try again shortly." };
  const parsed = pageAnalyticsSettingSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid page visit setting." };

  await prisma.instanceSetting.upsert({
    where: { id: INSTANCE_SETTINGS_ID },
    create: { id: INSTANCE_SETTINGS_ID, pageAnalyticsEnabled: parsed.data.pageAnalyticsEnabled },
    update: { pageAnalyticsEnabled: parsed.data.pageAnalyticsEnabled },
  });
  invalidatePageAnalyticsCache();
  await recordAuditEvent({
    action: "PAGE_ANALYTICS_SETTING_UPDATED",
    actorUserId: session.user.id,
    targetType: "InstanceSetting",
    targetId: INSTANCE_SETTINGS_ID,
    metadata: { pageAnalyticsEnabled: parsed.data.pageAnalyticsEnabled },
  });
  revalidatePath("/super-admin/settings");
  return { ok: true };
}

const SMTP_PASSWORD_REENTRY_ERROR = "Enter the SMTP password again. The saved password is kept only while the service, host, port, TLS setting, and username stay the same.";
const GOOGLE_SECRET_REENTRY_ERROR = "Enter the Google OAuth client secret again. The saved secret is kept only while the client ID stays the same.";

/**
 * Where the SMTP password is sent and for which account: service, or host,
 * effective port and TLS mode, plus the username. Host and service names are
 * compared without case; an empty port means the default for the TLS mode.
 */
function smtpDestinationKey(row: { smtpService: string | null; smtpHost: string | null; smtpPort: number | null; smtpSecure: boolean; smtpUser: string | null }) {
  const service = row.smtpService?.trim().toLowerCase() || null;
  return JSON.stringify([
    service,
    service ? null : row.smtpHost?.trim().toLowerCase() || null,
    service ? null : row.smtpPort ?? (row.smtpSecure ? 465 : 587),
    service ? null : row.smtpSecure,
    row.smtpUser?.trim() || null,
  ]);
}

const NO_SMTP_DESTINATION = { smtpService: null, smtpHost: null, smtpPort: null, smtpSecure: false, smtpUser: null };

export async function saveInstanceServiceSettings(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many requests. Try again shortly." };
  const parsed = serviceSettingsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid instance settings." };
  const value = parsed.data;
  const smtpPassword = value.smtpPassword || undefined;
  const googleClientSecret = value.googleClientSecret || undefined;
  const existing = await prisma.instanceSetting.findUnique({
    where: { id: INSTANCE_SETTINGS_ID },
    select: {
      smtpService: true, smtpHost: true, smtpPort: true, smtpSecure: true, smtpUser: true,
      smtpPasswordEncrypted: true, googleClientId: true, googleClientSecretEncrypted: true,
    },
  });

  // Saved SMTP replaces the environment as a whole (see getEmailSettings), so
  // the stored fields are always written together. With neither a service nor
  // a host, every SMTP field is cleared and the environment fallback applies.
  const smtpConfigured = Boolean(value.smtpService || value.smtpHost);
  const keepsPassword = smtpConfigured && Boolean(value.smtpUser);
  if (smtpConfigured && !value.smtpAllowUnauthenticated && !smtpPassword && !existing?.smtpPasswordEncrypted) {
    return { ok: false, error: "Enter an SMTP password or use a deliberately unauthenticated private relay." };
  }
  if (value.googleClientId && !googleClientSecret && !existing?.googleClientSecretEncrypted) {
    return { ok: false, error: "Enter the Google OAuth client secret." };
  }

  const smtpData = smtpConfigured
    ? {
        smtpService: value.smtpService ?? null,
        smtpHost: value.smtpService ? null : value.smtpHost ?? null,
        smtpPort: value.smtpService ? null : value.smtpPort ?? null,
        smtpSecure: value.smtpSecure,
        smtpUser: value.smtpUser ?? null,
        smtpAllowUnauthenticated: value.smtpAllowUnauthenticated,
      }
    : { smtpService: null, smtpHost: null, smtpPort: null, smtpSecure: false, smtpUser: null, smtpAllowUnauthenticated: false };
  // A saved password is kept only for the destination it was entered for.
  // Otherwise a blank password field would send it to whichever server the
  // form now names, which would make the write-only secret readable.
  const smtpServerChanged = smtpDestinationKey(existing ?? NO_SMTP_DESTINATION) !== smtpDestinationKey(smtpData);
  if (keepsPassword && !smtpPassword && existing?.smtpPasswordEncrypted && smtpServerChanged) {
    return { ok: false, error: SMTP_PASSWORD_REENTRY_ERROR };
  }
  // The same for the Google secret: it belongs to one client ID.
  const googleClientIdChanged = (existing?.googleClientId?.trim() || null) !== (value.googleClientId?.trim() || null);
  if (value.googleClientId && !googleClientSecret && existing?.googleClientSecretEncrypted && googleClientIdChanged) {
    return { ok: false, error: GOOGLE_SECRET_REENTRY_ERROR };
  }
  const smtpPasswordUpdate = !keepsPassword
    ? { smtpPasswordEncrypted: null }
    : smtpPassword ? { smtpPasswordEncrypted: encryptInstanceConfigSecret(smtpPassword, "smtpPassword") } : {};
  // Clearing the client ID also drops its secret, so sign-in stops offering Google.
  const googleSecretUpdate = !value.googleClientId
    ? { googleClientSecretEncrypted: null }
    : googleClientSecret ? { googleClientSecretEncrypted: encryptInstanceConfigSecret(googleClientSecret, "googleClientSecret") } : {};
  const data = {
    emailFrom: value.emailFrom ?? null,
    ...smtpData,
    // Blank falls back to EMAIL_SEND_RATE_PER_MINUTE, then the default (lib/email/sendRate.ts).
    emailSendRatePerMinute: value.emailSendRatePerMinute ?? null,
    googleClientId: value.googleClientId ?? null,
    backupProvider: value.backupProvider ?? null,
    backupLastSuccessAt: value.backupLastSuccessAt ? new Date(value.backupLastSuccessAt) : null,
    backupRetentionDays: value.backupRetentionDays ?? null,
  };
  await prisma.instanceSetting.upsert({
    where: { id: INSTANCE_SETTINGS_ID },
    create: { id: INSTANCE_SETTINGS_ID, ...data, smtpPasswordEncrypted: null, googleClientSecretEncrypted: null, ...smtpPasswordUpdate, ...googleSecretUpdate },
    update: { ...data, ...smtpPasswordUpdate, ...googleSecretUpdate },
  });
  await recordAuditEvent({
    action: "INSTANCE_SERVICE_SETTINGS_UPDATED", actorUserId: session.user.id, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID,
    metadata: {
      smtpConfigured, smtpPasswordChanged: Boolean(smtpPassword) && keepsPassword,
      smtpServerChanged,
      googleSsoConfigured: Boolean(value.googleClientId), googleSecretChanged: Boolean(googleClientSecret), googleClientIdChanged,
      backupConfigured: Boolean(value.backupProvider),
      emailSendRatePerMinute: value.emailSendRatePerMinute ?? null,
    },
  });
  revalidatePath("/login");
  revalidatePath("/super-admin/settings");
  revalidatePath("/super-admin/operations");
  return { ok: true };
}

const TEST_EMAIL_TIMEOUT_MS = 15_000;

class TestEmailTimeoutError extends Error {
  override name = "TimeoutError";
  code = "ETIMEDOUT";
}

/** Shown when the mail server refuses the bounce mailbox's VERP envelope sender on the test email. */
const BOUNCE_SENDER_REFUSED_MESSAGE =
  "The SMTP server refused the bounce mailbox's envelope sender. Let the SMTP account send as the bounce address and its plus-addresses, choose another bounce address, or turn the bounce mailbox off. Until then email goes out with the plain sender and its bounces are not matched.";

function testEmailFailureMessage(error: unknown, bounceEnvelope: boolean) {
  if (error instanceof EmailTransportUnavailableError) return "Email delivery is not configured. Save SMTP settings (with credentials) first.";
  if (error instanceof InstanceSecretUnreadableError) return error.message;
  const detail = describeOperationalError(error);
  if (bounceEnvelope && isEnvelopeSenderRefusal(error)) return `${BOUNCE_SENDER_REFUSED_MESSAGE} (${detail})`;
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  const hint = code === "EAUTH" ? "The SMTP server rejected the username or password."
    : code === "ETIMEDOUT" ? `The SMTP server did not respond within ${TEST_EMAIL_TIMEOUT_MS / 1000} seconds.`
    : ["ECONNECTION", "ECONNREFUSED", "ESOCKET", "EDNS", "ENOTFOUND", "EHOSTUNREACH"].includes(code) ? "Could not connect to the SMTP server. Check the host, port, and TLS setting."
    : code === "ETLS" ? "The TLS connection to the SMTP server failed."
    : error instanceof EmailRecipientRejectedError || code === "EENVELOPE" ? "The SMTP server refused the sender or recipient."
    : "The SMTP server did not accept the message.";
  return `${hint} (${detail})`;
}

/**
 * Send a short test email to the signed-in super-admin using the saved,
 * effective settings. This is an operator action, so it waits for SMTP, capped
 * at 15 seconds. Errors are reduced to a name and code; addresses never leave.
 * While the bounce mailbox is on, it goes out with a VERP envelope sender
 * (lib/email/transporter.ts, `bounceTestEnvelope`), so a mail server that
 * refuses those shows up here and not as failing outbox mail.
 */
export async function sendInstanceTestEmail(): Promise<ActionResult<{ bounceEnvelope: boolean }>> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many requests. Try again shortly." };
  let source = "none";
  let transporter: Awaited<ReturnType<typeof getEmailTransport>>["transporter"] = null;
  let failure: unknown = null;
  let bounceTest: Awaited<ReturnType<typeof bounceTestEnvelope>> = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const transport = await getEmailTransport({ timeoutMs: TEST_EMAIL_TIMEOUT_MS });
    source = transport.source;
    transporter = transport.transporter;
    if (!transporter) throw new EmailTransportUnavailableError();
    bounceTest = session.user.email ? await bounceTestEnvelope(session.user.email) : null;
    const send = transporter.sendMail({
      from: transport.from,
      to: session.user.email,
      subject: "Yuyu test email",
      text: bounceTest
        ? "This is a test email from Super-admin. Email delivery for this Yuyu instance is working, and the mail server accepts the bounce mailbox's envelope sender."
        : "This is a test email from Super-admin > Settings. Email delivery for this Yuyu instance is working.",
      ...(bounceTest ? { envelope: bounceTest.envelope } : {}),
    });
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TestEmailTimeoutError("SMTP test timed out")), TEST_EMAIL_TIMEOUT_MS);
    });
    send.catch(() => undefined);
    assertEmailAccepted(await Promise.race([send, timeout]));
    // The mail server accepts the VERP sender now: outbox mail on this server may use it again at once.
    if (bounceTest) clearVerpSenderRefusal(bounceTest.bounceAddress);
  } catch (error) {
    failure = error;
  } finally {
    if (timer) clearTimeout(timer);
    transporter?.close();
  }
  const errorSummary = failure ? describeOperationalError(failure) : null;
  await recordAuditEvent({
    action: "INSTANCE_TEST_EMAIL_SENT", actorUserId: session.user.id, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID,
    metadata: { delivered: !failure, source, error: errorSummary, bounceEnvelope: Boolean(bounceTest) },
  });
  if (!failure) return { ok: true, data: { bounceEnvelope: Boolean(bounceTest) } };
  reportOpsAlert({ level: "warning", source: "email", title: "Super-admin test email failed", context: { error: errorSummary, configSource: source } });
  return { ok: false, error: testEmailFailureMessage(failure, Boolean(bounceTest)) };
}

const opsWebhookSettingsSchema = z.object({
  enabled: z.boolean(),
  includeWarnings: z.boolean(),
  url: z.string().trim().max(2048).optional(),
  removeUrl: z.boolean().optional(),
});
const opsWebhookTestSchema = z.object({ url: z.string().trim().max(2048).optional() });
const INVALID_WEBHOOK_URL = process.env.NODE_ENV === "production"
  ? "Enter a valid https:// webhook URL."
  : "Enter a valid http(s):// webhook URL.";

/** Save the operational alert webhook. The URL is write-only and encrypted. */
export async function saveOpsWebhookSettings(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many requests. Try again shortly." };
  const parsed = opsWebhookSettingsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid alert webhook settings." };
  const { enabled, includeWarnings, removeUrl } = parsed.data;
  const checked = parsed.data.url ? checkOpsWebhookUrl(parsed.data.url) : null;
  if (checked && !checked.ok) return { ok: false, error: checked.error };
  const url = checked?.ok ? checked.url : null;

  const existing = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { opsWebhookUrlEncrypted: true } });
  const hasUrl = Boolean(url) || (!removeUrl && Boolean(existing?.opsWebhookUrlEncrypted));
  if (enabled && !hasUrl) return { ok: false, error: "Add a webhook URL before turning alerts on." };

  const urlUpdate = url
    ? { opsWebhookUrlEncrypted: encryptInstanceConfigSecret(url, "opsWebhookUrl") }
    : removeUrl ? { opsWebhookUrlEncrypted: null } : {};
  const flags = { opsWebhookEnabled: enabled && hasUrl, opsWebhookIncludeWarnings: includeWarnings };
  await prisma.instanceSetting.upsert({
    where: { id: INSTANCE_SETTINGS_ID },
    create: { id: INSTANCE_SETTINGS_ID, ...flags, ...urlUpdate },
    update: { ...flags, ...urlUpdate },
  });
  invalidateOpsAlertSettings();
  await recordAuditEvent({
    action: "OPS_WEBHOOK_SETTINGS_UPDATED", actorUserId: session.user.id, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID,
    metadata: { enabled: flags.opsWebhookEnabled, includeWarnings, urlChanged: Boolean(url), urlRemoved: Boolean(removeUrl && !url) },
  });
  revalidatePath("/super-admin/settings");
  return { ok: true };
}

/** Post a test message to the entered URL, or to the saved one. */
export async function sendOpsWebhookTest(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many requests. Try again shortly." };
  const parsed = opsWebhookTestSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: INVALID_WEBHOOK_URL };
  const checked = parsed.data.url ? checkOpsWebhookUrl(parsed.data.url) : null;
  if (checked && !checked.ok) return { ok: false, error: checked.error };
  let url = checked?.ok ? checked.url : null;
  if (!url) {
    const existing = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { opsWebhookUrlEncrypted: true } });
    if (!existing?.opsWebhookUrlEncrypted) return { ok: false, error: "Enter a webhook URL to test." };
    try {
      url = decryptInstanceConfigSecret(existing.opsWebhookUrlEncrypted, "opsWebhookUrl");
    } catch {
      return { ok: false, error: "The saved webhook URL could not be read. Enter it again." };
    }
  }
  const result = await sendOpsWebhookTestMessage(url);
  await recordAuditEvent({
    action: "OPS_WEBHOOK_TEST_SENT", actorUserId: session.user.id, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID,
    metadata: { delivered: result.ok, savedUrl: !parsed.data.url },
  });
  return result.ok ? { ok: true } : { ok: false, error: result.error };
}

const hostingCreditSchema = z.object({
  enabled: z.boolean(),
  name: optionalText(HOSTING_CREDIT_NAME_MAX).refine((value) => !value || isPlainHostingCreditText(value), "Enter the provider name as plain text on one line."),
  url: optionalText(HOSTING_CREDIT_URL_MAX).refine((value) => !value || parseHostingCreditUrl(value) !== null, "Enter the link as a full https:// address."),
  description: optionalText(HOSTING_CREDIT_DESCRIPTION_MAX).refine((value) => !value || isPlainHostingCreditText(value), "Enter the description as plain text on one line."),
  showLogo: z.boolean(),
});

const HOSTING_CREDIT_DEFAULTS = {
  hostingCreditEnabled: true,
  hostingCreditName: null,
  hostingCreditUrl: null,
  hostingCreditDescription: null,
  hostingCreditShowLogo: true,
};

function afterHostingCreditChange() {
  invalidateHostingCredit();
  // The credit is in the root layout (footers) and on the About page; this
  // also refreshes the super-admin settings page.
  revalidatePath("/", "layout");
}

/**
 * Save the public "Hosted on" credit. Not a secret, but public text: plain
 * text only, an absolute https link, and no image URL (only the default
 * provider's built-in logo can be shown). A blank name means the default.
 */
export async function saveHostingCreditSettings(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many requests. Try again shortly." };
  const parsed = hostingCreditSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid hosting credit." };
  const value = parsed.data;
  const customName = isCustomHostingProviderName(value.name);
  const data = {
    hostingCreditEnabled: value.enabled,
    // The default name is stored as "not set", so a later change of default applies.
    hostingCreditName: customName ? value.name! : null,
    hostingCreditUrl: value.url ? parseHostingCreditUrl(value.url) : null,
    hostingCreditDescription: value.description ?? null,
    hostingCreditShowLogo: value.showLogo,
  };
  await prisma.instanceSetting.upsert({
    where: { id: INSTANCE_SETTINGS_ID },
    create: { id: INSTANCE_SETTINGS_ID, ...data },
    update: data,
  });
  await recordAuditEvent({
    action: "HOSTING_CREDIT_UPDATED", actorUserId: session.user.id, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID,
    metadata: { enabled: value.enabled, customName, customUrl: Boolean(data.hostingCreditUrl), customDescription: Boolean(data.hostingCreditDescription), showLogo: value.showLogo },
  });
  afterHostingCreditChange();
  return { ok: true };
}

/** Put the built-in hosting credit back (shown, default provider, link, logo and text). */
export async function resetHostingCreditSettings(): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many requests. Try again shortly." };
  await prisma.instanceSetting.upsert({
    where: { id: INSTANCE_SETTINGS_ID },
    create: { id: INSTANCE_SETTINGS_ID, ...HOSTING_CREDIT_DEFAULTS },
    update: HOSTING_CREDIT_DEFAULTS,
  });
  await recordAuditEvent({ action: "HOSTING_CREDIT_RESET", actorUserId: session.user.id, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID });
  afterHostingCreditChange();
  return { ok: true };
}

/* ---------- Privacy page (lib/privacyPolicy.ts) ---------- */

const privacySettingsSchema = z.object({
  operatorName: optionalText(PRIVACY_OPERATOR_NAME_MAX).refine((value) => !value || isPlainPrivacyName(value), "Enter the operator name as plain text on one line."),
  contactEmail: optionalText(PRIVACY_CONTACT_EMAIL_MAX).refine((value) => !value || parsePrivacyContactEmail(value) !== null, "Enter the privacy contact as an email address."),
  childrenEnabled: z.boolean(),
  childrenText: optionalText(PRIVACY_CHILDREN_TEXT_MAX).refine((value) => !value || isPlainPrivacyText(value), "Enter the children's section as plain text."),
});

const PRIVACY_DEFAULTS = {
  privacyOperatorName: null,
  privacyContactEmail: null,
  privacyChildrenEnabled: false,
  privacyChildrenText: null,
  privacyUpdatedAt: null,
};

function afterPrivacyChange() {
  invalidatePrivacyPolicy();
  revalidatePath("/privacy");
  revalidatePath("/super-admin/settings");
}

/**
 * Save the operator's privacy page details: name, privacy contact email and
 * an optional children's section (blank text uses the built-in wording).
 * Public plain text, never HTML. The audit records which parts are set, not
 * the values.
 */
export async function savePrivacySettings(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many requests. Try again shortly." };
  const parsed = privacySettingsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid privacy settings." };
  const value = parsed.data;
  const customised = Boolean(value.operatorName || value.contactEmail || value.childrenEnabled);
  const data = {
    privacyOperatorName: value.operatorName ?? null,
    privacyContactEmail: value.contactEmail ? parsePrivacyContactEmail(value.contactEmail) : null,
    privacyChildrenEnabled: value.childrenEnabled,
    privacyChildrenText: value.childrenText ?? null,
    // The page shows this as its date only while something changes the wording.
    privacyUpdatedAt: customised ? new Date() : null,
  };
  await prisma.instanceSetting.upsert({
    where: { id: INSTANCE_SETTINGS_ID },
    create: { id: INSTANCE_SETTINGS_ID, ...data },
    update: data,
  });
  await recordAuditEvent({
    action: "PRIVACY_SETTINGS_UPDATED", actorUserId: session.user.id, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID,
    metadata: { operatorName: Boolean(data.privacyOperatorName), contactEmail: Boolean(data.privacyContactEmail), childrenSection: value.childrenEnabled, customChildrenText: Boolean(data.privacyChildrenText) },
  });
  afterPrivacyChange();
  return { ok: true };
}

/** Put the built-in privacy page back. */
export async function resetPrivacySettings(): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many requests. Try again shortly." };
  await prisma.instanceSetting.upsert({
    where: { id: INSTANCE_SETTINGS_ID },
    create: { id: INSTANCE_SETTINGS_ID, ...PRIVACY_DEFAULTS },
    update: PRIVACY_DEFAULTS,
  });
  await recordAuditEvent({ action: "PRIVACY_SETTINGS_RESET", actorUserId: session.user.id, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID });
  afterPrivacyChange();
  return { ok: true };
}
