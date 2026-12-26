"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  removeApnsSettingsAction,
  removeFcmSettingsAction,
  saveApnsSettingsAction,
  saveFcmSettingsAction,
  setApnsEnabledAction,
  setFcmEnabledAction,
} from "@/app/actions/push-settings";
import { Button } from "@/components/ui/button";
import { SwitchRow } from "@/components/ui/choice";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Callout, Card, SettingsRow } from "@/components/ui/display";
import { Field, Input, Textarea } from "@/components/ui/field";

/*
 * Super admin → Settings → Push notifications in the Yuyu apps
 * (docs/PUSH_NOTIFICATIONS.md, part 2). The Firebase service account and the
 * APNs signing key are write-only: the inputs start empty, and only the
 * project, team, key and bundle ids are shown back.
 */

export type AppPushSettingsInitial = {
  android: { enabled: boolean; configured: boolean; projectId: string | null; unreadable: boolean };
  ios: { enabled: boolean; configured: boolean; teamId: string | null; keyId: string | null; bundleId: string | null; sandbox: boolean; unreadable: boolean };
};

type Status = { tone: "success" | "danger"; text: string } | null;

const monospace = "font-mono text-[13px]";

type Outcome = { ok: boolean; error?: string; data?: unknown };

function devicesNote(data: unknown, platform: string) {
  const removed = data && typeof data === "object" && "removedDevices" in data && typeof data.removedDevices === "number" ? data.removedDevices : 0;
  return removed ? ` ${removed} ${platform} ${removed === 1 ? "device was" : "devices were"} forgotten; the app registers again when it next opens.` : "";
}

export function AppPushSettingsForm({ initial }: { initial: AppPushSettingsInitial }) {
  const router = useRouter();
  const [status, setStatus] = useState<Status>(null);
  const [pending, startTransition] = useTransition();
  const [serviceAccountJson, setServiceAccountJson] = useState("");
  const [apns, setApns] = useState({ teamId: initial.ios.teamId ?? "", keyId: initial.ios.keyId ?? "", bundleId: initial.ios.bundleId ?? "", privateKeyPem: "", sandbox: initial.ios.sandbox });
  const [confirm, setConfirm] = useState<"android" | "ios" | null>(null);

  function run(action: () => Promise<Outcome>, success: (data: unknown) => string, after?: () => void) {
    startTransition(async () => {
      setStatus(null);
      const result: Outcome = await action().catch(() => ({ ok: false, error: "The setting could not be saved. Refresh the page and try again." }));
      if (!result.ok) {
        setStatus({ tone: "danger", text: result.error ?? "The setting could not be saved." });
        return;
      }
      after?.();
      setConfirm(null);
      setStatus({ tone: "success", text: success(result.data) });
      router.refresh();
    });
  }

  return (
    <div className="flex flex-col gap-5">
      {status ? <Callout tone={status.tone} role={status.tone === "success" ? "status" : "alert"}>{status.text}</Callout> : null}
      <Card as="section" padding="none" className="rounded-2xl px-5" aria-labelledby="app-push-settings">
        <h2 id="app-push-settings" className="sr-only">Push notifications in the Yuyu apps</h2>
        <SettingsRow
          title="Android app (Firebase Cloud Messaging)"
          description="Sends the same notifications to the Yuyu Android app through Firebase Cloud Messaging (HTTP v1). Needs the Firebase project the app is built with and a service account key from it. Off by default."
        >
          <div className="flex flex-col gap-4">
            {initial.android.configured ? (
              <p className="text-body-ui text-ink-secondary" data-testid="app-push-android-status">
                Set up for the Firebase project <span className="font-medium text-ink">{initial.android.projectId}</span>.
              </p>
            ) : null}
            {initial.android.unreadable ? <Callout tone="danger">The saved service account can&apos;t be read with this server&apos;s encryption key, so nothing is sent. Paste the key file again.</Callout> : null}
            <form
              className="flex flex-col gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                run(() => saveFcmSettingsAction({ serviceAccountJson }), (data) => `Firebase service account saved.${devicesNote(data, "Android")}`, () => setServiceAccountJson(""));
              }}
            >
              <Field
                label={initial.android.configured ? "Service account key file (JSON; paste a new one to replace it)" : "Service account key file (JSON)"}
                helperText="Firebase console → Project settings → Service accounts → Generate new private key. Never shown again after saving."
              >
                <Textarea className={monospace} rows={5} value={serviceAccountJson} onChange={(event) => setServiceAccountJson(event.target.value)} placeholder='{ "type": "service_account", "project_id": "example-events", … }' autoComplete="off" spellCheck={false} />
              </Field>
              <div className="flex flex-wrap gap-3">
                <Button type="submit" variant="primary" size="sm" loading={pending} disabled={!serviceAccountJson.trim()}>Save service account</Button>
                {initial.android.configured ? (
                  <Button type="button" variant="dangerQuiet" size="sm" disabled={pending} onClick={() => setConfirm("android")}>Remove</Button>
                ) : null}
              </div>
            </form>
            <SwitchRow
              label={initial.android.enabled ? "Android app notifications are on" : "Android app notifications are off"}
              description={initial.android.enabled ? "The app can register phones and the worker sends to them through fcm.googleapis.com." : "The app can't register phones and nothing is sent. Phones already registered are kept."}
              checked={initial.android.enabled}
              disabled={pending || !initial.android.configured}
              onCheckedChange={(checked) => run(() => setFcmEnabledAction({ enabled: checked }), () => (checked ? "Android app notifications are on." : "Android app notifications are off."))}
            />
          </div>
        </SettingsRow>
        <SettingsRow
          title="iOS app (Apple Push Notification service)"
          description="Sends the same notifications to the Yuyu iOS app through APNs with token authentication. Needs an APNs signing key (.p8) from the Apple developer account that publishes the app. Off by default."
        >
          <div className="flex flex-col gap-4">
            {initial.ios.configured ? (
              <p className="text-body-ui text-ink-secondary" data-testid="app-push-ios-status">
                Set up for <span className="font-medium text-ink">{initial.ios.bundleId}</span> (team {initial.ios.teamId}, key {initial.ios.keyId}){initial.ios.sandbox ? ", sending to Apple's development service" : ""}.
              </p>
            ) : null}
            {initial.ios.unreadable ? <Callout tone="danger">The saved signing key can&apos;t be read with this server&apos;s encryption key, so nothing is sent. Paste the key again.</Callout> : null}
            <form
              className="flex flex-col gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                run(
                  () => saveApnsSettingsAction({ teamId: apns.teamId, keyId: apns.keyId, bundleId: apns.bundleId, sandbox: apns.sandbox, ...(apns.privateKeyPem.trim() ? { privateKeyPem: apns.privateKeyPem } : {}) }),
                  (data) => `APNs settings saved.${devicesNote(data, "iOS")}`,
                  () => setApns((value) => ({ ...value, privateKeyPem: "" })),
                );
              }}
            >
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <Field label="Team ID">
                  <Input value={apns.teamId} onChange={(event) => setApns({ ...apns, teamId: event.target.value })} placeholder="A1B2C3D4E5" autoComplete="off" />
                </Field>
                <Field label="Key ID">
                  <Input value={apns.keyId} onChange={(event) => setApns({ ...apns, keyId: event.target.value })} placeholder="K1L2M3N4O5" autoComplete="off" />
                </Field>
                <Field label="Bundle ID">
                  <Input value={apns.bundleId} onChange={(event) => setApns({ ...apns, bundleId: event.target.value })} placeholder="org.example.events" autoComplete="off" />
                </Field>
              </div>
              <Field
                label={initial.ios.configured ? "Signing key (.p8; leave blank to keep the current one)" : "Signing key (.p8)"}
                helperText={
                  initial.ios.configured
                    ? "Certificates, Identifiers & Profiles → Keys, with Apple Push Notifications service enabled. Never shown again after saving. Leave it blank only when the Team ID and Key ID stay the same; a new Key ID needs its own key."
                    : "Certificates, Identifiers & Profiles → Keys, with Apple Push Notifications service enabled. Never shown again after saving."
                }
              >
                <Textarea className={monospace} rows={4} value={apns.privateKeyPem} onChange={(event) => setApns({ ...apns, privateKeyPem: event.target.value })} placeholder="-----BEGIN PRIVATE KEY-----" autoComplete="off" spellCheck={false} />
              </Field>
              <SwitchRow
                label="Use Apple's development service"
                description="Only for builds installed from Xcode. App Store and TestFlight builds use the production service. Changing this or the bundle ID forgets the iOS devices registered so far."
                checked={apns.sandbox}
                disabled={pending}
                onCheckedChange={(checked) => setApns({ ...apns, sandbox: checked })}
              />
              <div className="flex flex-wrap gap-3">
                <Button type="submit" variant="primary" size="sm" loading={pending}>Save APNs settings</Button>
                {initial.ios.configured ? (
                  <Button type="button" variant="dangerQuiet" size="sm" disabled={pending} onClick={() => setConfirm("ios")}>Remove</Button>
                ) : null}
              </div>
            </form>
            <SwitchRow
              label={initial.ios.enabled ? "iOS app notifications are on" : "iOS app notifications are off"}
              description={initial.ios.enabled ? "The app can register phones and the worker sends to them through Apple's push service." : "The app can't register phones and nothing is sent. Phones already registered are kept."}
              checked={initial.ios.enabled}
              disabled={pending || !initial.ios.configured}
              onCheckedChange={(checked) => run(() => setApnsEnabledAction({ enabled: checked }), () => (checked ? "iOS app notifications are on." : "iOS app notifications are off."))}
            />
          </div>
        </SettingsRow>
      </Card>
      <ConfirmDialog
        open={confirm !== null}
        title={confirm === "ios" ? "Remove the APNs settings?" : "Remove the Firebase service account?"}
        message={`${confirm === "ios" ? "iOS" : "Android"} app notifications turn off, and every ${confirm === "ios" ? "iPhone and iPad" : "Android phone"} that registered is forgotten. The app registers again after you set the channel up again.`}
        confirmLabel="Remove"
        loading={pending}
        onCancel={() => setConfirm(null)}
        onConfirm={() =>
          confirm === "ios"
            ? run(removeApnsSettingsAction, () => "APNs settings removed.", () => setApns({ teamId: "", keyId: "", bundleId: "", privateKeyPem: "", sandbox: false }))
            : run(removeFcmSettingsAction, () => "Firebase service account removed.")
        }
      />
    </div>
  );
}
