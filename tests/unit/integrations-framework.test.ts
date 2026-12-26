import { describe, expect, it } from "vitest";
import {
  answerColumnKey,
  auditColumnNames,
  cleanSyncValue,
  isSyncColumnKey,
  MAX_SYNC_COLUMNS,
  MAX_SYNC_VALUE_LENGTH,
  syncColumnHeaders,
  syncColumnOptions,
  syncRowValues,
  groupSyncAnswers,
  validateSyncColumns,
  type SyncRegistration,
} from "@/lib/integrations/columns";
import { decryptIntegrationCredentials, encryptIntegrationCredentials, IntegrationCredentialsUnreadableError } from "@/lib/integrations/credentials";
import { describeIntegrationFailure, IntegrationProviderError } from "@/lib/integrations/adapter";
import { integrationAdapterFor, setIntegrationAdapterForTests } from "@/lib/integrations/adapters";
import { integrationRetryDelayMs } from "@/lib/integrations/worker";
import { startOfMinute } from "@/lib/integrations/quota";
import { INTEGRATION_PROVIDER_LABELS, INTEGRATION_PROVIDERS, isIntegrationProvider } from "@/lib/integrations/providers";
import { createFakeIntegrationAdapter } from "../helpers/fakeIntegrationAdapter";

process.env.MFA_ENCRYPTION_KEY ||= Buffer.alloc(32, 9).toString("base64");

const individual = { registrationMode: "INDIVIDUAL", fields: [{ id: "fld_diet", label: "Dietary needs" }, { id: "fld_size", label: "  " }] };
const team = { registrationMode: "TEAM", fields: [] };

function registration(overrides: Partial<SyncRegistration> = {}): SyncRegistration {
  return {
    id: "rsvp_1",
    status: "CONFIRMED",
    isCrew: false,
    createdAt: new Date("2031-06-01T09:30:00Z"),
    checkedInAt: null,
    name: "Ada Lovelace",
    email: "ada@example.test",
    team: null,
    answers: new Map(),
    ...overrides,
  };
}

describe("integration columns", () => {
  it("offers the fixed columns, team columns on team events, then each question", () => {
    expect(syncColumnOptions(individual).map((option) => [option.key, option.label, option.kind])).toEqual([
      ["name", "Name", "fixed"],
      ["email", "Email", "fixed"],
      ["status", "Status", "fixed"],
      ["registeredAt", "Registered at", "fixed"],
      ["checkedInAt", "Checked in at", "fixed"],
      ["answer:fld_diet", "Dietary needs", "answer"],
      ["answer:fld_size", "Untitled question", "answer"],
    ]);
    expect(syncColumnOptions(team).map((option) => option.key)).toEqual(["name", "email", "status", "registeredAt", "checkedInAt", "team", "teamRole"]);
  });

  it("never offers or accepts a bearer link, token or account id as a column", () => {
    for (const key of ["ticketUrl", "checkInToken", "certificateUrl", "userId", "guardianEmail", "answer:", "answer:../x", "answer:a b"]) {
      expect(isSyncColumnKey(key), key).toBe(false);
    }
    const keys = syncColumnOptions({ ...individual, registrationMode: "TEAM" }).map((option) => option.key);
    expect(keys.join(" ")).not.toMatch(/token|ticket|url|user|guardian|pass/i);
  });

  it("validates a choice against what the event offers and keeps the event's order", () => {
    const options = syncColumnOptions(individual);
    expect(validateSyncColumns([answerColumnKey("fld_diet"), "email", "name", "email"], options)).toEqual({ ok: true, columns: ["name", "email", "answer:fld_diet"] });
    expect(validateSyncColumns([], options)).toEqual({ ok: false, error: "Choose at least one column." });
    expect(validateSyncColumns(["team"], options)).toMatchObject({ ok: false });
    expect(validateSyncColumns([answerColumnKey("fld_other_event")], options)).toMatchObject({ ok: false });
    const many = Array.from({ length: MAX_SYNC_COLUMNS + 1 }, (_, index) => answerColumnKey(`f${index}`));
    expect(validateSyncColumns(many, options)).toEqual({ ok: false, error: `Choose at most ${MAX_SYNC_COLUMNS} columns.` });
  });

  it("keeps a placeholder header for a deleted question so other columns never shift", () => {
    expect(syncColumnHeaders(["name", "answer:gone", "answer:fld_diet"], individual)).toEqual(["Name", "Removed question", "Dietary needs"]);
    expect(auditColumnNames(["name", "answer:fld_diet"], individual)).toBe("Name, Dietary needs");
  });

  it("keeps every choice of a multiple-choice answer in one cell", () => {
    const blank = { valueBool: null, valueNumber: null, valueDate: null };
    const answers = groupSyncAnswers([
      { fieldId: "fld_diet", valueText: "Vegetarian", ...blank },
      { fieldId: "fld_size", valueText: "M", ...blank },
      { fieldId: "fld_diet", valueText: "Nut-free", ...blank },
      { fieldId: "fld_diet", valueText: "", ...blank },
    ]);
    expect(syncRowValues(["answer:fld_diet", "answer:fld_size"], registration({ answers }), "UTC")).toEqual({
      "answer:fld_diet": "Vegetarian, Nut-free",
      "answer:fld_size": "M",
    });
  });

  it("formats values as plain text in the event's time zone", () => {
    const answers = new Map([
      ["fld_diet", [{ valueText: "Vegetarian", valueBool: null, valueNumber: null, valueDate: null }]],
      ["fld_size", [{ valueText: null, valueBool: true, valueNumber: null, valueDate: null }]],
    ]);
    const row = registration({ answers, checkedInAt: new Date("2031-06-01T10:00:00Z"), status: "PENDING_APPROVAL" });
    expect(syncRowValues(["name", "email", "status", "registeredAt", "checkedInAt", "answer:fld_diet", "answer:fld_size", "answer:missing"], row, "Asia/Kolkata")).toEqual({
      name: "Ada Lovelace",
      email: "ada@example.test",
      status: "Pending approval",
      registeredAt: "2031-06-01T15:00:00+05:30",
      checkedInAt: "2031-06-01T15:30:00+05:30",
      "answer:fld_diet": "Vegetarian",
      "answer:fld_size": "Yes",
      "answer:missing": "",
    });
    expect(syncRowValues(["status"], registration({ isCrew: true }), "UTC")).toEqual({ status: "Crew" });
    expect(syncRowValues(["status"], registration({ status: "REJECTED" }), "UTC")).toEqual({ status: "Declined" });
    expect(syncRowValues(["team", "teamRole"], registration({ team: { name: "Rockets", leaderRsvpId: "rsvp_1" } }), "UTC")).toEqual({ team: "Rockets", teamRole: "Leader" });
    expect(syncRowValues(["team", "teamRole"], registration({ team: { name: "Rockets", leaderRsvpId: "other" } }), "UTC")).toEqual({ team: "Rockets", teamRole: "Member" });
    expect(syncRowValues(["team", "teamRole"], registration(), "UTC")).toEqual({ team: "", teamRole: "Solo" });
  });

  it("strips control characters and caps long values", () => {
    expect(cleanSyncValue("a\u0000b\u0007c\nd\te")).toBe("abc\nd\te");
    const long = cleanSyncValue("x".repeat(MAX_SYNC_VALUE_LENGTH + 50));
    expect(long).toHaveLength(MAX_SYNC_VALUE_LENGTH);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("integration credentials", () => {
  it("round-trips, binds the ciphertext to the organisation and never stores the token in clear", () => {
    const sealed = encryptIntegrationCredentials("org_a", { accessToken: "ya29.secret-token", refreshToken: "1//refresh", extra: { workspace: "w1" } });
    expect(sealed).toMatch(/^v1\./);
    expect(sealed).not.toContain("secret-token");
    expect(decryptIntegrationCredentials("org_a", sealed)).toEqual({ accessToken: "ya29.secret-token", refreshToken: "1//refresh", extra: { workspace: "w1" } });
    expect(() => decryptIntegrationCredentials("org_b", sealed)).toThrow(IntegrationCredentialsUnreadableError);
    // Two encryptions of the same value differ (random IV).
    expect(encryptIntegrationCredentials("org_a", { accessToken: "same" })).not.toBe(encryptIntegrationCredentials("org_a", { accessToken: "same" }));
  });

  it("refuses tampered, malformed or unknown-version values without revealing why", () => {
    const sealed = encryptIntegrationCredentials("org_a", { accessToken: "tok" });
    const parts = sealed.split(".");
    const tampered = [parts[0], parts[1], parts[2], `${parts[3]!.slice(0, -2)}AA`].join(".");
    for (const value of [tampered, "v2.a.b.c", "v1.a.b", "", `${sealed}.extra`]) {
      expect(() => decryptIntegrationCredentials("org_a", value), value).toThrow(IntegrationCredentialsUnreadableError);
    }
    expect(() => encryptIntegrationCredentials("org_a", { accessToken: "" })).toThrow();
    expect(() => encryptIntegrationCredentials("org_a", { accessToken: "x", unexpected: "y" } as never)).toThrow();
  });
});

describe("integration adapters and errors", () => {
  it("describes failures without provider text it was not given", () => {
    expect(describeIntegrationFailure(new IntegrationProviderError("rate_limited", "Slow down", 5000))).toEqual({ kind: "rate_limited", message: "Slow down", retryAfterMs: 5000 });
    expect(describeIntegrationFailure(new TypeError("Bearer ya29.leaked at https://example.test/?token=abc"))).toEqual({ kind: "transient", message: "The sync failed; Yuyu will try again" });
    const timeout = new Error("timed out");
    timeout.name = "TimeoutError";
    expect(describeIntegrationFailure(timeout)).toEqual({ kind: "transient", message: "The service did not answer in time" });
  });

  it("ships the built-in adapters; tests may swap one in and back", () => {
    expect(INTEGRATION_PROVIDERS).toEqual(["GOOGLE_SHEETS", "NOTION"]);
    for (const provider of INTEGRATION_PROVIDERS) {
      expect(INTEGRATION_PROVIDER_LABELS[provider].label).toBeTruthy();
      const builtIn = integrationAdapterFor(provider);
      if (builtIn) expect(builtIn.provider).toBe(provider);
    }
    expect(integrationAdapterFor("GOOGLE_SHEETS")?.provider).toBe("GOOGLE_SHEETS");
    expect(integrationAdapterFor("NOTION")?.provider).toBe("NOTION");
    expect(isIntegrationProvider("NOTION")).toBe(true);
    expect(isIntegrationProvider("DROPBOX")).toBe(false);
    const builtInNotion = integrationAdapterFor("NOTION");
    const fake = createFakeIntegrationAdapter({ provider: "NOTION" });
    setIntegrationAdapterForTests("NOTION", fake.adapter);
    expect(integrationAdapterFor("NOTION")).toBe(fake.adapter);
    setIntegrationAdapterForTests("NOTION", null);
    // Removing the override falls back to the adapter this build ships.
    expect(integrationAdapterFor("NOTION")).toBe(builtInNotion);
  });

  it("backs off 1, 2, 5, 10, 30 minutes, then hourly", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map((failures) => integrationRetryDelayMs(failures) / 60_000)).toEqual([1, 2, 5, 10, 30, 60, 60, 60]);
    expect(integrationRetryDelayMs(0)).toBe(60_000);
  });

  it("counts quota per clock minute", () => {
    expect(startOfMinute(new Date("2031-01-01T10:15:59.999Z")).toISOString()).toBe("2031-01-01T10:15:00.000Z");
  });
});
