import "server-only";

import { EmailEventProvider } from "@prisma/client";
import { prisma } from "@/lib/db";
import { decryptInstanceConfigSecret, InstanceSecretUnreadableError } from "@/lib/instanceConfigSecrets";

/*
 * Email-provider event webhooks a super-admin turned on
 * (`EmailProviderWebhook`, docs/EMAIL_BOUNCES.md "Provider webhooks"). Read
 * at request time, never cached, so a change applies at once on every
 * replica. Secrets are decrypted only here, for checking a request, and
 * never leave the server.
 */

/** The URL segment of each provider: `/api/email-events/<segment>`. */
export const EMAIL_EVENT_PROVIDER_PATHS: Readonly<Record<EmailEventProvider, string>> = {
  SES: "ses",
  POSTMARK: "postmark",
  SENDGRID: "sendgrid",
  MAILGUN: "mailgun",
  BREVO: "brevo",
};

export const EMAIL_EVENT_PROVIDER_ORDER: readonly EmailEventProvider[] = [EmailEventProvider.SES, EmailEventProvider.POSTMARK, EmailEventProvider.SENDGRID, EmailEventProvider.MAILGUN, EmailEventProvider.BREVO];

/** Providers checked with a public value (SES: the SNS topic ARN; SendGrid: the verification key). The others use a secret. */
export const PUBLIC_VALUE_PROVIDERS: ReadonlySet<EmailEventProvider> = new Set([EmailEventProvider.SES, EmailEventProvider.SENDGRID]);

/** The provider a URL segment names, matched exactly (lower case); null for anything else. */
export function providerFromPath(segment: string): EmailEventProvider | null {
  for (const provider of EMAIL_EVENT_PROVIDER_ORDER) {
    if (EMAIL_EVENT_PROVIDER_PATHS[provider] === segment) return provider;
  }
  return null;
}

export type ProviderWebhookConfig =
  | { provider: "SES"; topicArn: string }
  | { provider: "SENDGRID"; publicKey: string }
  | { provider: "POSTMARK" | "MAILGUN" | "BREVO"; secret: string };

/**
 * The configuration a request to this provider's webhook is checked with,
 * or null when it is not turned on or its secret cannot be decrypted here
 * (a different MFA_ENCRYPTION_KEY): either way the webhook answers 404.
 * Throws when the database cannot be read.
 */
export async function loadProviderWebhook(provider: EmailEventProvider): Promise<ProviderWebhookConfig | null> {
  const row = await prisma.emailProviderWebhook.findUnique({ where: { provider }, select: { provider: true, secretEncrypted: true, publicValue: true } });
  if (!row) return null;
  if (row.provider === EmailEventProvider.SES) return row.publicValue ? { provider: "SES", topicArn: row.publicValue } : null;
  if (row.provider === EmailEventProvider.SENDGRID) return row.publicValue ? { provider: "SENDGRID", publicKey: row.publicValue } : null;
  if (!row.secretEncrypted) return null;
  try {
    return { provider: row.provider, secret: decryptInstanceConfigSecret(row.secretEncrypted, `emailProviderWebhookSecret:${row.provider}`) };
  } catch (error) {
    if (error instanceof InstanceSecretUnreadableError) {
      console.warn(`[email-events] the ${EMAIL_EVENT_PROVIDER_PATHS[row.provider]} webhook secret cannot be decrypted with this MFA_ENCRYPTION_KEY`);
      return null;
    }
    throw error;
  }
}

/** The providers with a webhook turned on: the outbox puts the reference where each echoes it back. */
export async function enabledEmailEventProviders(): Promise<EmailEventProvider[]> {
  const rows = await prisma.emailProviderWebhook.findMany({ select: { provider: true } });
  return rows.map((row) => row.provider);
}

export type ProviderWebhookStatus = {
  provider: EmailEventProvider;
  path: string;
  enabled: boolean;
  /** SES topic ARN or SendGrid public key: not secrets, shown so the super-admin can check them. */
  publicValue: string | null;
  /** A saved secret this server cannot decrypt (the webhook answers 404 until it is saved again). */
  secretUnreadable: boolean;
  updatedAt: Date | null;
};

/** What the super-admin Email page shows: never a secret, only whether one is saved and readable. */
export async function providerWebhookStatuses(): Promise<ProviderWebhookStatus[]> {
  const rows = await prisma.emailProviderWebhook.findMany({ select: { provider: true, secretEncrypted: true, publicValue: true, updatedAt: true } });
  const byProvider = new Map(rows.map((row) => [row.provider, row]));
  return EMAIL_EVENT_PROVIDER_ORDER.map((provider) => {
    const row = byProvider.get(provider);
    let secretUnreadable = false;
    if (row?.secretEncrypted) {
      try {
        decryptInstanceConfigSecret(row.secretEncrypted, `emailProviderWebhookSecret:${provider}`);
      } catch {
        secretUnreadable = true;
      }
    }
    return {
      provider,
      path: EMAIL_EVENT_PROVIDER_PATHS[provider],
      enabled: Boolean(row),
      publicValue: row?.publicValue ?? null,
      secretUnreadable,
      updatedAt: row?.updatedAt ?? null,
    };
  });
}
