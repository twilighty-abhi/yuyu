"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { EventEntryMode } from "@prisma/client";
import { Button } from "@/components/ui/button";
import { SwitchRow } from "@/components/ui/choice";
import { Field, Input } from "@/components/ui/field";
import { Dropdown } from "@/components/ui/select";
import { useToast } from "@/components/feedback/ToastProvider";
import { setEntryMode, setStationWalkIns } from "@/app/actions/walk-in";
import { ENTRY_MODES, ENTRY_MODE_LABELS, MAX_WALK_IN_PLACES } from "@/lib/walkInRules";

const STANDALONE_MODE_HELP: Record<EventEntryMode, string> = {
  REGISTRATION_ONLY: "Only people who registered can check in. Nobody is added at the door.",
  WALK_IN: "No online registration. Add people at the desk with Add walk-in, or let them register on their phone with the door registration QR, while there is room.",
  BOTH: "People can register online, and you can add walk-ins at the desk or through the door registration QR while there is room. Hold places back for the door below.",
};

const MODE_HELP: Record<EventEntryMode, string> = {
  REGISTRATION_ONLY: "Only people who registered can check in. Scanning never adds anyone.",
  WALK_IN: "No registration needed. Scanning a pass from this group adds the person and checks them in while there is room.",
  BOTH: "People can register online, and scanning a pass adds walk-ins while there is room. Hold places back for the door below.",
};

/**
 * Walk-in entry (docs/EVENT_GROUPS.md, "Walk-in entry"), on the Check-in tab
 * of an event in an event group, or of an individual event outside a group
 * (`standalone`, docs/FEATURES.md, "On-the-spot registration"). The entry mode, the places held for the
 * door and the door-station switches change who can get in and how many, so
 * only organisation owners and admins can change them; others see the
 * settings read-only. The server re-checks this and every rule.
 */
export function WalkInSettings({ organisationSlug, eventId, entryMode, walkInPlaces, capacity, stationCanAdmitWalkIns, stationCanOverrideCapacity, canManage, standalone = false }: {
  organisationSlug: string;
  eventId: string;
  entryMode: EventEntryMode;
  walkInPlaces: number | null;
  capacity: number | null;
  stationCanAdmitWalkIns: boolean;
  stationCanOverrideCapacity: boolean;
  /** Organisation owners and admins: every setting here. */
  canManage: boolean;
  /** An individual event outside a group: walk-ins are added at the desk and through the door link, not by a pass scan. */
  standalone?: boolean;
}) {
  const modeHelp = standalone ? STANDALONE_MODE_HELP : MODE_HELP;
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [mode, setMode] = useState<EventEntryMode>(entryMode);
  const [held, setHeld] = useState(walkInPlaces == null ? "" : String(walkInPlaces));
  const [stationAdmit, setStationAdmit] = useState(stationCanAdmitWalkIns);
  const [stationOverride, setStationOverride] = useState(stationCanOverrideCapacity);
  const [status, setStatus] = useState("");

  const saveMode = (nextMode: EventEntryMode, heldText: string) => {
    const places = heldText.trim() === "" ? null : Number(heldText);
    if (places !== null && (!Number.isInteger(places) || places < 1 || places > MAX_WALK_IN_PLACES)) {
      setStatus("Enter a whole number of places, or leave it empty.");
      showToast("Enter a whole number of places, or leave it empty.", "error");
      return;
    }
    startTransition(async () => {
      const res = await setEntryMode({ organisationSlug, eventId, entryMode: nextMode, ...(nextMode === "BOTH" ? { walkInPlaces: places } : {}) });
      if (!res.ok) {
        setMode(entryMode);
        setHeld(walkInPlaces == null ? "" : String(walkInPlaces));
        setStatus(res.error);
        showToast(res.error, "error");
        return;
      }
      setMode(res.data!.entryMode);
      setHeld(res.data!.walkInPlaces == null ? "" : String(res.data!.walkInPlaces));
      const message = `Entry: ${ENTRY_MODE_LABELS[res.data!.entryMode]}.`;
      setStatus(message);
      showToast(message, "success");
      router.refresh();
    });
  };

  const saveStation = (admit: boolean, override: boolean) => {
    startTransition(async () => {
      const res = await setStationWalkIns({ organisationSlug, eventId, stationCanAdmitWalkIns: admit, stationCanOverrideCapacity: override });
      if (!res.ok) {
        setStationAdmit(stationCanAdmitWalkIns);
        setStationOverride(stationCanOverrideCapacity);
        setStatus(res.error);
        showToast(res.error, "error");
        return;
      }
      setStationAdmit(res.data!.stationCanAdmitWalkIns);
      setStationOverride(res.data!.stationCanOverrideCapacity);
      const message = res.data!.stationCanAdmitWalkIns ? "The door station can add walk-ins." : "The door station can't add walk-ins.";
      setStatus(message);
      showToast(message, "success");
      router.refresh();
    });
  };

  const takesWalkIns = mode !== "REGISTRATION_ONLY";
  return (
    <div className="flex flex-col gap-3">
      <p role="status" aria-live="polite" className="sr-only">{status}</p>
      {!canManage ? <p className="text-sm text-ink-secondary">Only owners, admins and roles that manage every event can change walk-in entry, because it changes who can register and how many places are free.</p> : null}
      <Field label="Entry" helperText={modeHelp[mode]}>
        <Dropdown
          value={mode}
          disabled={pending || !canManage}
          onChange={(event) => {
            const next = event.target.value as EventEntryMode;
            setMode(next);
            saveMode(next, next === "BOTH" ? held : "");
          }}
        >
          {ENTRY_MODES.map((value) => (
            <option key={value} value={value}>
              {ENTRY_MODE_LABELS[value]}
            </option>
          ))}
        </Dropdown>
      </Field>
      {mode === "BOTH" ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            saveMode("BOTH", held);
          }}
        >
          <Field
            label="Places held for walk-ins"
            helperText={capacity == null ? "Set a capacity for the event to hold places back." : `Online registration stops at ${capacity} minus these places. Walk-ins can use any free place up to ${capacity}. Leave empty to hold none.`}
          >
            <Input type="number" inputMode="numeric" min={1} max={capacity == null ? undefined : capacity - 1} value={held} disabled={pending || !canManage || capacity == null} onChange={(event) => setHeld(event.target.value)} />
          </Field>
          {canManage ? (
            <Button type="submit" size="sm" variant="secondary" className="self-start" disabled={pending || capacity == null}>
              Save places
            </Button>
          ) : null}
        </form>
      ) : null}
      {takesWalkIns && canManage ? (
        <>
          <SwitchRow
            label="Door station can add walk-ins"
            description={standalone ? "Anyone with the station PIN can then use Add walk-in. Signed-in check-in staff always can." : "Anyone with the station PIN can then add pass holders at the door. Signed-in check-in staff always can."}
            checked={stationAdmit}
            onCheckedChange={(next) => {
              setStationAdmit(next);
              const override = next && stationOverride;
              setStationOverride(override);
              saveStation(next, override);
            }}
            disabled={pending}
          />
          <SwitchRow
            label="Door station can add walk-ins when full"
            description="Lets the station add people over capacity. Each one is recorded in the audit log."
            checked={stationOverride}
            onCheckedChange={(next) => {
              setStationOverride(next);
              saveStation(stationAdmit, next);
            }}
            disabled={pending || !stationAdmit}
          />
        </>
      ) : null}
    </div>
  );
}
