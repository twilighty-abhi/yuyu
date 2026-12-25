"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";
import { focusQuestion, useRegistrationAnswers } from "@/components/rsvp/QuestionField";
import type { RegistrationFieldDefinition } from "@/components/rsvp/registrationTypes";
import { WalkInPersonFields, walkInPersonErrors } from "@/components/door/WalkInPersonFields";

/**
 * The guest's door registration form (docs/FEATURES.md, "On-the-spot
 * registration"). On success it opens the guest's own ticket page, which
 * shows the QR code to show at the desk. The door key is sent only in the
 * request body, never stored in the browser.
 */
export function DoorRegistrationForm({ orgSlug, eventSlug, doorKey, questions }: { orgSlug: string; eventSlug: string; doorKey: string; questions: RegistrationFieldDefinition[] }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [errors, setErrors] = useState<{ name?: string; email?: string }>({});
  const [error, setError] = useState<string | null>(null);
  const answers = useRegistrationAnswers(questions);
  const formRef = useRef<HTMLFormElement>(null);

  const submit = () => {
    setError(null);
    const who = walkInPersonErrors(name, email);
    const questionErrors = answers.validate();
    setErrors(who);
    const first = who.name ? "__name" : who.email ? "__email" : questions.find((field) => questionErrors[field.key])?.key;
    if (first) {
      focusQuestion(formRef.current, first);
      return;
    }
    startTransition(async () => {
      let result: { ok: true; data: { ticketToken: string } } | { ok: false; error: string };
      try {
        const response = await fetch("/api/door-registration", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ orgSlug, eventSlug, key: doorKey, name: name.trim(), email: email.trim(), answers: answers.payload() }),
        });
        result = (await response.json()) as typeof result;
      } catch {
        result = { ok: false, error: "Couldn't reach the server. Check your connection and try again." };
      }
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.push(`/ticket/${encodeURIComponent(result.data.ticketToken)}`);
    });
  };

  return (
    <form
      ref={formRef}
      noValidate
      className="flex flex-col gap-4 rounded-xl border border-line bg-canvas p-5"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div>
        <h2 className="text-h3 text-ink">Register at the door</h2>
        <p className="text-body-ui text-ink-secondary">Fill this in, then show the ticket on your screen at the desk.</p>
      </div>
      <WalkInPersonFields
        name={name}
        email={email}
        onNameChange={setName}
        onEmailChange={setEmail}
        errors={errors}
        questions={answers}
        emailHelp="We'll also email you the ticket. Leave it empty to just show it on this phone."
        disabled={pending}
      />
      {error ? (
        <Callout tone="danger" role="alert">
          {error}
        </Callout>
      ) : null}
      <Button type="submit" disabled={pending} className="self-start">
        {pending ? "Registering…" : "Register"}
      </Button>
    </form>
  );
}
