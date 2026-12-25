"use client";

import { useRef, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { focusQuestion, useRegistrationAnswers } from "@/components/rsvp/QuestionField";
import type { RegistrationFieldDefinition } from "@/components/rsvp/registrationTypes";
import { WalkInPersonFields, walkInPersonErrors } from "@/components/door/WalkInPersonFields";

export type AddWalkInPerson = { name: string; email: string; answers: Record<string, unknown> };
export type AddWalkInAnswer = { ok: true } | { ok: false; error: string; code?: string };

/**
 * **Add walk-in** at the desk or the PIN door station (docs/FEATURES.md,
 * "On-the-spot registration"): a name, an optional email and the questions
 * marked Ask at the door. The person is registered, confirmed and checked in
 * in one server transaction. When the event is full the dialog says so and,
 * for those allowed, offers **Add over capacity** (audited). `submit` is the
 * desk's Server Action or the station's request; the server decides again.
 */
export function AddWalkInDialog({ open, onOpenChange, questions, canOverride, submit }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  questions: RegistrationFieldDefinition[];
  canOverride: boolean;
  submit: (person: AddWalkInPerson, overrideCapacity: boolean) => Promise<AddWalkInAnswer>;
}) {
  // A fresh form each time the dialog opens: remounting the form resets every answer.
  const [formKey, setFormKey] = useState(0);
  const close = () => {
    setFormKey((key) => key + 1);
    onOpenChange(false);
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent size="md">
        <DialogHeader title="Add walk-in" description="They are registered, confirmed and checked in now. With an email they also get their ticket." />
        <AddWalkInForm key={formKey} questions={questions} canOverride={canOverride} submit={submit} onDone={close} onCancel={close} />
      </DialogContent>
    </Dialog>
  );
}

function AddWalkInForm({ questions, canOverride, submit, onDone, onCancel }: {
  questions: RegistrationFieldDefinition[];
  canOverride: boolean;
  submit: (person: AddWalkInPerson, overrideCapacity: boolean) => Promise<AddWalkInAnswer>;
  onDone: () => void;
  onCancel: () => void;
}) {
  const [pending, startTransition] = useTransition();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [errors, setErrors] = useState<{ name?: string; email?: string }>({});
  const [error, setError] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  const answers = useRegistrationAnswers(questions);
  const bodyRef = useRef<HTMLDivElement>(null);

  const send = (overrideCapacity: boolean) => {
    setError(null);
    const who = walkInPersonErrors(name, email);
    const questionErrors = answers.validate();
    setErrors(who);
    const first = who.name ? "__name" : who.email ? "__email" : questions.find((field) => questionErrors[field.key])?.key;
    if (first) {
      focusQuestion(bodyRef.current, first);
      return;
    }
    startTransition(async () => {
      if (!navigator.onLine) {
        setError("Walk-ins need a connection. Connect to the internet and try again.");
        return;
      }
      const result = await submit({ name: name.trim(), email: email.trim(), answers: answers.payload() }, overrideCapacity);
      if (!result.ok) {
        setError(result.error);
        setFull(result.code === "CAPACITY_FULL");
        return;
      }
      onDone();
    });
  };

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        send(false);
      }}
      className="flex min-h-0 flex-1 flex-col"
    >
      <DialogBody>
        <div ref={bodyRef} className="flex flex-col gap-4">
          <WalkInPersonFields
            name={name}
            email={email}
            onNameChange={setName}
            onEmailChange={setEmail}
            errors={errors}
            questions={answers}
            emailHelp="With an email they get their ticket by email too."
            disabled={pending}
          />
          {error ? (
            <Callout tone={full ? "warning" : "danger"} role="alert">
              {error}
              {full && !canOverride ? " Ask a registration manager to add them over capacity." : null}
            </Callout>
          ) : null}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="secondary" onClick={onCancel} disabled={pending}>
          Cancel
        </Button>
        {full && canOverride ? (
          <Button type="button" variant="danger" onClick={() => send(true)} disabled={pending}>
            Add over capacity
          </Button>
        ) : null}
        <Button type="submit" variant="primary" disabled={pending || full}>
          {pending ? "Adding…" : "Add and check in"}
        </Button>
      </DialogFooter>
    </form>
  );
}
