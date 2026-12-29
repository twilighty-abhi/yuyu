import { readFileSync } from "node:fs";
import path from "node:path";
import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { ACCOUNT_EXPORT_SECTIONS } from "@/lib/personalData/exportLoaders";
import { personalDataRegistry } from "@/lib/personalData/registry";
import { personalEntries, policyRetentionHandlers } from "@/lib/personalData/run";
import { RETENTION_STAGES, type RetentionTargetKind } from "@/lib/retention/policy";
import type { GroupRetentionCounter, ModelName, PersonalEntry, RegistryEntry } from "@/lib/personalData/types";
import { API_PERSONAL_DATA_SCOPES, API_SCOPES } from "@/lib/api/v1/scopes";
import { OUTBOX_KINDS_ABOUT_REGISTRATIONS } from "@/lib/personalData/anonymise";
import { OUTBOX_KIND_CATEGORIES } from "@/lib/email/categories";

/*
 * The personal data registry against the Prisma schema (DMMF): every model
 * must be classified, so a pull request that adds a table has to say whether
 * it holds personal data and, if so, what the export, account deletion,
 * anonymising and retention do with it (docs/PERSONAL_DATA.md). The
 * cascade and set-null claims are checked against the real foreign keys, so
 * a schema change that breaks one fails here.
 */

const models = Prisma.dmmf.datamodel.models;
const modelByName = new Map(models.map((model) => [model.name, model]));
const registry = personalDataRegistry as Record<string, RegistryEntry>;
const personal = personalEntries();

/** Models whose rows point at a person: an account, a registration, a booking or a pass. */
const PERSON_MODELS = new Set(["User", "RSVP", "PassBooking", "Pass"]);
/** Column names that look personal: an email, a phone number or a user id. */
const PERSONAL_LOOKING = /(?:^|[a-z])(?:Email|Phone|UserId)$|^(?:email|phone|userId)$/;

function relationsTo(modelName: string, target: string) {
  return (modelByName.get(modelName)?.fields ?? []).filter((field) => field.kind === "object" && field.type === target && (field.relationFromFields?.length ?? 0) > 0);
}

describe("personal data registry: coverage", () => {
  it("classifies every Prisma model, and nothing else", () => {
    const missing = models.map((model) => model.name).filter((name) => !(name in registry));
    expect(missing, "add these models to lib/personalData/registry.ts (docs/PERSONAL_DATA.md)").toEqual([]);
    const stale = Object.keys(registry).filter((name) => !modelByName.has(name));
    expect(stale, "these registry entries name no Prisma model").toEqual([]);
  });

  it("gives every entry a reason or a description", () => {
    for (const [name, entry] of Object.entries(registry)) {
      if (entry.personal) expect(entry.about.trim(), name).not.toBe("");
      else expect(entry.reason.trim(), name).not.toBe("");
    }
  });

  it("lists only columns that exist on the model", () => {
    for (const [name, entry] of Object.entries(registry)) {
      const fields = new Set(modelByName.get(name)!.fields.map((field) => field.name));
      const listed = entry.personal ? entry.fields : entry.reviewedFields ?? [];
      for (const field of listed) expect(fields.has(field), `${name}.${field}`).toBe(true);
      if (entry.personal) expect(entry.fields.length, `${name} lists no personal columns`).toBeGreaterThan(0);
    }
  });

  it("classifies every model that points at a person as personal", () => {
    for (const model of models) {
      const entry = registry[model.name];
      if (entry.personal) continue;
      const pointers = model.fields.filter((field) => field.kind === "object" && PERSON_MODELS.has(field.type) && (field.relationFromFields?.length ?? 0) > 0);
      expect(pointers.map((field) => field.name), `${model.name} references a person but is classified not personal`).toEqual([]);
    }
  });

  it("makes a not-personal model acknowledge every column that looks personal", () => {
    for (const model of models) {
      const entry = registry[model.name];
      if (entry.personal) continue;
      const reviewed = new Set(entry.reviewedFields ?? []);
      const looking = model.fields.filter((field) => field.kind === "scalar" && PERSONAL_LOOKING.test(field.name)).map((field) => field.name);
      expect(looking.filter((field) => !reviewed.has(field)), `${model.name}: classify it personal, or list these in reviewedFields with the reason`).toEqual([]);
    }
  });
});

describe("personal data registry: account deletion", () => {
  it("matches every cascade and set-null claim to a real foreign key", () => {
    for (const [name, entry] of personal) {
      const rule = entry.deleteForUser;
      if (rule.action !== "cascade" && rule.action !== "set-null") continue;
      const expected = rule.action === "cascade" ? "Cascade" : "SetNull";
      const relations = relationsTo(name, rule.from);
      expect(relations.length, `${name} has no foreign key to ${rule.from}`).toBeGreaterThan(0);
      expect(relations.some((field) => field.relationOnDelete === expected), `${name} → ${rule.from} is not ON DELETE ${expected}`).toBe(true);
    }
  });

  it("reaches the account from every cascade chain", () => {
    // A cascade from another model must end at User, e.g. MobileRefreshTokenHistory → MobileSession → User.
    for (const [name, entry] of personal) {
      let rule = entry.deleteForUser;
      let current: string = name;
      const seen = new Set<string>();
      while (rule.action === "cascade" && rule.from !== "User") {
        expect(seen.has(current), `cascade loop at ${current}`).toBe(false);
        seen.add(current);
        current = rule.from;
        const parent = registry[current];
        expect(parent?.personal, `${name}: ${current} must be personal`).toBe(true);
        rule = (parent as PersonalEntry).deleteForUser;
      }
    }
  });

  it("reserves the account action for the User model", () => {
    for (const [name, entry] of personal) {
      if (entry.deleteForUser.action === "account") expect(name).toBe("User");
    }
    expect(personalDataRegistry.User.deleteForUser.action).toBe("account");
  });

  it("anonymises a model on account deletion only when it has an anonymise rule", () => {
    for (const [name, entry] of personal) {
      if (entry.deleteForUser.action !== "anonymise") continue;
      expect(entry.anonymise, name).not.toMatchObject({ action: "not-applicable" });
    }
  });
});

describe("personal data registry: anonymise", () => {
  it("uses registration handlers only on registrations and their dependants, booking handlers only on bookings", () => {
    for (const [name, entry] of personal) {
      const rule = entry.anonymise;
      if (!("target" in rule)) continue;
      // A model no foreign key reaches says how its rows are found instead (OutboxMessage, by its payload).
      if (rule.matchedBy !== undefined) {
        expect(rule.matchedBy.trim(), name).not.toBe("");
        expect(relationsTo(name, "RSVP").length + relationsTo(name, "PassBooking").length, `${name} has a foreign key: drop matchedBy`).toBe(0);
        continue;
      }
      if (rule.target === "registration") expect(name === "RSVP" || relationsTo(name, "RSVP").length > 0, `${name} is not keyed by a registration`).toBe(true);
      if (rule.target === "booking") expect(name === "PassBooking" || relationsTo(name, "PassBooking").length > 0, `${name} is not keyed by a booking`).toBe(true);
    }
  });

  it("deletes only real, guest-facing outbox kinds when anonymising registrations", () => {
    for (const kind of OUTBOX_KINDS_ABOUT_REGISTRATIONS) expect(Object.keys(OUTBOX_KIND_CATEGORIES), kind).toContain(kind);
    // Staff mail the same account gets about the event is not about the registration.
    expect(OUTBOX_KINDS_ABOUT_REGISTRATIONS).not.toContain("event-broadcast-test");
    expect(OUTBOX_KINDS_ABOUT_REGISTRATIONS).not.toContain("crew-removed-notice");
  });

  it("gives every personal model that hangs off a registration or booking an explicit rule", () => {
    for (const [name, entry] of personal) {
      const dependsOnPerson = relationsTo(name, "RSVP").length > 0 || relationsTo(name, "PassBooking").length > 0;
      if (!dependsOnPerson) continue;
      expect(entry.anonymise, `${name} hangs off a registration or booking`).not.toMatchObject({ action: "not-applicable" });
    }
  });
});

describe("personal data registry: export", () => {
  it("has exactly one loader per export section", () => {
    const owners = new Map<string, string[]>();
    for (const [name, entry] of personal) {
      const rule = entry.exportForUser;
      if ("section" in rule) owners.set(rule.section, [...(owners.get(rule.section) ?? []), name]);
    }
    for (const section of Object.keys(ACCOUNT_EXPORT_SECTIONS)) expect(owners.get(section), section).toHaveLength(1);
    expect([...owners.keys()].sort()).toEqual(Object.keys(ACCOUNT_EXPORT_SECTIONS).sort());
  });

  it("points every included model at a section that exists", () => {
    for (const [name, entry] of personal) {
      const rule = entry.exportForUser;
      if ("includedIn" in rule) expect(Object.keys(ACCOUNT_EXPORT_SECTIONS), name).toContain(rule.includedIn);
      if ("excluded" in rule) expect(rule.excluded.trim(), name).not.toBe("");
    }
  });
});

describe("personal data registry: retention", () => {
  it("provides each event-group removal counter exactly once", () => {
    const counters: GroupRetentionCounter[] = [];
    for (const [, entry] of personal) {
      if (entry.retention.action === "remove" && entry.retention.eventGroup) counters.push(entry.retention.eventGroup.counter);
    }
    expect(counters.sort()).toEqual(["answers", "consents", "guardianDetails"]);
  });

  it("keeps the event-group removal to guardian details, consent and answers", () => {
    const models = personal.filter(([, entry]) => entry.retention.action === "remove" && entry.retention.eventGroup).map(([name]) => name);
    expect(models.sort()).toEqual(["Pass", "PassAnswer", "PassBooking"] satisfies ModelName[]);
  });
});

describe("personal data registry: disclosures", () => {
  const disclosures = personal.flatMap(([name, entry]) => (entry.disclosures ?? []).map((disclosure) => ({ name, ...disclosure })));

  it("lists only columns that exist on the model, with a note", () => {
    for (const disclosure of disclosures) {
      const fields = new Set(modelByName.get(disclosure.name)!.fields.map((field) => field.name));
      expect(disclosure.fields.length, `${disclosure.name} → ${disclosure.scope} lists no columns`).toBeGreaterThan(0);
      for (const field of disclosure.fields) expect(fields.has(field), `${disclosure.name}.${field} (${disclosure.scope})`).toBe(true);
      expect(disclosure.note.trim(), `${disclosure.name} → ${disclosure.scope}`).not.toBe("");
    }
  });

  it("registers exactly the machine API scopes that return personal data", () => {
    // A new scope that returns personal data goes in API_PERSONAL_DATA_SCOPES and in the entries it reads from.
    const disclosed = [...new Set(disclosures.filter((disclosure) => disclosure.channel === "machine-api").map((disclosure) => disclosure.scope))].sort();
    expect(disclosed).toEqual([...API_PERSONAL_DATA_SCOPES].sort());
    for (const scope of disclosed) expect(API_SCOPES).toContain(scope);
  });

  it("never discloses a secret column", () => {
    const secret = /token|hash|secret|password|encrypted|recoveryCodes/i;
    for (const disclosure of disclosures) {
      expect(disclosure.fields.filter((field) => secret.test(field)), `${disclosure.name} → ${disclosure.scope}`).toEqual([]);
    }
  });

  it("names every disclosed scope in docs/PERSONAL_DATA.md", () => {
    const doc = readFileSync(path.join(process.cwd(), "docs", "PERSONAL_DATA.md"), "utf8");
    for (const scope of API_PERSONAL_DATA_SCOPES) expect(doc, scope).toContain(`| \`${scope}\` |`);
  });
});

describe("personal data registry: retention policies (docs/RETENTION.md)", () => {
  const TARGETS: RetentionTargetKind[] = ["event", "eventGroup", "occurrence"];

  it("pins which models each policy step removes", () => {
    const steps: Record<string, string[]> = {};
    for (const target of TARGETS) {
      for (const stage of RETENTION_STAGES) {
        const models = policyRetentionHandlers(target, stage).map(({ model }) => model);
        if (models.length > 0) steps[`${target}:${stage}`] = models;
      }
    }
    expect(steps).toEqual({
      "event:answers": ["RsvpAnswer"],
      "event:feedbackText": ["EventFeedbackAnswer"],
      "event:guests": ["EventInvite", "RSVP", "EventFeedbackAnswer"],
      "eventGroup:answers": ["PassAnswer"],
      "eventGroup:guests": ["PassBooking"],
      "occurrence:guests": ["RSVP"],
    });
  });

  it("anonymises a model through its registration or booking only when it has a handler for one", () => {
    for (const [name, entry] of personal) {
      if (entry.retention.action !== "anonymised") continue;
      expect("target" in entry.anonymise, `${name} has no registration or booking anonymise handler`).toBe(true);
    }
  });

  it("never keeps a model a registration or booking handler removes: the guests stage reaches it", () => {
    for (const [name, entry] of personal) {
      if (!("target" in entry.anonymise)) continue;
      expect(entry.retention.action, `${name}: retention would leave it after anonymising`).not.toBe("keep");
    }
  });
});

describe("personal data registry: documentation", () => {
  it("names every personal model, and only those, in the docs/PERSONAL_DATA.md table", () => {
    const doc = readFileSync(path.join(process.cwd(), "docs", "PERSONAL_DATA.md"), "utf8");
    const rows = [...doc.matchAll(/^\| `([A-Za-z]+)` \|/gm)].map((match) => match[1]);
    expect(rows.sort()).toEqual(personal.map(([name]) => name).sort());
  });
});
