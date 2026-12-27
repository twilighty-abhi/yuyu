import type { IdCardPrintSettings } from "@/lib/idCardPrint";

/*
 * Shared badge designs (docs/FEATURES.md, "Badge printing"): the rules a
 * check-in desk follows to decide which design it prints with. Pure and
 * browser-safe; the desk's storage lives in components/checkin/id-card.
 *
 * - The event's shared design (EventBadgeDesign) is what every desk prints.
 * - A desk keeps a working copy in its browser. Edits stay on the device
 *   until someone with check-in access chooses "Save for all desks".
 * - When a newer shared version appears, the desk switches to it, even over
 *   its own unsaved changes (the designer says so), so desks never drift.
 * - A design kept only in a browser from before sharing existed is offered
 *   for saving the first time the designer opens, instead of being lost.
 */

/** The shared design as the server hands it to a desk. */
export type SharedBadgeDesign = {
  version: number;
  settings: IdCardPrintSettings;
  /** ISO timestamp of the last save. */
  updatedAt: string;
};

export type UploadBadgeBackgroundResult =
  | { ok: true; data: { url: string } }
  | { ok: false; error: string };

/** What a desk remembers about the shared design its working copy came from. */
export type BadgeDesignSyncMeta = {
  /** The shared version the working copy is based on; 0 when there was none. */
  version: number;
  /** The working copy has changes that are not in that shared version. */
  dirty: boolean;
};

export type SaveBadgeDesignResult =
  | { ok: true; data: SharedBadgeDesign }
  | { ok: false; error: string; conflict?: SharedBadgeDesign };

/** JSON with object keys sorted, so two designs compare by content, not key order. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function sameBadgeDesign(a: IdCardPrintSettings, b: IdCardPrintSettings) {
  return stableJson(a) === stableJson(b);
}

/** The newer of two shared designs (by version), or whichever exists. */
export function newestSharedDesign(a: SharedBadgeDesign | null | undefined, b: SharedBadgeDesign | null | undefined): SharedBadgeDesign | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return b.version > a.version ? b : a;
}

export type DeskDesignInput = {
  /** The working copy saved in this browser, already normalised, or null. */
  local: IdCardPrintSettings | null;
  meta: BadgeDesignSyncMeta | null;
  shared: Pick<SharedBadgeDesign, "version" | "settings"> | null;
};

export type DeskDesignDecision = {
  /** The design this desk prints with; null means the built-in default. */
  settings: IdCardPrintSettings | null;
  /** Write `settings` and `meta` back to the browser (the desk adopted the shared design). */
  persist: boolean;
  meta: BadgeDesignSyncMeta | null;
  /** Adopting the shared design replaced a different working copy that had unsaved changes. */
  replacedLocal: boolean;
};

/**
 * Which design a desk prints with. Without a shared design the working copy
 * (or the default) is used. With one, a working copy based on that version or
 * a newer one stays (it may hold unsaved edits); anything older, or no copy
 * at all, is replaced by the shared design.
 */
export function resolveDeskDesign({ local, meta, shared }: DeskDesignInput): DeskDesignDecision {
  if (!shared) return { settings: local, persist: false, meta, replacedLocal: false };
  if (local && meta && meta.version >= shared.version) return { settings: local, persist: false, meta, replacedLocal: false };
  // A copy with no sync record predates sharing: it counts as unsaved work.
  const hadUnsaved = Boolean(local) && (meta ? meta.dirty : true);
  return {
    settings: shared.settings,
    persist: true,
    meta: { version: shared.version, dirty: false },
    replacedLocal: hadUnsaved && local !== null && !sameBadgeDesign(local, shared.settings),
  };
}

/** The sync record to keep after the desk saves `next` as its working copy. */
export function metaAfterEdit(next: IdCardPrintSettings, shared: Pick<SharedBadgeDesign, "version" | "settings"> | null): BadgeDesignSyncMeta {
  return { version: shared?.version ?? 0, dirty: shared ? !sameBadgeDesign(next, shared.settings) : true };
}

export type DeskDesignStatus =
  /** Printing exactly the shared design. */
  | "shared"
  /** A shared design exists, but this desk has changes that are not in it. */
  | "changed"
  /** No shared design yet: this desk prints its own (or the default) design. */
  | "local";

export function deskDesignStatus(settings: IdCardPrintSettings, shared: Pick<SharedBadgeDesign, "settings"> | null): DeskDesignStatus {
  if (!shared) return "local";
  return sameBadgeDesign(settings, shared.settings) ? "shared" : "changed";
}

/**
 * Offer to save this browser's design for every desk: only when nothing is
 * shared yet, the browser holds a design that differs from the default, the
 * person may save, and they have not said "Not now" on this device.
 */
export function shouldOfferSharedSave(input: {
  canSave: boolean;
  shared: unknown;
  local: IdCardPrintSettings | null;
  defaults: IdCardPrintSettings;
  dismissed: boolean;
}) {
  return input.canSave && !input.shared && !input.dismissed && input.local !== null && !sameBadgeDesign(input.local, input.defaults);
}

/**
 * Parse the shared design a tab on this device last adopted (after saving it,
 * or choosing someone else's), so every tab knows about it, not only the one
 * that saved. The settings still need normalising by the caller. Anything
 * unexpected is treated as none.
 */
export function parseStoredSharedDesign(value: string | null): { version: number; settings: unknown; updatedAt: string } | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<SharedBadgeDesign> | null;
    if (!parsed || typeof parsed !== "object") return null;
    const { version, settings, updatedAt } = parsed;
    if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return null;
    if (typeof updatedAt !== "string" || !settings || typeof settings !== "object") return null;
    return { version, settings, updatedAt };
  } catch {
    return null;
  }
}

/** Parse a stored sync record; anything unexpected is treated as none. */
export function parseSyncMeta(value: string | null): BadgeDesignSyncMeta | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<BadgeDesignSyncMeta> | null;
    if (!parsed || typeof parsed !== "object") return null;
    const version = parsed.version;
    if (typeof version !== "number" || !Number.isInteger(version) || version < 0) return null;
    return { version, dirty: parsed.dirty === true };
  } catch {
    return null;
  }
}
