import type { Prisma, PrismaClient } from "@prisma/client";
import type { AccountExportSource } from "@/lib/accountDataExport";
import type { ApiScope } from "@/lib/api/v1/scopes";
import type { RetentionStage, RetentionTargetKind } from "@/lib/retention/policy";

/**
 * Types for the personal data registry (lib/personalData/registry.ts,
 * docs/PERSONAL_DATA.md). Every Prisma model has exactly one entry: either
 * `personal: false` with the reason, or `personal: true` with the four
 * answers every table holding personal data must give: what goes in the
 * personal export, what account deletion does, what anonymising a
 * registration or booking does, and what retention removes.
 *
 * Handlers take the database client as an argument and never import it, so
 * the registry can be read (and checked against the Prisma schema) without a
 * database, and every handler runs inside the caller's transaction.
 */

export type ModelName = Prisma.ModelName;

/** A Prisma client or interactive-transaction client. */
export type PersonalDataClient = Prisma.TransactionClient | PrismaClient;

/* ---------- Personal export ---------- */

/** The sections of the personal export source, one loader each. */
export type ExportSectionKey = keyof AccountExportSource;

/** Who is exporting: the user id, and the profile row the `user` section loaded. */
export type ExportContext = {
  userId: string;
  user: AccountExportSource["user"];
};

/**
 * This model owns an export section and loads it. Distributive over the
 * section keys, so a loader must return its own section's shape: pairing
 * `memberships` with the feedback loader does not compile.
 */
export type ExportSectionRule = {
  [Section in ExportSectionKey]: {
    section: Section;
    load: (client: PersonalDataClient, context: ExportContext) => Promise<AccountExportSource[Section]>;
    note: string;
  };
}[ExportSectionKey];

export type ExportRule =
  | ExportSectionRule
  /** The model's rows are part of another model's section (loaded there). */
  | { includedIn: ExportSectionKey; note: string }
  /** Deliberately not exported, with the reason. */
  | { excluded: string };

/* ---------- Account deletion ---------- */

/**
 * The account being deleted. `email` is the account's stored address (lower
 * case where Yuyu normalises it), used for rows keyed by email rather than by
 * user id; null when the account has no email.
 */
export type AccountSubject = { userId: string; email: string | null };

export type DeleteForUserHandler = (client: PersonalDataClient, subject: AccountSubject) => Promise<number>;

export type DeletionRule =
  /** Rows go with the parent row by a database cascade (checked against the schema). */
  | { action: "cascade"; from: ModelName; note: string }
  /** Rows stay; the link to the account is cleared by the database (`ON DELETE SET NULL`, checked). */
  | { action: "set-null"; from: ModelName; note: string }
  /** Rows not reached by a foreign key (keyed by email, for example) are deleted by this handler. */
  | { action: "delete"; run: DeleteForUserHandler; note: string }
  /** The person's registrations and bookings are anonymised through the `anonymise` rules. */
  | { action: "anonymise"; note: string }
  /** Account deletion does nothing to these rows directly; the reason says what does. */
  | { action: "none"; reason: string }
  /** The `User` row itself: deleting it runs the cascades and set-nulls above. */
  | { action: "account"; note: string };

/* ---------- Anonymising (keep the row for counts, drop the person) ---------- */

/** What is being anonymised: registrations (RSVP ids) or event-group bookings (PassBooking ids). */
export type AnonymiseTarget = "registration" | "booking";

export type AnonymiseHandler = (client: PersonalDataClient, ids: readonly string[], now: Date) => Promise<number>;

export type AnonymiseRule =
  | {
      target: AnonymiseTarget;
      run: AnonymiseHandler;
      note: string;
      /**
       * Set for a model no foreign key ties to the registration or booking:
       * how its rows are found instead. Such a handler runs before the
       * target's other handlers, while the rows still hold the person's
       * name and address.
       */
      matchedBy?: string;
    }
  /** The rows stay as they are when their registration or booking is anonymised. */
  | { action: "keep"; reason: string }
  /** Not reached from a registration or booking. */
  | { action: "not-applicable"; reason: string };

/* ---------- Retention ---------- */

/**
 * A retention scope. `eventGroup` is the organiser's "Remove personal
 * details" after an event group ends (lib/core/groupPersonalData.ts).
 * Organisation retention policies (roadmap 2.3) use `policy` handlers below.
 */
export type RetentionScope = { kind: "eventGroup"; groupId: string };

/** What the `eventGroup` removal reports, by counter name. */
export type GroupRetentionCounter = "guardianDetails" | "consents" | "answers";

export type RetentionHandler = {
  /** The counter this handler adds to (shown to the organiser and audited as a count). */
  counter: GroupRetentionCounter;
  /** How many rows still hold what the removal would remove. */
  count: (client: PersonalDataClient, scope: RetentionScope) => Promise<number>;
  /** Remove it; returns the number of rows changed. Idempotent. */
  run: (client: PersonalDataClient, scope: RetentionScope) => Promise<number>;
};

/**
 * One step of an organisation retention policy (docs/RETENTION.md): remove
 * one part (`stage`) of the guests' personal details of one event, event
 * group or series date (`target`, by id). Removes at most `limit` rows and
 * returns how many it changed, so the job can work in short transactions;
 * idempotent, returning 0 once nothing is left. The caller holds the
 * target's row lock, checks the policy, and audits.
 */
export type PolicyRetentionHandler = {
  target: RetentionTargetKind;
  stage: RetentionStage;
  run: (client: PersonalDataClient, targetId: string, limit: number, now: Date) => Promise<number>;
};

export type RetentionRule =
  /** Removed by these scoped handlers. */
  | { action: "remove"; eventGroup?: RetentionHandler; policy?: readonly PolicyRetentionHandler[]; note: string }
  /**
   * Removed through its registration's or booking's `anonymise` rule when a
   * retention policy anonymises the guests (the `guests` stage).
   */
  | { action: "anonymised"; note: string }
  /** Short-lived rows that an existing clean-up job deletes (lib/retention.ts and friends). */
  | { action: "expires"; note: string }
  /** Kept for as long as the parent (event, organisation, account) exists; the reason says why. */
  | { action: "keep"; reason: string };

/* ---------- Disclosures ---------- */

/**
 * Personal data that leaves Yuyu through an integration an organisation set
 * up. `machine-api`: the organisation's own API clients (docs/API.md), only
 * with the named scope granted by an owner. The fields are the model's
 * columns sent (checked against the schema); the note says what else is
 * left out.
 */
export type Disclosure = {
  channel: "machine-api";
  scope: ApiScope;
  fields: readonly string[];
  note: string;
};

/* ---------- Entries ---------- */

export type NotPersonalEntry = {
  personal: false;
  /** Why the model holds no personal data. */
  reason: string;
  /**
   * Columns whose names look personal (an email, phone or user id) but are
   * not, covered by `reason`. The schema check refuses an unlisted one.
   */
  reviewedFields?: readonly string[];
};

export type PersonalEntry = {
  personal: true;
  /** Whose data, in a few words. */
  about: string;
  /** Columns that hold, or point at, personal data (checked against the schema). */
  fields: readonly string[];
  exportForUser: ExportRule;
  deleteForUser: DeletionRule;
  anonymise: AnonymiseRule;
  retention: RetentionRule;
  /** Where its data can leave Yuyu through an integration; absent when nowhere. */
  disclosures?: readonly Disclosure[];
};

export type RegistryEntry = NotPersonalEntry | PersonalEntry;

export type PersonalDataRegistry = { readonly [Model in ModelName]: RegistryEntry };
