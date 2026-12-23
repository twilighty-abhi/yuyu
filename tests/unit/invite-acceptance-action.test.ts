import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  userFind: vi.fn(),
  rateLimited: vi.fn(),
  acceptCollaborator: vi.fn(),
  acceptOrganisation: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/db", () => ({ prisma: { user: { findUnique: mocks.userFind } } }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: mocks.rateLimited }));
vi.mock("@/lib/inviteAcceptance", () => ({
  acceptEventCollaboratorInviteToken: mocks.acceptCollaborator,
  acceptOrganisationInviteToken: mocks.acceptOrganisation,
}));

import { acceptEventCollaboratorInvite } from "@/app/actions/invite-acceptance";

const TOKEN = "t".repeat(43);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rateLimited.mockResolvedValue(false);
  mocks.acceptCollaborator.mockResolvedValue({ ok: true, href: "/dashboard/acme/event/e1" });
});

describe("co-organiser invite acceptance (audit 2026-12, Y-113)", () => {
  it("compares the invite with the account's current email from the database, not the session copy", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "user_1", email: "old-address@example.test" } });
    mocks.userFind.mockResolvedValue({ email: "current@example.test" });
    await expect(acceptEventCollaboratorInvite(TOKEN)).resolves.toEqual({ ok: true, data: { href: "/dashboard/acme/event/e1" } });
    expect(mocks.userFind).toHaveBeenCalledWith({ where: { id: "user_1" }, select: { email: true } });
    expect(mocks.acceptCollaborator).toHaveBeenCalledWith(TOKEN, { id: "user_1", email: "current@example.test" });
  });

  it("refuses an account without an email, whatever the session says", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "user_1", email: "session@example.test" } });
    mocks.userFind.mockResolvedValue({ email: null });
    await expect(acceptEventCollaboratorInvite(TOKEN)).resolves.toEqual({ ok: false, error: "Sign in with the invited account." });
    expect(mocks.acceptCollaborator).not.toHaveBeenCalled();
  });

  it("refuses signed-out callers before any lookup", async () => {
    mocks.auth.mockResolvedValue(null);
    await expect(acceptEventCollaboratorInvite(TOKEN)).resolves.toMatchObject({ ok: false });
    expect(mocks.userFind).not.toHaveBeenCalled();
  });
});
