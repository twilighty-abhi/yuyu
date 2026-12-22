"use client";

import { useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";
import { Field, Input } from "@/components/ui/field";
import { CheckboxCard, CheckboxField, Radio, RadioGroup } from "@/components/ui/choice";
import { RegistrationQuestions, focusQuestion, useRegistrationAnswers } from "@/components/rsvp/QuestionField";
import { identityErrors } from "@/components/rsvp/registrationAnswers";
import type { RegistrationFieldDefinition } from "@/components/rsvp/registrationTypes";
import { bookGroupPassesAction } from "@/app/actions/group-passes";
import { GUARDIAN_CONSENT_TEXT } from "@/lib/guardianConsent";
import { passViewPath } from "@/lib/passPaths";
import { OverlapWarning } from "@/components/group-passes/OverlapWarning";

export type GroupFormEvent = {
  id: string;
  title: string;
  role: "MAIN_ENTRY" | "ACTIVITY";
  /** Pre-formatted in the event's time zone on the server. */
  when: string;
  /** ISO instants, for the overlap warning. */
  startDateTime: string;
  endDateTime: string;
  placesLeft: number | null;
  full: boolean;
};

export type GroupFormQuestion = RegistrationFieldDefinition & { askPer: "BOOKING" | "PERSON" };

type Problems = { name?: string; email?: string; events?: string; minor?: string; guardianName?: string; guardianPhone?: string; consent?: string };

function placesText(event: GroupFormEvent) {
  if (event.full) return "Full — you'll join the waitlist";
  if (event.placesLeft == null) return null;
  return event.placesLeft === 1 ? "1 place left" : `${event.placesLeft} places left`;
}

/**
 * Registration on the public event-group page (docs/EVENT_GROUPS.md): one
 * person, their details, the group's questions and the events they choose.
 * The server re-checks everything; these checks only show messages early.
 */
export function GroupRegistrationForm(props: {
  orgSlug: string;
  groupSlug: string;
  events: GroupFormEvent[];
  questions: GroupFormQuestion[];
  collectMinorDetails: boolean;
  minorAgeLimit: number;
  activitiesNeedMainEntry: boolean;
}) {
  const { orgSlug, groupSlug, events, collectMinorDetails, minorAgeLimit, activitiesNeedMainEntry } = props;
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const [pending, startTransition] = useTransition();
  const questions = useMemo(() => props.questions, [props.questions]);
  const answers = useRegistrationAnswers(questions);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [isMinor, setIsMinor] = useState<"" | "yes" | "no">("");
  const [guardianName, setGuardianName] = useState("");
  const [guardianPhone, setGuardianPhone] = useState("");
  const [consent, setConsent] = useState(false);
  const [problems, setProblems] = useState<Problems>({});
  const [error, setError] = useState<string | null>(null);
  const [existing, setExisting] = useState(false);

  const mainEntry = events.filter((event) => event.role === "MAIN_ENTRY");
  const activities = events.filter((event) => event.role === "ACTIVITY");
  const minor = collectMinorDetails && isMinor === "yes";

  function toggle(id: string, on: boolean) {
    setChosen((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
    if (on && problems.events) setProblems((current) => ({ ...current, events: undefined }));
  }

  function check(): boolean {
    const who = identityErrors({ name, email, requireName: true, requireEmail: true });
    const next: Problems = { name: who.name, email: who.email };
    if (chosen.size === 0) next.events = "Choose at least one event.";
    if (collectMinorDetails) {
      if (!isMinor) next.minor = `Say whether this person is under ${minorAgeLimit}.`;
      if (minor) {
        if (!guardianName.trim()) next.guardianName = "Enter the parent or guardian's name.";
        if (!guardianPhone.trim()) next.guardianPhone = "Enter the parent or guardian's phone number.";
        if (!consent) next.consent = "A parent or guardian must agree before a minor can be registered.";
      }
    }
    setProblems(next);
    const questionErrors = answers.validate();
    const order: Array<[string, unknown]> = [
      ["__name", next.name],
      ["__email", next.email],
      ...questions.map((question): [string, unknown] => [question.key, questionErrors[question.key]]),
      ["__minor", next.minor],
      ["__guardianName", next.guardianName],
      ["__guardianPhone", next.guardianPhone],
      ["__consent", next.consent],
      ["__events", next.events],
    ];
    const first = order.find(([, problem]) => Boolean(problem))?.[0];
    if (first) focusQuestion(formRef.current, first);
    return !first;
  }

  function submit() {
    setError(null);
    if (!check()) return;
    const all = answers.payload();
    const bookingKeys = new Set(questions.filter((question) => question.askPer === "BOOKING").map((question) => question.key));
    const bookingAnswers = Object.fromEntries(Object.entries(all).filter(([key]) => bookingKeys.has(key)));
    const personAnswers = Object.fromEntries(Object.entries(all).filter(([key]) => !bookingKeys.has(key)));
    startTransition(async () => {
      const res = await bookGroupPassesAction({
        orgSlug,
        groupSlug,
        contactName: name,
        contactEmail: email,
        bookingAnswers,
        guardianConsent: minor ? consent : false,
        people: [
          {
            name,
            eventIds: [...chosen],
            answers: personAnswers,
            ...(collectMinorDetails ? { isMinor: minor, ...(minor ? { guardianName, guardianPhone } : {}) } : {}),
          },
        ],
      });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      if (res.data.kind === "existing") {
        setExisting(true);
        return;
      }
      router.push(`${passViewPath(res.data.viewToken)}?welcome=1`);
    });
  }

  if (existing) {
    return (
      <div role="status" className="flex flex-col items-start gap-3 rounded-lg bg-success-bg p-5 text-success-fg">
        <CheckCircle2 aria-hidden className="size-8" />
        <p className="text-body font-semibold">This email is already registered for this group. We&apos;ve emailed a link to manage the booking.</p>
      </div>
    );
  }

  if (events.length === 0) {
    return <Callout tone="info">Registration isn&apos;t open for any event in this group right now.</Callout>;
  }

  const eventOption = (event: GroupFormEvent) => {
    const places = placesText(event);
    return (
      <CheckboxCard
        key={event.id}
        checked={chosen.has(event.id)}
        onCheckedChange={(value) => toggle(event.id, value === true)}
        label={event.title}
        description={places ? `${event.when} · ${places}` : event.when}
      />
    );
  };

  return (
    <form
      ref={formRef}
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
      <div data-question-key="__name">
        <Field label="Name" required error={problems.name}>
          <Input name="name" autoComplete="name" value={name} maxLength={200} onChange={(event) => setName(event.target.value)} />
        </Field>
      </div>
      <div data-question-key="__email">
        <Field label="Email" required error={problems.email} helperText="We'll send your pass and a link to change your booking here.">
          <Input name="email" type="email" autoComplete="email" value={email} maxLength={254} onChange={(event) => setEmail(event.target.value)} />
        </Field>
      </div>

      <RegistrationQuestions controller={answers} />

      {collectMinorDetails ? (
        <fieldset className="flex flex-col gap-3">
          <legend className="mb-2 text-label text-ink">Is this person under {minorAgeLimit}?</legend>
          <div data-question-key="__minor">
            <RadioGroup value={isMinor} onValueChange={(value) => setIsMinor(value as "yes" | "no")} aria-invalid={problems.minor ? true : undefined}>
              <Radio value="no" label="No" />
              <Radio value="yes" label="Yes" />
            </RadioGroup>
            {problems.minor ? <p className="mt-1 text-caption text-danger-fg">{problems.minor}</p> : null}
          </div>
          {minor ? (
            <div className="flex flex-col gap-3 rounded-lg border border-line bg-subtle p-4">
              <div data-question-key="__guardianName">
                <Field label="Parent or guardian's name" required error={problems.guardianName}>
                  <Input value={guardianName} maxLength={200} autoComplete="off" onChange={(event) => setGuardianName(event.target.value)} />
                </Field>
              </div>
              <div data-question-key="__guardianPhone">
                <Field label="Parent or guardian's phone" required helperText="Include the country code, like +44 7700 900123." error={problems.guardianPhone}>
                  <Input type="tel" inputMode="tel" value={guardianPhone} maxLength={40} autoComplete="off" onChange={(event) => setGuardianPhone(event.target.value)} />
                </Field>
              </div>
              <div data-question-key="__consent">
                <CheckboxField checked={consent} onCheckedChange={(value) => setConsent(value === true)} label={GUARDIAN_CONSENT_TEXT} />
                {problems.consent ? <p className="mt-1 text-caption text-danger-fg">{problems.consent}</p> : null}
              </div>
            </div>
          ) : null}
        </fieldset>
      ) : null}

      <fieldset className="flex flex-col gap-3" data-question-key="__events">
        <legend className="mb-1 text-label text-ink">Choose your events</legend>
        {activitiesNeedMainEntry && activities.length > 0 && mainEntry.length > 0 ? (
          <p className="text-caption text-ink-muted">To join an activity, also choose a main-entry event on the same day.</p>
        ) : null}
        {mainEntry.length > 0 ? (
          <div className="flex flex-col gap-2">
            <h3 className="text-caption font-semibold uppercase tracking-wide text-ink-muted">Main entry</h3>
            {mainEntry.map(eventOption)}
          </div>
        ) : null}
        {activities.length > 0 ? (
          <div className="flex flex-col gap-2">
            <h3 className="text-caption font-semibold uppercase tracking-wide text-ink-muted">Activities</h3>
            {activities.map(eventOption)}
          </div>
        ) : null}
        <OverlapWarning activities={activities.filter((event) => chosen.has(event.id))} />
        {problems.events ? <p className="text-caption text-danger-fg">{problems.events}</p> : null}
      </fieldset>

      <Button variant="accent" size="lg" fullWidth type="submit" loading={pending} loadingLabel="Registering…">
        Register
      </Button>
    </form>
  );
}
