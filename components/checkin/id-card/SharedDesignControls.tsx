"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";
import { saveBadgeDesign } from "@/app/actions/badge-design";
import type { DeskDesignStatus, SharedBadgeDesign } from "@/lib/badgeDesign";
import type { IdCardSettingsStore } from "./shared";

/*
 * "Save for all desks" (docs/FEATURES.md, "Badge printing"): saving the
 * designer's settings as the event's shared design, and the notices around
 * it: the offer to share a design kept only in this browser, a newer shared
 * design replacing this device's changes, and someone else saving first.
 */

export type SharedDesignTarget = { organisationSlug: string; eventId: string };

type Message = { tone: "success" | "danger"; text: string };

export function useSharedDesignSave(store: IdCardSettingsStore, target: SharedDesignTarget) {
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<SharedBadgeDesign | null>(null);
  const [message, setMessage] = useState<Message | null>(null);

  const save = async (expectedVersion = store.shared?.version ?? 0) => {
    setSaving(true);
    setMessage(null);
    try {
      const result = await saveBadgeDesign({ ...target, design: store.settings, expectedVersion });
      if (result.ok) {
        store.adoptShared(result.data);
        setConflict(null);
        setMessage({ tone: "success", text: "Saved. Every check-in desk now prints this design." });
      } else if (result.conflict) {
        setConflict(result.conflict);
      } else {
        setMessage({ tone: "danger", text: result.error });
      }
    } catch {
      setMessage({ tone: "danger", text: "Could not save the design. Check the connection and try again." });
    } finally {
      setSaving(false);
    }
  };

  return {
    saving,
    conflict,
    message,
    save,
    /** Print the design someone else saved, dropping this device's changes. */
    takeTheirs: () => {
      if (conflict) store.adoptShared(conflict);
      setConflict(null);
      setMessage({ tone: "success", text: "This desk now prints the shared design." });
    },
    /** Save this device's design over the one someone else saved. */
    keepMine: () => (conflict ? save(conflict.version) : Promise.resolve()),
    dismissMessage: () => setMessage(null),
  };
}

export type SharedDesignSave = ReturnType<typeof useSharedDesignSave>;

/** One line for the designer's header: where this design lives. */
export function sharedDesignStatusText(status: DeskDesignStatus, canSave: boolean) {
  if (status === "shared") return "Shared design · every desk prints this";
  if (status === "changed") return canSave ? "Changed on this device · not shared yet" : "Changed on this device only";
  return canSave ? "Saved on this device only · not shared yet" : "Saved on this device only";
}

/** The offer, replacement, conflict and save notices, stacked; nothing when there is nothing to say. */
export function SharedDesignNotices({ store, sharing, canSave }: { store: IdCardSettingsStore; sharing: SharedDesignSave; canSave: boolean }) {
  const notices = [];
  if (store.offerSave && !sharing.conflict) {
    notices.push(
      <Callout
        key="offer"
        tone="info"
        title="Share this badge design with every desk?"
        action={(
          <>
            <Button size="sm" variant="primary" disabled={sharing.saving} onClick={() => sharing.save()}>Save for all desks</Button>
            <Button size="sm" variant="quiet" onClick={store.dismissOffer}>Not now</Button>
          </>
        )}
      >
        This design is kept only on this device. Save it for the event so every check-in desk prints the same badge.
      </Callout>,
    );
  }
  if (store.replacedLocal) {
    notices.push(
      <Callout key="replaced" tone="warning" role="status" action={<Button size="sm" variant="quiet" onClick={store.dismissReplacedNotice}>OK</Button>}>
        This desk now prints the event&apos;s shared badge design, which replaced changes made on this device.
      </Callout>,
    );
  }
  if (sharing.conflict) {
    notices.push(
      <Callout
        key="conflict"
        tone="warning"
        role="alert"
        title="Someone else saved the shared design while you were editing."
        action={canSave ? (
          <>
            <Button size="sm" variant="secondary" onClick={sharing.takeTheirs}>Use theirs</Button>
            <Button size="sm" variant="primary" disabled={sharing.saving} onClick={() => void sharing.keepMine()}>Save mine instead</Button>
          </>
        ) : undefined}
      >
        Use theirs to print the design they saved, or save yours to replace it for every desk.
      </Callout>,
    );
  }
  if (sharing.message) {
    notices.push(
      <Callout
        key="message"
        tone={sharing.message.tone}
        role={sharing.message.tone === "danger" ? "alert" : "status"}
        action={<Button size="sm" variant="quiet" onClick={sharing.dismissMessage}>Dismiss</Button>}
      >
        {sharing.message.text}
      </Callout>,
    );
  }
  if (notices.length === 0) return null;
  return <div className="flex flex-col gap-2">{notices}</div>;
}
