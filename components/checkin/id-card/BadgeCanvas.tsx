"use client";

import { useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import QRCode from "react-qr-code";
import {
  badgeLabelPt,
  ID_CARD_LINE_HEIGHT,
  idCardTemplateDecor,
  PT_TO_MM,
  type IdCardLayoutElement,
  type IdCardPrintSettings,
  type IdCardTextAlign,
} from "@/lib/idCardPrint";
import { nameSizePt } from "./printCards";
import { ELEMENT_LABELS, isSquareElement, printableFields, SAFE_MARGIN_MM, visibleElements, withMergeFields, type IdCardAttendee } from "./shared";

export type CanvasInteraction = {
  selected: IdCardLayoutElement | null;
  onSelect: (element: IdCardLayoutElement) => void;
  /** Called once when a drag, resize or nudge starts, so it becomes one undo step. */
  onBeginChange: () => void;
  /** `fromKeyboard`: an arrow-key nudge, which moves by the grid without snapping to the centre. */
  onMove: (element: IdCardLayoutElement, xMm: number, yMm: number, fromKeyboard?: boolean) => void;
  /** Drag the selected item's handle: a text box's width, or a QR or logo's size. */
  onResize: (element: IdCardLayoutElement, sizeMm: number) => void;
  showGrid: boolean;
};

type Drag =
  | { kind: "move"; element: IdCardLayoutElement; startX: number; startY: number; origin: { xMm: number; yMm: number } }
  | { kind: "resize"; element: IdCardLayoutElement; startX: number; startY: number; origin: number };

const GUIDE = "#2563eb";

/** Flex alignment of an answers row for the box's text alignment. Left keeps label and answer at opposite ends, as before. */
export function detailsJustify(align: IdCardTextAlign, labelled: boolean) {
  if (align === "center") return "center";
  if (align === "right") return "flex-end";
  return labelled ? "space-between" : "flex-start";
}

/**
 * One badge drawn to scale (`pxPerMm`), matching the printed card. With
 * `interaction`, items can be selected, dragged, resized from the selected
 * item's handle and nudged with the arrow keys (Shift for bigger steps);
 * without it, it is a static preview.
 *
 * The background image shows behind everything. On pre-printed stock it is
 * only a guide: while designing it is faded to the chosen strength, and in
 * previews it shows at full strength so the desk sees the finished card.
 */
export function BadgeCanvas({
  settings: designSettings,
  attendee,
  logoUrl,
  pxPerMm,
  interaction,
  showBackground = true,
}: {
  settings: IdCardPrintSettings;
  attendee: IdCardAttendee;
  logoUrl: string | null;
  pxPerMm: number;
  interaction?: CanvasInteraction;
  showBackground?: boolean;
}) {
  // `{{team}}` is filled per attendee; geometry is unchanged, so dragging still edits the design.
  const settings = withMergeFields(designSettings, attendee);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [failedBackground, setFailedBackground] = useState<string | null>(null);
  const px = (mm: number) => `${mm * pxPerMm}px`;
  const ptPx = (pt: number) => `${pt * PT_TO_MM * pxPerMm}px`;
  const bold = settings.elementBold;
  const align = settings.elementAlign;
  const fields = printableFields(settings, attendee);
  const visible = visibleElements(settings, { logo: Boolean(logoUrl), details: fields.length > 0 });
  const editing = Boolean(interaction);

  const itemStyle = (element: IdCardLayoutElement, extra: CSSProperties = {}): CSSProperties => ({
    position: "absolute",
    left: px(settings.elementPositions[element].xMm),
    top: px(settings.elementPositions[element].yMm),
    width: px(settings.elementSizes[element]),
    cursor: editing ? (drag?.kind === "move" && drag.element === element ? "grabbing" : "grab") : undefined,
    touchAction: editing ? "none" : undefined,
    userSelect: editing ? "none" : undefined,
    zIndex: interaction?.selected === element ? 4 : isSquareElement(element) ? 2 : 1,
    // While designing, every box shows its extent faintly, so alignment and width are visible.
    boxShadow: editing ? `inset 0 0 0 1px rgb(37 99 235 / 22%)` : undefined,
    ...extra,
  });

  const itemProps = (element: IdCardLayoutElement) => {
    if (!interaction) return {};
    const selected = interaction.selected === element;
    return {
      role: "button" as const,
      tabIndex: 0,
      "aria-label": `${ELEMENT_LABELS[element]}. Arrow keys move it; hold Shift for bigger steps.`,
      "aria-pressed": selected,
      "data-selected": selected ? "" : undefined,
      "data-badge-item": element,
      className: "outline-offset-1 hover:outline hover:outline-1 hover:outline-[#2563eb] focus-visible:outline-2 data-[selected]:outline data-[selected]:outline-2 data-[selected]:outline-[#2563eb]",
      onPointerDown: (event: PointerEvent<HTMLElement>) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        interaction.onSelect(element);
        interaction.onBeginChange();
        setDrag({ kind: "move", element, startX: event.clientX, startY: event.clientY, origin: settings.elementPositions[element] });
      },
      onPointerMove: (event: PointerEvent<HTMLElement>) => {
        if (!drag || drag.kind !== "move" || drag.element !== element) return;
        interaction.onMove(element, drag.origin.xMm + (event.clientX - drag.startX) / pxPerMm, drag.origin.yMm + (event.clientY - drag.startY) / pxPerMm);
      },
      onPointerUp: (event: PointerEvent<HTMLElement>) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        setDrag(null);
      },
      onPointerCancel: () => setDrag(null),
      onFocus: () => interaction.onSelect(element),
      onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
        const step = event.shiftKey ? settings.gridSizeMm * 5 : settings.gridSizeMm;
        const moves: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
        const move = moves[event.key];
        if (!move) return;
        event.preventDefault();
        interaction.onBeginChange();
        const at = settings.elementPositions[element];
        interaction.onMove(element, at.xMm + move[0], at.yMm + move[1], true);
      },
    };
  };

  /** The selected item's resize handle: the right edge of a text box, the bottom-right corner of a QR or logo. */
  const handle = (element: IdCardLayoutElement) => {
    if (!interaction || interaction.selected !== element) return null;
    const square = isSquareElement(element);
    return (
      <span
        aria-hidden
        data-resize-handle={element}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.setPointerCapture(event.pointerId);
          interaction.onBeginChange();
          setDrag({ kind: "resize", element, startX: event.clientX, startY: event.clientY, origin: settings.elementSizes[element] });
        }}
        onPointerMove={(event) => {
          if (!drag || drag.kind !== "resize" || drag.element !== element) return;
          event.stopPropagation();
          const dx = (event.clientX - drag.startX) / pxPerMm;
          const dy = (event.clientY - drag.startY) / pxPerMm;
          interaction.onResize(element, drag.origin + (square ? Math.max(dx, dy) : dx));
        }}
        onPointerUp={(event) => {
          event.stopPropagation();
          if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
          setDrag(null);
        }}
        onPointerCancel={() => setDrag(null)}
        style={square
          ? { position: "absolute", right: -6, bottom: -6, width: 12, height: 12, borderRadius: 3, background: "#fff", border: `2px solid ${GUIDE}`, cursor: "nwse-resize", touchAction: "none" }
          : { position: "absolute", right: -5, top: "50%", width: 8, height: 22, marginTop: -11, borderRadius: 4, background: "#fff", border: `2px solid ${GUIDE}`, cursor: "ew-resize", touchAction: "none" }}
      />
    );
  };

  const decor = idCardTemplateDecor(settings.template, settings.widthMm, settings.heightMm);
  // Rules stay at least one screen pixel wide so they never vanish in the preview.
  const rule = (mm: number) => `${Math.max(1, mm * pxPerMm)}px solid #000`;
  const cardStyle: CSSProperties = {
    width: px(settings.widthMm),
    height: px(settings.heightMm),
    position: "relative",
    background: "#fff",
    color: "#000",
    overflow: "hidden",
    fontFamily: "Inter, Arial, Helvetica, sans-serif",
    lineHeight: ID_CARD_LINE_HEIGHT.body,
    // The paper edge, on screen only: an outline takes no room, so items sit exactly where they print.
    outline: "1px solid #e5e5e5",
  };

  const background = showBackground && settings.backgroundImageUrl ? settings.backgroundImageUrl : null;
  const backgroundFailed = background !== null && failedBackground === background;
  const backgroundOpacity = settings.stock === "preprinted" && editing ? settings.backgroundOpacity : 1;

  // Centre guides while dragging: shown once the dragged item sits on the card's centre line.
  let centreX = false;
  let centreY = false;
  if (drag?.kind === "move") {
    const at = settings.elementPositions[drag.element];
    const size = settings.elementSizes[drag.element];
    // The QR block has 1 mm of white padding on each side.
    const extra = drag.element === "qr" ? 2 : 0;
    centreX = Math.abs(at.xMm + (size + extra) / 2 - settings.widthMm / 2) < 0.15;
    centreY = isSquareElement(drag.element) && Math.abs(at.yMm + (size + extra) / 2 - settings.heightMm / 2) < 0.15;
  }

  let headerDecor: CSSProperties = {};
  if (decor.headerRule) headerDecor = { paddingBottom: px(decor.headerRule.gapMm), borderBottom: rule(decor.headerRule.ruleMm) };
  // Bold: the heading block is its own solid black band, so its white text stays legible wherever it is dragged.
  if (decor.band) headerDecor = { padding: `${px(decor.band.padYMm)} ${px(decor.band.padXMm)}`, background: "#000", color: "#fff", borderRadius: px(decor.band.radiusMm) };
  const showLabel = settings.showBadgeLabel && settings.badgeLabel.trim();
  const showHeadingText = settings.showHeading && settings.heading.trim();

  let content: ReactNode = (
    <>
      {background && !backgroundFailed ? (
        // eslint-disable-next-line @next/next/no-img-element -- the organisation's own badge artwork, drawn to scale
        <img
          aria-hidden
          alt=""
          src={background}
          draggable={false}
          data-badge-background={settings.stock}
          onError={() => setFailedBackground(background)}
          style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover", opacity: backgroundOpacity, pointerEvents: "none", zIndex: 0 }}
        />
      ) : null}
      {backgroundFailed && editing ? (
        <span role="status" style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", padding: px(6), textAlign: "center", fontSize: 12, color: "#92400e", background: "rgb(254 243 199 / 60%)", pointerEvents: "none" }}>
          The background image couldn&apos;t load. Upload it again in Card.
        </span>
      ) : null}
      {interaction?.showGrid ? (
        <span
          aria-hidden
          style={{
            position: "absolute",
            inset: 0,
            pointerEvents: "none",
            zIndex: 0,
            backgroundImage: "linear-gradient(to right, rgb(37 99 235 / 9%) 1px, transparent 1px), linear-gradient(to bottom, rgb(37 99 235 / 9%) 1px, transparent 1px)",
            backgroundSize: `${settings.gridSizeMm * pxPerMm}px ${settings.gridSizeMm * pxPerMm}px`,
          }}
        />
      ) : null}
      {decor.frame ? (
        <span aria-hidden style={{ position: "absolute", inset: px(decor.frame.insetMm), border: rule(decor.frame.ruleMm), borderRadius: px(decor.frame.radiusMm), pointerEvents: "none" }} />
      ) : null}
      {interaction ? (
        <span aria-hidden style={{ position: "absolute", inset: px(SAFE_MARGIN_MM), border: "1px dashed rgb(37 99 235 / 35%)", pointerEvents: "none" }} />
      ) : null}
      {centreX ? <span aria-hidden data-centre-guide="x" style={{ position: "absolute", top: 0, bottom: 0, left: "50%", width: 0, borderLeft: `1px solid ${GUIDE}`, zIndex: 5, pointerEvents: "none" }} /> : null}
      {centreY ? <span aria-hidden data-centre-guide="y" style={{ position: "absolute", left: 0, right: 0, top: "50%", height: 0, borderTop: `1px solid ${GUIDE}`, zIndex: 5, pointerEvents: "none" }} /> : null}

      {visible.header ? (
        <div {...itemProps("header")} style={itemStyle("header", { textAlign: align.header, ...headerDecor })}>
          {showLabel ? (
            <p style={{ margin: showHeadingText ? `0 0 ${px(decor.labelGapMm)}` : 0, fontSize: ptPx(badgeLabelPt(settings.elementTextSizes.header)), lineHeight: ID_CARD_LINE_HEIGHT.label, letterSpacing: "0.16em", fontWeight: bold.header ? 800 : 400 }}>{settings.badgeLabel}</p>
          ) : null}
          {showHeadingText ? (
            <p style={{ margin: 0, fontSize: ptPx(settings.elementTextSizes.header), fontWeight: bold.header ? 700 : 400, lineHeight: ID_CARD_LINE_HEIGHT.heading, letterSpacing: "-0.01em", overflowWrap: "anywhere" }}>{settings.heading}</p>
          ) : null}
          {handle("header")}
        </div>
      ) : null}

      {visible.logo && logoUrl ? (
        <div {...itemProps("logo")} style={itemStyle("logo", { height: px(settings.elementSizes.logo) })}>
          {/* eslint-disable-next-line @next/next/no-img-element -- organisation logo drawn to scale on the badge */}
          <img
            src={logoUrl}
            alt=""
            draggable={false}
            style={{ display: "block", width: "100%", height: "100%", objectFit: "contain", padding: px(1), borderRadius: px(3), background: "#fff", filter: "grayscale(1) contrast(1.8)", pointerEvents: "none" }}
          />
          {handle("logo")}
        </div>
      ) : null}

      <div
        {...itemProps("name")}
        style={itemStyle("name", {
          fontSize: ptPx(nameSizePt(settings, attendee.displayName)),
          fontWeight: bold.name ? 700 : 400,
          lineHeight: ID_CARD_LINE_HEIGHT.name,
          letterSpacing: `${decor.nameTrackingEm}em`,
          textTransform: decor.nameUppercase ? "uppercase" : undefined,
          textAlign: align.name,
          overflowWrap: "anywhere",
        })}
      >
        {attendee.displayName}
        {handle("name")}
      </div>

      {visible.email && attendee.email ? (
        <div {...itemProps("email")} style={itemStyle("email", { fontSize: ptPx(settings.elementTextSizes.email), lineHeight: ID_CARD_LINE_HEIGHT.body, fontWeight: bold.email ? 700 : 400, textAlign: align.email, overflowWrap: "anywhere" })}>
          {attendee.email}
          {handle("email")}
        </div>
      ) : null}

      {visible.details ? (
        <div {...itemProps("details")} style={itemStyle("details", { lineHeight: ID_CARD_LINE_HEIGHT.body })}>
          {fields.map((detail) => {
            const label = settings.printFieldLabels[detail.key] ?? detail.label;
            return (
              <div key={detail.key} style={{ display: "flex", justifyContent: detailsJustify(align.details, Boolean(label)), gap: px(align.details === "left" ? 4 : 1.5), marginTop: px(1.5), fontSize: ptPx(settings.elementTextSizes.details) }}>
                {label ? <span style={{ fontWeight: bold.details ? 700 : 400 }}>{align.details === "left" ? label : `${label}:`}</span> : null}
                <span style={{ fontWeight: bold.details ? 700 : 400, textAlign: align.details === "left" ? "right" : align.details, overflowWrap: "anywhere" }}>{detail.value}</span>
              </div>
            );
          })}
          {handle("details")}
        </div>
      ) : null}

      {visible.qr ? (
        <div {...itemProps("qr")} style={itemStyle("qr", { width: undefined, background: "#fff", padding: px(1), lineHeight: 0 })}>
          <QRCode value={attendee.checkInQrToken} size={Math.max(16, Math.round(settings.elementSizes.qr * pxPerMm))} bgColor="#FFFFFF" fgColor="#000000" level="M" />
          {handle("qr")}
        </div>
      ) : null}

      {visible.footer ? (
        <div {...itemProps("footer")} style={itemStyle("footer", { fontSize: ptPx(settings.elementTextSizes.footer), lineHeight: ID_CARD_LINE_HEIGHT.body, fontWeight: bold.footer || settings.template === "bold" ? 700 : 400, textAlign: align.footer, overflowWrap: "anywhere" })}>
          {settings.footerText}
          {handle("footer")}
        </div>
      ) : null}
    </>
  );

  if (!interaction) content = <div aria-hidden>{content}</div>;
  return (
    <div data-id-card-preview data-stock={settings.stock} style={cardStyle} className="shrink-0 shadow-[0_8px_24px_rgba(0,0,0,0.12)]">
      {content}
    </div>
  );
}
