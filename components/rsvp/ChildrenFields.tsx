"use client";

import { useRef, useState } from "react";
import { Plus, Trash2, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/choice";
import { Field, Input } from "@/components/ui/field";
import { GUARDIAN_CONSENT_TEXT } from "@/lib/guardianConsent";
import { CHILD_CONSENT_REQUIRED, GUARDIAN_IS_PARENT_TEXT, childrenWelcomeText, personNameKey } from "@/lib/childRegistration";

type ChildRow = { key: number; name: string };

export type ChildrenController = ReturnType<typeof useChildren>;

/**
 * A parent's own children on the single-event sign-up form (docs/FEATURES.md,
 * "Registering children"). Off unless the event allows it (`max` set). The
 * server re-checks everything under the event's lock.
 */
export function useChildren(max: number | null) {
  const [on, setOn] = useState(false);
  const [rows, setRows] = useState<ChildRow[]>([]);
  const [consent, setConsent] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const nextKey = useRef(1);
  const active = max != null && on ? rows : [];

  function add() {
    if (max == null || rows.length >= max) return;
    const key = nextKey.current++;
    setRows((current) => [...current, { key, name: "" }]);
  }

  return {
    max,
    on,
    rows,
    active,
    consent,
    errors,
    toggle(value: boolean) {
      setOn(value);
      if (value && rows.length === 0) add();
      if (!value) setErrors({});
    },
    add,
    remove(key: number) {
      setRows((current) => current.filter((row) => row.key !== key));
    },
    rename(key: number, name: string) {
      setRows((current) => current.map((row) => (row.key === key ? { ...row, name } : row)));
      setErrors((current) => (current[`child-${key}`] ? { ...current, [`child-${key}`]: "" } : current));
    },
    setConsent(value: boolean) {
      setConsent(value);
      if (value) setErrors((current) => ({ ...current, __childConsent: "" }));
    },
    /** Field errors keyed `child-<key>` and `__childConsent`; returns the first key with a problem. */
    validate(parentName: string): string | undefined {
      const next: Record<string, string> = {};
      const seen = new Set<string>();
      const parent = personNameKey(parentName);
      for (const row of active) {
        const key = personNameKey(row.name);
        if (!key) next[`child-${row.key}`] = "Enter your child's name.";
        else if (parent && key === parent) next[`child-${row.key}`] = "This is your name. Enter your child's own name.";
        else if (seen.has(key)) next[`child-${row.key}`] = "You've already added a child with this name.";
        seen.add(key);
      }
      if (active.length > 0 && !consent) next.__childConsent = CHILD_CONSENT_REQUIRED;
      setErrors(next);
      return Object.keys(next)[0];
    },
    problemCount() {
      return Object.values(errors).filter(Boolean).length;
    },
    payload() {
      return active.length > 0 ? { children: active.map((row) => ({ name: row.name.trim() })), guardianConsent: consent } : {};
    },
  };
}

/**
 * A short line at the top of a form that takes children, so a parent sees it
 * even when the event's description is folded behind "More".
 */
export function ChildrenNote({ max }: { max: number }) {
  return (
    <p className="flex min-w-0 items-start gap-2 rounded-lg bg-subtle px-3 py-2 text-body-ui text-ink">
      <Users aria-hidden className="mt-0.5 size-4 shrink-0 text-ink-muted" />
      <span className="min-w-0 wrap-anywhere">{childrenWelcomeText(max)}</span>
    </p>
  );
}

/**
 * "I'm also registering my child(ren)", then a name per child and the
 * guardian consent once. The parent is the guardian from the details they
 * already gave (name and email), so nothing is asked twice.
 */
export function ChildrenFields({ controller }: { controller: ChildrenController }) {
  const { max, on, active, consent, errors } = controller;
  if (max == null) return null;
  return (
    <div className="flex flex-col gap-3.5 border-t border-line pt-4">
      <CheckboxField
        checked={on}
        onCheckedChange={(value) => controller.toggle(value === true)}
        label="I'm also registering my child(ren)"
        description={`Add up to ${max} ${max === 1 ? "child" : "children"}. Each child gets their own ticket and place, and uses your email.`}
      />
      {active.map((row, index) => (
        <div key={row.key} data-question-key={`child-${row.key}`} className="flex items-end gap-2">
          <Field label={`Child ${index + 1}'s name`} required error={errors[`child-${row.key}`] || undefined} className="min-w-0 flex-1">
            <Input name={`child-${index + 1}`} autoComplete="off" value={row.name} maxLength={200} onChange={(event) => controller.rename(row.key, event.target.value)} />
          </Field>
          <Button
            type="button"
            variant="quiet"
            size="sm"
            startIcon={<Trash2 />}
            aria-label={`Remove ${row.name.trim() || `child ${index + 1}`}`}
            className={errors[`child-${row.key}`] ? "mb-7" : undefined}
            onClick={() => controller.remove(row.key)}
          >
            <span className="max-sm:sr-only">Remove</span>
          </Button>
        </div>
      ))}
      {active.length > 0 ? (
        active.length < max ? (
          <Button type="button" variant="secondary" size="sm" startIcon={<Plus />} className="self-start" onClick={() => controller.add()}>
            Add another child
          </Button>
        ) : (
          <p className="text-caption text-ink-muted">You&apos;ve added the most children allowed ({max}).</p>
        )
      ) : null}
      {active.length > 0 ? <p className="text-body-ui text-ink-muted">{GUARDIAN_IS_PARENT_TEXT}</p> : null}
      {active.length > 0 ? (
        <div data-question-key="__childConsent">
          <CheckboxField checked={consent} onCheckedChange={(value) => controller.setConsent(value === true)} label={GUARDIAN_CONSENT_TEXT} />
          {errors.__childConsent ? <p className="mt-1 text-caption text-danger-fg">{errors.__childConsent}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
