"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Layers } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Dropdown, Field, Input } from "@/components/ui/field";
import { createEventGroupAction } from "@/app/actions/event-groups";
import { browserTimezone, timezoneOptions } from "./timezones";

/** "New event group": the basics only; settings, events and questions follow on the group page. */
export function CreateEventGroupDialog({ organisationSlug }: { organisationSlug: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [timezone, setTimezone] = useState("UTC");
  const [pending, startTransition] = useTransition();

  return (
    <>
      <Button
        variant="primary"
        startIcon={<Layers />}
        onClick={() => {
          setTimezone(browserTimezone());
          setOpen(true);
        }}
      >
        New event group
      </Button>
      <Dialog open={open} onOpenChange={(next) => { if (!next && !pending) setOpen(false); }}>
        <DialogContent size="md">
          <form
            className="flex min-h-0 flex-1 flex-col"
            onSubmit={(event) => {
              event.preventDefault();
              setError(null);
              setFieldErrors({});
              const fd = new FormData(event.currentTarget);
              startTransition(async () => {
                const res = await createEventGroupAction({
                  organisationSlug,
                  title: String(fd.get("title") ?? ""),
                  // Wall-clock values: the server reads them in `timezone`.
                  startDateTime: String(fd.get("startDateTime") ?? ""),
                  endDateTime: String(fd.get("endDateTime") ?? ""),
                  timezone,
                  location: String(fd.get("location") ?? ""),
                });
                if (!res.ok) {
                  setError(res.error);
                  setFieldErrors(res.fieldErrors ?? {});
                  return;
                }
                setOpen(false);
                router.push(`/dashboard/${organisationSlug}/groups/${res.data.id}`);
              });
            }}
          >
            <DialogHeader title="New event group" description="Put several events, such as days, workshops and talks, under one registration." />
            <DialogBody className="flex flex-col gap-4">
              {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
              <Field label="Title" required error={fieldErrors.title}>
                <Input name="title" autoFocus maxLength={200} />
              </Field>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Starts" required error={fieldErrors.startDateTime}>
                  <Input name="startDateTime" type="datetime-local" />
                </Field>
                <Field label="Ends" required error={fieldErrors.endDateTime}>
                  <Input name="endDateTime" type="datetime-local" />
                </Field>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Time zone" required error={fieldErrors.timezone}>
                  <Dropdown name="timezone" value={timezone} onChange={(event) => setTimezone(event.target.value)}>
                    {timezoneOptions(timezone).map((zone) => (
                      <option key={zone} value={zone}>
                        {zone}
                      </option>
                    ))}
                  </Dropdown>
                </Field>
                <Field label="Location" optional error={fieldErrors.location}>
                  <Input name="location" maxLength={500} />
                </Field>
              </div>
            </DialogBody>
            <DialogFooter>
              <Button variant="secondary" onClick={() => setOpen(false)} disabled={pending}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={pending} disabled={pending}>
                Create group
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
