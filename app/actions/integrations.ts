"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import { hasRecentAuthentication } from "@/lib/reauth";
import {
  createIntegrationSync,
  disconnectIntegration,
  loadIntegrationColumnOptions,
  removeIntegrationSync,
  requestIntegrationResync,
  updateIntegrationSyncColumns,
} from "@/lib/core/integrations";
import type { ActionResult } from "./org";

/**
 * Settings → Integrations (docs/INTEGRATIONS.md). Authorisation, validation,
 * rate limiting and audit live in lib/core/integrations.ts; these only read
 * the session and refresh the settings pages.
 */

async function userId() {
  return (await auth())?.user?.id ?? null;
}

function revalidate(input: unknown) {
  const slug = input && typeof input === "object" ? (input as { organisationSlug?: unknown }).organisationSlug : null;
  if (typeof slug !== "string" || !slug) return;
  revalidatePath(`/dashboard/${slug}/settings`);
  revalidatePath(`/dashboard/${slug}/settings/integrations`);
}

function after<T>(input: unknown, result: ActionResult<T>) {
  if (result.ok) revalidate(input);
  return result;
}

export async function loadIntegrationColumnOptionsAction(input: unknown) {
  return loadIntegrationColumnOptions(await userId(), input);
}

export async function createIntegrationSyncAction(input: unknown) {
  return after(input, await createIntegrationSync({ userId: await userId(), recentSignIn: await hasRecentAuthentication() }, input));
}

export async function updateIntegrationSyncColumnsAction(input: unknown) {
  return after(input, await updateIntegrationSyncColumns({ userId: await userId(), recentSignIn: await hasRecentAuthentication() }, input));
}

export async function requestIntegrationResyncAction(input: unknown) {
  return after(input, await requestIntegrationResync(await userId(), input));
}

export async function removeIntegrationSyncAction(input: unknown) {
  return after(input, await removeIntegrationSync(await userId(), input));
}

export async function disconnectIntegrationAction(input: unknown) {
  return after(input, await disconnectIntegration(await userId(), input));
}
