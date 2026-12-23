"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { SwitchRow } from "@/components/ui/choice";
import { Callout, Card } from "@/components/ui/display";
import { Dropdown, Field, Input, Textarea } from "@/components/ui/field";
import { useToast } from "@/components/feedback/ToastProvider";
import { useUnsavedChangesGuard } from "@/components/forms/useUnsavedChangesGuard";
import { updateEventGroupAction } from "@/app/actions/event-groups";
import { uploadEventCoverImage } from "@/app/actions/event";
import { CoverImagePicker } from "@/components/event/CoverImagePicker";
import { DEFAULT_MAX_CHILDREN, GROUP_MINOR_AGE_MAX, GROUP_MINOR_AGE_MIN, MAX_CHILDREN_LIMIT } from "@/lib/eventGroupRules";
import { ColorPicker } from "@/components/ui/color-picker";
import { ACCENT_PRESETS, DEFAULT_EVENT_ACCENT } from "@/lib/theme/accent";
import { cn } from "@/lib/cn";
import { timezoneOptions } from "./timezones";

export type EventGroupFormValues = {
  title: string;
  description: string;
  /**
   * The stored cover, "" for none. While a new photo is chosen and not yet
   * saved it holds the picker's local preview; saving uploads the file
   * through the event cover path (same validation and re-encoding) first.
   */
  coverImageUrl: string;
  /** `datetime-local` wall-clock values in `timezone`. */
  startDateTime: string;
  endDateTime: string;
  timezone: string;
  location: string;
  mapLinkUrl: string;
  /** A parent may also register their own children (docs/EVENT_GROUPS.md, "Registering children"). */
  allowChildren: boolean;
  maxChildrenPerRegistration: number;
  collectMinorDetails: boolean;
  minorAgeLimit: number;
  activitiesNeedMainEntry: boolean;
  /** "#rrggbb" or "" for Yuyu's default accent. */
  accentColor: string;
};

const same = (a: EventGroupFormValues, b: EventGroupFormValues) => (Object.keys(a) as Array<keyof EventGroupFormValues>).every((key) => a[key] === b[key]);

/**
 * Group details and settings (docs/EVENT_GROUPS.md). Every setting is off by
 * default. The legacy "People per booking" ("Me and others") is no longer
 * offered: `legacyPeoplePerBooking` above 1 only shows a note, and saving
 * never sends it, so the stored value stays as it was.
 */
export function EventGroupDetailsForm({ organisationSlug, groupId, initial, legacyPeoplePerBooking = 1 }: { organisationSlug: string; groupId: string; initial: EventGroupFormValues; legacyPeoplePerBooking?: number }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [saved, setSaved] = useState(initial);
  const [values, setValues] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [coverFile, setCoverFile] = useState<File | null>(null);
  const dirty = !same(values, saved);
  useUnsavedChangesGuard(dirty);
  const set = <K extends keyof EventGroupFormValues>(key: K, value: EventGroupFormValues[K]) => setValues((current) => ({ ...current, [key]: value }));
  const customAccent = values.accentColor !== "" && !ACCENT_PRESETS.some((preset) => preset.hex.toLowerCase() === values.accentColor);
  const numberValue = (raw: string, fallback: number) => (raw.trim() === "" ? fallback : Number(raw));

  return (
    <form
      className="flex flex-col gap-6"
      onSubmit={(event) => {
        event.preventDefault();
        setError(null);
        setFieldErrors({});
        const chosenCover = coverFile;
        startTransition(async () => {
          let submitted = values;
          if (chosenCover) {
            const uploadData = new FormData();
            uploadData.set("organisationSlug", organisationSlug);
            uploadData.set("file", chosenCover);
            const upload = await uploadEventCoverImage(uploadData);
            if (!upload.ok) {
              setError(upload.error);
              return;
            }
            submitted = { ...values, coverImageUrl: upload.data!.url };
          }
          const res = await updateEventGroupAction({ organisationSlug, groupId, ...submitted });
          if (!res.ok) {
            setError(res.error);
            setFieldErrors(res.fieldErrors ?? {});
            return;
          }
          setCoverFile(null);
          setValues(submitted);
          setSaved(submitted);
          showToast("Event group saved", "success");
          router.refresh();
        });
      }}
    >
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}

      <Card as="section" padding="lg" aria-labelledby="group-details-title" className="flex flex-col gap-4">
        <h2 id="group-details-title" className="text-h4 text-ink">Details</h2>
        <Field label="Title" required error={fieldErrors.title}>
          <Input value={values.title} maxLength={200} onChange={(e) => set("title", e.target.value)} />
        </Field>
        <Field label="Description" optional error={fieldErrors.description}>
          <Textarea value={values.description} rows={3} maxLength={10_000} onChange={(e) => set("description", e.target.value)} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Starts" required error={fieldErrors.startDateTime}>
            <Input type="datetime-local" value={values.startDateTime} onChange={(e) => set("startDateTime", e.target.value)} />
          </Field>
          <Field label="Ends" required error={fieldErrors.endDateTime}>
            <Input type="datetime-local" value={values.endDateTime} onChange={(e) => set("endDateTime", e.target.value)} />
          </Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Time zone" required error={fieldErrors.timezone}>
            <Dropdown value={values.timezone} onChange={(e) => set("timezone", e.target.value)}>
              {timezoneOptions(values.timezone).map((zone) => (
                <option key={zone} value={zone}>
                  {zone}
                </option>
              ))}
            </Dropdown>
          </Field>
          <Field label="Location" optional error={fieldErrors.location}>
            <Input value={values.location} maxLength={500} onChange={(e) => set("location", e.target.value)} />
          </Field>
        </div>
        <Field label="Map link" optional helperText="A link to the venue on a map." error={fieldErrors.mapLinkUrl}>
          <Input type="url" inputMode="url" value={values.mapLinkUrl} placeholder="https://" onChange={(e) => set("mapLinkUrl", e.target.value)} />
        </Field>
      </Card>

      <Card as="section" padding="lg" aria-labelledby="group-cover-title" className="flex flex-col gap-3">
        <div>
          <h2 id="group-cover-title" className="text-h4 text-ink">Cover image</h2>
          <p className="mt-0.5 text-body-ui text-ink-muted">Shown at the top of the public group page and when its link is shared.</p>
        </div>
        <CoverImagePicker
          initialUrl={initial.coverImageUrl}
          disabled={pending}
          onChange={(file, previewUrl) => {
            setCoverFile(file);
            set("coverImageUrl", previewUrl);
          }}
        />
      </Card>

      <Card as="section" padding="lg" aria-labelledby="group-colour-title" className="flex flex-col gap-3">
        <div>
          <h2 id="group-colour-title" className="text-h4 text-ink">Colour</h2>
          <p className="mt-0.5 text-body-ui text-ink-muted">The accent for the public group page and passes.</p>
        </div>
        <div role="group" aria-label="Accent presets" className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-pressed={values.accentColor === ""}
            onClick={() => set("accentColor", "")}
            className={cn(
              "inline-flex min-h-10 items-center gap-2 rounded-full bg-canvas pl-2 pr-3.5 text-sm font-semibold text-ink transition-colors hover:bg-subtle",
              values.accentColor === "" ? "border-2 border-ink" : "border border-line-strong",
            )}
          >
            <span aria-hidden className="size-6 rounded-full" style={{ backgroundColor: DEFAULT_EVENT_ACCENT }} />
            Default
          </button>
          {ACCENT_PRESETS.filter((preset) => preset.hex.toLowerCase() !== DEFAULT_EVENT_ACCENT.toLowerCase()).map((preset) => {
            const selected = values.accentColor === preset.hex.toLowerCase();
            return (
              <button
                key={preset.hex}
                type="button"
                aria-pressed={selected}
                onClick={() => set("accentColor", preset.hex.toLowerCase())}
                className={cn(
                  "inline-flex min-h-10 items-center gap-2 rounded-full bg-canvas pl-2 pr-3.5 text-sm font-semibold text-ink transition-colors hover:bg-subtle",
                  selected ? "border-2 border-ink" : "border border-line-strong",
                )}
              >
                <span aria-hidden className="size-6 rounded-full" style={{ backgroundColor: preset.hex }} />
                {preset.name}
              </button>
            );
          })}
          <ColorPicker
            value={values.accentColor}
            defaultColor={DEFAULT_EVENT_ACCENT}
            onChange={(hex) => set("accentColor", hex.toLowerCase())}
            trigger={
              <button
                type="button"
                aria-label={customAccent ? `Custom colour ${values.accentColor}, change` : "Choose a custom colour"}
                className={cn(
                  "inline-flex min-h-10 items-center gap-2 rounded-full bg-canvas pl-2 pr-3.5 text-sm font-semibold text-ink transition-colors hover:bg-subtle",
                  customAccent ? "border-2 border-ink" : "border border-line-strong",
                )}
              >
                <span
                  aria-hidden
                  className="size-6 rounded-full"
                  style={{ background: customAccent ? values.accentColor : "conic-gradient(#f43f5e, #f59e0b, #22c55e, #06b6d4, #6366f1, #d946ef, #f43f5e)" }}
                />
                {customAccent ? <span className="font-mono">{values.accentColor}</span> : "Custom"}
              </button>
            }
          />
        </div>
        {fieldErrors.accentColor ? <p className="text-caption text-danger-fg">{fieldErrors.accentColor}</p> : null}
      </Card>

      <Card as="section" padding="lg" aria-labelledby="group-settings-title" className="flex flex-col gap-4">
        <div>
          <h2 id="group-settings-title" className="text-h4 text-ink">Registration settings</h2>
          <p className="mt-0.5 text-body-ui text-ink-muted">These apply to everyone who registers through this group.</p>
        </div>
        <SwitchRow
          label="Allow registering children"
          description="Everyone registers themselves. With this on, a parent can also add their own children in the same form: each child gets their own pass, takes a place at each event they choose, and uses the parent's email. The parent agrees to the guardian consent once."
          checked={values.allowChildren}
          onCheckedChange={(checked) => set("allowChildren", checked)}
        />
        {values.allowChildren ? (
          <Field
            label="Children per registration"
            helperText={`The most children one parent can add, from 1 to ${MAX_CHILDREN_LIMIT}.${values.collectMinorDetails ? " With “Ask about minors” on, each child's age is asked and must be under the age below." : ""}`}
            error={fieldErrors.maxChildrenPerRegistration}
            className="max-w-xs"
          >
            <Input
              type="number"
              inputMode="numeric"
              min={1}
              max={MAX_CHILDREN_LIMIT}
              value={values.maxChildrenPerRegistration}
              onChange={(e) => set("maxChildrenPerRegistration", numberValue(e.target.value, DEFAULT_MAX_CHILDREN))}
            />
          </Field>
        ) : null}
        {legacyPeoplePerBooking > 1 ? (
          <p className="text-caption text-ink-muted">
            Bookings made earlier with “Me and others” keep working, including their manage and print pages. New registrations can&apos;t add other adults.
          </p>
        ) : null}
        <SwitchRow
          label="Ask about minors"
          description="Ask whether each person is under the age below. Minors need a parent or guardian's name, phone and consent. Children a parent registers give their age."
          checked={values.collectMinorDetails}
          onCheckedChange={(checked) => set("collectMinorDetails", checked)}
        />
        {values.collectMinorDetails ? (
          <Field
            label="Minors are people under"
            helperText={`An age between ${GROUP_MINOR_AGE_MIN} and ${GROUP_MINOR_AGE_MAX}.`}
            error={fieldErrors.minorAgeLimit}
            className="max-w-xs"
          >
            <Input
              type="number"
              inputMode="numeric"
              min={GROUP_MINOR_AGE_MIN}
              max={GROUP_MINOR_AGE_MAX}
              value={values.minorAgeLimit}
              onChange={(e) => set("minorAgeLimit", numberValue(e.target.value, 18))}
            />
          </Field>
        ) : null}
        <SwitchRow
          label="Activities need a main-entry event"
          description="Someone registering for an activity must also register for a main-entry event on the same day."
          checked={values.activitiesNeedMainEntry}
          onCheckedChange={(checked) => set("activitiesNeedMainEntry", checked)}
        />
      </Card>

      <div className="flex flex-wrap items-center justify-end gap-3">
        {dirty ? <span className="mr-auto text-caption text-ink-muted">Unsaved changes</span> : null}
        <Button type="button" variant="secondary" disabled={!dirty || pending} onClick={() => { setValues(saved); setError(null); setFieldErrors({}); }}>
          Discard
        </Button>
        <Button type="submit" variant="primary" loading={pending} disabled={!dirty || pending}>
          Save group
        </Button>
      </div>
    </form>
  );
}
