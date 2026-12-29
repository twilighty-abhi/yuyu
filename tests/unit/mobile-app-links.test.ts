import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { appleAppSiteAssociation, assetLinksStatement } from "@/lib/mobile/appLinks";

const fingerprint = Array.from({ length: 32 }, () => "AB").join(":");

/** Apple's component matching: `*` any characters (including "/"), `?` one character, first match wins. */
function claims(components: Array<{ "/": string; exclude?: boolean }>, path: string) {
  for (const component of components) {
    const pattern = new RegExp(`^${component["/"].replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
    if (pattern.test(path)) return !component.exclude;
  }
  return false;
}

describe("mobile app-link association files", () => {
  it("returns an empty assetlinks statement unless fingerprints are configured", () => {
    expect(assetLinksStatement(undefined)).toEqual([]);
    expect(assetLinksStatement("not-a-fingerprint")).toEqual([]);
    expect(assetLinksStatement(` ${fingerprint.toLowerCase()} `)).toEqual([{
      relation: ["delegate_permission/common.handle_all_urls"],
      target: { namespace: "android_app", package_name: "com.twilighty.yuyu", sha256_cert_fingerprints: [fingerprint] },
    }]);
  });

  it("returns empty applinks unless app ids are configured", () => {
    expect(appleAppSiteAssociation(undefined)).toEqual({ applinks: { details: [] } });
    expect(appleAppSiteAssociation("bad id")).toEqual({ applinks: { details: [] } });
    expect(appleAppSiteAssociation("ABCDE12345.com.twilighty.yuyu").applinks.details[0]!.appIDs).toEqual(["ABCDE12345.com.twilighty.yuyu"]);
  });

  it("claims every app route only when the iOS app handles it", () => {
    const components = appleAppSiteAssociation("ABCDE12345.com.twilighty.yuyu").applinks.details[0]!.components;
    // The routes the iOS app opens (Router.handle): a ticket, an event page and its feedback form.
    const intended = new Set(["ticket/[token]", "[orgSlug]/[eventSlug]", "[orgSlug]/[eventSlug]/feedback"]);
    const routes = appRoutes();
    expect(routes.length).toBeGreaterThan(50);
    for (const route of [...intended]) expect(routes, route).toContain(route);
    for (const route of routes) {
      expect(claims(components, samplePath(route)), route).toBe(intended.has(route));
      // An extra segment below a route of two or more segments never reaches the app either.
      if (route.split("/").length >= 2) expect(claims(components, `${samplePath(route)}/extra`), `${route}/extra`).toBe(false);
    }
    // Addresses the proxy rewrites (lib/calendarPaths.ts) and the public/ folder files.
    for (const file of ["/cal/" + "t".repeat(43) + ".ics", "/acme/calendar.ics", "/acme/launch/schedule.ics", "/acme/launch/event.ics", "/acme/i/inst_1/event.ics", ...publicFiles()]) {
      expect(claims(components, file), file).toBe(false);
    }
  });

  it("claims tickets, event pages and feedback only", () => {
    const components = appleAppSiteAssociation("ABCDE12345.com.twilighty.yuyu").applinks.details[0]!.components;
    for (const path of ["/ticket/abc123", "/civic-tech/spring-hack-night", "/civic-tech/spring-hack-night/feedback"]) {
      expect(claims(components, path), path).toBe(true);
    }
    for (const path of [
      "/civic-tech/spring-hack-night/check-in", "/civic-tech/i/clinstance1", "/civic-tech/spring-hack-night/schedule",
      "/civic-tech/spring-hack-night/sessions/welcome", "/civic-tech/spring-hack-night/speakers/ada",
      "/dashboard/civic-tech", "/dashboard/civic-tech/event/x", "/account/registrations", "/super-admin/users",
      "/api/mobile/v1/me", "/login", "/reset-password", "/verify-email", "/join/token", "/embed/civic-tech/spring",
      "/Ab3dEf9", "/civictk", "/", "/discover",
      "/team/tok", "/submit/tok", "/attend/tok", "/crew/tok", "/help", "/help/organisers/teams",
      "/civic-tech/spring-hack-night/team/tok", "/civic-tech/spring-hack-night/projects",
      "/civic-tech/spring-hack-night/projects/p1", "/civic-tech/spring-hack-night/results",
      "/pass/" + "v".repeat(43), "/pass/manage/" + "m".repeat(43), "/pass/print/a.b", "/speaker/tok", "/sponsor/tok",
      "/sponsor/booth/code", "/proposal/tok", "/my-data/tok", "/display/tok", "/follow/confirm/tok",
      "/email/preferences/tok", "/oauth/authorize", "/out/sponsor/id", "/cal/tok.ics", "/civic-tech/calendar.ics",
      "/civic-tech/g/science-weekend", "/civic-tech/spring-hack-night/feedback/certificate", "/a/b/c/feedback",
      "/ticket/abc123/extra",
    ]) {
      expect(claims(components, path), path).toBe(false);
    }
  });
});

/** Every page and route handler under app/ as a path pattern ("" is the home page), without route groups or api/. */
function appRoutes(): string[] {
  const root = path.join(process.cwd(), "app");
  const found = new Set<string>();
  const walk = (dir: string, segments: string[]) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) {
        if (name.startsWith("_") || name.startsWith("@")) continue;
        walk(full, /^\(.*\)$/.test(name) ? segments : [...segments, name]);
      } else if (/^(page|route)\.(tsx?|mdx)$/.test(name) || /^(opengraph-image|twitter-image)\.tsx$/.test(name)) {
        const segs = /^(opengraph-image|twitter-image)/.test(name) ? [...segments, name.replace(/\.tsx$/, "")] : segments;
        if (segs[0] !== "api" && segs[0] !== "actions") found.add(segs.join("/"));
      }
    }
  };
  walk(root, []);
  return [...found].sort();
}

/** A concrete path for a route pattern: dynamic segments become sample values. */
function samplePath(route: string): string {
  if (route === "") return "/";
  return "/" + route.split("/").map((segment) => (segment.startsWith("[") ? (segment.startsWith("[...") || segment.startsWith("[[...") ? "a/b" : `sample-${segment.replace(/\W/g, "")}`) : segment)).join("/");
}

/** Files served from public/, by their path. */
function publicFiles(): string[] {
  const root = path.join(process.cwd(), "public");
  const files: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full, `${prefix}/${name}`);
      else files.push(`${prefix}/${name}`);
    }
  };
  walk(root, "");
  return files;
}
