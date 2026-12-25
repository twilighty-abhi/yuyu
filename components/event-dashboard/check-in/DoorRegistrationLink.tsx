"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import QRCode from "react-qr-code";
import { Copy, Download, Link2, Link2Off, RefreshCw } from "lucide-react";
import { createDoorLink, setDoorWindow, turnOffDoorLink } from "@/app/actions/walk-in";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { formatDate } from "@/lib/format/datetime";
import { doorOpensLabel, doorQrFileName, MAX_DOOR_OPENS_MINUTES } from "@/lib/walkInRules";

/**
 * The door registration link (docs/FEATURES.md, "On-the-spot registration")
 * on the Check-in tab of an individual event that takes walk-ins. Owners,
 * admins and roles with `events.manage` create, replace and turn it off and
 * choose when it opens; the server checks this again. The link and its QR
 * are shown once, right after they are made: only a digest is stored.
 */
export function DoorRegistrationLink({ organisationSlug, eventId, eventSlug, on, opensMinutesBefore, keyCreatedAt, timeZone, canManage }: {
  organisationSlug: string;
  eventId: string;
  eventSlug: string;
  on: boolean;
  opensMinutesBefore: number;
  /** When the current link was made (ISO), or null. */
  keyCreatedAt: string | null;
  timeZone: string;
  canManage: boolean;
}) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [newUrl, setNewUrl] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"replace" | "off" | null>(null);
  const [opens, setOpens] = useState(String(opensMinutesBefore));
  const target = { organisationSlug, eventId };

  const create = () => {
    setConfirm(null);
    startTransition(async () => {
      const result = await createDoorLink(target);
      if (!result.ok || !result.data) {
        showToast(result.ok ? "Could not create the link." : result.error, "error");
        return;
      }
      setNewUrl(new URL(result.data.path, window.location.origin).toString());
      showToast(result.data.replaced ? "New door registration link created. The old QR code no longer works." : "Door registration link created", "success");
      router.refresh();
    });
  };

  const turnOff = () => {
    setConfirm(null);
    startTransition(async () => {
      const result = await turnOffDoorLink(target);
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      setNewUrl(null);
      showToast("Door registration link turned off", "success");
      router.refresh();
    });
  };

  const saveWindow = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const minutes = Number(opens);
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > MAX_DOOR_OPENS_MINUTES) {
      showToast(`Enter a whole number of minutes from 0 to ${MAX_DOOR_OPENS_MINUTES}.`, "error");
      return;
    }
    startTransition(async () => {
      const result = await setDoorWindow({ ...target, opensMinutesBefore: minutes });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      showToast(`The link opens ${doorOpensLabel(result.data!.opensMinutesBefore)}.`, "success");
      router.refresh();
    });
  };

  const copy = async () => {
    if (!newUrl) return;
    try {
      await navigator.clipboard.writeText(newUrl);
      showToast("Door registration link copied", "success");
    } catch {
      showToast("Could not copy", "error");
    }
  };

  const download = async () => {
    if (!newUrl) return;
    try {
      const qr = (await import("qrcode")).default;
      const link = document.createElement("a");
      link.href = await qr.toDataURL(newUrl, { width: 1024, margin: 2, errorCorrectionLevel: "M" });
      link.download = doorQrFileName(eventSlug);
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch {
      showToast("Could not create the QR code.", "error");
    }
  };

  return (
    <div className="flex flex-col gap-3 border-t border-line pt-4" aria-busy={pending || undefined}>
      <div>
        <h3 className="text-body-ui font-semibold text-ink">Door registration QR</h3>
        <p className="mt-1 text-sm text-ink-muted">
          Put the QR code up at the entrance. Guests scan it and register on their phone, even after online registration has closed, while there are places. Then they show the ticket, on their screen or from their email, at the desk. It works from a set time before the start until the event ends.
        </p>
      </div>
      {!canManage ? (
        <p className="text-sm text-ink-secondary">{on ? `A door registration link is on. It opens ${doorOpensLabel(opensMinutesBefore)}.` : "No door registration link."} Only people who manage every event can change it.</p>
      ) : (
        <>
          {newUrl ? (
            <div className="flex flex-col gap-3 rounded-lg border border-line bg-subtle p-4 sm:flex-row sm:items-start">
              <div className="w-32 shrink-0 rounded-md bg-white p-2">
                <QRCode value={newUrl} size={112} bgColor="#FFFFFF" fgColor="#111111" level="M" title="Door registration QR code" style={{ height: "auto", maxWidth: "100%", width: "100%" }} />
              </div>
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <Field label="New door registration link" helperText="Download or copy it now: for safety it is shown only once. Anyone with it can register while it's open.">
                  <Input value={newUrl} readOnly onFocus={(event) => event.currentTarget.select()} className="font-mono text-sm" />
                </Field>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="secondary" startIcon={<Download />} onClick={() => void download()} disabled={pending}>Download QR code (PNG)</Button>
                  <Button size="sm" variant="secondary" startIcon={<Copy />} onClick={() => void copy()} disabled={pending}>Copy link</Button>
                </div>
              </div>
            </div>
          ) : null}
          {on ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm text-ink-secondary">A door registration link is on{keyCreatedAt ? ` (created ${formatDate(keyCreatedAt, timeZone)})` : ""}. It opens {doorOpensLabel(opensMinutesBefore)}.</p>
                <Button size="sm" variant="secondary" startIcon={<RefreshCw />} onClick={() => setConfirm("replace")} disabled={pending}>Replace link</Button>
                <Button size="sm" variant="dangerQuiet" startIcon={<Link2Off />} onClick={() => setConfirm("off")} disabled={pending}>Turn off</Button>
              </div>
              <form className="flex flex-col gap-2 sm:flex-row sm:items-end" onSubmit={saveWindow}>
                <Field label="Opens (minutes before the start)" helperText={`0 opens it at the start; at most ${MAX_DOOR_OPENS_MINUTES} (24 hours).`} className="sm:max-w-xs">
                  <Input type="number" inputMode="numeric" min={0} max={MAX_DOOR_OPENS_MINUTES} value={opens} disabled={pending} onChange={(event) => setOpens(event.target.value)} />
                </Field>
                <div className="sm:pb-6">
                  <Button type="submit" size="sm" variant="secondary" disabled={pending || opens === String(opensMinutesBefore)}>Save</Button>
                </div>
              </form>
            </>
          ) : (
            <div>
              <Button size="sm" variant="secondary" startIcon={<Link2 />} loading={pending} onClick={create}>Create door registration QR</Button>
            </div>
          )}
        </>
      )}
      <ConfirmationDialog
        open={confirm === "replace"}
        title="Replace the door registration link?"
        message="The QR code you put up stops working at once. Put up the new one."
        confirmLabel="Replace link"
        loading={pending}
        onCancel={() => setConfirm(null)}
        onConfirm={create}
      />
      <ConfirmationDialog
        open={confirm === "off"}
        title="Turn off the door registration link?"
        message="The QR code stops working at once. People who already registered keep their tickets. You can create a new link later."
        confirmLabel="Turn off"
        loading={pending}
        onCancel={() => setConfirm(null)}
        onConfirm={turnOff}
      />
    </div>
  );
}
