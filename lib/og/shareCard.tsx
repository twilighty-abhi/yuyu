import { readFile } from "node:fs/promises";
import path from "node:path";
import type { InstanceBranding } from "@/lib/instanceBranding";
import { getInstanceBranding } from "@/lib/instanceBrandingSettings";
import { instanceLogoIdFromPngPath, loadInstanceLogoPng } from "@/lib/instanceLogoImage";

/** Social share card size (Figma "Social share card 1200×630", node 114:1456). */
export const SHARE_CARD_SIZE = { width: 1200, height: 630 };

let lockupDataUri: Promise<string> | null = null;
let lightLockupDataUri: Promise<string> | null = null;

function svgDataUri(file: string): Promise<string> {
  return readFile(path.join(process.cwd(), "public", "brand", file), "utf8").then((svg) => `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`);
}

/** The dot-sign lockup for dark backgrounds (public/brand/lockup-horizontal-dark.svg) as a data URI for next/og. */
export function darkLockup(): Promise<string> {
  lockupDataUri ??= svgDataUri("lockup-horizontal-dark.svg");
  return lockupDataUri;
}

/** The dot-sign lockup for light backgrounds (public/brand/lockup-horizontal.svg). */
export function lightLockup(): Promise<string> {
  lightLockupDataUri ??= svgDataUri("lockup-horizontal.svg");
  return lightLockupDataUri;
}

const LOGO_HEIGHT = 52;
const LOGO_MAX_WIDTH = 420;

/** The instance logo as a PNG data URI sized for the card, or null when unavailable. A missing logo never fails the card. */
export async function instanceLogo(branding: InstanceBranding): Promise<{ src: string; width: number; height: number } | null> {
  const id = branding.logo ? instanceLogoIdFromPngPath(branding.logo.pngPath) : null;
  if (!id) return null;
  try {
    const png = await loadInstanceLogoPng(id);
    if (!png || png.width <= 0 || png.height <= 0) return null;
    const scale = Math.min(LOGO_HEIGHT / png.height, LOGO_MAX_WIDTH / png.width);
    return { src: `data:image/png;base64,${png.body.toString("base64")}`, width: Math.round(png.width * scale), height: Math.round(png.height * scale) };
  } catch {
    return null;
  }
}

/**
 * The share card for public event links: ink, the brand mark, the event title
 * and details, and a marigold register pill when registration is public. The
 * mark is Yuyu's dot-sign lockup, or the instance logo or name when a
 * super-admin set one, with a small "Powered by Yuyu" credit.
 */
export async function ShareCard({ title, detail, showRegister }: { title: string; detail: string; showRegister: boolean }) {
  const branding = await getInstanceBranding();
  const logo = branding.custom ? await instanceLogo(branding) : null;
  const lockup = branding.custom ? null : await darkLockup();
  return (
    <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", justifyContent: "space-between", padding: 64, background: "#18181B", color: "#FFFFFF" }}>
      {lockup ? (
        // eslint-disable-next-line @next/next/no-img-element -- next/og renders plain <img>
        <img src={lockup} width={176} height={52} alt="Yuyu" />
      ) : logo ? (
        // eslint-disable-next-line @next/next/no-img-element -- next/og renders plain <img>
        <img src={logo.src} width={logo.width} height={logo.height} alt={branding.name} />
      ) : (
        <div style={{ display: "flex", fontSize: 40, fontWeight: 700, letterSpacing: "-0.02em" }}>{branding.name}</div>
      )}
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        <div style={{ display: "flex", fontSize: 72, fontWeight: 700, lineHeight: 1.05, letterSpacing: "-0.03em" }}>{title}</div>
        <div style={{ display: "flex", fontSize: 30, color: "#D4D4D8" }}>{detail}</div>
      </div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        {showRegister ? (
          <div style={{ display: "flex", background: "#FFB547", color: "#18181B", borderRadius: 999, padding: "16px 28px", fontSize: 26, fontWeight: 700 }}>Register — it’s free</div>
        ) : (
          <div style={{ display: "flex", height: 1 }} />
        )}
        {branding.custom ? <div style={{ display: "flex", fontSize: 22, color: "#A1A1AA" }}>Powered by Yuyu</div> : null}
      </div>
    </div>
  );
}

/** The title a share card shows for an event it may not reveal. */
export async function hiddenEventShareTitle(): Promise<string> {
  return `${(await getInstanceBranding()).name} event`;
}
