import "server-only";

import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";

/*
 * Super admin → Settings → "Google Sheets sync" (docs/INTEGRATIONS.md,
 * "Google Sheets"). Off by default. Turning it on lets organisation owners and
 * admins connect Google accounts through the instance Google client; turning
 * it off hides Connect and leaves existing syncs waiting (nothing is deleted),
 * so turning it back on resumes them. The caller checks super-admin MFA.
 */

export async function setGoogleSheetsSyncEnabled(actorUserId: string, enabled: boolean): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.instanceSetting.upsert({
      where: { id: INSTANCE_SETTINGS_ID },
      create: { id: INSTANCE_SETTINGS_ID, googleSheetsSyncEnabled: enabled },
      update: { googleSheetsSyncEnabled: enabled },
    });
    await recordAuditEvent({
      action: "GOOGLE_SHEETS_SYNC_SETTING_UPDATED",
      actorUserId,
      targetType: "InstanceSetting",
      targetId: INSTANCE_SETTINGS_ID,
      metadata: { enabled },
      client: tx,
    });
  });
}
