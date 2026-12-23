import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";

/*
 * scripts/clear-invalid-upload-urls.mjs, run as an operator would. It judges
 * absolute values by their path only, reports by default, refuses --apply
 * without NEXT_PUBLIC_BASE_URL, and stops when a column would lose an
 * implausible share of its images unless --force is given.
 */

const run = promisify(execFile);
const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const key = (n: number) => `organisations/org-${suffix}/event-speakers/3f2b8c1e-9a4d-4c7b-8e21-0d5f6a7b8c9${n}.webp`;
let organisationId = "";
const speakers: Record<string, string> = {};

async function script(args: string[], env: Record<string, string | undefined>) {
  try {
    const { stdout, stderr } = await run(process.execPath, ["scripts/clear-invalid-upload-urls.mjs", ...args], { env: { ...process.env, ...env } });
    return { code: 0, out: stdout + stderr };
  } catch (error) {
    const failed = error as { code: number; stdout: string; stderr: string };
    return { code: failed.code, out: failed.stdout + failed.stderr };
  }
}
const photo = (id: string) => prisma.eventSpeaker.findUniqueOrThrow({ where: { id } }).then((row) => row.photoUrl);

describe.sequential("clearing image URLs of the old shape", () => {
  beforeAll(async () => {
    organisationId = (await prisma.organisation.create({ data: { name: "URL clean-up", slug: `url-clean-${suffix}` } })).id;
    const event = await prisma.event.create({ data: { organisationId, title: "Talks", slug: `talks-${suffix}`, timezone: "UTC", startDateTime: new Date("2030-01-01T10:00:00Z"), endDateTime: new Date("2030-01-01T11:00:00Z") } });
    const values = {
      relative: `/api/uploads/${key(1)}`,
      otherHost: `https://old-address.example.test/api/uploads/${key(2)}`,
      traversal: `/api/uploads/${key(3)}/../../../../exports/account`,
      query: `https://events.example.test/api/uploads/${key(4)}?download=1`,
    };
    for (const [name, photoUrl] of Object.entries(values)) {
      speakers[name] = (await prisma.eventSpeaker.create({ data: { eventId: event.id, name, slug: `${name}-${suffix}`, photoUrl } })).id;
    }
  });

  afterAll(async () => {
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    await prisma.$disconnect();
  });

  it("reports by default and changes nothing", async () => {
    const result = await script([], { NEXT_PUBLIC_BASE_URL: "https://events.example.test" });
    expect(result.code).toBe(0);
    expect(result.out).toContain(speakers.traversal);
    expect(result.out).toContain(speakers.query);
    expect(result.out).not.toContain(speakers.relative);
    expect(result.out).not.toContain(speakers.otherHost);
    expect(result.out).not.toContain("exports/account");
    await expect(photo(speakers.traversal)).resolves.not.toBeNull();
  });

  it("refuses --apply without NEXT_PUBLIC_BASE_URL", async () => {
    const result = await script(["--apply"], { NEXT_PUBLIC_BASE_URL: "" });
    expect(result.code).toBe(2);
    await expect(photo(speakers.traversal)).resolves.not.toBeNull();
  });

  it("clears only values whose path is not a plain upload path, whatever their host", async () => {
    // --force: the disposable test database may hold other suites' odd rows.
    const result = await script(["--apply", "--force"], { NEXT_PUBLIC_BASE_URL: "https://events.example.test" });
    expect(result.code).toBe(0);
    await expect(photo(speakers.traversal)).resolves.toBeNull();
    await expect(photo(speakers.query)).resolves.toBeNull();
    await expect(photo(speakers.relative)).resolves.toBe(`/api/uploads/${key(1)}`);
    await expect(photo(speakers.otherHost)).resolves.toContain("old-address.example.test");
  });

  it("stops before clearing when a column would lose an implausible share of its images", async () => {
    const event = await prisma.event.findFirstOrThrow({ where: { organisationId } });
    const many = await Promise.all(Array.from({ length: 30 }, (_, n) => prisma.eventSpeaker.create({ data: { eventId: event.id, name: `odd ${n}`, slug: `odd-${n}-${suffix}`, photoUrl: `/api/uploads/${key(5)}?n=${n}` } })));
    const total = await prisma.eventSpeaker.count({ where: { photoUrl: { not: null } } });
    // Only meaningful while these rows are more than 10% of the column in this database.
    if (many.length > total * 0.1) {
      const result = await script(["--apply"], { NEXT_PUBLIC_BASE_URL: "https://events.example.test" });
      expect(result.code).toBe(3);
      await expect(photo(many[0]!.id)).resolves.not.toBeNull();
    }
  });
});
