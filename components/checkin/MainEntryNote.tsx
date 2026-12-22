import { DoorOpen } from "lucide-react";
import { Chip } from "@/components/ui/display";
import { MAIN_ENTRY_NOTE_TEXT } from "@/lib/mainEntryNoteRules";

/** `notAtMainEntryToday` is optional on check-in results, so older payloads and ordinary events show nothing. */
export function hasMainEntryNote(data: object): boolean {
  return "notAtMainEntryToday" in data && data.notAtMainEntryToday === true;
}

/**
 * The event-group "Not checked in at main entry today" note (docs/EVENT_GROUPS.md,
 * "Main-entry note") at the check-in desk and PIN station. Informational only:
 * it never blocks the check-in. `chip` sits with the status chips in the
 * confirm dialog; `line` sits in the coloured result panel and inherits its colour.
 */
export function MainEntryNote({ data, variant }: { data: object; variant: "chip" | "line" }) {
  if (!hasMainEntryNote(data)) return null;
  if (variant === "chip") return <Chip size="sm" tone="warning" icon={<DoorOpen />}>{MAIN_ENTRY_NOTE_TEXT}</Chip>;
  return (
    <p className="mt-1.5 flex items-center gap-1.5 text-[15px] font-semibold">
      <DoorOpen aria-hidden className="size-4 shrink-0" />
      {MAIN_ENTRY_NOTE_TEXT}
    </p>
  );
}
