import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ deleteFile: vi.fn(), queryRaw: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { $queryRaw: mocks.queryRaw } }));
vi.mock("@/lib/storage", async (original) => ({ ...await original<typeof import("@/lib/storage")>(), deleteFile: mocks.deleteFile }));

import { deleteUnreferencedUploads } from "@/lib/uploadCleanup";

const key = (n: number) => `organisations/org_1/event-speakers/3f2b8c1e-9a4d-4c7b-8e21-0d5f6a7b8c9${n}.webp`;

afterEach(() => vi.restoreAllMocks());

describe("deleting unused uploads", () => {
  it("keeps going when one delete fails, and logs how many failed", async () => {
    mocks.queryRaw.mockResolvedValue([]);
    mocks.deleteFile.mockImplementation(async (value: string) => {
      if (value === key(2)) throw new Error("AccessDenied");
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(deleteUnreferencedUploads([key(1), key(2), key(3)])).resolves.toBe(2);
    expect(mocks.deleteFile).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("1 unused upload(s) could not be deleted"));
  });
});
