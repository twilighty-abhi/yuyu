import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import {
  EMAIL_CATEGORIES,
  OPT_OUT_CATEGORIES,
  OUTBOX_KINDS,
  OUTBOX_KIND_CATEGORIES,
  emailCategoryOf,
  isOptOutKind,
} from "@/lib/email/categories";
import { ACCOUNT_OUTBOX_KINDS, BULK_OUTBOX_KINDS, OUTBOX_KINDS_ADDED_AFTER_1_0, OUTBOX_KINDS_ADDED_AFTER_1_1 } from "@/lib/outbox";
import { FEEDBACK_CERTIFICATE_OUTBOX_KIND } from "@/lib/feedbackCertificateMail";
import { SPONSOR_PORTAL_INVITE_KIND, SPONSOR_PORTAL_OUTBOX_KINDS, SPONSOR_SHARE_KIT_KIND } from "@/lib/sponsorPortalOutbox";
import { SPEAKER_PORTAL_INVITE_KIND, SPEAKER_PORTAL_OUTBOX_KINDS, SPEAKER_SHARE_KIT_KIND } from "@/lib/speakerPortalOutbox";
import { RETENTION_NOTICE_OUTBOX_KIND } from "@/lib/email/retentionNotice";
import { CREW_SHIFT_CHANGE_KIND, CREW_SHIFT_OUTBOX_KINDS, CREW_SHIFT_SCHEDULE_KIND } from "@/lib/crewShiftEmails";
import { DECISION_OUTBOX_KIND_LIST } from "@/lib/proposalDecisions";

/*
 * Every email kind has a category (docs/EMAIL_PREFERENCES.md). The kinds are
 * read from the source, not from a hand-kept list: anything the outbox queues
 * (`outboxMessage.create`/`createMany` with a `kind`) or the worker delivers
 * (`message.kind === …`) must be in lib/email/categories.ts, so a new kind
 * fails here until it is categorised.
 */

const root = process.cwd();

function sources(directory: string): Array<{ file: string; text: string }> {
  return readdirSync(join(root, directory), { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file))
    .map((file) => ({ file: `${directory}/${file}`, text: readFileSync(join(root, directory, file), "utf8") }));
}

const CONSTANTS: Record<string, string> = { FEEDBACK_CERTIFICATE_OUTBOX_KIND, RETENTION_NOTICE_OUTBOX_KIND, CREW_SHIFT_SCHEDULE_KIND, CREW_SHIFT_CHANGE_KIND, SPONSOR_PORTAL_INVITE_KIND, SPONSOR_SHARE_KIT_KIND, SPEAKER_PORTAL_INVITE_KIND, SPEAKER_SHARE_KIT_KIND };

/** Kind values written next to an outbox insert: string literals or a known constant. */
function queuedKinds(): Set<string> {
  const kinds = new Set<string>();
  for (const { text } of [...sources("lib"), ...sources("app")]) {
    for (const insert of text.matchAll(/outboxMessage\.(?:create|createMany)\(/g)) {
      const window = text.slice(insert.index, insert.index + 400);
      for (const match of window.matchAll(/kind:\s*(?:"([a-z][a-z-]*)"|([A-Z_]+)(?=[^A-Z_]))/g)) {
        const kind = match[1] ?? CONSTANTS[match[2]!];
        if (!kind) throw new Error(`Unknown kind constant ${match[2]} next to an outbox insert`);
        kinds.add(kind);
      }
    }
  }
  return kinds;
}

/** Kinds the worker has a delivery branch for. */
function deliveredKinds(): Set<string> {
  const text = readFileSync(join(root, "lib/outbox.ts"), "utf8");
  const kinds = new Set([...text.matchAll(/message\.kind === "([a-z][a-z-]*)"/g)].map((match) => match[1]!));
  if (text.includes("message.kind === FEEDBACK_CERTIFICATE_OUTBOX_KIND")) kinds.add(FEEDBACK_CERTIFICATE_OUTBOX_KIND);
  if (text.includes("isSponsorPortalOutboxKind(message.kind)")) for (const kind of SPONSOR_PORTAL_OUTBOX_KINDS) kinds.add(kind);
  if (text.includes("isSpeakerPortalOutboxKind(message.kind)")) for (const kind of SPEAKER_PORTAL_OUTBOX_KINDS) kinds.add(kind);
  if (text.includes("message.kind === RETENTION_NOTICE_OUTBOX_KIND")) kinds.add(RETENTION_NOTICE_OUTBOX_KIND);
  if (text.includes("CREW_SHIFT_OUTBOX_KINDS.includes(message.kind)")) for (const kind of CREW_SHIFT_OUTBOX_KINDS) kinds.add(kind);
  if (text.includes("isProposalDecisionKind(message.kind)")) for (const kind of DECISION_OUTBOX_KIND_LIST) kinds.add(kind);
  return kinds;
}

describe("email categories", () => {
  it("maps each kind to a known category", () => {
    for (const kind of OUTBOX_KINDS) expect(EMAIL_CATEGORIES).toContain(OUTBOX_KIND_CATEGORIES[kind]);
    expect(OPT_OUT_CATEGORIES).not.toContain("essential");
  });

  it("categorises every kind the outbox queues", () => {
    const queued = queuedKinds();
    expect(queued.size).toBeGreaterThan(15);
    const missing = [...queued].filter((kind) => emailCategoryOf(kind) === null);
    expect(missing, "add the kind to OUTBOX_KIND_CATEGORIES in lib/email/categories.ts").toEqual([]);
  });

  it("categorises every kind the worker delivers, and lists no kind the worker cannot deliver", () => {
    const delivered = deliveredKinds();
    expect([...delivered].filter((kind) => emailCategoryOf(kind) === null)).toEqual([]);
    expect(OUTBOX_KINDS.filter((kind) => !delivered.has(kind))).toEqual([]);
  });

  it("categorises every kind in the worker's ordering and rollout lists", () => {
    for (const kind of [...BULK_OUTBOX_KINDS, ...ACCOUNT_OUTBOX_KINDS, ...OUTBOX_KINDS_ADDED_AFTER_1_0, ...OUTBOX_KINDS_ADDED_AFTER_1_1]) {
      expect(emailCategoryOf(kind), kind).not.toBeNull();
    }
    // A kind is added after exactly one release.
    expect(OUTBOX_KINDS_ADDED_AFTER_1_1.filter((kind) => OUTBOX_KINDS_ADDED_AFTER_1_0.includes(kind))).toEqual([]);
  });

  it("lets people opt out of everything an organiser sends to an audience", () => {
    for (const kind of BULK_OUTBOX_KINDS) expect(isOptOutKind(kind), kind).toBe(true);
  });

  it("never lets people opt out of account, ticket and requested mail", () => {
    for (const kind of [
      ...ACCOUNT_OUTBOX_KINDS,
      "mfa-lockout-notice",
      "rsvp-confirmation",
      "rsvp-status",
      "group-booking",
      "team-created",
      "team-member-added",
      "registration-sign-in",
      "submission-link",
      "submission-received",
      "feedback-certificate",
      "event-broadcast-test",
      "email-template-test",
      "retention-notice",
    ]) {
      expect(emailCategoryOf(kind), kind).toBe("essential");
    }
  });

  it("knows nothing about an unknown kind", () => {
    expect(emailCategoryOf("not-a-kind")).toBeNull();
    expect(emailCategoryOf("constructor")).toBeNull();
    expect(isOptOutKind("toString")).toBe(false);
  });
});
