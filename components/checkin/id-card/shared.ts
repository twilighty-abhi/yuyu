"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  applyIdCardMergeFields,
  defaultIdCardPrintSettings,
  ID_CARD_TEAM_FIELD_KEY,
  normalizeIdCardPrintSettings,
  type IdCardLayoutElement,
  type IdCardPrintSettings,
} from "@/lib/idCardPrint";
import {
  deskDesignStatus,
  metaAfterEdit,
  newestSharedDesign,
  parseStoredSharedDesign,
  parseSyncMeta,
  resolveDeskDesign,
  shouldOfferSharedSave,
  type BadgeDesignSyncMeta,
  type DeskDesignStatus,
  type SharedBadgeDesign,
} from "@/lib/badgeDesign";

export type IdCardAttendee = {
  displayName: string;
  email: string | null;
  /** Active ticket bearer token used only for rendering this attendee's QR. */
  checkInQrToken: string;
  checkInDetails: Array<{ label: string; value: string }>;
  registrationDetails: Array<{ key: string; label: string; value: string }>;
  /** TEAM events: the attendee's team, for the {{team}} merge field and the Team line. */
  teamName?: string | null;
};

export type RegistrationField = { key: string; label: string };
export type PrintableField = { key: string; label: string; value: string };

export const SAFE_MARGIN_MM = 5;

export const ELEMENT_LABELS: Record<IdCardLayoutElement, string> = {
  header: "Heading",
  name: "Attendee name",
  email: "Email",
  details: "Registration answers",
  qr: "Check-in QR",
  footer: "Footer",
  logo: "Logo",
};

export const registrationFieldKey = (key: string) => `registration:${key}`;

/** The QR and the logo are squares sized by one number; every other item is a text box with a width. */
export const isSquareElement = (element: IdCardLayoutElement) => element === "qr" || element === "logo";

/**
 * Which items appear on the badge. `logo` is whether a logo can be shown at
 * all (the organisation has one); `details` whether any chosen answer has a
 * value for the person shown (or, in the designer, whether any is chosen).
 */
export function visibleElements(settings: IdCardPrintSettings, available: { logo: boolean; details: boolean }): Record<IdCardLayoutElement, boolean> {
  return {
    header: Boolean((settings.showBadgeLabel && settings.badgeLabel.trim()) || (settings.showHeading && settings.heading.trim())),
    name: true,
    email: settings.showEmail,
    details: available.details,
    qr: settings.showQr,
    footer: settings.showFooter && Boolean(settings.footerText.trim()),
    logo: settings.showLogo && available.logo,
  };
}

const storageKey = (eventId: string) => `yuyu:checkin:id-card:${eventId}`;
const syncKey = (eventId: string) => `yuyu:checkin:id-card-sync:${eventId}`;
const offerKey = (eventId: string) => `yuyu:checkin:id-card-offer:${eventId}`;
/** The shared design a tab on this device last adopted, so every open tab knows it. */
const adoptedKey = (eventId: string) => `yuyu:checkin:id-card-shared:${eventId}`;
const settingsChangedEvent = "yuyu:id-card-print-settings-changed";

/* ---------- Browser storage, with an in-memory stand-in ---------- */

// A private or locked-down station may refuse localStorage; the design then
// lasts for this page session only.
const memoryStorage = new Map<string, string>();

function storageGet(key: string): string | null {
  try {
    const value = window.localStorage.getItem(key);
    if (value !== null) return value;
  } catch {
    // Fall through to the in-memory copy.
  }
  return memoryStorage.get(key) ?? null;
}

function storageSet(key: string, value: string) {
  memoryStorage.set(key, value);
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Kept in memory only.
  }
}

/* ---------- The desk's design ---------- */

/**
 * What a desk prints with, worked out from its browser copy and the event's
 * shared design (lib/badgeDesign.ts). Cached per event, so every designer and
 * print sheet on the page reads one object until something changes.
 */
export type DeskDesign = {
  settings: IdCardPrintSettings;
  /** The shared design this desk knows about: the page's copy, or a newer one it saved. */
  shared: SharedBadgeDesign | null;
  status: DeskDesignStatus;
  /** This browser holds its own design and nothing is shared yet: offer to share it. */
  offerSave: boolean;
  /** Opening adopted a newer shared design over unsaved changes on this device. */
  replacedLocal: boolean;
  /** Internal: the browser copy should be overwritten with the shared design. */
  persist: { settings: IdCardPrintSettings; meta: BadgeDesignSyncMeta } | null;
};

type CacheEntry = { key: string; value: DeskDesign };
const deskCache = new Map<string, CacheEntry>();
/** Shared designs this page learned after it loaded (its own saves, conflicts), newer than the page's props. */
const learnedShared = new Map<string, SharedBadgeDesign>();
/** Events whose "replaced your changes" notice was dismissed in this page session. */
const replacedNoticeSeen = new Set<string>();
/**
 * Whether the offer to share applied when the designer first read this
 * event's design in this page session. The offer is about a design the
 * browser already held, so editing a design later never brings it up.
 */
const offerAtFirstRead = new Map<string, boolean>();

function readLocal(eventId: string, eventTitle: string, organisationName: string) {
  const saved = storageGet(storageKey(eventId));
  if (!saved) return null;
  try {
    return normalizeIdCardPrintSettings(JSON.parse(saved), eventTitle, organisationName);
  } catch {
    return null;
  }
}

/** Parsed per raw value, since the store is read on every render. */
const adoptedCache = new Map<string, { raw: string | null; context: string; value: SharedBadgeDesign | null }>();

function readAdopted(eventId: string, eventTitle: string, organisationName: string): SharedBadgeDesign | null {
  const raw = storageGet(adoptedKey(eventId));
  const context = `${eventTitle}|${organisationName}`;
  const cached = adoptedCache.get(eventId);
  if (cached && cached.raw === raw && cached.context === context) return cached.value;
  const stored = parseStoredSharedDesign(raw);
  const value = stored
    ? { version: stored.version, settings: normalizeIdCardPrintSettings(stored.settings, eventTitle, organisationName), updatedAt: stored.updatedAt }
    : null;
  adoptedCache.set(eventId, { raw, context, value });
  return value;
}

function readDesk(eventId: string, eventTitle: string, organisationName: string, pageShared: SharedBadgeDesign | null, canSave: boolean): DeskDesign {
  const shared = newestSharedDesign(newestSharedDesign(pageShared, learnedShared.get(eventId)), readAdopted(eventId, eventTitle, organisationName));
  const key = [shared?.version ?? 0, shared?.updatedAt ?? "", eventTitle, organisationName, canSave ? 1 : 0].join("|");
  const cached = deskCache.get(eventId);
  if (cached && cached.key === key) return cached.value;
  const defaults = defaultIdCardPrintSettings(eventTitle, organisationName);
  const local = readLocal(eventId, eventTitle, organisationName);
  const decision = resolveDeskDesign({ local, meta: parseSyncMeta(storageGet(syncKey(eventId))), shared });
  const settings = decision.settings ?? defaults;
  const offerNow = shouldOfferSharedSave({ canSave, shared, local, defaults, dismissed: storageGet(offerKey(eventId)) === "dismissed" });
  if (!offerAtFirstRead.has(eventId)) offerAtFirstRead.set(eventId, offerNow);
  const value: DeskDesign = {
    settings,
    shared,
    status: deskDesignStatus(settings, shared),
    offerSave: offerNow && (offerAtFirstRead.get(eventId) ?? false),
    replacedLocal: decision.replacedLocal && !replacedNoticeSeen.has(eventId),
    persist: decision.persist && decision.meta ? { settings, meta: decision.meta } : null,
  };
  deskCache.set(eventId, { key, value });
  return value;
}

function invalidate(eventId: string) {
  deskCache.delete(eventId);
  window.dispatchEvent(new Event(settingsChangedEvent));
}

/**
 * The card design for this event and every way to change it, shared by every
 * open designer or print sheet. Edits are kept in this browser (per event) as
 * you go; `adoptShared` takes a shared design (after saving, or "Use theirs").
 * `update` records undo history unless told not to (e.g. the moves in the
 * middle of a drag).
 */
export function useIdCardSettings({
  eventId,
  eventTitle,
  organisationName,
  sharedDesign = null,
  canSaveSharedDesign = false,
}: {
  eventId: string;
  eventTitle: string;
  organisationName: string;
  /** The event's shared design from the page, or null when none is saved. */
  sharedDesign?: SharedBadgeDesign | null;
  /** The person may save the shared design (the signed-in desk, not the PIN station). */
  canSaveSharedDesign?: boolean;
}) {
  const serverDesk = useMemo<DeskDesign>(() => {
    const settings = sharedDesign?.settings ?? defaultIdCardPrintSettings(eventTitle, organisationName);
    return { settings, shared: sharedDesign, status: sharedDesign ? "shared" : "local", offerSave: false, replacedLocal: false, persist: null };
  }, [eventTitle, organisationName, sharedDesign]);
  const subscribe = useCallback((onStoreChange: () => void) => {
    const keys = new Set([storageKey(eventId), syncKey(eventId), offerKey(eventId), adoptedKey(eventId)]);
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || keys.has(event.key)) {
        deskCache.delete(eventId);
        onStoreChange();
      }
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(settingsChangedEvent, onStoreChange);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(settingsChangedEvent, onStoreChange);
    };
  }, [eventId]);
  const desk = useSyncExternalStore(
    subscribe,
    useCallback(() => readDesk(eventId, eventTitle, organisationName, sharedDesign, canSaveSharedDesign), [eventId, eventTitle, organisationName, sharedDesign, canSaveSharedDesign]),
    useCallback(() => serverDesk, [serverDesk]),
  );
  const { settings } = desk;

  // Adopting a newer shared design is written back to this browser once it
  // has been read; writing is idempotent, so a repeated effect is harmless.
  useEffect(() => {
    if (!desk.persist) return;
    storageSet(storageKey(eventId), JSON.stringify(desk.persist.settings));
    storageSet(syncKey(eventId), JSON.stringify(desk.persist.meta));
  }, [desk.persist, eventId]);

  const [undoStack, setUndoStack] = useState<IdCardPrintSettings[]>([]);
  const [redoStack, setRedoStack] = useState<IdCardPrintSettings[]>([]);
  // Handlers read the newest settings even mid-drag, between renders.
  const latest = useRef(desk);
  useLayoutEffect(() => {
    latest.current = desk;
  }, [desk]);

  const write = useCallback((next: IdCardPrintSettings) => {
    storageSet(storageKey(eventId), JSON.stringify(next));
    storageSet(syncKey(eventId), JSON.stringify(metaAfterEdit(next, latest.current.shared)));
    // Show the new settings at once, even before React re-reads the store.
    latest.current = { ...latest.current, settings: next };
    invalidate(eventId);
  }, [eventId]);

  const checkpoint = useCallback(() => {
    setUndoStack((stack) => [...stack.slice(-49), latest.current.settings]);
    setRedoStack([]);
  }, []);

  const update = useCallback((patch: Partial<IdCardPrintSettings>, record = true) => {
    const current = latest.current.settings;
    if (record) checkpoint();
    const next = normalizeIdCardPrintSettings({ ...current, ...patch }, eventTitle, organisationName);
    // Text is kept exactly as typed (including empty) while editing.
    for (const [key, maxLength] of [["heading", 120], ["badgeLabel", 40], ["footerText", 80]] as const) {
      next[key] = (patch[key] ?? current[key]).slice(0, maxLength);
    }
    write(next);
  }, [checkpoint, eventTitle, organisationName, write]);

  const undo = useCallback(() => {
    const previous = undoStack[undoStack.length - 1];
    if (!previous) return;
    setUndoStack((stack) => stack.slice(0, -1));
    setRedoStack((stack) => [...stack, latest.current.settings]);
    write(previous);
  }, [undoStack, write]);

  const redo = useCallback(() => {
    const next = redoStack[redoStack.length - 1];
    if (!next) return;
    setRedoStack((stack) => stack.slice(0, -1));
    setUndoStack((stack) => [...stack, latest.current.settings]);
    write(next);
  }, [redoStack, write]);

  /** Print with a shared design from now on: after saving it, or choosing someone else's. */
  const adoptShared = useCallback((next: SharedBadgeDesign) => {
    const known = newestSharedDesign(learnedShared.get(eventId), next);
    if (known) {
      learnedShared.set(eventId, known);
      // Other tabs on this device read it too, so they do not show the save as their own unsaved change.
      storageSet(adoptedKey(eventId), JSON.stringify(known));
    }
    storageSet(storageKey(eventId), JSON.stringify(next.settings));
    storageSet(syncKey(eventId), JSON.stringify({ version: next.version, dirty: false } satisfies BadgeDesignSyncMeta));
    latest.current = { ...latest.current, settings: next.settings, shared: known };
    invalidate(eventId);
  }, [eventId]);

  /** Drop this device's changes and print the shared design again. */
  const revertToShared = useCallback(() => {
    const shared = latest.current.shared;
    if (!shared) return;
    checkpoint();
    adoptShared(shared);
  }, [adoptShared, checkpoint]);

  const dismissOffer = useCallback(() => {
    storageSet(offerKey(eventId), "dismissed");
    invalidate(eventId);
  }, [eventId]);

  const dismissReplacedNotice = useCallback(() => {
    replacedNoticeSeen.add(eventId);
    invalidate(eventId);
  }, [eventId]);

  return {
    settings,
    shared: desk.shared,
    status: desk.status,
    offerSave: desk.offerSave,
    replacedLocal: desk.replacedLocal,
    update,
    checkpoint,
    undo,
    redo,
    adoptShared,
    revertToShared,
    dismissOffer,
    dismissReplacedNotice,
    canUndo: undoStack.length > 0,
    canRedo: redoStack.length > 0,
  };
}

export type IdCardSettingsStore = ReturnType<typeof useIdCardSettings>;

export function safeLogoUrl(value: string | null) {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/** The registration answers (and the Team line) chosen for the card, in the chosen order, that this attendee actually has. */
export function printableFields(settings: IdCardPrintSettings, attendee: IdCardAttendee): PrintableField[] {
  const details = new Map(attendee.registrationDetails.map((detail) => [detail.key, detail]));
  return settings.printFieldKeys.flatMap((key) => {
    if (key === ID_CARD_TEAM_FIELD_KEY) {
      const team = attendee.teamName?.trim();
      return team ? [{ key, label: "Team", value: team }] : [];
    }
    const detail = details.get(key.startsWith("registration:") ? key.slice("registration:".length) : key);
    return detail ? [{ key, label: detail.label, value: detail.value }] : [];
  });
}

/** The settings with `{{team}}` filled in the heading, badge label and footer for this attendee. */
export function withMergeFields(settings: IdCardPrintSettings, attendee: IdCardAttendee): IdCardPrintSettings {
  const values = { team: attendee.teamName };
  const heading = applyIdCardMergeFields(settings.heading, values);
  const badgeLabel = applyIdCardMergeFields(settings.badgeLabel, values);
  const footerText = applyIdCardMergeFields(settings.footerText, values);
  if (heading === settings.heading && badgeLabel === settings.badgeLabel && footerText === settings.footerText) return settings;
  return { ...settings, heading, badgeLabel, footerText };
}

/** Sample people for the designer: a typical name and a long one to test fitting. */
export function sampleAttendee(fields: RegistrationField[], long = false, teamEvent = false): IdCardAttendee {
  return {
    teamName: teamEvent ? (long ? "The Midnight Debugging Collective" : "Night Owls") : null,
    displayName: long ? "Alexandra Montgomery-Fitzgerald" : "Priya Raman",
    email: long ? "alexandra.montgomery-fitzgerald@example.com" : "priya@example.com",
    checkInQrToken: "preview-check-in-token",
    checkInDetails: [],
    registrationDetails: fields.map((field) => ({
      key: field.key,
      label: field.label,
      value: sampleAnswer(field.label, long),
    })),
  };
}

function sampleAnswer(label: string, long: boolean) {
  if (/organi[sz]ation|company|employer|school|university/i.test(label)) return long ? "International Federation of Community Builders" : "Tech4Good";
  if (/role|title|position|job/i.test(label)) return long ? "Senior Community Partnerships Lead" : "Designer";
  if (/diet|food|meal/i.test(label)) return "Vegetarian";
  if (/size|shirt/i.test(label)) return "M";
  if (/pronoun/i.test(label)) return "she/her";
  return long ? "A longer sample answer" : "Sample answer";
}
