"use client";

import { Field, Input } from "@/components/ui/field";
import { RegistrationQuestions, type RegistrationAnswers } from "@/components/rsvp/QuestionField";

/**
 * Name, optional email and the Ask at the door questions (docs/FEATURES.md,
 * "On-the-spot registration"), shared by the desk's Add walk-in dialog and
 * the guest's door registration form. The server validates everything again.
 */
export function WalkInPersonFields({ name, email, onNameChange, onEmailChange, errors, questions, emailHelp, disabled }: {
  name: string;
  email: string;
  onNameChange: (value: string) => void;
  onEmailChange: (value: string) => void;
  errors: { name?: string; email?: string };
  questions: RegistrationAnswers;
  emailHelp: string;
  disabled?: boolean;
}) {
  return (
    <div className="flex flex-col gap-3.5">
      <div data-question-key="__name">
        <Field label="Name" error={errors.name} required>
          <Input autoComplete="name" value={name} maxLength={200} disabled={disabled} onChange={(event) => onNameChange(event.target.value)} />
        </Field>
      </div>
      <div data-question-key="__email">
        <Field label="Email" optional helperText={emailHelp} error={errors.email}>
          <Input type="email" inputMode="email" autoComplete="email" value={email} maxLength={254} disabled={disabled} onChange={(event) => onEmailChange(event.target.value)} />
        </Field>
      </div>
      <RegistrationQuestions controller={questions} />
    </div>
  );
}

/** The client-side check before submitting: a name, and an email only when one was typed. */
export function walkInPersonErrors(name: string, email: string): { name?: string; email?: string } {
  const errors: { name?: string; email?: string } = {};
  if (!name.trim()) errors.name = "Enter a name.";
  const typed = email.trim();
  if (typed && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typed)) errors.email = "Enter a valid email, or leave it empty.";
  return errors;
}
