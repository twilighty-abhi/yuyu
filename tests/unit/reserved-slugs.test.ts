import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  transaction: vi.fn(),
  orgCreate: vi.fn(),
  orgCount: vi.fn(),
  orgFindUnique: vi.fn(),
  orgUpdate: vi.fn(),
  membershipCreate: vi.fn(),
  membershipFindUnique: vi.fn(),
  audit: vi.fn(),
  rateLimited: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/db", () => ({ prisma: {
  $transaction: mocks.transaction,
  organisation: { count: mocks.orgCount, findUnique: mocks.orgFindUnique, update: mocks.orgUpdate },
  membership: { findUnique: mocks.membershipFindUnique },
} }));
vi.mock("@/lib/audit", () => ({ recordAuditEvent: mocks.audit }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: mocks.rateLimited }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { checkSlugAvailability, createOrganisation, updateOrganisation } from "@/app/actions/org";
import { APP_ROUTE_SEGMENTS, PUBLIC_FOLDER_SEGMENTS, RESERVED_ORGANISATION_SLUGS, isReservedOrganisationSlug } from "@/lib/reservedSlugs";
import { createOrganisationSchema } from "@/lib/validators";

const root = process.cwd();
const isValidSlug = (value: string) => createOrganisationSchema.shape.slug.safeParse(value).success;

function folders(dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

/** First-level URL segments served by `app/`: route groups are transparent, dynamic segments are not names. */
function appRouteSegments(): string[] {
  return folders("app")
    .flatMap((name) => (/^\(.+\)$/.test(name) ? folders(`app/${name}`) : [name]))
    .filter((name) => !name.startsWith("["));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
  mocks.orgCount.mockResolvedValue(0);
  mocks.rateLimited.mockResolvedValue(false);
  mocks.orgCreate.mockImplementation(async ({ data }: { data: { slug: string } }) => ({ id: "org_1", slug: data.slug }));
  mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback({
    organisation: { create: mocks.orgCreate },
    membership: { create: mocks.membershipCreate },
  }));
});

describe("reserved organisation slugs", () => {
  it("reserves every first-level route under app/ (add new top-level routes to lib/reservedSlugs.ts)", () => {
    const segments = appRouteSegments();
    expect(segments.length).toBeGreaterThan(15);
    for (const segment of segments) {
      // Folders that can never be a slug (`.well-known`, `_private`) need no entry.
      if (!isValidSlug(segment)) continue;
      expect(isReservedOrganisationSlug(segment), `app/${segment} is a top-level route but not a reserved slug`).toBe(true);
    }
    // The list is the route tree, not a guess: no entry without a folder.
    expect([...APP_ROUTE_SEGMENTS].sort()).toEqual(segments.filter(isValidSlug).sort());
  });

  it("reserves the folders served from public/", () => {
    expect([...PUBLIC_FOLDER_SEGMENTS].sort()).toEqual(folders("public").filter(isValidSlug).sort());
    for (const segment of PUBLIC_FOLDER_SEGMENTS) expect(isReservedOrganisationSlug(segment)).toBe(true);
  });

  it("covers the routes the audit found free, and the whole api prefix", () => {
    for (const slug of ["account", "about", "embed", "verify-email", "reset-password", "super-admin-mfa", "features", "privacy", "terms", "login", "dashboard", "pass", "new", "api", "apiary", "api-club", "apipub", "api2", "favicon", "favicon-icons", "robots", "sitemap", "admin"]) {
      expect(isReservedOrganisationSlug(slug), slug).toBe(true);
    }
    expect(isReservedOrganisationSlug("  ACCOUNT ")).toBe(true);
    expect(isReservedOrganisationSlug("Api-Club")).toBe(true);
  });

  it("keeps the names the earlier list reserved", () => {
    for (const slug of ["dashboard", "discover", "help", "login", "search", "super-admin", "api", "ticket", "pass", "submit", "attend", "team", "crew", "join", "new", "org", "event", "series", "members", "settings", "static", "public", "assets"]) {
      expect(RESERVED_ORGANISATION_SLUGS.has(slug), slug).toBe(true);
    }
  });

  it("leaves ordinary names free", () => {
    for (const slug of ["my-community", "rapid-api-club", "accounting-club", "about-us", "teams", "ap", "helpers", "the-api"]) {
      expect(isReservedOrganisationSlug(slug), slug).toBe(false);
    }
    expect(isReservedOrganisationSlug("")).toBe(false);
  });
});

describe("organisation creation", () => {
  const input = (slug: string) => ({ name: "Audit", slug, description: "", logoUrl: "" });

  it("refuses a reserved slug in the server action, without writing anything", async () => {
    // The audit created `new`, `reset-password` and `apipub` through the action.
    for (const slug of ["account", "reset-password", "about", "embed", "apiary", "api-club", "apipub", "dashboard", "new", "privacy", "terms", "verify-email", "super-admin-mfa", "features", "login", "pass"]) {
      const result = await createOrganisation(input(slug));
      expect(result, slug).toEqual({ ok: false, error: "That organisation URL is reserved. Choose another one.", fieldErrors: { slug: ["Reserved"] } });
    }
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.orgCreate).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("still creates an organisation with an ordinary slug", async () => {
    expect(await createOrganisation(input("my-community"))).toEqual({ ok: true, data: { slug: "my-community" } });
    expect(mocks.orgCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ slug: "my-community" }) });
    expect(mocks.membershipCreate).toHaveBeenCalledWith({ data: { userId: "user_1", organisationId: "org_1", role: "OWNER" } });
  });

  it("gives the form the same answer as the action", async () => {
    for (const slug of ["account", "Reset-Password", "apiary", " terms "]) {
      expect(await checkSlugAvailability(slug), slug).toBe(false);
    }
    expect(mocks.orgCount).not.toHaveBeenCalled();
    expect(await checkSlugAvailability("my-community")).toBe(true);
    mocks.orgCount.mockResolvedValue(1);
    expect(await checkSlugAvailability("my-community")).toBe(false);
  });

  it("answers only signed-in people, on the search budget", async () => {
    mocks.auth.mockResolvedValue(null);
    expect(await checkSlugAvailability("my-community")).toBe(false);
    expect(mocks.orgCount).not.toHaveBeenCalled();
    mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
    mocks.rateLimited.mockResolvedValue(true);
    expect(await checkSlugAvailability("my-community")).toBe(false);
    expect(mocks.rateLimited).toHaveBeenCalledWith("search", "user_1");
    expect(mocks.orgCount).not.toHaveBeenCalled();
  });
});

describe("organisation slug changes", () => {
  it("has no rename path: updateOrganisation ignores a slug and nothing else writes organisations", async () => {
    mocks.orgFindUnique.mockResolvedValue({ id: "org_1", slug: "my-community" });
    mocks.membershipFindUnique.mockResolvedValue({ role: "OWNER" });
    mocks.orgUpdate.mockResolvedValue({});
    const result = await updateOrganisation({ organisationSlug: "my-community", name: "Renamed", description: "", logoUrl: "", slug: "account" });
    expect(result).toEqual({ ok: true });
    expect(mocks.orgUpdate).toHaveBeenCalledWith({ where: { id: "org_1" }, data: { name: "Renamed", description: "", logoUrl: null } });

    // A future action that creates or renames an organisation must call
    // isReservedOrganisationSlug too; this fails until it is listed here.
    const writers = ["app", "lib"].flatMap((dir) => readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
      .map((file) => `${dir}/${file.split("\\").join("/")}`)
      .filter((file) => /\.tsx?$/.test(file))
      .filter((file) => /organisation\.(?:create|createMany|update|updateMany|upsert)\(/.test(readFileSync(join(root, file), "utf8"))));
    expect(writers).toEqual(["app/actions/org.ts", "lib/core/organisationWallet.ts", "lib/core/retention.ts"]);
    // The wallet passes switch writes that one flag and never the slug.
    const walletWrites = readFileSync(join(root, "lib/core/organisationWallet.ts"), "utf8").match(/organisation\.update\([^;]*\);/g);
    expect(walletWrites).toEqual(["organisation.update({ where: { id: organisation.id }, data: { walletPassesEnabled: parsed.data.enabled } });"]);
    // lib/core/retention.ts writes only the retention policy columns (docs/RETENTION.md), never a slug.
    expect(readFileSync(join(root, "lib/core/retention.ts"), "utf8")).not.toMatch(/\bslug\b/i);
  });
});
