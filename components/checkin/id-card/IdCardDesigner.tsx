"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  CloudUpload,
  Download,
  Eye,
  Grid3x3,
  ImagePlus,
  Image as ImageIcon,
  Move,
  Plus,
  Printer,
  Redo2,
  RotateCcw,
  Trash2,
  Undo2,
  Upload,
  X,
} from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import { SegmentedControl, Switch } from "@/components/ui/choice";
import { Callout } from "@/components/ui/display";
import { Dropdown, Field, Input } from "@/components/ui/field";
import { Tooltip } from "@/components/ui/menu";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/cn";
import {
  defaultIdCardPrintSettings,
  exportIdCardDesign,
  ID_CARD_BACKGROUND_OPACITY,
  ID_CARD_GRID_SIZES_MM,
  ID_CARD_LAYOUT_ELEMENTS,
  ID_CARD_PAPER_PRESETS,
  ID_CARD_PRINT_OFFSET_LIMIT_MM,
  ID_CARD_TEAM_FIELD_KEY,
  ID_CARD_TEAM_MERGE_FIELD,
  importIdCardDesign,
  layoutForPaper,
  matchPaperPreset,
  settingsForStock,
  type IdCardLayoutElement,
  type IdCardPrintSettings,
  type IdCardStock,
  type IdCardTextAlign,
} from "@/lib/idCardPrint";
import { sameBadgeDesign, type SharedBadgeDesign } from "@/lib/badgeDesign";
import { uploadBadgeBackground } from "@/app/actions/badge-design";
import { HelpLink } from "@/components/help/HelpLink";
import { BadgeCanvas } from "./BadgeCanvas";
import { printCard } from "./printCards";
import {
  ELEMENT_LABELS,
  isSquareElement,
  registrationFieldKey,
  SAFE_MARGIN_MM,
  safeLogoUrl,
  sampleAttendee,
  type IdCardAttendee,
  type RegistrationField,
  useIdCardSettings,
  visibleElements,
} from "./shared";
import { SharedDesignNotices, sharedDesignStatusText, useSharedDesignSave } from "./SharedDesignControls";

const TEMPLATES = [
  { key: "classic", label: "Classic", hint: "Thin frame, hairline under the heading" },
  { key: "bold", label: "Bold", hint: "Heading on a black band, name in capitals" },
  { key: "minimal", label: "Minimal", hint: "No lines, just the name" },
] as const;

const STOCKS: ReadonlyArray<{ key: IdCardStock; label: string; description: string }> = [
  { key: "blank", label: "Blank paper", description: "Plain paper, card or labels. Yuyu prints the whole badge." },
  { key: "preprinted", label: "Pre-printed cards", description: "Your cards already have the artwork. Yuyu prints only each guest's details on top." },
];

const ALIGN_OPTIONS = [
  { value: "left", label: "", icon: <AlignLeft aria-hidden />, ariaLabel: "Align left" },
  { value: "center", label: "", icon: <AlignCenter aria-hidden />, ariaLabel: "Align centre" },
  { value: "right", label: "", icon: <AlignRight aria-hidden />, ariaLabel: "Align right" },
] as const;

const MAX_BACKGROUND_BYTES = 5 * 1024 * 1024;

type Sample = "short" | "long" | "attendee";
type Tab = "card" | "content";

const round1 = (value: number) => Math.round(value * 10) / 10;

/**
 * Badge designer. On the left, two steps: **Card** (blank paper or
 * pre-printed cards, the paper size, a background image, the style and the
 * printer alignment) and **Content** (each item on the badge with its switch
 * and text). In the middle, the card drawn to scale; on the right, the
 * selected item's size, alignment and position. Everything saves to this
 * browser for this event as you go; "Save for all desks" makes it the
 * event's shared design (docs/FEATURES.md, "Badge printing").
 */
export function IdCardDesigner({
  eventId,
  eventTitle,
  organisationSlug,
  organisationName,
  organisationLogoUrl,
  sharedDesign,
  canSaveSharedDesign,
  attendee,
  registrationFields,
  teamEvent = false,
  onClose,
}: {
  eventId: string;
  eventTitle: string;
  organisationSlug: string;
  organisationName: string;
  organisationLogoUrl: string | null;
  sharedDesign: SharedBadgeDesign | null;
  canSaveSharedDesign: boolean;
  attendee: IdCardAttendee | null;
  registrationFields: RegistrationField[];
  /** TEAM event: offers the Team line and the {{team}} merge field. */
  teamEvent?: boolean;
  onClose: () => void;
}) {
  const store = useIdCardSettings({ eventId, eventTitle, organisationName, sharedDesign, canSaveSharedDesign });
  const { settings, update, checkpoint, undo, redo, canUndo, canRedo } = store;
  const sharing = useSharedDesignSave(store, { organisationSlug, eventId });
  // A badge nobody has designed yet starts on the Card step: how and on what it prints comes first.
  const [tab, setTab] = useState<Tab>(() => (
    !store.shared && sameBadgeDesign(settings, defaultIdCardPrintSettings(eventTitle, organisationName)) ? "card" : "content"
  ));
  const [selected, setSelected] = useState<IdCardLayoutElement>("name");
  const [sample, setSample] = useState<Sample>(attendee ? "attendee" : "short");
  const [guides, setGuides] = useState(true);
  const [showBackground, setShowBackground] = useState(true);
  const [notice, setNotice] = useState<{ tone: "danger" | "success"; text: string } | null>(null);
  const [printing, setPrinting] = useState(false);

  const previewPerson = sample === "attendee" && attendee ? attendee : sampleAttendee(registrationFields, sample === "long", teamEvent);
  const logoAvailable = Boolean(safeLogoUrl(organisationLogoUrl));
  const logoUrl = settings.showLogo ? safeLogoUrl(organisationLogoUrl) : null;
  const visible = visibleElements(settings, { logo: logoAvailable, details: settings.printFieldKeys.length > 0 });

  // Undo/redo from the keyboard while the designer is open (not while typing).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, [contenteditable='true']")) return;
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "z") return;
      event.preventDefault();
      if (event.shiftKey) redo();
      else undo();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo, redo]);

  const move = (element: IdCardLayoutElement, xMm: number, yMm: number, fromKeyboard = false) => {
    const square = isSquareElement(element);
    const size = settings.elementSizes[element];
    // The QR block has 1 mm of white padding on each side.
    const extra = element === "qr" ? 2 : 0;
    const snap = (value: number) => Math.round(value / settings.gridSizeMm) * settings.gridSizeMm;
    let x = snap(xMm);
    let y = snap(yMm);
    // Dragged within 2 mm of the card's centre line, an item sits exactly on it (not
    // for arrow keys, which would otherwise never leave the centre).
    if (!fromKeyboard) {
      const centreX = (settings.widthMm - size - extra) / 2;
      if (Math.abs(xMm - centreX) < 2) x = round1(centreX);
      if (square) {
        const centreY = (settings.heightMm - size - extra) / 2;
        if (Math.abs(yMm - centreY) < 2) y = round1(centreY);
      }
    }
    const next = {
      xMm: Math.min(Math.max(0, settings.widthMm - size - SAFE_MARGIN_MM), Math.max(0, x)),
      yMm: Math.min(Math.max(0, settings.heightMm - (square ? size : 0) - SAFE_MARGIN_MM), Math.max(0, y)),
    };
    const current = settings.elementPositions[element];
    if (current.xMm === next.xMm && current.yMm === next.yMm) return;
    update({ elementPositions: { ...settings.elementPositions, [element]: next } }, false);
  };

  const resize = (element: IdCardLayoutElement, sizeMm: number) => {
    const minimum = isSquareElement(element) ? 10 : 20;
    const maximum = Math.max(minimum, settings.widthMm - 4);
    const next = Math.min(maximum, Math.max(minimum, Math.round(sizeMm * 2) / 2));
    if (next === settings.elementSizes[element]) return;
    update({ elementSizes: { ...settings.elementSizes, [element]: next } }, false);
  };

  const setPaper = (widthMm: number, heightMm: number) => {
    update({ widthMm, heightMm, ...layoutForPaper(settings.template, widthMm, heightMm, settings.stock) });
  };

  const setStock = (stock: IdCardStock) => {
    if (stock === settings.stock) return;
    update(settingsForStock(settings, stock));
    setSelected("name");
  };

  /** Show a hidden item again, from the panel on the right. */
  const showItem = (element: IdCardLayoutElement) => {
    if (element === "header") update({ showHeading: true, heading: settings.heading.trim() ? settings.heading : eventTitle.slice(0, 120) || "Event attendee" });
    else if (element === "email") update({ showEmail: true });
    else if (element === "qr") update({ showQr: true });
    else if (element === "footer") update({ showFooter: true, footerText: settings.footerText.trim() ? settings.footerText : organisationName.slice(0, 80) || "Event check-in" });
    else if (element === "logo") update({ showLogo: true });
    else setTab("content");
  };

  const runPrint = async (person: IdCardAttendee) => {
    setPrinting(true);
    setNotice(null);
    try {
      const ok = await printCard({ settings, attendee: person, organisationLogoUrl });
      if (!ok) setNotice({ tone: "danger", text: "The print window was blocked. Allow pop-ups for this site and try again." });
    } catch {
      setNotice({ tone: "danger", text: "Could not prepare the card. Please try again." });
    } finally {
      setPrinting(false);
    }
  };

  const preprinted = settings.stock === "preprinted";
  const hasBackground = Boolean(settings.backgroundImageUrl);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex items-center gap-3 border-b border-line px-4 py-3 sm:px-5">
        <div className="min-w-0 flex-1">
          <h2 id="id-card-designer-title" className="text-h4 text-ink">Badge designer</h2>
          <p className="truncate text-caption text-ink-muted" data-testid="badge-design-status">{eventTitle} · {sharedDesignStatusText(store.status, canSaveSharedDesign)}</p>
        </div>
        <HelpLink article="check-in/badges" />
        <Tooltip content="Undo (⌘Z)">
          <span><IconButton label="Undo" size="sm" disabled={!canUndo} onClick={undo}><Undo2 /></IconButton></span>
        </Tooltip>
        <Tooltip content="Redo (⇧⌘Z)">
          <span><IconButton label="Redo" size="sm" disabled={!canRedo} onClick={redo}><Redo2 /></IconButton></span>
        </Tooltip>
        <IconButton label="Close designer" onClick={onClose}><X /></IconButton>
      </header>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:grid lg:grid-cols-[320px_minmax(0,1fr)_272px] lg:overflow-hidden">
        {/* Settings, in two steps */}
        <aside aria-label="Badge settings" className="order-2 flex shrink-0 flex-col border-line lg:order-none lg:overflow-y-auto lg:border-r">
          <Tabs value={tab} onValueChange={(value) => setTab(value as Tab)} className="flex flex-col">
            <div className="sticky top-0 z-10 border-b border-line bg-canvas px-4 sm:px-5">
              <TabsList aria-label="Badge settings steps">
                <TabsTrigger value="card">1. Card</TabsTrigger>
                <TabsTrigger value="content">2. Content</TabsTrigger>
              </TabsList>
            </div>

            <TabsContent value="card" className="flex flex-col gap-6 p-4 pt-5 sm:p-5">
              <StockChooser value={settings.stock} onChange={setStock} />
              <PaperSection settings={settings} onPaper={setPaper} onCustom={(patch) => update(patch)} />
              <BackgroundSection
                settings={settings}
                update={update}
                canUpload={canSaveSharedDesign}
                unshared={store.status !== "shared"}
                target={{ organisationSlug, eventId }}
                onError={(text) => setNotice({ tone: "danger", text })}
                onTurn={() => setPaper(settings.heightMm, settings.widthMm)}
              />
              {!preprinted ? (
                <Section title="Style" description="Changing style resets positions. Black and white prints cleanly on laser and thermal printers.">
                  <div role="radiogroup" aria-label="Badge style" className="grid grid-cols-3 gap-2">
                    {TEMPLATES.map((template) => {
                      const active = settings.template === template.key;
                      return (
                        <button
                          key={template.key}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          title={template.hint}
                          onClick={() => update({ template: template.key, ...layoutForPaper(template.key, settings.widthMm, settings.heightMm, settings.stock) })}
                          className={cn("flex flex-col items-center gap-1.5 rounded-xl border bg-canvas p-2 text-center transition-colors hover:bg-subtle", active ? "border-ink shadow-[inset_0_0_0_0.5px_var(--color-ink)]" : "border-line")}
                        >
                          <TemplateThumb template={template.key} />
                          <span className="text-[12px] font-semibold leading-tight text-ink">{template.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </Section>
              ) : null}
              <PrinterAlignmentSection settings={settings} update={update} />
              <Button variant="secondary" endIcon={<ArrowRight />} onClick={() => setTab("content")} className="self-start">
                Next: what&apos;s on the badge
              </Button>
            </TabsContent>

            <TabsContent value="content" className="flex flex-col gap-3 p-4 pt-5 sm:p-5">
              <p className="text-caption text-ink-muted">
                Switch items on or off and edit their text. Choose <Move aria-hidden className="inline size-3.5 align-[-2px]" /> to select one on the preview.
              </p>
              <ItemRow title="Heading" element="header" selected={selected} onArrange={setSelected} checked={settings.showHeading} onCheckedChange={(showHeading) => update({ showHeading })}>
                <Input aria-label="Heading" maxLength={120} value={settings.heading} onChange={(event) => update({ heading: event.target.value })} />
              </ItemRow>
              <ItemRow title="Badge label" element="header" selected={selected} onArrange={setSelected} checked={settings.showBadgeLabel} onCheckedChange={(showBadgeLabel) => update({ showBadgeLabel })}>
                <Input aria-label="Badge label" maxLength={40} value={settings.badgeLabel} onChange={(event) => update({ badgeLabel: event.target.value })} placeholder="ATTENDEE" />
              </ItemRow>
              <ItemRow title="Attendee name" element="name" selected={selected} onArrange={setSelected} checked>
                <SwitchLine label="Shrink long names to fit" hint="Keeps names on one line, down to 60% of the size." checked={settings.nameAutoFit} onCheckedChange={(nameAutoFit) => update({ nameAutoFit })} />
              </ItemRow>
              <ItemRow title="Email" element="email" selected={selected} onArrange={setSelected} checked={settings.showEmail} onCheckedChange={(showEmail) => update({ showEmail })} />
              <ItemRow title="Registration answers" element="details" selected={selected} onArrange={setSelected} checked={settings.printFieldKeys.length > 0} alwaysOpen>
                <AnswersEditor settings={settings} fields={registrationFields} teamEvent={teamEvent} update={update} />
              </ItemRow>
              <ItemRow
                title="Check-in QR"
                element="qr"
                selected={selected}
                onArrange={setSelected}
                checked={settings.showQr}
                onCheckedChange={(showQr) => update({ showQr })}
                hint={settings.showQr ? undefined : "Without the QR code, the badge can't be scanned at check-in or into lists."}
              />
              <ItemRow
                title="Organisation logo"
                element="logo"
                selected={selected}
                onArrange={setSelected}
                checked={settings.showLogo && logoAvailable}
                disabled={!logoAvailable}
                onCheckedChange={(showLogo) => update({ showLogo })}
                hint={logoAvailable ? undefined : "Add a logo in organisation settings first."}
              />
              <ItemRow title="Footer" element="footer" selected={selected} onArrange={setSelected} checked={settings.showFooter} onCheckedChange={(showFooter) => update({ showFooter })}>
                <Input aria-label="Footer" maxLength={80} value={settings.footerText} onChange={(event) => update({ footerText: event.target.value })} />
              </ItemRow>
              {teamEvent ? (
                <p className="text-caption text-ink-muted">
                  Type <code className="rounded bg-subtle px-1 font-mono text-[12px] text-ink">{ID_CARD_TEAM_MERGE_FIELD}</code> in the heading, label or footer to print the attendee&apos;s team name.
                </p>
              ) : null}
            </TabsContent>
          </Tabs>
        </aside>

        {/* Canvas */}
        <section aria-label="Badge preview" className="order-1 flex min-h-[420px] min-w-0 shrink-0 flex-col bg-subtle lg:order-none lg:min-h-0">
          <div className="flex flex-wrap items-center gap-2 border-b border-line bg-canvas px-3 py-2">
            <SegmentedControl<Sample>
              ariaLabel="Preview with"
              size="sm"
              value={sample}
              onValueChange={setSample}
              options={[
                { value: "short", label: "Short name" },
                { value: "long", label: "Long name" },
                ...(attendee ? [{ value: "attendee" as const, label: attendee.displayName.split(" ")[0] || "Attendee" }] : []),
              ]}
            />
            <div className="ml-auto flex items-center gap-1">
              {hasBackground ? (
                <Tooltip content={showBackground ? "Hide the background image" : "Show the background image"}>
                  <span>
                    <IconButton label={showBackground ? "Hide background" : "Show background"} size="sm" variant={showBackground ? "secondary" : "quiet"} aria-pressed={showBackground} onClick={() => setShowBackground(!showBackground)}>
                      <ImageIcon />
                    </IconButton>
                  </span>
                </Tooltip>
              ) : null}
              <Tooltip content={guides ? "Preview the badge without guides" : "Show grid and guides"}>
                <span>
                  <IconButton label={guides ? "Hide guides" : "Show guides"} size="sm" variant={guides ? "secondary" : "quiet"} aria-pressed={guides} onClick={() => setGuides(!guides)}>
                    {guides ? <Grid3x3 /> : <Eye />}
                  </IconButton>
                </span>
              </Tooltip>
              <Dropdown aria-label="Snap to" value={String(settings.gridSizeMm)} onChange={(event) => update({ gridSizeMm: Number(event.target.value) as IdCardPrintSettings["gridSizeMm"] }, false)} className="min-h-8 w-[132px] py-1 text-[13px]">
                {ID_CARD_GRID_SIZES_MM.map((size) => <option key={size} value={size}>Snap {size} mm</option>)}
              </Dropdown>
            </div>
          </div>
          <FitArea widthMm={settings.widthMm} heightMm={settings.heightMm}>
            {(pxPerMm) => (
              <BadgeCanvas
                settings={settings}
                attendee={previewPerson}
                logoUrl={logoUrl}
                pxPerMm={pxPerMm}
                showBackground={showBackground}
                interaction={guides ? { selected, onSelect: setSelected, onBeginChange: checkpoint, onMove: move, onResize: resize, showGrid: settings.showGrid } : undefined}
              />
            )}
          </FitArea>
          <p className="border-t border-line bg-canvas px-4 py-2 text-caption text-ink-muted">
            {guides
              ? "Click an item to select it. Drag to move, drag its blue handle to resize, or use the arrow keys (Shift for bigger steps)."
              : preprinted
                ? "Preview on your card. Only the guest's details print; your card's design is already on it."
                : "This is how the badge prints. Guides never print."}
          </p>
        </section>

        {/* Inspector */}
        <aside aria-label="Selected item" className="order-1 shrink-0 border-line p-4 sm:p-5 lg:order-none lg:overflow-y-auto lg:border-l">
          <Inspector settings={settings} selected={selected} onSelect={setSelected} update={update} visible={visible} onShow={showItem} />
        </aside>
      </div>

      <div className="px-4 pt-2 empty:hidden">
        <SharedDesignNotices store={store} sharing={sharing} canSave={canSaveSharedDesign} />
      </div>

      {notice ? (
        <div className="px-4 pt-2">
          <Callout tone={notice.tone} role={notice.tone === "danger" ? "alert" : "status"} action={<Button size="sm" variant="quiet" onClick={() => setNotice(null)}>Dismiss</Button>}>{notice.text}</Callout>
        </div>
      ) : null}

      <footer className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-3 sm:px-5">
        <DesignFileButtons
          settings={settings}
          eventTitle={eventTitle}
          organisationName={organisationName}
          onImport={(next) => {
            update(next);
            setNotice({ tone: "success", text: "Design imported." });
          }}
          onError={(text) => setNotice({ tone: "danger", text })}
        />
        {canSaveSharedDesign && store.status !== "shared" ? (
          <Tooltip content="Make this the event's badge design, so every check-in desk prints it">
            <span>
              <Button size="sm" variant="secondary" startIcon={<CloudUpload />} disabled={sharing.saving} onClick={() => void sharing.save()}>
                {sharing.saving ? "Saving…" : "Save for all desks"}
              </Button>
            </span>
          </Tooltip>
        ) : null}
        {store.status === "changed" ? (
          <Button size="sm" variant="quiet" startIcon={<RotateCcw />} onClick={store.revertToShared}>Use shared design</Button>
        ) : null}
        <span className="hidden text-caption text-ink-muted xl:inline">
          {preprinted ? "Load a pre-printed card. Print at 100% (actual size)." : "Print at 100% (actual size), no headers or footers."}
        </span>
        <div className="ml-auto flex flex-wrap gap-2">
          <Button variant="secondary" startIcon={<Printer />} disabled={printing} onClick={() => runPrint(sampleAttendee(registrationFields, false, teamEvent))}>
            Print test card
          </Button>
          {attendee ? (
            <Button variant="primary" startIcon={<Printer />} disabled={printing} onClick={() => runPrint(attendee)}>
              Print {attendee.displayName.split(" ")[0]}&apos;s badge
            </Button>
          ) : (
            <Button variant="primary" onClick={onClose}>Done</Button>
          )}
        </div>
      </footer>
    </div>
  );
}

function Section({ title, description, action, children }: { title: string; description?: ReactNode; action?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h3 id={id} className="text-overline text-ink-muted">{title}</h3>
        {action}
      </div>
      {description ? <p className="-mt-1 text-caption text-ink-muted">{description}</p> : null}
      {children}
    </section>
  );
}

function SwitchLine({ label, hint, checked, disabled, onCheckedChange }: { label: string; hint?: string; checked: boolean; disabled?: boolean; onCheckedChange: (checked: boolean) => void }) {
  const id = useId();
  return (
    <div className="flex items-center justify-between gap-3">
      <label htmlFor={id} className={cn("min-w-0 cursor-pointer", disabled && "cursor-not-allowed")}>
        <span className={cn("block text-body-ui", disabled ? "text-ink-muted" : "text-ink")}>{label}</span>
        {hint ? <span className="block text-caption text-ink-muted">{hint}</span> : null}
      </label>
      <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
    </div>
  );
}

/** Blank paper or pre-printed cards: the first choice in the designer. */
function StockChooser({ value, onChange }: { value: IdCardStock; onChange: (stock: IdCardStock) => void }) {
  return (
    <Section title="What are you printing on?">
      <div role="radiogroup" aria-label="What are you printing on?" className="grid grid-cols-2 gap-2">
        {STOCKS.map((stock) => {
          const active = value === stock.key;
          return (
            <button
              key={stock.key}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => onChange(stock.key)}
              className={cn(
                "flex flex-col items-start gap-2 rounded-xl border bg-canvas p-3 text-left transition-colors hover:bg-subtle",
                active ? "border-ink shadow-[inset_0_0_0_0.5px_var(--color-ink)]" : "border-line",
              )}
            >
              <StockThumb stock={stock.key} />
              <span className="text-label text-ink">{stock.label}</span>
              <span className="text-caption text-ink-muted">{stock.description}</span>
            </button>
          );
        })}
      </div>
      {value === "preprinted" ? (
        <p className="text-caption text-ink-muted">Add a photo of your card under <strong className="font-semibold text-ink">Your card&apos;s design</strong> to line the details up with it.</p>
      ) : null}
    </Section>
  );
}

function StockThumb({ stock }: { stock: IdCardStock }) {
  return (
    <span aria-hidden className="relative block h-[46px] w-[34px] overflow-hidden rounded-[2px] bg-white outline outline-1 outline-[#ddd]">
      {stock === "blank" ? (
        <>
          <span className="absolute left-[4px] top-[5px] block h-[2px] w-[14px] bg-[#111]" />
          <span className="absolute left-[4px] top-[16px] block h-[4px] w-[24px] bg-[#111]" />
          <span className="absolute left-[4px] top-[23px] block h-[1.5px] w-[16px] bg-[#111]" />
          <span className="absolute bottom-[4px] right-[4px] block size-[9px] border-[1.5px] border-dotted border-[#111]" />
        </>
      ) : (
        <>
          <span className="absolute inset-x-0 top-0 block h-[13px] bg-[linear-gradient(135deg,#f97316,#ec4899)]" />
          <span className="absolute inset-x-0 bottom-0 block h-[6px] bg-[linear-gradient(135deg,#f97316,#ec4899)] opacity-70" />
          <span className="absolute left-[5px] top-[19px] block h-[4px] w-[24px] border border-dashed border-[#111] bg-white/70" />
          <span className="absolute bottom-[9px] left-[12px] block size-[9px] border-[1.5px] border-dotted border-[#111] bg-white" />
        </>
      )}
    </span>
  );
}

/** A tiny drawing of each template: the frame, band or bare page, a big name bar and the QR corner. */
function TemplateThumb({ template }: { template: IdCardPrintSettings["template"] }) {
  return (
    <span aria-hidden className="relative block h-[52px] w-[38px] overflow-hidden bg-white outline outline-1 outline-[#ddd]">
      {template === "classic" ? (
        <>
          <span className="absolute inset-[2px] rounded-[1.5px] border border-[#111]" />
          <span className="absolute left-[6px] top-[6px] block h-[1.5px] w-[9px] bg-[#111]" />
          <span className="absolute left-[6px] top-[9px] block h-[2.5px] w-[18px] bg-[#111]" />
          <span className="absolute left-[6px] top-[13.5px] block h-px w-[20px] bg-[#111]" />
          <span className="absolute left-[6px] top-[18px] block h-[5px] w-[24px] bg-[#111]" />
          <span className="absolute left-[6px] top-[25px] block h-[1.5px] w-[15px] bg-[#111]" />
        </>
      ) : null}
      {template === "bold" ? (
        <>
          <span className="absolute inset-x-[2px] top-[2px] block h-[12px] rounded-[1.5px] bg-[#111]" />
          <span className="absolute left-[5px] top-[5px] block h-[1.5px] w-[8px] bg-white" />
          <span className="absolute left-[5px] top-[8.5px] block h-[2.5px] w-[18px] bg-white" />
          <span className="absolute left-[5px] top-[17px] block h-[5px] w-[26px] bg-[#111]" />
          <span className="absolute left-[5px] top-[24px] block h-[1.5px] w-[15px] bg-[#111]" />
        </>
      ) : null}
      {template === "minimal" ? (
        <>
          <span className="absolute left-[5px] top-[5px] block h-[1.5px] w-[11px] bg-[#111]" />
          <span className="absolute left-[5px] top-[19px] block h-[5px] w-[26px] bg-[#111]" />
          <span className="absolute left-[5px] top-[26px] block h-[1.5px] w-[14px] bg-[#111]" />
        </>
      ) : null}
      <span
        className={cn(
          "absolute block border-[1.5px] border-dotted border-[#111]",
          template === "minimal" ? "bottom-[5px] right-[5px] size-[9px]" : "bottom-[5px] right-[5px] size-[11px]",
        )}
      />
    </span>
  );
}

function PaperSection({
  settings,
  onPaper,
  onCustom,
}: {
  settings: IdCardPrintSettings;
  onPaper: (widthMm: number, heightMm: number) => void;
  onCustom: (patch: Partial<IdCardPrintSettings>) => void;
}) {
  const match = matchPaperPreset(settings.widthMm, settings.heightMm);
  const [custom, setCustom] = useState(!match);
  const landscape = settings.widthMm > settings.heightMm;
  const presetId = custom ? "custom" : match?.preset.id ?? "custom";
  return (
    <Section title={settings.stock === "preprinted" ? "Card size" : "Paper"}>
      <Field label="Badge stock" helperText={custom ? "Enter your stock's size. Positions keep where they are." : match?.preset.detail}>
        <Dropdown
          value={presetId}
          onChange={(event) => {
            const preset = ID_CARD_PAPER_PRESETS.find((item) => item.id === event.target.value);
            if (!preset) return setCustom(true);
            setCustom(false);
            const [w, h] = landscape !== preset.widthMm > preset.heightMm ? [preset.heightMm, preset.widthMm] : [preset.widthMm, preset.heightMm];
            onPaper(w, h);
          }}
        >
          {ID_CARD_PAPER_PRESETS.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
          <option value="custom">Custom size</option>
        </Dropdown>
      </Field>
      {custom ? (
        <div className="grid grid-cols-2 gap-2">
          <Field label="Width (mm)"><Input type="number" min={40} max={300} step={0.1} value={settings.widthMm} onChange={(event) => onCustom({ widthMm: Number(event.target.value) })} /></Field>
          <Field label="Height (mm)"><Input type="number" min={40} max={300} step={0.1} value={settings.heightMm} onChange={(event) => onCustom({ heightMm: Number(event.target.value) })} /></Field>
        </div>
      ) : null}
      <SegmentedControl<"portrait" | "landscape">
        ariaLabel="Orientation"
        size="sm"
        value={landscape ? "landscape" : "portrait"}
        onValueChange={(next) => {
          if ((next === "landscape") !== landscape) onPaper(settings.heightMm, settings.widthMm);
        }}
        options={[{ value: "portrait", label: "Portrait" }, { value: "landscape", label: "Landscape" }]}
        className="self-start"
      />
    </Section>
  );
}

/**
 * The background image: artwork printed behind a blank badge, or a photo of
 * a pre-printed card shown as a guide (never printed). Uploading needs a
 * signed-in desk; the image is kept once the design is saved for all desks.
 */
function BackgroundSection({
  settings,
  update,
  canUpload,
  unshared,
  target,
  onError,
  onTurn,
}: {
  settings: IdCardPrintSettings;
  update: (patch: Partial<IdCardPrintSettings>) => void;
  canUpload: boolean;
  unshared: boolean;
  target: { organisationSlug: string; eventId: string };
  onError: (message: string) => void;
  onTurn: () => void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [ratio, setRatio] = useState<{ url: string; value: number } | null>(null);
  const url = settings.backgroundImageUrl;
  const preprinted = settings.stock === "preprinted";

  // The image's shape, to warn when it doesn't match the card's.
  useEffect(() => {
    if (!url) return;
    let current = true;
    const image = new window.Image();
    image.onload = () => {
      if (current && image.naturalHeight > 0) setRatio({ url, value: image.naturalWidth / image.naturalHeight });
    };
    image.src = url;
    return () => {
      current = false;
    };
  }, [url]);

  const upload = async (file: File) => {
    if (file.size > MAX_BACKGROUND_BYTES) return onError("Choose a JPEG, PNG, or WebP up to 5 MB.");
    setUploading(true);
    try {
      const data = new FormData();
      data.set("organisationSlug", target.organisationSlug);
      data.set("eventId", target.eventId);
      data.set("file", file);
      const result = await uploadBadgeBackground(data);
      if (result.ok) update({ backgroundImageUrl: result.data.url });
      else onError(result.error);
    } catch {
      onError("Could not upload the image. Check the connection and try again.");
    } finally {
      setUploading(false);
    }
  };

  const cardRatio = settings.widthMm / settings.heightMm;
  const imageRatio = url && ratio?.url === url ? ratio.value : null;
  const close = (a: number, b: number) => Math.abs(a / b - 1) < 0.04;
  let shapeWarning: ReactNode = null;
  if (imageRatio && !close(imageRatio, cardRatio)) {
    shapeWarning = close(imageRatio, 1 / cardRatio) ? (
      <Callout tone="warning" action={<Button size="sm" variant="secondary" onClick={onTurn}>Turn the badge</Button>}>
        This image is {imageRatio > 1 ? "landscape" : "portrait"}, but the badge is {cardRatio > 1 ? "landscape" : "portrait"}.
      </Callout>
    ) : (
      <Callout tone="warning">
        This image is a different shape from the badge, so its edges are cut off. {preprinted ? "Crop the photo to the card's edges so the layout lines up exactly." : "Use an image the same shape as the badge."}
      </Callout>
    );
  }

  return (
    <Section
      title={preprinted ? "Your card's design" : "Background image"}
      description={preprinted
        ? "Upload a photo or scan of one blank card, cropped to its edges. It shows behind the layout so you can line the details up with it. It never prints."
        : "Optional artwork printed behind everything, edge to edge, in colour if your printer has it. Most printers leave a thin white margin."}
    >
      {url ? (
        <div className="flex items-center gap-3">
          {/* eslint-disable-next-line @next/next/no-img-element -- thumbnail of the organisation's uploaded badge background */}
          <img src={url} alt="Badge background" className="h-16 w-16 shrink-0 rounded-lg border border-line bg-subtle object-contain" />
          <div className="flex flex-wrap gap-1.5">
            {canUpload ? (
              <Button size="sm" variant="secondary" startIcon={<Upload />} disabled={uploading} onClick={() => fileInput.current?.click()}>
                {uploading ? "Uploading…" : "Replace"}
              </Button>
            ) : null}
            <Button size="sm" variant="quiet" startIcon={<Trash2 />} onClick={() => update({ backgroundImageUrl: null })}>Remove</Button>
          </div>
        </div>
      ) : canUpload ? (
        <Button variant="secondary" startIcon={<ImagePlus />} disabled={uploading} onClick={() => fileInput.current?.click()} className="self-start">
          {uploading ? "Uploading…" : preprinted ? "Upload a photo of your card" : "Upload an image"}
        </Button>
      ) : (
        <p className="text-caption text-ink-muted">Images can be added from the check-in desk when you&apos;re signed in.</p>
      )}
      <input
        ref={fileInput}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        hidden
        aria-label={preprinted ? "Photo of your card" : "Background image"}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void upload(file);
        }}
      />
      {shapeWarning}
      {url && preprinted ? (
        <NumberSlider
          label="Guide strength"
          unit="%"
          min={ID_CARD_BACKGROUND_OPACITY.min * 100}
          max={ID_CARD_BACKGROUND_OPACITY.max * 100}
          step={5}
          value={Math.round(settings.backgroundOpacity * 100)}
          onChange={(value) => update({ backgroundOpacity: value / 100 })}
        />
      ) : null}
      {url && canUpload && unshared ? (
        <p className="text-caption text-ink-muted">Choose <strong className="font-semibold text-ink">Save for all desks</strong> to keep this image. Images that are never saved are removed after a day.</p>
      ) : null}
    </Section>
  );
}

/** Printer offset: moves everything printed, for printers (or pre-printed cards) that don't line up. */
function PrinterAlignmentSection({ settings, update }: { settings: IdCardPrintSettings; update: (patch: Partial<IdCardPrintSettings>) => void }) {
  const moved = settings.printOffsetXMm !== 0 || settings.printOffsetYMm !== 0;
  const limit = ID_CARD_PRINT_OFFSET_LIMIT_MM;
  return (
    <Section
      title="Printer alignment"
      description={settings.stock === "preprinted"
        ? "Print a test card on plain paper, hold it over one of your cards against the light, and move everything until it lines up. Only printing changes."
        : "If badges come out slightly off, move everything printed. Only printing changes."}
      action={moved ? <Button size="sm" variant="quiet" onClick={() => update({ printOffsetXMm: 0, printOffsetYMm: 0 })}>Reset</Button> : undefined}
    >
      <div className="grid grid-cols-2 gap-2">
        <Field label="Move right (mm)" helperText="Negative moves left">
          <Input type="number" min={-limit} max={limit} step={0.5} value={settings.printOffsetXMm} onChange={(event) => update({ printOffsetXMm: Number(event.target.value) })} className="py-2" />
        </Field>
        <Field label="Move down (mm)" helperText="Negative moves up">
          <Input type="number" min={-limit} max={limit} step={0.5} value={settings.printOffsetYMm} onChange={(event) => update({ printOffsetYMm: Number(event.target.value) })} className="py-2" />
        </Field>
      </div>
    </Section>
  );
}

/** One item in the Content step: its switch, a button to select it on the preview, and its text. */
function ItemRow({
  title,
  element,
  selected,
  onArrange,
  checked,
  onCheckedChange,
  disabled,
  hint,
  alwaysOpen,
  children,
}: {
  title: string;
  element: IdCardLayoutElement;
  selected: IdCardLayoutElement;
  onArrange: (element: IdCardLayoutElement) => void;
  checked: boolean;
  onCheckedChange?: (checked: boolean) => void;
  disabled?: boolean;
  hint?: string;
  /** Show the children even when the item is off (answers are added there). */
  alwaysOpen?: boolean;
  children?: ReactNode;
}) {
  const active = selected === element && checked;
  return (
    <div className={cn("flex flex-col gap-2.5 rounded-xl border p-3 transition-colors", active ? "border-ink" : "border-line")}>
      <div className="flex items-center gap-1.5">
        <span className={cn("min-w-0 flex-1 text-label", disabled ? "text-ink-muted" : "text-ink")}>{title}</span>
        <Tooltip content="Select on the preview">
          <span>
            <IconButton label={`Arrange ${title.toLowerCase()}`} size="sm" variant={active ? "secondary" : "quiet"} disabled={!checked} onClick={() => onArrange(element)}>
              <Move />
            </IconButton>
          </span>
        </Tooltip>
        {onCheckedChange ? <Switch aria-label={`Show ${title.toLowerCase()}`} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} /> : null}
      </div>
      {hint ? <p className="-mt-1 text-caption text-ink-muted">{hint}</p> : null}
      {children && (checked || alwaysOpen) ? children : null}
    </div>
  );
}

function AnswersEditor({ settings, fields, teamEvent, update }: { settings: IdCardPrintSettings; fields: RegistrationField[]; teamEvent: boolean; update: (patch: Partial<IdCardPrintSettings>) => void }) {
  const options = [
    ...(teamEvent ? [{ key: ID_CARD_TEAM_FIELD_KEY, label: "Team" }] : []),
    ...fields.map((field) => ({ key: registrationFieldKey(field.key), label: field.label })),
  ];
  const chosen = settings.printFieldKeys.flatMap((key) => options.find((option) => option.key === key) ?? []);
  const available = options.filter((option) => !settings.printFieldKeys.includes(option.key));
  const moveField = (index: number, by: -1 | 1) => {
    const keys = [...settings.printFieldKeys];
    const [item] = keys.splice(index, 1);
    keys.splice(index + by, 0, item!);
    update({ printFieldKeys: keys });
  };
  if (options.length === 0) return <p className="text-caption text-ink-muted">This event&apos;s sign-up form has no extra questions to print.</p>;
  return (
    <>
      {chosen.length > 0 ? (
        <ol className="flex flex-col gap-2">
          {chosen.map((field, index) => (
            <li key={field.key} className="flex flex-col gap-2 rounded-lg bg-subtle p-2.5">
              <div className="flex items-center gap-1">
                <span className="min-w-0 flex-1 truncate text-label text-ink" title={field.label}>{field.label}</span>
                <IconButton label={`Move ${field.label} up`} size="sm" disabled={index === 0} onClick={() => moveField(index, -1)}><ArrowUp /></IconButton>
                <IconButton label={`Move ${field.label} down`} size="sm" disabled={index === chosen.length - 1} onClick={() => moveField(index, 1)}><ArrowDown /></IconButton>
                <IconButton label={`Remove ${field.label}`} size="sm" onClick={() => update({ printFieldKeys: settings.printFieldKeys.filter((key) => key !== field.key) })}><X /></IconButton>
              </div>
              <Input
                aria-label={`Printed label for ${field.label}`}
                maxLength={60}
                value={settings.printFieldLabels[field.key] ?? field.label}
                placeholder="No label, just the answer"
                onChange={(event) => update({ printFieldLabels: { ...settings.printFieldLabels, [field.key]: event.target.value } })}
                className="py-2 text-sm"
              />
            </li>
          ))}
        </ol>
      ) : (
        <p className="text-caption text-ink-muted">Print answers like company or role under the name.</p>
      )}
      {available.length > 0 ? (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Add an answer">
          {available.map((field) => (
            <button
              key={field.key}
              type="button"
              onClick={() => update({ printFieldKeys: [...settings.printFieldKeys, field.key] })}
              className="inline-flex min-h-8 items-center gap-1 rounded-full border border-dashed border-line-strong px-3 text-[13px] font-semibold text-ink-secondary hover:bg-subtle hover:text-ink"
            >
              <Plus aria-hidden className="size-3.5" />
              {field.label}
            </button>
          ))}
        </div>
      ) : null}
    </>
  );
}

function Inspector({
  settings,
  selected,
  onSelect,
  update,
  visible,
  onShow,
}: {
  settings: IdCardPrintSettings;
  selected: IdCardLayoutElement;
  onSelect: (element: IdCardLayoutElement) => void;
  update: (patch: Partial<IdCardPrintSettings>) => void;
  visible: Record<IdCardLayoutElement, boolean>;
  onShow: (element: IdCardLayoutElement) => void;
}) {
  const square = isSquareElement(selected);
  const at = settings.elementPositions[selected];
  const size = settings.elementSizes[selected];
  const place = (xMm: number, yMm: number) => update({ elementPositions: { ...settings.elementPositions, [selected]: { xMm: round1(xMm), yMm: round1(yMm) } } });
  // The QR block has 1 mm of white padding on each side.
  const outer = size + (selected === "qr" ? 2 : 0);
  const height = square ? outer : 0;
  const placements = {
    left: () => place(SAFE_MARGIN_MM, at.yMm),
    centre: () => place((settings.widthMm - outer) / 2, at.yMm),
    right: () => place(settings.widthMm - outer - SAFE_MARGIN_MM, at.yMm),
    top: () => place(at.xMm, SAFE_MARGIN_MM),
    middle: () => place(at.xMm, (settings.heightMm - height) / 2),
    bottom: () => place(at.xMm, settings.heightMm - height - SAFE_MARGIN_MM),
  };
  const resetItem = () => {
    const fresh = layoutForPaper(settings.template, settings.widthMm, settings.heightMm, settings.stock);
    update({
      elementPositions: { ...settings.elementPositions, [selected]: fresh.elementPositions[selected] },
      elementSizes: { ...settings.elementSizes, [selected]: fresh.elementSizes[selected] },
      elementTextSizes: { ...settings.elementTextSizes, [selected]: fresh.elementTextSizes[selected] },
      elementBold: { ...settings.elementBold, [selected]: fresh.elementBold[selected] },
      elementAlign: { ...settings.elementAlign, [selected]: fresh.elementAlign[selected] },
    });
  };

  return (
    <div className="flex flex-col gap-5">
      <Field label="Selected item">
        <Dropdown value={selected} onChange={(event) => onSelect(event.target.value as IdCardLayoutElement)}>
          {ID_CARD_LAYOUT_ELEMENTS.map((element) => (
            <option key={element} value={element}>{ELEMENT_LABELS[element]}{visible[element] ? "" : " (hidden)"}</option>
          ))}
        </Dropdown>
      </Field>

      {!visible[selected] ? (
        <Callout tone="info" action={<Button size="sm" variant="secondary" startIcon={<Eye />} onClick={() => onShow(selected)}>{selected === "details" ? "Choose answers" : "Show it"}</Button>}>
          {selected === "details" ? "No answers are chosen yet." : "Hidden on the badge right now."}
        </Callout>
      ) : null}

      <div className="flex flex-col gap-3.5 rounded-xl border border-line p-3.5">
        {!square ? (
          <>
            <NumberSlider
              label="Text size"
              unit="pt"
              min={6}
              max={48}
              step={0.5}
              value={settings.elementTextSizes[selected]}
              onChange={(value) => update({ elementTextSizes: { ...settings.elementTextSizes, [selected]: value } })}
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-caption text-ink-muted">Alignment</span>
              <SegmentedControl<IdCardTextAlign>
                ariaLabel="Text alignment"
                size="sm"
                value={settings.elementAlign[selected]}
                onValueChange={(value) => update({ elementAlign: { ...settings.elementAlign, [selected]: value } })}
                options={ALIGN_OPTIONS}
              />
            </div>
            <SwitchLine label="Bold" checked={settings.elementBold[selected]} onCheckedChange={(bold) => update({ elementBold: { ...settings.elementBold, [selected]: bold } })} />
          </>
        ) : null}
        <NumberSlider
          label={square ? "Size" : "Box width"}
          unit="mm"
          min={square ? 10 : 20}
          max={Math.max(square ? 10 : 20, settings.widthMm - 4)}
          step={1}
          value={size}
          onChange={(value) => update({ elementSizes: { ...settings.elementSizes, [selected]: value } })}
        />
        <div className="grid grid-cols-2 gap-2">
          <Field label="From left (mm)"><Input type="number" step={settings.gridSizeMm} value={at.xMm} onChange={(event) => place(Number(event.target.value), at.yMm)} className="py-2" /></Field>
          <Field label="From top (mm)"><Input type="number" step={settings.gridSizeMm} value={at.yMm} onChange={(event) => place(at.xMm, Number(event.target.value))} className="py-2" /></Field>
        </div>
        <div className="flex flex-col gap-1.5">
          <p className="text-caption text-ink-muted">Place on the badge</p>
          <div className="grid grid-cols-3 gap-1">
            {(Object.keys(placements) as Array<keyof typeof placements>).map((key) => (
              <Button key={key} size="sm" variant="secondary" className="px-2 capitalize" onClick={placements[key]}>{key}</Button>
            ))}
          </div>
        </div>
        <Button size="sm" variant="quiet" startIcon={<RotateCcw />} onClick={resetItem} className="self-start">Reset this item</Button>
      </div>

      {selected === "qr" && size < 20 ? <Callout tone="warning">Keep the QR at least 20 mm so it scans reliably once printed.</Callout> : null}

      <Button size="sm" variant="quiet" startIcon={<RotateCcw />} className="self-start" onClick={() => update(layoutForPaper(settings.template, settings.widthMm, settings.heightMm, settings.stock))}>
        Reset the whole layout
      </Button>
    </div>
  );
}

function NumberSlider({ label, unit, min, max, step, value, onChange }: { label: string; unit: string; min: number; max: number; step: number; value: number; onChange: (value: number) => void }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className="text-caption text-ink-muted">{label}</label>
        <span className="flex items-center gap-1">
          <Input aria-label={`${label} (${unit})`} type="number" min={min} max={max} step={step} value={value} onChange={(event) => onChange(Number(event.target.value))} className="h-8 w-[68px] px-2 py-1 text-right text-sm" />
          <span className="text-caption text-ink-muted">{unit}</span>
        </span>
      </div>
      <input id={id} type="range" min={min} max={max} step={step} value={value} onChange={(event) => onChange(Number(event.target.value))} className="w-full accent-[var(--color-ink)]" />
    </div>
  );
}

/** Measures the space and hands the card the largest scale that fits. */
function FitArea({ widthMm, heightMm, children }: { widthMm: number; heightMm: number; children: (pxPerMm: number) => ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setBox({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const fit = box.width ? Math.min((box.width - 40) / widthMm, (Math.max(box.height, 320) - 40) / heightMm) : 0;
  const pxPerMm = Math.min(6, Math.max(1.6, fit || 3));
  return (
    <div
      ref={ref}
      className="grid min-h-[380px] flex-1 place-items-center overflow-auto p-5"
      style={{ backgroundImage: "radial-gradient(circle, rgba(128,128,128,0.22) 1px, transparent 1px)", backgroundSize: "16px 16px" }}
    >
      {box.width ? children(pxPerMm) : null}
    </div>
  );
}

function DesignFileButtons({
  settings,
  eventTitle,
  organisationName,
  onImport,
  onError,
}: {
  settings: IdCardPrintSettings;
  eventTitle: string;
  organisationName: string;
  onImport: (settings: IdCardPrintSettings) => void;
  onError: (message: string) => void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  return (
    <div className="flex items-center gap-1">
      <Tooltip content="Save this design as a file, to use on another check-in desk">
        <span>
          <Button
            size="sm"
            variant="quiet"
            startIcon={<Download />}
            onClick={() => {
              const blob = new Blob([exportIdCardDesign(settings)], { type: "application/json" });
              const url = URL.createObjectURL(blob);
              const link = document.createElement("a");
              link.href = url;
              link.download = "badge-design.json";
              link.click();
              setTimeout(() => URL.revokeObjectURL(url), 1000);
            }}
          >
            Export
          </Button>
        </span>
      </Tooltip>
      <Button size="sm" variant="quiet" startIcon={<Upload />} onClick={() => fileInput.current?.click()}>Import</Button>
      <input
        ref={fileInput}
        type="file"
        accept="application/json,.json"
        hidden
        onChange={async (event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (!file) return;
          if (file.size > 200_000) return onError("That file is too large to be a badge design.");
          const next = importIdCardDesign(await file.text(), eventTitle, organisationName);
          if (next) onImport(next);
          else onError("That file isn't a Yuyu badge design.");
        }}
      />
    </div>
  );
}
