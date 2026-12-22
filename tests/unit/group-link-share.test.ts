import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ToastProvider } from "@/components/feedback/ToastProvider";
import { GroupLinkShare, groupQrFileName } from "@/components/event-groups/GroupLinkShare";

describe("group page link and QR", () => {
  it("names the QR file after the group slug only", () => {
    expect(groupQrFileName("spring-fair", "png")).toBe("spring-fair-qr.png");
    expect(groupQrFileName("../Spring Fair!", "svg")).toBe("spring-fair-qr.svg");
    expect(groupQrFileName("///", "png")).toBe("event-group-qr.png");
  });

  it("shows the public URL with copy and download buttons", () => {
    const html = renderToStaticMarkup(
      createElement(ToastProvider, null, createElement(GroupLinkShare, { url: "https://events.example.test/acme/g/spring-fair", groupSlug: "spring-fair" })),
    );
    expect(html).toContain("https://events.example.test/acme/g/spring-fair");
    expect(html).toContain("Copy link");
    expect(html).toContain("Download QR code (PNG)");
    expect(html).toContain("Download SVG");
  });
});
