"use server";

import { z } from "@/lib/zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { requireSuperAdminMfa } from "@/lib/permissions";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { createSafeWebpDerivative } from "@/lib/imageValidation";
import { uploadFile } from "@/lib/storage";
import { HOME_PATH_MAX, INSTANCE_NAME_MAX, parseHomePath, parseInstanceName } from "@/lib/instanceBranding";
import { invalidateInstanceBranding } from "@/lib/instanceBrandingSettings";
import type { ActionResult } from "./org";

const MAX_LOGO_BYTES = 2 * 1024 * 1024;

const optionalText = (max: number) => z.string().trim().max(max).optional().transform((value) => value || undefined);

const brandingSchema = z.object({
  name: optionalText(INSTANCE_NAME_MAX).refine((value) => !value || parseInstanceName(value) !== null, "Enter the instance name as plain text on one line."),
  homePath: optionalText(HOME_PATH_MAX).refine(
    (value) => !value || parseHomePath(value) !== null,
    "Enter a path on this site that starts with a single /, such as /my-organisation. Full addresses, // and \\ are not allowed, and / itself would redirect to itself.",
  ),
});

function afterBrandingChange() {
  invalidateInstanceBranding();
  // Branding is in the root layout (titles, header, footer) and on `/`.
  revalidatePath("/", "layout");
}

/**
 * Save the instance name and home page path. Public, non-secret text: a
 * plain-text name and a same-site path only. Blank fields go back to Yuyu's
 * own name and marketing page. The logo has its own upload and remove actions.
 */
export async function saveInstanceBranding(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many requests. Try again shortly." };
  const parsed = brandingSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid branding settings." };
  const data = {
    instanceName: parseInstanceName(parsed.data.name),
    instanceHomePath: parseHomePath(parsed.data.homePath),
  };
  await prisma.instanceSetting.upsert({
    where: { id: INSTANCE_SETTINGS_ID },
    create: { id: INSTANCE_SETTINGS_ID, ...data },
    update: data,
  });
  await recordAuditEvent({
    action: "INSTANCE_BRANDING_UPDATED", actorUserId: session.user.id, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID,
    metadata: { customName: Boolean(data.instanceName), homePathSet: Boolean(data.instanceHomePath) },
  });
  afterBrandingChange();
  return { ok: true };
}

/**
 * Upload a new instance logo. The image goes through the same validation,
 * decode/resize, metadata stripping and WebP re-encoding as organisation
 * logos, is stored privately and served by the application's upload route.
 */
export async function uploadInstanceLogo(formData: FormData): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("upload", session.user.id)) return { ok: false, error: "Too many uploads. Please try again later." };
  const file = formData.get("file");
  if (!(file instanceof File)) return { ok: false, error: "Choose an image to upload." };
  if (file.size === 0 || file.size > MAX_LOGO_BYTES) return { ok: false, error: "The logo must be 2 MB or smaller." };
  // A header logo: wide is fine, tall is not. Lossless keeps flat logos crisp.
  const derivative = await createSafeWebpDerivative(file, { width: 800, height: 240, fit: "inside", lossless: true });
  if ("error" in derivative) return { ok: false, error: derivative.error };
  try {
    const key = `instance/instance-logos/${crypto.randomUUID()}.webp`;
    await uploadFile({ key, body: derivative.body, contentType: "image/webp", instance: true });
    await prisma.instanceSetting.upsert({
      where: { id: INSTANCE_SETTINGS_ID },
      create: { id: INSTANCE_SETTINGS_ID, instanceLogoKey: key },
      update: { instanceLogoKey: key },
    });
  } catch {
    console.error("[instance branding] logo upload failed");
    return { ok: false, error: "Could not upload the logo." };
  }
  await recordAuditEvent({ action: "INSTANCE_LOGO_UPLOADED", actorUserId: session.user.id, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID });
  afterBrandingChange();
  return { ok: true };
}

/** Remove the instance logo; Yuyu's own logo (or the instance name) shows again. */
export async function removeInstanceLogo(): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many requests. Try again shortly." };
  await prisma.instanceSetting.upsert({
    where: { id: INSTANCE_SETTINGS_ID },
    create: { id: INSTANCE_SETTINGS_ID, instanceLogoKey: null },
    update: { instanceLogoKey: null },
  });
  await recordAuditEvent({ action: "INSTANCE_LOGO_REMOVED", actorUserId: session.user.id, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID });
  afterBrandingChange();
  return { ok: true };
}
