import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { WebhookDeliveryStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/*
 * Webhook delivery takes turns between organisations (docs/WEBHOOKS.md): one
 * organisation's backlog, sent to a receiver that answers slowly but with a
 * 2xx, must not hold back another organisation's due delivery, and a receiver
 * slower than WEBHOOK_SLOW_SUCCESS_MS counts towards automatic disabling.
 */

process.env.MFA_ENCRYPTION_KEY ||= Buffer.alloc(32, 5).toString("base64");

import { prisma } from "@/lib/db";
import { WEBHOOK_SLOW_SUCCESS_MS, deliverWebhookBatch, deliverWebhookNow } from "@/lib/webhooks/delivery";
import { encryptWebhookSecret } from "@/lib/webhooks/secrets";
import { clearWebhookQueue } from "../helpers/queues";

const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
let server: http.Server;
let base = "";
let noisyOrgId = "";
let victimOrgId = "";
let noisyEndpointId = "";
let victimDeliveryId = "";

beforeAll(async () => {
  process.env.WEBHOOKS_ALLOW_PRIVATE_TARGETS = "1";
  server = http.createServer((request, response) => {
    request.resume();
    const delay = request.url?.startsWith("/slower") ? WEBHOOK_SLOW_SUCCESS_MS + 300 : request.url?.startsWith("/slow") ? 300 : 0;
    setTimeout(() => response.writeHead(200).end("ok"), delay);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Only this file's deliveries are due: the pass order is what is tested.
  await clearWebhookQueue();
  const noisy = await prisma.organisation.create({ data: { name: "Noisy org", slug: `wh-noisy-${suffix}` } });
  const victim = await prisma.organisation.create({ data: { name: "Victim org", slug: `wh-victim-${suffix}` } });
  noisyOrgId = noisy.id;
  victimOrgId = victim.id;
  const secretEncrypted = encryptWebhookSecret("whsec_" + "a".repeat(43));
  const noisyEndpoint = await prisma.webhookEndpoint.create({ data: { organisationId: noisy.id, url: `${base}/slow`, eventTypes: ["registration.created"], secretEncrypted } });
  noisyEndpointId = noisyEndpoint.id;
  const victimEndpoint = await prisma.webhookEndpoint.create({ data: { organisationId: victim.id, url: `${base}/fast`, eventTypes: ["registration.created"], secretEncrypted } });

  // The noisy organisation's backlog became due earlier than the victim's single delivery.
  const older = new Date(Date.now() - 10 * 60_000);
  await prisma.webhookDelivery.createMany({
    data: Array.from({ length: 60 }, (_, index) => ({
      endpointId: noisyEndpoint.id, organisationId: noisy.id, eventId: `evt_noisy_${suffix}_${index}`, eventType: "registration.created",
      payload: { id: `evt_noisy_${suffix}_${index}` }, nextAttemptAt: new Date(older.getTime() + index),
    })),
  });
  const victimRow = await prisma.webhookDelivery.create({
    data: { endpointId: victimEndpoint.id, organisationId: victim.id, eventId: `evt_victim_${suffix}`, eventType: "registration.created", payload: { id: `evt_victim_${suffix}` }, nextAttemptAt: new Date(Date.now() - 60_000) },
  });
  victimDeliveryId = victimRow.id;
});

afterAll(async () => {
  delete process.env.WEBHOOKS_ALLOW_PRIVATE_TARGETS;
  await prisma.deliveryTurn.deleteMany({ where: { organisationId: { in: [noisyOrgId, victimOrgId].filter(Boolean) } } });
  await prisma.organisation.deleteMany({ where: { id: { in: [noisyOrgId, victimOrgId].filter(Boolean) } } });
  await prisma.$disconnect();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("webhook delivery fairness across organisations", () => {
  it("delivers another organisation's due row in the same pass as a noisy organisation's backlog", async () => {
    const result = await deliverWebhookBatch();
    const victim = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: victimDeliveryId }, select: { status: true } });
    const noisySent = await prisma.webhookDelivery.count({ where: { organisationId: noisyOrgId, status: WebhookDeliveryStatus.SUCCEEDED } });
    expect(victim.status).toBe(WebhookDeliveryStatus.SUCCEEDED);
    // The rest of the pass still goes to the organisation with the backlog.
    expect(noisySent).toBe(24);
    expect(result).toEqual({ delivered: 25, failed: 0 });
  });

  it("reaches every organisation within two passes when more organisations than one pass have deliveries due", async () => {
    const secretEncrypted = encryptWebhookSecret("whsec_" + "b".repeat(43));
    const older = Date.now() - 20 * 60_000;
    const many: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      const org = await prisma.organisation.create({ data: { name: `Many ${i}`, slug: `wh-many-${i}-${suffix}` } });
      many.push(org.id);
      const endpoint = await prisma.webhookEndpoint.create({ data: { organisationId: org.id, url: `${base}/fast`, eventTypes: ["registration.created"], secretEncrypted } });
      await prisma.webhookDelivery.createMany({
        data: [0, 1].map((n) => ({ endpointId: endpoint.id, organisationId: org.id, eventId: `evt_many_${i}_${n}_${suffix}`, eventType: "registration.created", payload: { id: n }, nextAttemptAt: new Date(older + i * 10 + n) })),
      });
    }
    const late = await prisma.organisation.create({ data: { name: "Late", slug: `wh-late-${suffix}` } });
    many.push(late.id);
    const lateEndpoint = await prisma.webhookEndpoint.create({ data: { organisationId: late.id, url: `${base}/fast`, eventTypes: ["registration.created"], secretEncrypted } });
    const lateRow = await prisma.webhookDelivery.create({ data: { endpointId: lateEndpoint.id, organisationId: late.id, eventId: `evt_late_${suffix}`, eventType: "registration.created", payload: { id: "late" }, nextAttemptAt: new Date(Date.now() - 60_000) } });
    try {
      await deliverWebhookBatch();
      await deliverWebhookBatch();
      await expect(prisma.webhookDelivery.findUniqueOrThrow({ where: { id: lateRow.id } })).resolves.toMatchObject({ status: WebhookDeliveryStatus.SUCCEEDED });
    } finally {
      await prisma.deliveryTurn.deleteMany({ where: { organisationId: { in: many } } });
      await prisma.organisation.deleteMany({ where: { id: { in: many } } });
    }
  });

  it("counts a 2xx slower than the threshold towards automatic disabling, without retrying it", async () => {
    await prisma.webhookDelivery.deleteMany({ where: { organisationId: noisyOrgId } });
    await prisma.webhookEndpoint.update({ where: { id: noisyEndpointId }, data: { url: `${base}/slower`, consecutiveFailures: 3 } });
    const row = await prisma.webhookDelivery.create({
      data: { endpointId: noisyEndpointId, organisationId: noisyOrgId, eventId: `evt_slow_${suffix}`, eventType: "registration.created", payload: { id: `evt_slow_${suffix}` } },
    });
    await expect(deliverWebhookNow(row.id)).resolves.toMatchObject({ ok: true, statusCode: 200 });
    // Delivered, with the reason it counts against the endpoint on the row.
    const delivered = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: row.id } });
    expect(delivered).toMatchObject({ status: WebhookDeliveryStatus.SUCCEEDED });
    expect(delivered.lastError).toMatch(/^Slow reply \(5\.\d s\)$/);
    await expect(prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: noisyEndpointId } })).resolves.toMatchObject({ enabled: true, consecutiveFailures: 4 });
  });
});

describe("one webhook pass claims at most its batch", () => {
  it("even when the planner believes the queue is empty", async () => {
    // Statistics from an empty table (a new or quiet instance) once made the
    // planner re-run the claim's locking subquery per row, and each re-run
    // claimed the next rows: a pass took every due row instead of 25. Files run
    // one at a time, so this one may empty the table to set that up.
    await prisma.webhookDelivery.deleteMany({});
    await prisma.$executeRaw`ANALYZE "WebhookDelivery"`;
    const org = await prisma.organisation.create({ data: { name: "Batch org", slug: `wh-batch-${suffix}` } });
    try {
      const endpoint = await prisma.webhookEndpoint.create({ data: { organisationId: org.id, url: `${base}/fast`, eventTypes: ["registration.created"], secretEncrypted: encryptWebhookSecret("whsec_" + "c".repeat(43)) } });
      const older = Date.now() - 5 * 60_000;
      await prisma.webhookDelivery.createMany({
        data: Array.from({ length: 40 }, (_, index) => ({
          endpointId: endpoint.id, organisationId: org.id, eventId: `evt_batch_${suffix}_${index}`, eventType: "registration.created",
          payload: { id: index }, nextAttemptAt: new Date(older + index),
        })),
      });
      await expect(deliverWebhookBatch(10)).resolves.toEqual({ delivered: 10, failed: 0 });
      const byStatus = await prisma.webhookDelivery.groupBy({ by: ["status"], where: { organisationId: org.id }, _count: true });
      expect(Object.fromEntries(byStatus.map((row) => [row.status, row._count]))).toEqual({ [WebhookDeliveryStatus.SUCCEEDED]: 10, [WebhookDeliveryStatus.PENDING]: 30 });
    } finally {
      await prisma.deliveryTurn.deleteMany({ where: { organisationId: org.id } });
      await prisma.organisation.delete({ where: { id: org.id } });
    }
  });
});
