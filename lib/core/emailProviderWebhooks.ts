import "server-only";

import { EmailEventProvider } from "@prisma/client";
import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { encryptInstanceConfigSecret } from "@/lib/instanceConfigSecrets";
import { isSnsTopicArn } from "@/lib/email/providerEvents/ses";
import { sendgridPublicKey } from "@/lib/email/providerEvents/sendgrid";

/*
 * Turning an email-provider event webhook on, changing it and turning it off
 * (docs/EMAIL_BOUNCES.md, "Provider webhooks"). The super-admin action
 * (app/actions/email-provider-webhooks.ts) checks the step-up, rate limit and
 * audit; this validates the value and writes the row. Secrets are encrypted
 * before they reach the database and are never returned.
 *
 * - SES: the SNS topic ARN the notifications come from.
 * - SendGrid: the signed event webhook's verification key (ECDSA P-256).
 * - Postmark and Brevo: a password or token the super-admin chose and also
 *   put in the provider's webhook settings, 24 to 256 URL-safe characters.
 * - Mailgun: the webhook signing key Mailgun shows.
 */

const urlSafeSecret = z.string().trim().regex(/^[A-Za-z0-9._~-]{24,256}$/, "Use 24 to 256 letters, digits or . _ ~ - characters.");

const valueSchemas: Record<EmailEventProvider, z.ZodType<string>> = {
  SES: z.string().trim().max(512).refine(isSnsTopicArn, "Enter the SNS topic ARN, for example arn:aws:sns:eu-west-1:123456789012:yuyu-email-events."),
  SENDGRID: z.string().trim().max(2048).refine((value) => sendgridPublicKey(value) !== null, "Paste the verification key SendGrid shows when signing is turned on."),
  POSTMARK: urlSafeSecret,
  BREVO: urlSafeSecret,
  MAILGUN: z.string().trim().regex(/^[A-Za-z0-9_-]{16,256}$/, "Paste the HTTP webhook signing key from Mailgun."),
};

export type SaveProviderWebhookResult = { ok: true } | { ok: false; error: string };

/** Turns a provider's webhook on, or replaces its value. */
export async function saveProviderWebhook(provider: EmailEventProvider, value: unknown): Promise<SaveProviderWebhookResult> {
  const parsed = valueSchemas[provider].safeParse(value);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Enter a valid value." };
  const data = provider === EmailEventProvider.SES || provider === EmailEventProvider.SENDGRID
    ? { publicValue: provider === EmailEventProvider.SENDGRID ? normalisedPublicKey(parsed.data) : parsed.data, secretEncrypted: null }
    : { secretEncrypted: encryptInstanceConfigSecret(parsed.data, `emailProviderWebhookSecret:${provider}`), publicValue: null };
  await prisma.emailProviderWebhook.upsert({ where: { provider }, create: { provider, ...data }, update: data });
  return { ok: true };
}

/** SendGrid's key stored in the form it shows (base64 DER), whatever form it was pasted in. */
function normalisedPublicKey(value: string): string {
  return sendgridPublicKey(value)!.export({ format: "der", type: "spki" }).toString("base64");
}

/** Turns a provider's webhook off: it answers 404 again and the outbox stops adding its header. */
export async function removeProviderWebhook(provider: EmailEventProvider): Promise<boolean> {
  const removed = await prisma.emailProviderWebhook.deleteMany({ where: { provider } });
  return removed.count === 1;
}
