import { describe, expect, it } from "vitest";
import type { SpeakerProposalStatus } from "@prisma/client";
import {
  DECISION_OUTBOX_KINDS,
  DECISION_OUTBOX_KIND_LIST,
  UNSCHEDULED_STATUSES,
  abstractToSessionHtml,
  canRespondToProposal,
  canSetDecision,
  defaultSessionMinutes,
  pendingDecisionLine,
  respondSchema,
  scheduleProposalSchema,
  sendDecisionsSchema,
  setDecisionSchema,
} from "@/lib/proposalDecisions";
import { asProposalDecisionPayload, proposalDecisionHasCapability } from "@/lib/proposalDecisionMail";
import { buildProposalDecisionEmail } from "@/lib/email/proposalDecisions";
import { OUTBOX_KIND_CATEGORIES } from "@/lib/email/categories";
import { BULK_OUTBOX_KINDS, OUTBOX_KINDS_ADDED_AFTER_1_1 } from "@/lib/outbox";
import { EMAIL_TEMPLATE_KINDS } from "@/lib/emailTemplates/catalog";
import { STANDARD_PRESET_ID, contentPresets } from "@/lib/emailTemplates/presets";
import { checkEmailTemplate } from "@/lib/emailTemplates/sanitize";
import { generateProposalManageToken } from "@/lib/speakerCallTokens";

/*
 * Call for speakers, part 3 (docs/SPEAKER_CALL.md, "Decisions"): which
 * decisions may be set from which status, when a speaker may answer, the
 * input schemas, the session text copied from a proposal, the outbox
 * payloads and the decision emails.
 */

const STATUSES: SpeakerProposalStatus[] = ["DRAFT", "SUBMITTED", "WITHDRAWN", "ACCEPTED", "WAITLISTED", "REJECTED", "CONFIRMED", "DECLINED"];
const target = { organisationSlug: "riverside-makers", eventId: "evt_1" };

describe("which decisions organisers may set", () => {
  it("takes any decision on a submitted proposal, and accepted or not selected on a waitlisted one", () => {
    for (const decision of ["ACCEPTED", "WAITLISTED", "REJECTED", null] as const) expect(canSetDecision("SUBMITTED", decision)).toBe(true);
    expect(canSetDecision("WAITLISTED", "ACCEPTED")).toBe(true);
    expect(canSetDecision("WAITLISTED", "REJECTED")).toBe(true);
    expect(canSetDecision("WAITLISTED", null)).toBe(true);
    expect(canSetDecision("WAITLISTED", "WAITLISTED")).toBe(false);
  });

  it("never changes a sent acceptance or rejection, a withdrawal or the speaker's answer", () => {
    for (const status of STATUSES.filter((value) => value !== "SUBMITTED" && value !== "WAITLISTED")) {
      for (const decision of ["ACCEPTED", "WAITLISTED", "REJECTED", null] as const) expect(canSetDecision(status, decision), `${status} → ${decision}`).toBe(false);
    }
  });
});

describe("the speaker's answer", () => {
  const end = new Date("2027-05-01T18:00:00Z");
  it("is open only for an accepted proposal before the event ends", () => {
    expect(canRespondToProposal("ACCEPTED", end, new Date("2027-04-30T12:00:00Z"))).toBe(true);
    expect(canRespondToProposal("ACCEPTED", end, end)).toBe(false);
    for (const status of STATUSES.filter((value) => value !== "ACCEPTED")) expect(canRespondToProposal(status, end, new Date("2027-04-01T00:00:00Z")), status).toBe(false);
  });

  it("accepts only CONFIRM or DECLINE", () => {
    expect(respondSchema.safeParse({ response: "CONFIRM" }).success).toBe(true);
    expect(respondSchema.safeParse({ response: "DECLINE" }).success).toBe(true);
    expect(respondSchema.safeParse({ response: "ACCEPTED" }).success).toBe(false);
    expect(respondSchema.safeParse({ response: "CONFIRM", status: "CONFIRMED" }).success).toBe(false);
  });
});

describe("decision schemas", () => {
  it("takes a decision or null, and nothing else", () => {
    expect(setDecisionSchema.safeParse({ ...target, proposalId: "p1", decision: "ACCEPTED" }).success).toBe(true);
    expect(setDecisionSchema.safeParse({ ...target, proposalId: "p1", decision: null }).success).toBe(true);
    expect(setDecisionSchema.safeParse({ ...target, proposalId: "p1", decision: "CONFIRMED" }).success).toBe(false);
    expect(setDecisionSchema.safeParse({ ...target, proposalId: "p1", decision: "ACCEPTED", status: "ACCEPTED" }).success).toBe(false);
    expect(setDecisionSchema.safeParse({ ...target, proposalId: "p\u0000", decision: "ACCEPTED" }).success).toBe(false);
  });

  it("needs the fingerprint of the decisions the organiser saw", () => {
    expect(sendDecisionsSchema.safeParse({ ...target, expected: "a".repeat(64) }).success).toBe(true);
    expect(sendDecisionsSchema.safeParse({ ...target, expected: 3 }).success).toBe(false);
    expect(sendDecisionsSchema.safeParse({ ...target, expected: "A".repeat(64) }).success).toBe(false);
    expect(sendDecisionsSchema.safeParse({ ...target, expected: "a".repeat(63) }).success).toBe(false);
    expect(sendDecisionsSchema.safeParse({ ...target }).success).toBe(false);
  });

  it("places a session that ends after it starts and lasts at most a day", () => {
    const base = { ...target, proposalId: "p1", trackId: "t1", startDateTime: "2027-05-01T09:00:00.000Z" };
    expect(scheduleProposalSchema.safeParse({ ...base, endDateTime: "2027-05-01T09:30:00.000Z" }).success).toBe(true);
    expect(scheduleProposalSchema.safeParse({ ...base, endDateTime: "2027-05-01T09:00:00.000Z" }).success).toBe(false);
    expect(scheduleProposalSchema.safeParse({ ...base, endDateTime: "2027-05-02T09:01:00.000Z" }).success).toBe(false);
    expect(scheduleProposalSchema.safeParse({ ...base, endDateTime: "tomorrow" }).success).toBe(false);
  });
});

describe("what a placed session takes from the proposal", () => {
  it("turns the abstract into escaped paragraphs", () => {
    expect(abstractToSessionHtml("First line\nsecond line\n\nNext <b>paragraph</b> & more")).toBe("<p>First line<br>second line</p><p>Next &lt;b&gt;paragraph&lt;/b&gt; &amp; more</p>");
    expect(abstractToSessionHtml("   ")).toBe("");
  });

  it("lasts as long as the format, or 30 minutes without one", () => {
    expect(defaultSessionMinutes(90)).toBe(90);
    expect(defaultSessionMinutes(null)).toBe(30);
    expect(defaultSessionMinutes(0)).toBe(30);
    expect(defaultSessionMinutes(5000)).toBe(1440);
  });

  it("waits in the tray once accepted or confirmed", () => {
    expect([...UNSCHEDULED_STATUSES].sort()).toEqual(["ACCEPTED", "CONFIRMED"]);
  });

  it("summarises pending decisions", () => {
    expect(pendingDecisionLine({ ACCEPTED: 2, WAITLISTED: 0, REJECTED: 5 })).toBe("2 accepted, 5 not selected");
  });
});

describe("decision emails in the outbox", () => {
  it("are essential mail, new since 1.1, and not bulk (bulk kinds are opt-out-able)", () => {
    for (const kind of DECISION_OUTBOX_KIND_LIST) {
      expect(OUTBOX_KIND_CATEGORIES[kind]).toBe("essential");
      expect(OUTBOX_KINDS_ADDED_AFTER_1_1).toContain(kind);
      expect(BULK_OUTBOX_KINDS).not.toContain(kind);
    }
  });

  it("checks payloads, and only an acceptance may carry a response token", () => {
    const token = generateProposalManageToken().raw;
    expect(asProposalDecisionPayload("proposal-accepted", { to: "robin@example.test", proposalId: "p1", responseToken: token })).toEqual({ to: "robin@example.test", proposalId: "p1", responseToken: token });
    expect(asProposalDecisionPayload("proposal-accepted", { to: "robin@example.test", proposalId: "p1" })).not.toBeNull();
    expect(asProposalDecisionPayload("proposal-rejected", { to: "robin@example.test", proposalId: "p1", responseToken: token })).toBeNull();
    expect(asProposalDecisionPayload("proposal-accepted", { to: "robin@example.test", proposalId: "p1", responseToken: "short" })).toBeNull();
    expect(asProposalDecisionPayload("proposal-waitlisted", { to: "nobody", proposalId: "p1" })).toBeNull();
    expect(asProposalDecisionPayload("proposal-received", { to: "robin@example.test", proposalId: "p1" })).toBeNull();
    expect(proposalDecisionHasCapability("proposal-accepted", { to: "robin@example.test", proposalId: "p1", responseToken: token })).toBe(true);
    expect(proposalDecisionHasCapability("proposal-accepted", { to: "robin@example.test", proposalId: "p1" })).toBe(false);
  });

  it("escape what speakers wrote and link only where they should", () => {
    const params = { to: "robin@example.test", eventTitle: "Repair <Fair>", proposalTitle: "<script>x</script>", formatName: "Talk", eventPath: "/riverside-makers/repair-fair", recipientName: "Robin" };
    const accepted = buildProposalDecisionEmail({ ...params, decision: "ACCEPTED", respondPath: "/proposal/abc", privateLink: true });
    expect(accepted.html).not.toContain("<script>");
    expect(accepted.html).toContain("&lt;script&gt;");
    expect(accepted.html).toContain("/proposal/abc");
    expect(accepted.text).toContain("anyone with it can answer for you");
    const signedIn = buildProposalDecisionEmail({ ...params, decision: "ACCEPTED", respondPath: "/riverside-makers/repair-fair/call-for-speakers", privateLink: false });
    expect(signedIn.text).toContain("Sign in with this email address");
    for (const decision of ["WAITLISTED", "REJECTED"] as const) {
      const email = buildProposalDecisionEmail({ ...params, decision });
      expect(email.html).not.toContain("/proposal/");
      expect(email.html).toContain("/riverside-makers/repair-fair");
    }
  });

  it("each have a designable template whose presets pass the template check", () => {
    for (const [decision, kind] of Object.entries(DECISION_OUTBOX_KINDS)) {
      const definition = EMAIL_TEMPLATE_KINDS.find((entry) => entry.id === kind);
      expect(definition, kind).toBeDefined();
      expect(definition!.group).toBe("Call for speakers");
      expect(definition!.optOut ?? false).toBe(false);
      if (decision === "ACCEPTED") expect(definition!.required).toEqual(["respondUrl"]);
      const presets = contentPresets(kind);
      expect(presets.map((preset) => preset.id)).toContain(STANDARD_PRESET_ID);
      for (const preset of presets) {
        const check = checkEmailTemplate(kind, preset.html, preset.subject ?? null);
        expect(check.issues.filter((issue) => issue.severity === "error"), `${kind}/${preset.id}`).toEqual([]);
      }
    }
  });
});
