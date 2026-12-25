import type { InstanceBranding } from "@/lib/instanceBranding";
import { contrastRatio, mix } from "@/lib/theme/accent";
import { clampText, SHARE_KIT_FORMATS, shareCardOverline, type ShareCardKind, type ShareKitBackground, type ShareKitFormat } from "@/lib/shareKits";

/*
 * The share kit image (docs/FEATURES.md, "Share kits"), drawn with next/og
 * like the event link card in lib/og/shareCard.tsx. Pure layout: the caller
 * loads images as data URIs and passes everything in, so the same inputs
 * always draw the same card and can be cached by their hash.
 *
 * A card shows the event, the date and the speaker, sponsor or guest. It
 * never shows a QR code, a ticket or any private field; a guest's name
 * appears only when they ask for it.
 */

const INK = "#18181B";
const WHITE = "#FFFFFF";
const LIGHT_CANVAS = "#FAFAF9";
const MARIGOLD = "#FFB547";

export type ShareKitImage = { src: string; width: number; height: number };

export type ShareKitCardProps = {
  kind: ShareCardKind;
  format: ShareKitFormat;
  background: ShareKitBackground;
  accent: string;
  eventTitle: string;
  dateLine: string;
  organisationName: string;
  personName: string | null;
  personDetail: string | null;
  /** Speaker photo (drawn round) or sponsor logo (drawn on a white panel). */
  image: ShareKitImage | null;
  /** The event cover, for the "cover" background. Without one, "cover" draws as ink. */
  cover: string | null;
  /** The brand mark: the instance logo, the instance name, or Yuyu's lockup. */
  brand: { branding: Pick<InstanceBranding, "name" | "custom">; logo: ShareKitImage | null; lockup: string | null };
};

type Theme = { background: string; text: string; muted: string; highlight: string; dark: boolean };

/** Colours for a background. Text always keeps at least 4.5:1 against it. */
export function shareKitTheme(background: ShareKitBackground, accent: string): Theme {
  if (background === "light") {
    const highlight = contrastRatio(accent, LIGHT_CANVAS) >= 4.5 ? accent : INK;
    return { background: LIGHT_CANVAS, text: INK, muted: "#52525B", highlight, dark: false };
  }
  if (background === "accent") {
    const text = contrastRatio(accent, WHITE) >= 4.5 ? WHITE : INK;
    return { background: accent, text, muted: mix(text, accent, 0.82), highlight: text, dark: text === WHITE };
  }
  // Ink, and the cover image under a dark scrim (ink when the event has no cover).
  return { background: INK, text: WHITE, muted: "#D4D4D8", highlight: MARIGOLD, dark: true };
}

type Scale = { padding: number; title: number; overline: number; person: number; detail: number; date: number; photo: number; logo: { width: number; height: number }; brandHeight: number; titleMax: number };

const SCALES: Record<ShareKitFormat, Scale> = {
  square: { padding: 80, title: 84, overline: 38, person: 40, detail: 32, date: 32, photo: 280, logo: { width: 400, height: 200 }, brandHeight: 52, titleMax: 80 },
  story: { padding: 96, title: 104, overline: 46, person: 50, detail: 38, date: 40, photo: 420, logo: { width: 560, height: 280 }, brandHeight: 60, titleMax: 110 },
  landscape: { padding: 60, title: 58, overline: 28, person: 30, detail: 24, date: 26, photo: 300, logo: { width: 360, height: 220 }, brandHeight: 44, titleMax: 70 },
};

/** The size of one format, for ImageResponse. */
export function shareKitSize(format: ShareKitFormat) {
  const { width, height } = SHARE_KIT_FORMATS[format];
  return { width, height };
}

function titleSize(scale: Scale, title: string): number {
  if (title.length > 60) return Math.round(scale.title * 0.72);
  if (title.length > 36) return Math.round(scale.title * 0.85);
  return scale.title;
}

function Brand({ brand, theme, height }: { brand: ShareKitCardProps["brand"]; theme: Theme; height: number }) {
  if (brand.lockup) {
    // eslint-disable-next-line @next/next/no-img-element -- next/og renders plain <img>
    return <img src={brand.lockup} width={Math.round((height * 203) / 60)} height={height} alt="Yuyu" />;
  }
  if (brand.logo) {
    const ratio = Math.min(height / brand.logo.height, (height * 8) / brand.logo.width);
    // eslint-disable-next-line @next/next/no-img-element -- next/og renders plain <img>
    return <img src={brand.logo.src} width={Math.round(brand.logo.width * ratio)} height={Math.round(brand.logo.height * ratio)} alt={brand.branding.name} />;
  }
  return <div style={{ display: "flex", fontSize: Math.round(height * 0.7), fontWeight: 700, color: theme.text }}>{clampText(brand.branding.name, 40)}</div>;
}

function Visual({ kind, image, scale, compact }: { kind: ShareCardKind; image: ShareKitImage | null; scale: Scale; compact?: boolean }) {
  if (!image) return null;
  if (kind === "speaker") {
    const size = compact ? Math.round(scale.photo * 0.9) : scale.photo;
    // eslint-disable-next-line @next/next/no-img-element -- next/og renders plain <img>
    return <img src={image.src} width={size} height={size} alt="" style={{ borderRadius: size, objectFit: "cover", border: `6px solid ${WHITE}` }} />;
  }
  // A sponsor logo sits on a white panel so any logo colour stays visible.
  const box = scale.logo;
  const inner = { width: box.width - 48, height: box.height - 48 };
  const ratio = Math.min(inner.width / image.width, inner.height / image.height);
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", width: box.width, height: box.height, background: WHITE, borderRadius: 24 }}>
      {/* eslint-disable-next-line @next/next/no-img-element -- next/og renders plain <img> */}
      <img src={image.src} width={Math.round(image.width * ratio)} height={Math.round(image.height * ratio)} alt="" />
    </div>
  );
}

/** One share kit image as a next/og element. */
export function ShareKitCard(props: ShareKitCardProps) {
  const { kind, format, accent, eventTitle, dateLine, organisationName, personName, personDetail, image, brand } = props;
  const scale = SCALES[format];
  const cover = props.background === "cover" ? props.cover : null;
  const theme = shareKitTheme(props.background, accent);
  const title = clampText(eventTitle, scale.titleMax);
  const person = personName ? clampText(personName, 60) : null;
  const detail = personDetail ? clampText(personDetail, 90) : null;
  const landscape = format === "landscape";
  const overline = shareCardOverline(kind);

  const text = (
    <div style={{ display: "flex", flexDirection: "column", gap: Math.round(scale.padding * 0.3), ...(landscape && image ? { maxWidth: 700 } : {}) }}>
      <div style={{ display: "flex", fontSize: scale.overline, fontWeight: 700, color: theme.highlight }}>{overline}</div>
      <div style={{ display: "flex", fontSize: titleSize(scale, title), fontWeight: 700, lineHeight: 1.05, letterSpacing: "-0.02em", color: theme.text }}>{title}</div>
      {/* A sponsor's logo names them; without one, their name does. */}
      {person && (kind !== "sponsor" || !image) ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: Math.round(scale.padding * 0.15) }}>
          <div style={{ display: "flex", fontSize: scale.person, fontWeight: 700, color: theme.text }}>{kind === "attendee" ? `— ${person}` : person}</div>
          {detail ? <div style={{ display: "flex", fontSize: scale.detail, color: theme.muted }}>{detail}</div> : null}
        </div>
      ) : null}
    </div>
  );

  const footer = (
    <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: 24 }}>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div style={{ display: "flex", fontSize: scale.date, fontWeight: 700, color: theme.text }}>{dateLine}</div>
        <div style={{ display: "flex", fontSize: Math.round(scale.date * 0.8), color: theme.muted }}>{clampText(organisationName, 60)}</div>
      </div>
      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6 }}>
        <Brand brand={brand} theme={theme} height={scale.brandHeight} />
        {brand.branding.custom ? <div style={{ display: "flex", fontSize: Math.round(scale.date * 0.6), color: theme.muted }}>Powered by Yuyu</div> : null}
      </div>
    </div>
  );

  return (
    <div style={{ width: "100%", height: "100%", display: "flex", position: "relative", background: theme.background, color: theme.text }}>
      {cover ? (
        // eslint-disable-next-line @next/next/no-img-element -- next/og renders plain <img>
        <img src={cover} alt="" width={SHARE_KIT_FORMATS[format].width} height={SHARE_KIT_FORMATS[format].height} style={{ position: "absolute", top: 0, left: 0, width: "100%", height: "100%", objectFit: "cover" }} />
      ) : null}
      {cover ? <div style={{ display: "flex", position: "absolute", top: 0, left: 0, width: "100%", height: "100%", background: "rgba(17, 17, 19, 0.68)" }} /> : null}
      {props.background !== "accent" ? <div style={{ display: "flex", position: "absolute", top: 0, left: 0, width: "100%", height: 14, background: accent }} /> : null}
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", width: "100%", height: "100%", padding: scale.padding }}>
        {landscape ? (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 48, flexGrow: 1 }}>
            {text}
            <Visual kind={kind} image={image} scale={scale} compact />
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", gap: Math.round(scale.padding * 0.6), flexGrow: 1 }}>
            <Visual kind={kind} image={image} scale={scale} />
            {text}
          </div>
        )}
        {footer}
      </div>
    </div>
  );
}
