"use client";

import { useMemo, useState, useTransition } from "react";
import { usePathname, useRouter } from "next/navigation";
import { Check, History, PenLine, Printer, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Callout, Card, CardHeader, Chip, EmptyState } from "@/components/ui/display";
import { Dropdown, Field } from "@/components/ui/field";
import { Radio, RadioGroup } from "@/components/ui/choice";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { IdCardPrintDialog } from "@/components/checkin/IdCardPrintDialog";
import { BadgeCanvas } from "@/components/checkin/id-card/BadgeCanvas";
import { openBadgePrintWindow, printBadges } from "@/components/checkin/id-card/printCards";
import { safeLogoUrl, sampleAttendee, useIdCardSettings, type RegistrationField } from "@/components/checkin/id-card/shared";
import { createBadgePrintRun, loadBadgePrintBatch } from "@/app/actions/badge-print";
import {
  BADGE_PRINT_BATCH_SIZE,
  BADGE_PRINT_LAYOUT_LABELS,
  BADGE_PRINT_LAYOUTS,
  BADGE_PRINT_PREVIEW_ROWS,
  BADGE_PRINT_SORT_LABELS,
  BADGE_PRINT_STATUS_LABELS,
  BADGE_PRINT_STATUSES,
  BADGE_SHEET_SIZES,
  MAX_BADGES_PER_RUN,
  badgePrintBatches,
  badgePrintSearchParams,
  badgeSheetLayout,
  type BadgePrintFilter,
  type BadgePrintLayout,
  type BadgePrintSort,
  type BadgePrintView,
} from "@/lib/badgePrint";
import type { SharedBadgeDesign } from "@/lib/badgeDesign";

type PreviewRow = {
  rsvpId: string;
  displayName: string;
  teamName: string | null;
  status: string;
  isCrew: boolean;
  checkedIn: boolean;
  /** When this person's badge was last in a print run, formatted in the event's time zone. */
  lastPrinted: string | null;
};

type RunRow = {
  id: string;
  when: string;
  badgeCount: number;
  layout: BadgePrintLayout;
  sort: BadgePrintSort;
  printedBy: string | null;
  mine: boolean;
  open: boolean;
};

type ActiveRun = { runId: string; badgeCount: number; matched: number; layout: BadgePrintLayout; reprint: boolean };
type BatchState = "printing" | "sent" | "error";

const STATUS_TEXT: Record<string, string> = {
  CONFIRMED: "Confirmed",
  WAITLISTED: "Waitlisted",
  PENDING_APPROVAL: "Pending approval",
  REJECTED: "Rejected",
};

const number = (value: number) => value.toLocaleString("en-GB");

const LAYOUT_PHRASE: Record<BadgePrintLayout, string> = { single: "one per page", a4: "on A4 sheets", letter: "on Letter sheets" };

function layoutDetail(layout: BadgePrintLayout, widthMm: number, heightMm: number) {
  const sheet = badgeSheetLayout(layout, widthMm, heightMm);
  if (layout === "single") return "Badge stock or a label printer: each page is one badge.";
  const paper = BADGE_SHEET_SIZES[layout].label;
  if (!sheet) return `This badge is too big for ${paper} sheets.`;
  return `${sheet.perSheet} per ${paper} sheet (${sheet.columns} × ${sheet.rows}, ${sheet.orientation}), with crop marks.`;
}

/**
 * The Print badges page (docs/FEATURES.md, "Bulk badge printing"): filters
 * and sort in the address, paper and design, then a print run printed in
 * batches of 200, each in its own print window. The page itself never holds
 * a QR value; a batch fetches its badges just before printing.
 */
export function BulkBadgePrintClient(props: {
  organisationSlug: string;
  organisationName: string;
  organisationLogoUrl: string | null;
  eventId: string;
  eventTitle: string;
  teamEvent: boolean;
  dailyCheckIn: boolean;
  registrationFields: RegistrationField[];
  sharedBadgeDesign: SharedBadgeDesign | null;
  view: BadgePrintView;
  teams: Array<{ id: string; name: string }>;
  lists: Array<{ id: string; name: string; archived: boolean }>;
  total: number;
  preview: PreviewRow[];
  runs: RunRow[];
}) {
  const { organisationSlug, organisationName, organisationLogoUrl, eventId, eventTitle, teamEvent, view, total, preview, runs } = props;
  const router = useRouter();
  const pathname = usePathname();
  const [navigating, startNavigation] = useTransition();
  const [starting, startRun] = useTransition();
  const store = useIdCardSettings({ eventId, eventTitle, organisationName, sharedDesign: props.sharedBadgeDesign, canSaveSharedDesign: true });
  const { settings } = store;
  const [layout, setLayout] = useState<BadgePrintLayout>("single");
  const [activeRun, setActiveRun] = useState<ActiveRun | null>(null);
  const [batches, setBatches] = useState<Record<number, BatchState>>({});
  const [message, setMessage] = useState<{ tone: "danger" | "success" | "info"; text: string } | null>(null);
  const [designerOpen, setDesignerOpen] = useState(false);

  const sheet = badgeSheetLayout(layout, settings.widthMm, settings.heightMm);
  const sample = useMemo(() => sampleAttendee(props.registrationFields, false, teamEvent), [props.registrationFields, teamEvent]);
  const logoUrl = settings.showLogo ? safeLogoUrl(organisationLogoUrl) : null;
  const pxPerMm = Math.min(220 / settings.widthMm, 220 / settings.heightMm);

  const go = (next: BadgePrintView) => {
    const query = badgePrintSearchParams(next).toString();
    startNavigation(() => router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false }));
  };
  const setFilter = (patch: Partial<BadgePrintFilter>) => go({ ...view, filter: { ...view.filter, ...patch } });

  const startPrintRun = (source: { kind: "filter"; filter: BadgePrintFilter } | { kind: "reprint"; runId: string }) => {
    setMessage(null);
    startRun(async () => {
      try {
        const result = await createBadgePrintRun({ organisationSlug, eventId, layout, sort: view.sort, source });
        if (!result.ok) {
          setMessage({ tone: "danger", text: result.error });
          return;
        }
        setActiveRun({ runId: result.data.runId, badgeCount: result.data.badgeCount, matched: result.data.matched, layout, reprint: source.kind === "reprint" });
        setBatches({});
        router.refresh();
      } catch {
        // A network failure or server error: show it here rather than the error page.
        setMessage({ tone: "danger", text: "Could not start the print run. Please try again." });
      }
    });
  };

  const continueRun = (run: RunRow) => {
    setMessage(null);
    setActiveRun({ runId: run.id, badgeCount: run.badgeCount, matched: run.badgeCount, layout: run.layout, reprint: false });
    setBatches({});
  };

  const printBatch = async (run: ActiveRun, index: number, from: number, to: number) => {
    setMessage(null);
    const runSheet = badgeSheetLayout(run.layout, settings.widthMm, settings.heightMm);
    if (!runSheet) {
      setMessage({ tone: "danger", text: `This badge is too big for ${BADGE_PRINT_LAYOUT_LABELS[run.layout]}. Choose another layout and start a new print run.` });
      return;
    }
    // Opened inside the click, before the batch loads, so pop-up blockers allow it.
    const printWindow = openBadgePrintWindow(`Preparing badges ${from}–${to}…`);
    if (!printWindow) {
      setBatches((current) => ({ ...current, [index]: "error" }));
      setMessage({ tone: "danger", text: "The print window was blocked. Allow pop-ups for this site and try again." });
      return;
    }
    setBatches((current) => ({ ...current, [index]: "printing" }));
    try {
      const result = await loadBadgePrintBatch({ organisationSlug, eventId, runId: run.runId, batch: index });
      if (!result.ok) {
        printWindow.close();
        setBatches((current) => ({ ...current, [index]: "error" }));
        setMessage({ tone: "danger", text: result.error });
        return;
      }
      const printed = await printBadges({
        printWindow,
        settings,
        attendees: result.data.attendees,
        organisationLogoUrl,
        layout: runSheet,
        title: `${eventTitle} badges ${from}–${to}`,
      });
      setBatches((current) => ({ ...current, [index]: printed ? "sent" : "error" }));
      if (!printed) setMessage({ tone: "danger", text: "Could not prepare the badges. Please try again." });
    } catch {
      printWindow.close();
      setBatches((current) => ({ ...current, [index]: "error" }));
      setMessage({ tone: "danger", text: "Could not prepare the badges. Please try again." });
    }
  };

  const designNote = store.status === "shared"
    ? "Printing with the event's shared badge design."
    : store.status === "changed"
      ? "Printing with this device's changes to the shared badge design."
      : "Printing with this device's badge design. Nothing is shared for all desks yet.";
  const listValue = view.filter.list ? `${view.filter.list.state}:${view.filter.list.id}` : "";

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h2 className="text-h3 text-ink">Print badges</h2>
        <p className="mt-1 text-body-ui text-ink-muted">
          Print name badges for many people at once, before the event or for a late batch. Each badge carries the person&apos;s check-in QR, so treat printed badges and saved PDFs like tickets.
        </p>
      </div>

      <Card as="section" aria-labelledby="badge-print-who">
        <CardHeader titleAs="h3" title={<span id="badge-print-who">Who to print</span>} description={navigating ? "Updating…" : `${number(total)} ${total === 1 ? "person matches" : "people match"}.`} />
        <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <Field label="Registration status">
            <Dropdown value={view.filter.status} onChange={(event) => setFilter({ status: event.target.value as BadgePrintFilter["status"] })}>
              {BADGE_PRINT_STATUSES.map((status) => <option key={status} value={status}>{BADGE_PRINT_STATUS_LABELS[status]}</option>)}
            </Dropdown>
          </Field>
          <Field label="Crew">
            <Dropdown value={view.filter.crew} onChange={(event) => setFilter({ crew: event.target.value as BadgePrintFilter["crew"] })}>
              <option value="any">Guests and crew</option>
              <option value="guests">Guests only</option>
              <option value="crew">Crew only</option>
            </Dropdown>
          </Field>
          <Field label="Checked in">
            <Dropdown value={view.filter.checkedIn} onChange={(event) => setFilter({ checkedIn: event.target.value as BadgePrintFilter["checkedIn"] })}>
              <option value="any">Checked in or not</option>
              <option value="no">Not checked in</option>
              <option value="yes">{props.dailyCheckIn ? "Checked in on any day" : "Checked in"}</option>
            </Dropdown>
          </Field>
          <Field label="Printed before">
            <Dropdown value={view.filter.printed} onChange={(event) => setFilter({ printed: event.target.value as BadgePrintFilter["printed"] })}>
              <option value="any">Printed or not</option>
              <option value="notPrinted">Not printed yet (new since the last run)</option>
              <option value="printed">Printed before</option>
            </Dropdown>
          </Field>
          {teamEvent ? (
            <Field label="Team">
              <Dropdown value={view.filter.teamId ?? ""} onChange={(event) => setFilter({ teamId: event.target.value || null })}>
                <option value="">Every team</option>
                {props.teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
              </Dropdown>
            </Field>
          ) : null}
          {props.lists.length > 0 ? (
            <Field label="Check-in list">
              <Dropdown
                value={listValue}
                onChange={(event) => {
                  const match = /^(in|out):(.+)$/.exec(event.target.value);
                  setFilter({ list: match ? { state: match[1] as "in" | "out", id: match[2] } : null });
                }}
              >
                <option value="">Any list</option>
                {props.lists.flatMap((list) => {
                  const name = list.archived ? `${list.name} (archived)` : list.name;
                  return [
                    <option key={`in:${list.id}`} value={`in:${list.id}`}>{`Checked into ${name}`}</option>,
                    <option key={`out:${list.id}`} value={`out:${list.id}`}>{`Not checked into ${name}`}</option>,
                  ];
                })}
              </Dropdown>
            </Field>
          ) : null}
          <Field label="Sort by">
            <Dropdown value={view.sort} onChange={(event) => go({ ...view, sort: event.target.value as BadgePrintSort })}>
              {(["lastName", "firstName", ...(teamEvent ? (["team"] as const) : []), "registration"] as BadgePrintSort[]).map((sort) => (
                <option key={sort} value={sort}>{BADGE_PRINT_SORT_LABELS[sort]}</option>
              ))}
            </Dropdown>
          </Field>
        </div>
      </Card>

      <Card as="section" aria-labelledby="badge-print-paper">
        <CardHeader
          titleAs="h3"
          title={<span id="badge-print-paper">Paper and design</span>}
          description={settings.stock === "preprinted"
            ? `${settings.widthMm} × ${settings.heightMm} mm pre-printed cards: only each guest's details print. Load your cards and print at 100% (actual size).`
            : `${settings.widthMm} × ${settings.heightMm} mm badges. Print at 100% (actual size).`}
          action={<Button size="sm" variant="secondary" startIcon={<PenLine />} onClick={() => setDesignerOpen(true)}>Edit design</Button>}
        />
        <div className="mt-4 flex flex-col gap-5 md:flex-row">
          <figure className="flex shrink-0 justify-center rounded-xl bg-subtle p-4 md:w-[260px]">
            <BadgeCanvas settings={settings} attendee={sample} logoUrl={logoUrl} pxPerMm={pxPerMm} />
            <figcaption className="sr-only">Sample badge with this design</figcaption>
          </figure>
          <div className="flex min-w-0 flex-1 flex-col gap-4">
            <p className="text-body-ui text-ink" data-testid="badge-print-design">{designNote}</p>
            <RadioGroup value={layout} onValueChange={(value) => setLayout(value as BadgePrintLayout)} aria-label="Sheet layout">
              {BADGE_PRINT_LAYOUTS.map((option) => (
                <Radio
                  key={option}
                  value={option}
                  label={BADGE_PRINT_LAYOUT_LABELS[option]}
                  description={layoutDetail(option, settings.widthMm, settings.heightMm)}
                  disabled={!badgeSheetLayout(option, settings.widthMm, settings.heightMm)}
                />
              ))}
            </RadioGroup>
          </div>
        </div>
      </Card>

      <Card as="section" aria-labelledby="badge-print-run">
        <CardHeader
          titleAs="h3"
          title={<span id="badge-print-run">Print</span>}
          description={`Badges print in batches of ${BADGE_PRINT_BATCH_SIZE}, each in its own print window; up to ${number(MAX_BADGES_PER_RUN)} in one print run.`}
        />
        <div className="mt-4 flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="primary"
              startIcon={<Printer />}
              loading={starting}
              loadingLabel="Starting…"
              disabled={total === 0 || !sheet || navigating}
              onClick={() => startPrintRun({ kind: "filter", filter: view.filter })}
            >
              {total === 0 ? "No badges to print" : `Print ${number(Math.min(total, MAX_BADGES_PER_RUN))} ${total === 1 ? "badge" : "badges"}`}
            </Button>
            {total > MAX_BADGES_PER_RUN ? (
              <p className="text-caption text-ink-muted">The first {number(MAX_BADGES_PER_RUN)} print in this run. Then choose <strong>Not printed yet</strong> for the rest.</p>
            ) : null}
          </div>
          {message ? <Callout tone={message.tone} role={message.tone === "danger" ? "alert" : "status"}>{message.text}</Callout> : null}
          {activeRun ? (
            <div className="flex flex-col gap-3 rounded-xl border border-line bg-subtle p-4" data-testid="badge-print-batches">
              <p className="text-body-ui text-ink" role="status">
                {activeRun.reprint ? "Reprint ready" : "Print run ready"}: {number(activeRun.badgeCount)} {activeRun.badgeCount === 1 ? "badge" : "badges"} {LAYOUT_PHRASE[activeRun.layout]}.
                {activeRun.matched > activeRun.badgeCount ? ` ${number(activeRun.matched - activeRun.badgeCount)} more matched; print them in another run.` : ""}
                {" "}Print each batch:
              </p>
              <div className="flex flex-wrap gap-2">
                {badgePrintBatches(activeRun.badgeCount).map((batch) => {
                  const state = batches[batch.index];
                  return (
                    <Button
                      key={batch.index}
                      size="sm"
                      variant={state === "sent" ? "secondary" : "primary"}
                      startIcon={state === "sent" ? <Check /> : <Printer />}
                      loading={state === "printing"}
                      loadingLabel="Preparing…"
                      onClick={() => void printBatch(activeRun, batch.index, batch.from, batch.to)}
                    >
                      {`Print badges ${number(batch.from)}–${number(batch.to)}`}
                    </Button>
                  );
                })}
              </div>
              <p className="text-caption text-ink-muted">You can print a batch again if a page jams. This run stays open to you for 24 hours.</p>
            </div>
          ) : null}
        </div>
      </Card>

      <section aria-labelledby="badge-print-preview" className="flex flex-col gap-3">
        <div>
          <h3 id="badge-print-preview" className="text-h4 text-ink">In print order</h3>
          {total > BADGE_PRINT_PREVIEW_ROWS ? <p className="text-caption text-ink-muted">The first {BADGE_PRINT_PREVIEW_ROWS} of {number(total)}.</p> : null}
        </div>
        {preview.length === 0 ? (
          <EmptyState title="No one matches">Change the filters above to choose whose badges to print.</EmptyState>
        ) : (
          <Table label="Badges in print order">
            <THead>
              <TR>
                <TH>#</TH>
                <TH>Name</TH>
                {teamEvent ? <TH>Team</TH> : null}
                <TH>Status</TH>
                <TH>Checked in</TH>
                <TH>Last printed</TH>
              </TR>
            </THead>
            <TBody>
              {preview.map((row, index) => (
                <TR key={row.rsvpId}>
                  <TD className="tabular-nums text-ink-muted">{index + 1}</TD>
                  <TD>
                    <span className="[overflow-wrap:anywhere]">{row.displayName}</span>
                    {row.isCrew ? <Chip size="sm" tone="ink" className="ml-2">Crew</Chip> : null}
                  </TD>
                  {teamEvent ? <TD>{row.teamName ?? "–"}</TD> : null}
                  <TD>{STATUS_TEXT[row.status] ?? row.status}</TD>
                  <TD>{row.checkedIn ? "Yes" : "No"}</TD>
                  <TD>{row.lastPrinted ?? "Not yet"}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </section>

      <section aria-labelledby="badge-print-history" className="flex flex-col gap-3">
        <div>
          <h3 id="badge-print-history" className="text-h4 text-ink">Print runs</h3>
          <p className="text-caption text-ink-muted">Who printed which badges and when. <strong>Print again</strong> reprints the same people with the current design and paper.</p>
        </div>
        {runs.length === 0 ? (
          <EmptyState icon={<History />} title="No print runs yet">Runs appear here once someone prints badges from this page.</EmptyState>
        ) : (
          <Table label="Print run history">
            <THead>
              <TR>
                <TH>When</TH>
                <TH>Printed by</TH>
                <TH>Badges</TH>
                <TH>Paper</TH>
                <TH><span className="sr-only">Actions</span></TH>
              </TR>
            </THead>
            <TBody>
              {runs.map((run) => (
                <TR key={run.id}>
                  <TD>{run.when}</TD>
                  <TD>{run.mine ? "You" : run.printedBy ?? "A removed account"}</TD>
                  <TD className="tabular-nums">{number(run.badgeCount)}</TD>
                  <TD>{BADGE_PRINT_LAYOUT_LABELS[run.layout]}</TD>
                  <TD>
                    <div className="flex flex-wrap justify-end gap-2">
                      {run.open ? (
                        <Button size="sm" variant="quiet" onClick={() => continueRun(run)}>Show batches</Button>
                      ) : null}
                      <Button size="sm" variant="secondary" startIcon={<RotateCcw />} disabled={starting || !sheet} onClick={() => startPrintRun({ kind: "reprint", runId: run.id })}>
                        Print again
                      </Button>
                    </div>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </section>

      <IdCardPrintDialog
        open={designerOpen}
        onClose={() => setDesignerOpen(false)}
        eventId={eventId}
        eventTitle={eventTitle}
        organisationName={organisationName}
        organisationLogoUrl={organisationLogoUrl}
        attendee={null}
        registrationFields={props.registrationFields}
        teamEvent={teamEvent}
        organisationSlug={organisationSlug}
        sharedDesign={props.sharedBadgeDesign}
        canSaveSharedDesign
      />
    </div>
  );
}
