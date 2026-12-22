import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { expect, test } from "@playwright/test";

// The home page path is instance-wide: while it is set, `/` redirects for
// every spec. playwright.config.ts runs this file in its own project after
// all other specs, and it restores the saved value when it is done.
const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const settingsId = "global";
let organisationId: string;
let organisationSlug: string;
let previousHomePath: string | null = null;

async function setHomePath(value: string | null) {
  await prisma.instanceSetting.upsert({
    where: { id: settingsId },
    create: { id: settingsId, instanceHomePath: value },
    update: { instanceHomePath: value },
  });
}

test.beforeAll(async () => {
  const existing = await prisma.instanceSetting.findUnique({ where: { id: settingsId }, select: { instanceHomePath: true } });
  previousHomePath = existing?.instanceHomePath ?? null;
  organisationSlug = `home-org-${suffix}`;
  const organisation = await prisma.organisation.create({ data: { name: `Home Page Org ${suffix}`, slug: organisationSlug } });
  organisationId = organisation.id;
});

test.afterAll(async () => {
  await setHomePath(previousHomePath);
  await prisma.organisation.deleteMany({ where: { id: organisationId } });
  await prisma.$disconnect();
});

test.describe.configure({ mode: "serial" });

test("with no home path, / is the marketing page", async ({ page }) => {
  await setHomePath(null);
  const response = await page.goto("/");
  expect(response?.status()).toBe(200);
  await expect(page).toHaveURL(/\/$/);
});

test("a saved home path sends / to that page on this site", async ({ page }) => {
  await setHomePath(`/${organisationSlug}`);
  await page.goto("/");
  await expect(page).toHaveURL(new RegExp(`/${organisationSlug}$`));
  // The header logo still links to /, which follows the same redirect.
  const response = await page.request.get("/", { maxRedirects: 0 });
  expect([307, 308]).toContain(response.status());
  expect(response.headers().location).toBe(`/${organisationSlug}`);
});

for (const unsafe of ["//example.com", "/\\example.com", "https://example.com", "/%2F/example.com", "/"]) {
  test(`an unsafe saved home path (${unsafe}) is ignored`, async ({ page }) => {
    await setHomePath(unsafe);
    const response = await page.goto("/");
    expect(response?.status()).toBe(200);
    expect(new URL(page.url()).host).toBe(new URL(test.info().project.use.baseURL!).host);
    await expect(page).toHaveURL(/\/$/);
  });
}
