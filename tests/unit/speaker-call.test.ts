import { describe, expect, it } from "vitest";
import { EventPermission } from "@prisma/client";
import {
  callAcceptsProposals,
  callFormatSchema,
  callPhase,
  callSettingsSchema,
  isProposalTokenShape,
  newProposalSchema,
  proposalContentSchema,
  proposalManagePath,
  proposalSubmitterSchema,
  speakerCallPath,
  COUNTED_PROPOSAL_STATUSES,
  PROPOSAL_STATUS_LABELS,
} from "@/lib/speakerCall";
import { generateProposalManageToken, hashProposalManageToken } from "@/lib/speakerCallTokens";
import { avoidsReservedEventGrants, ORG_PERMISSIONS_COVERING_GRANT, RESERVED_EVENT_GRANTS } from "@/lib/permissionCatalogue";
import { createPresetSchema } from "@/lib/organisationRoleRules";
import { asProposalReceivedPayload } from "@/lib/outbox";

const now = new Date("2027-03-01T12:00:00Z");
const hour = 3_600_000;

describe("call phase", () => {
  it("is draft, upcoming, open or closed from the status and the window", () => {
    expect(callPhase({ status: "DRAFT", opensAt: null, closesAt: null }, now)).toBe("draft");
    expect(callPhase({ status: "OPEN", opensAt: null, closesAt: null }, now)).toBe("open");
    expect(callPhase({ status: "OPEN", opensAt: new Date(now.getTime() + hour), closesAt: null }, now)).toBe("upcoming");
    expect(callPhase({ status: "OPEN", opensAt: new Date(now.getTime() - hour), closesAt: new Date(now.getTime() + hour) }, now)).toBe("open");
    // The closing time itself is closed.
    expect(callPhase({ status: "OPEN", opensAt: null, closesAt: now }, now)).toBe("closed");
    expect(callPhase({ status: "CLOSED", opensAt: null, closesAt: new Date(now.getTime() + hour) }, now)).toBe("closed");
    // A draft stays a draft whatever its window says.
    expect(callPhase({ status: "DRAFT", opensAt: new Date(now.getTime() - hour), closesAt: null }, now)).toBe("draft");
  });

  it("takes proposals only while open", () => {
    expect(callAcceptsProposals({ status: "OPEN", opensAt: null, closesAt: null }, now)).toBe(true);
    expect(callAcceptsProposals({ status: "CLOSED", opensAt: null, closesAt: null }, now)).toBe(false);
    expect(callAcceptsProposals({ status: "DRAFT", opensAt: null, closesAt: null }, now)).toBe(false);
  });

  it("counts every proposal but a withdrawal against the per-person limit", () => {
    expect(COUNTED_PROPOSAL_STATUSES).not.toContain("WITHDRAWN");
    expect(COUNTED_PROPOSAL_STATUSES).toHaveLength(Object.keys(PROPOSAL_STATUS_LABELS).length - 1);
  });
});

describe("settings and formats", () => {
  it("keeps the window in order and the limit in range", () => {
    const opens = new Date(now.getTime() + hour).toISOString();
    const closes = new Date(now.getTime() + 2 * hour).toISOString();
    expect(callSettingsSchema.safeParse({ opensAt: opens, closesAt: closes }).success).toBe(true);
    expect(callSettingsSchema.safeParse({ opensAt: closes, closesAt: opens }).success).toBe(false);
    expect(callSettingsSchema.safeParse({ opensAt: opens, closesAt: opens }).success).toBe(false);
    expect(callSettingsSchema.parse({ opensAt: "", closesAt: null })).toMatchObject({ opensAt: null, closesAt: null, maxProposalsPerPerson: 3, anonymousReview: false });
    expect(callSettingsSchema.safeParse({ maxProposalsPerPerson: 21 }).success).toBe(false);
    expect(callSettingsSchema.safeParse({ intro: "x".repeat(4001) }).success).toBe(false);
    expect(callSettingsSchema.safeParse({ intro: "bad\u0007text" }).success).toBe(false);
    expect(callSettingsSchema.safeParse({ unexpected: true }).success).toBe(false);
  });

  it("checks format names and lengths", () => {
    expect(callFormatSchema.parse({ name: " Panel ", durationMinutes: "45" })).toEqual({ name: "Panel", durationMinutes: 45, description: "" });
    expect(callFormatSchema.safeParse({ name: "", durationMinutes: 30 }).success).toBe(false);
    expect(callFormatSchema.safeParse({ name: "Talk", durationMinutes: 0 }).success).toBe(false);
    expect(callFormatSchema.safeParse({ name: "Talk", durationMinutes: 1441 }).success).toBe(false);
    expect(callFormatSchema.safeParse({ name: "Two\nlines", durationMinutes: 30 }).success).toBe(false);
  });
});

describe("proposal input", () => {
  const valid = { title: "Repairing everyday electronics", abstract: "A practical session." };

  it("needs a title and an abstract, and normalises the rest", () => {
    expect(proposalContentSchema.parse(valid)).toEqual({ ...valid, formatId: null, level: null, details: "", coSpeakers: [], answers: {} });
    expect(proposalContentSchema.safeParse({ ...valid, title: "" }).success).toBe(false);
    expect(proposalContentSchema.safeParse({ ...valid, abstract: "   " }).success).toBe(false);
    expect(proposalContentSchema.safeParse({ ...valid, title: "x".repeat(151) }).success).toBe(false);
    expect(proposalContentSchema.safeParse({ ...valid, details: "x".repeat(5001) }).success).toBe(false);
    expect(proposalContentSchema.safeParse({ ...valid, level: "EXPERT" }).success).toBe(false);
    expect(proposalContentSchema.parse({ ...valid, level: "", formatId: "" })).toMatchObject({ level: null, formatId: null });
  });

  it("takes up to four co-speakers, with an optional lower-cased email", () => {
    const parsed = proposalContentSchema.parse({ ...valid, coSpeakers: [{ name: "Sam", email: "" }, { name: "Alex", email: "Alex@Example.TEST" }] });
    expect(parsed.coSpeakers).toEqual([{ name: "Sam", email: null }, { name: "Alex", email: "alex@example.test" }]);
    expect(proposalContentSchema.safeParse({ ...valid, coSpeakers: Array.from({ length: 5 }, (_, i) => ({ name: `P${i}`, email: "" })) }).success).toBe(false);
    expect(proposalContentSchema.safeParse({ ...valid, coSpeakers: [{ name: "Sam", email: "not-an-email" }] }).success).toBe(false);
  });

  it("refuses unknown keys and NUL characters", () => {
    expect(proposalContentSchema.safeParse({ ...valid, status: "ACCEPTED" }).success).toBe(false);
    expect(proposalContentSchema.safeParse({ ...valid, title: "a\u0000b" }).success).toBe(false);
    expect(newProposalSchema.safeParse({ orgSlug: "a", eventSlug: "b", proposal: valid, userId: "someone" }).success).toBe(false);
  });

  it("lower-cases the submitter's email", () => {
    expect(proposalSubmitterSchema.parse({ name: "Robin", email: " Robin@Example.TEST " })).toEqual({ name: "Robin", email: "robin@example.test" });
    expect(proposalSubmitterSchema.safeParse({ name: "", email: "robin@example.test" }).success).toBe(false);
  });
});

describe("manage links", () => {
  it("are 256-bit base64url tokens stored as SHA-256 digests", () => {
    const { raw, hash } = generateProposalManageToken();
    expect(isProposalTokenShape(raw)).toBe(true);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashProposalManageToken(raw)).toBe(hash);
    expect(generateProposalManageToken().raw).not.toBe(raw);
    for (const bad of ["", "short", `${raw}x`, raw.slice(1) + "/", 42, null]) expect(isProposalTokenShape(bad)).toBe(false);
  });

  it("build the paths", () => {
    expect(proposalManagePath("abc")).toBe("/proposal/abc");
    expect(speakerCallPath("riverside makers", "spring-meetup")).toBe("/riverside%20makers/spring-meetup/call-for-speakers");
  });

  it("are checked in the outbox payload", () => {
    const token = generateProposalManageToken().raw;
    expect(asProposalReceivedPayload({ to: "robin@example.test", proposalId: "p1", manageToken: token })).not.toBeNull();
    expect(asProposalReceivedPayload({ to: "robin@example.test", proposalId: "p1" })).not.toBeNull();
    expect(asProposalReceivedPayload({ to: "robin@example.test", proposalId: "p1", manageToken: "short" })).toBeNull();
    expect(asProposalReceivedPayload({ to: "not-an-email", proposalId: "p1" })).toBeNull();
    expect(asProposalReceivedPayload({ to: "robin@example.test" })).toBeNull();
  });
});

describe("REVIEW_PROPOSALS grant", () => {
  it("is covered by events.manage and reserved", () => {
    expect(ORG_PERMISSIONS_COVERING_GRANT.REVIEW_PROPOSALS).toEqual(["events.manage"]);
    expect(RESERVED_EVENT_GRANTS).toEqual([EventPermission.REVIEW_PROPOSALS]);
    expect(avoidsReservedEventGrants([EventPermission.CHECK_IN])).toBe(true);
    expect(avoidsReservedEventGrants([EventPermission.CHECK_IN, EventPermission.REVIEW_PROPOSALS])).toBe(false);
  });

  it("can't go into a co-organiser preset yet", () => {
    expect(createPresetSchema.safeParse({ organisationSlug: "org", name: "Door", permissions: [EventPermission.CHECK_IN] }).success).toBe(true);
    expect(createPresetSchema.safeParse({ organisationSlug: "org", name: "Review", permissions: [EventPermission.REVIEW_PROPOSALS] }).success).toBe(false);
  });
});
