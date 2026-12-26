"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { SwitchRow } from "@/components/ui/choice";
import { useToast } from "@/components/feedback/ToastProvider";
import { setSessionCheckIn, setStationSessionCheckIn } from "@/app/actions/checkin-lists";

/**
 * "Track attendance at sessions" (docs/SESSION_CHECK_IN.md), on the Check-in
 * tab for people who can manage check-in lists, and "Door station can check
 * in to sessions" for people who manage every event. The server re-checks
 * both permissions.
 */
export function SessionCheckInSettings({ organisationSlug, eventId, enabled, stationEnabled, publishedSessions, canManageStation }: {
  organisationSlug: string;
  eventId: string;
  enabled: boolean;
  stationEnabled: boolean;
  /** Published programme sessions now, for the description. */
  publishedSessions: number;
  /** Organisation `events.manage`: may change what the door station does. */
  canManageStation: boolean;
}) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [on, setOn] = useState(enabled);
  const [station, setStation] = useState(stationEnabled);
  const [status, setStatus] = useState("");

  const saveTracking = (next: boolean) => {
    setOn(next);
    startTransition(async () => {
      const res = await setSessionCheckIn({ organisationSlug, eventId, enabled: next });
      if (!res.ok) {
        setOn(enabled);
        setStatus(res.error);
        showToast(res.error, "error");
        return;
      }
      const { sync } = res.data!;
      const message = next
        ? sync.capped
          ? "Session check-in is on. Some sessions have no list: an event can track up to 500."
          : "Session check-in is on. Each published session has its own list."
        : "Session check-in is off. Session lists are archived with their check-ins.";
      setStatus(message);
      showToast(message, "success");
      router.refresh();
    });
  };

  const saveStation = (next: boolean) => {
    setStation(next);
    startTransition(async () => {
      const res = await setStationSessionCheckIn({ organisationSlug, eventId, enabled: next });
      if (!res.ok) {
        setStation(stationEnabled);
        setStatus(res.error);
        showToast(res.error, "error");
        return;
      }
      const message = next ? "The door station can check guests in to sessions." : "The door station no longer checks guests in to sessions.";
      setStatus(message);
      showToast(message, "success");
      router.refresh();
    });
  };

  return (
    <div className="flex flex-col gap-3">
      <p role="status" aria-live="polite" className="sr-only">{status}</p>
      <SwitchRow
        label="Track attendance at sessions"
        description={
          publishedSessions > 0
            ? `Adds a check-in list for each published session (${publishedSessions} now, and new ones as you publish them). Guests must be checked in at entry first.`
            : "Adds a check-in list for each published session as you publish them. Guests must be checked in at entry first."
        }
        checked={on}
        onCheckedChange={saveTracking}
        disabled={pending}
      />
      {on && canManageStation ? (
        <SwitchRow
          label="Door station can check in to sessions"
          description="Volunteers with the station PIN can set a device to a room and scan guests into the session running there."
          checked={station}
          onCheckedChange={saveStation}
          disabled={pending}
        />
      ) : null}
    </div>
  );
}
