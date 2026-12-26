"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, FileUp, Trash2 } from "lucide-react";
import { confirmSpeakerSessionAction, finishSlidesUploadAction, removeSlidesAction, uploadSlidesChunkAction } from "@/app/actions/speaker-portal";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/display";
import { Field, Input } from "@/components/ui/field";
import { formatDayLong, formatTimeRange } from "@/lib/format/datetime";
import { SLIDES_ACCEPT, SLIDES_CHUNK_BYTES, slidesChunkCount } from "@/lib/speakerPortal";
import { formatFileSize } from "@/lib/sponsorPortal";
import { credentialFields, setCredential, type PortalCredential } from "./credential";

export type PortalSession = {
  id: string;
  title: string;
  start: string;
  end: string;
  track: string;
  published: boolean;
  confirmedAt: string | null;
  slides: { name: string; size: number; visible: boolean } | null;
};

/**
 * One of the speaker's sessions in the portal (docs/SPEAKER_PORTAL.md): its
 * room (track) and time, a Confirm button, and the slides upload. A PDF is
 * sent in parts of at most 4 MB (every request stays under the Server Action
 * limit), then joined on the server, which checks it really is a PDF.
 */
export function SpeakerSessionItem({ credential, session, timeZone, canConfirm, ticketsOnConfirm, hasTicket }: { credential: PortalCredential; session: PortalSession; timeZone: string; canConfirm: boolean; ticketsOnConfirm: boolean; hasTicket: boolean }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [busy, startTransition] = useTransition();
  const [progress, setProgress] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const headingId = `session-${session.id}`;
  const start = new Date(session.start);
  const end = new Date(session.end);

  function confirm() {
    startTransition(async () => {
      const result = await confirmSpeakerSessionAction({ ...credentialFields(credential), sessionId: session.id });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      showToast(result.data?.ticketSent ? "Confirmed. Your speaker ticket is on its way by email." : "Session confirmed", "success");
      router.refresh();
    });
  }

  function uploadSlides() {
    const file = fileInput.current?.files?.[0];
    if (!file) {
      showToast("Choose a PDF first.", "error");
      return;
    }
    const parts = slidesChunkCount(file.size);
    if (!parts) {
      showToast("Slides must be a PDF of 25 MB or less.", "error");
      return;
    }
    startTransition(async () => {
      const uploadId = crypto.randomUUID();
      for (let index = 0; index < parts; index += 1) {
        setProgress(parts > 1 ? `Uploading part ${index + 1} of ${parts}…` : "Uploading…");
        const formData = new FormData();
        setCredential(formData, credential);
        formData.set("sessionId", session.id);
        formData.set("uploadId", uploadId);
        formData.set("index", String(index));
        formData.set("chunk", file.slice(index * SLIDES_CHUNK_BYTES, (index + 1) * SLIDES_CHUNK_BYTES), "part");
        const sent = await uploadSlidesChunkAction(formData);
        if (!sent.ok) {
          setProgress(null);
          showToast(sent.error, "error");
          return;
        }
      }
      setProgress("Checking the file…");
      const result = await finishSlidesUploadAction({ ...credentialFields(credential), sessionId: session.id, uploadId, parts, fileName: file.name });
      setProgress(null);
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      if (fileInput.current) fileInput.current.value = "";
      showToast("Slides uploaded", "success");
      router.refresh();
    });
  }

  function remove() {
    startTransition(async () => {
      const result = await removeSlidesAction({ ...credentialFields(credential), sessionId: session.id });
      setConfirmRemove(false);
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      showToast("Slides removed", "success");
      router.refresh();
    });
  }

  return (
    <article aria-labelledby={headingId} aria-busy={busy || undefined} className="flex flex-col gap-3 rounded-lg border border-line bg-canvas p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h3 id={headingId} className="wrap-anywhere text-label text-ink">{session.title}</h3>
          <p className="text-body-ui text-ink-secondary">
            {formatDayLong(start, timeZone)} · {formatTimeRange(start, end, timeZone)}
          </p>
          <p className="text-caption text-ink-muted">Room or track: {session.track}</p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {!session.published ? <Chip size="sm" tone="neutral">Not on the programme yet</Chip> : null}
          {session.confirmedAt ? (
            <Chip size="sm" tone="success" icon={<CheckCircle2 />}>Confirmed</Chip>
          ) : (
            <Chip size="sm" tone="warning">Not confirmed</Chip>
          )}
        </div>
      </div>
      {!session.confirmedAt && canConfirm ? (
        <div className="flex flex-col gap-1.5">
          <p className="text-caption text-ink-secondary">
            Check the time and room, then confirm you will speak.{ticketsOnConfirm && !hasTicket ? " Confirming also emails you a speaker ticket." : ""}
          </p>
          <Button size="sm" startIcon={<CheckCircle2 />} onClick={confirm} disabled={busy} className="self-start">
            Confirm this session
          </Button>
        </div>
      ) : null}
      <div className="flex flex-col gap-2 border-t border-line pt-3">
        <h4 className="text-label text-ink">Slides</h4>
        {session.slides ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-col">
              <span className="wrap-anywhere text-body-ui text-ink">{session.slides.name}</span>
              <span className="text-caption text-ink-muted">
                {formatFileSize(session.slides.size)} · {session.slides.visible ? "Shown on the session page" : "Not shown on the session page yet"}
              </span>
            </div>
            <Button size="sm" variant="secondary" startIcon={<Trash2 />} onClick={() => setConfirmRemove(true)} disabled={busy}>
              Remove
            </Button>
          </div>
        ) : (
          <p className="text-caption text-ink-muted">No slides yet. The organisers decide when slides appear on the session page.</p>
        )}
        <div className="flex flex-wrap items-end gap-2">
          <Field label={session.slides ? "Replace slides" : "Upload slides"} optional helperText={progress ?? "A PDF up to 25 MB."}>
            <Input ref={fileInput} type="file" accept={SLIDES_ACCEPT} disabled={busy} />
          </Field>
          <Button size="sm" variant="secondary" startIcon={<FileUp />} onClick={uploadSlides} loading={busy && progress !== null} disabled={busy}>
            Upload
          </Button>
        </div>
      </div>
      <ConfirmationDialog
        open={confirmRemove}
        title="Remove your slides?"
        message="They are also taken off the session page."
        confirmLabel="Remove slides"
        loading={busy}
        onConfirm={remove}
        onCancel={() => setConfirmRemove(false)}
      />
    </article>
  );
}
