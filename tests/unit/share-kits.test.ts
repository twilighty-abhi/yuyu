import { readFileSync } from "node:fs";
import sharp from "sharp";
import { ImageResponse } from "next/og";
import { describe, expect, it } from "vitest";
import { normalizeTrafficValue } from "@/lib/pageAnalytics/normalize";
import { contrastRatio } from "@/lib/theme/accent";
import { ShareKitCard, shareKitSize, shareKitTheme } from "@/lib/og/shareKitCard";
import {
  attendeeShareLink,
  clampText,
  isShareKitKind,
  isShareKitRecordId,
  parseShareKitFormat,
  SHARE_KIT_BACKGROUNDS,
  SHARE_KIT_FORMAT_KEYS,
  shareCardOverline,
  shareKitBackground,
  shareKitCampaign,
  shareKitCampaignOwner,
  shareKitEmailRecipient,
  shareKitImagePath,
  shareKitLink,
  shareKitUtmQuery,
  sharePostText,
} from "@/lib/shareKits";

const SPEAKER_ID = "ckspeaker0000000000000001";
const SPONSOR_ID = "cksponsor0000000000000001";

describe("share kit links", () => {
  it("tags a speaker link with the roadmap's utm values", () => {
    expect(shareKitUtmQuery("speaker", SPEAKER_ID)).toBe(`utm_source=speaker&utm_medium=social&utm_campaign=sp-${SPEAKER_ID}`);
    expect(shareKitUtmQuery("sponsor", SPONSOR_ID)).toBe(`utm_source=sponsor&utm_medium=social&utm_campaign=sn-${SPONSOR_ID}`);
  });

  it("stores the campaign exactly as page visits normalise it", () => {
    for (const kind of ["speaker", "sponsor"] as const) {
      const campaign = shareKitCampaign(kind, SPEAKER_ID);
      expect(normalizeTrafficValue(campaign)).toBe(campaign);
    }
  });

  it("links to the public event page only, with the origin's trailing slash removed", () => {
    expect(shareKitLink("https://events.example.org/", "acme", "hardware-night", "speaker", SPEAKER_ID)).toBe(
      `https://events.example.org/acme/hardware-night?utm_source=speaker&utm_medium=social&utm_campaign=sp-${SPEAKER_ID}`,
    );
  });

  it("gives guests a link that never says which guest shared it", () => {
    const link = attendeeShareLink("https://events.example.org", "acme", "hardware-night");
    expect(link).toBe("https://events.example.org/acme/hardware-night?utm_source=attendee&utm_medium=social");
    expect(link).not.toContain("utm_campaign");
  });

  it("finds the speaker or sponsor behind a stored source row", () => {
    expect(shareKitCampaignOwner("speaker", "social", `sp-${SPEAKER_ID}`)).toEqual({ kind: "speaker", id: SPEAKER_ID });
    expect(shareKitCampaignOwner("sponsor", "social", `sn-${SPONSOR_ID}`)).toEqual({ kind: "sponsor", id: SPONSOR_ID });
    // The prefix must match the source, and the medium must be social.
    expect(shareKitCampaignOwner("speaker", "social", `sn-${SPONSOR_ID}`)).toBeNull();
    expect(shareKitCampaignOwner("speaker", "email", `sp-${SPEAKER_ID}`)).toBeNull();
    expect(shareKitCampaignOwner("yuyu", "social", `sp-${SPEAKER_ID}`)).toBeNull();
    expect(shareKitCampaignOwner("speaker", "social", "sp-short")).toBeNull();
  });

  it("builds image paths from the kind, id and format only", () => {
    expect(shareKitImagePath("sponsor", SPONSOR_ID, "story")).toBe(`/api/share-kit/sponsor/${SPONSOR_ID}?format=story`);
    expect(shareKitImagePath("speaker", SPEAKER_ID, "landscape", true)).toBe(`/api/share-kit/speaker/${SPEAKER_ID}?format=landscape&download=1`);
  });
});

describe("share kit inputs", () => {
  it("accepts the three formats, defaults a missing one, and refuses the rest", () => {
    expect(parseShareKitFormat(null)).toBe("square");
    expect(parseShareKitFormat("")).toBe("square");
    expect(parseShareKitFormat("story")).toBe("story");
    expect(parseShareKitFormat("landscape")).toBe("landscape");
    expect(parseShareKitFormat("poster")).toBeNull();
    expect(parseShareKitFormat("toString")).toBeNull();
    expect(parseShareKitFormat("__proto__")).toBeNull();
  });

  it("accepts only speaker and sponsor kinds and cuid-shaped ids", () => {
    expect(isShareKitKind("speaker")).toBe(true);
    expect(isShareKitKind("attendee")).toBe(false);
    expect(isShareKitRecordId(SPEAKER_ID)).toBe(true);
    expect(isShareKitRecordId("../../etc")).toBe(false);
    expect(isShareKitRecordId("ABCDEFGHIJKLMNOPQRSTUVWX")).toBe(false);
  });

  it("falls back to ink for a background the database would refuse", () => {
    expect(shareKitBackground("cover")).toBe("cover");
    expect(shareKitBackground("neon")).toBe("ink");
    expect(shareKitBackground(null)).toBe("ink");
  });

  it("clamps long text on a word boundary", () => {
    expect(clampText("Short title", 40)).toBe("Short title");
    const clamped = clampText("A very long event title that keeps going well past the limit", 30);
    expect(clamped.length).toBeLessThanOrEqual(30);
    expect(clamped.endsWith("…")).toBe(true);
  });

  it("has no email recipient until speakers and sponsors have addresses", () => {
    expect(shareKitEmailRecipient({ kind: "speaker", id: SPEAKER_ID })).toBeNull();
    expect(shareKitEmailRecipient({ kind: "sponsor", id: SPONSOR_ID, email: "  " })).toBeNull();
    expect(shareKitEmailRecipient({ kind: "speaker", id: SPEAKER_ID, email: "ada@example.org" })).toBe("ada@example.org");
  });
});

describe("share kit post text", () => {
  const base = { eventTitle: "Hardware Night", dateLine: "Saturday, 14 March 2030", link: "https://events.example.org/acme/hardware-night?x=1" };

  it("names the session for a speaker who has one", () => {
    expect(sharePostText({ ...base, kind: "speaker", sessionTitle: "Soldering 101" })).toBe(
      "I’m speaking at Hardware Night about “Soldering 101” on Saturday, 14 March 2030. Come along, it’s free to register: https://events.example.org/acme/hardware-night?x=1",
    );
    expect(sharePostText({ ...base, kind: "speaker" })).not.toContain("about");
  });

  it("words the sponsor and guest posts for them", () => {
    expect(sharePostText({ ...base, kind: "sponsor" })).toMatch(/^We’re proud to partner with Hardware Night/);
    expect(sharePostText({ ...base, kind: "attendee" })).toMatch(/^I’m going to Hardware Night/);
    expect(shareCardOverline("attendee")).toBe("I’m going to");
    expect(shareCardOverline("sponsor")).toBe("Proud partner of");
  });

  it("promises no registration for a walk-in-only event", () => {
    const link = base.link;
    expect(sharePostText({ ...base, kind: "speaker", sessionTitle: "Soldering 101", takesRegistration: false })).toBe(
      `I’m speaking at Hardware Night about “Soldering 101” on Saturday, 14 March 2030. Come along: ${link}`,
    );
    expect(sharePostText({ ...base, kind: "sponsor", takesRegistration: false })).toBe(`We’re proud to partner with Hardware Night on Saturday, 14 March 2030. Join us: ${link}`);
    expect(sharePostText({ ...base, kind: "attendee", takesRegistration: false })).toBe(`I’m going to Hardware Night on Saturday, 14 March 2030. Come along: ${link}`);
    for (const kind of ["speaker", "sponsor", "attendee"] as const) {
      expect(sharePostText({ ...base, kind, takesRegistration: false })).not.toMatch(/register/);
      expect(sharePostText({ ...base, kind, takesRegistration: true })).toContain("it’s free to register");
    }
  });
});

describe("share kit images", () => {
  it("keeps text readable on every background and accent", () => {
    for (const accent of ["#C2410C", "#FFE45C", "#18181B", "#FFFFFF", "#4B3FA8"]) {
      for (const background of SHARE_KIT_BACKGROUNDS) {
        const theme = shareKitTheme(background, accent);
        expect(contrastRatio(theme.text, theme.background), `${background} ${accent}`).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(theme.highlight, theme.background), `${background} ${accent} highlight`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("renders every format at its exact size", async () => {
    const lockup = `data:image/svg+xml;base64,${readFileSync("public/brand/lockup-horizontal-dark.svg").toString("base64")}`;
    const photo = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#4B3FA8" } }).jpeg().toBuffer();
    for (const format of SHARE_KIT_FORMAT_KEYS) {
      const element = ShareKitCard({
        kind: "speaker",
        format,
        background: "ink",
        accent: "#C2410C",
        eventTitle: "Hardware Night",
        dateLine: "Saturday, 14 March 2030",
        organisationName: "Example Makers",
        personName: "Ada Lovelace",
        personDetail: "Soldering 101",
        image: { src: `data:image/jpeg;base64,${photo.toString("base64")}`, width: 64, height: 64 },
        cover: null,
        brand: { branding: { name: "Yuyu", custom: false }, logo: null, lockup },
      });
      const png = Buffer.from(await new ImageResponse(element, shareKitSize(format)).arrayBuffer());
      const meta = await sharp(png).metadata();
      expect({ width: meta.width, height: meta.height, format: meta.format }).toEqual({ ...shareKitSize(format), format: "png" });
    }
  }, 30_000);
});
