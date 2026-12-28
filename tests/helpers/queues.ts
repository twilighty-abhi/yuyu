import { OutboxStatus, WebhookDeliveryStatus } from "@prisma/client";
import { prisma } from "@/lib/db";

/*
 * The email outbox and the webhook delivery queue are each one queue for the
 * whole database: a batch claims the due rows of every organisation (account
 * email alternating with other email, which takes one turn per owner). Rows that another test file
 * queued and left behind would otherwise fill a batch or be claimed ahead of
 * the test's own rows, so the result depended on which files ran before it.
 * Integration files run one at a time against a disposable database
 * (vitest.integration.config.mts), so dropping the waiting rows is safe.
 */

/** Empty the email queue before a test drives `deliverOutboxBatch`, `drainOutbox` or the scheduler. */
export async function clearOutboxQueue() {
  await prisma.outboxMessage.deleteMany({ where: { status: { in: [OutboxStatus.PENDING, OutboxStatus.PROCESSING] } } });
  // Which class of email went last (lib/deliveryTurn.ts): without it account email starts the batch.
  await prisma.deliveryTurn.deleteMany({ where: { queue: "email-class" } });
}

/** Empty the webhook queue before a test drives `deliverWebhookBatch`. */
export async function clearWebhookQueue() {
  await prisma.webhookDelivery.deleteMany({ where: { status: { in: [WebhookDeliveryStatus.PENDING, WebhookDeliveryStatus.PROCESSING] } } });
}
