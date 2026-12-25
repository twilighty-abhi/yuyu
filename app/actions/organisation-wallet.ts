"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import { setOrganisationWalletPasses } from "@/lib/core/organisationWallet";
import type { ActionResult } from "./org";

/**
 * Organisation settings → Wallet passes (docs/WALLET_PASSES.md).
 * Authorisation, validation, rate limiting and audit live in the core.
 */
export async function setOrganisationWalletPassesAction(input: unknown): Promise<ActionResult> {
  const session = await auth();
  const result = await setOrganisationWalletPasses(session?.user?.id ?? null, input);
  if (result.ok && input && typeof input === "object") {
    const { organisationSlug } = input as { organisationSlug?: unknown };
    if (typeof organisationSlug === "string") revalidatePath(`/dashboard/${organisationSlug}/settings`);
  }
  return result;
}
