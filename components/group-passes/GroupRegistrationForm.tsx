"use client";

import { useImperativeHandle, useMemo, useRef, useState, useTransition, type Ref } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CheckCircle2, Plus, Printer, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";
import { Field, Input } from "@/components/ui/field";
import { CheckboxCard, CheckboxField, Radio, RadioGroup } from "@/components/ui/choice";
import { RegistrationQuestions, focusQuestion, useRegistrationAnswers } from "@/components/rsvp/QuestionField";
import { PhoneNumberInput } from "@/components/rsvp/PhoneNumberInput";
import { isValidInternationalPhone, normalizeInternationalPhone, phoneFormatError } from "@/lib/phone";
import { identityErrors } from "@/components/rsvp/registrationAnswers";
import type { RegistrationFieldDefinition } from "@/components/rsvp/registrationTypes";
import { bookGroupPassesAction } from "@/app/actions/group-passes";
import { GUARDIAN_CONSENT_TEXT } from "@/lib/guardianConsent";
import { passPrintPath, passViewPath } from "@/lib/passPaths";
import { eventsShortOfPlaces, shortOfPlacesMessage } from "@/lib/groupBookingPlaces";
import { OverlapWarning } from "@/components/group-passes/OverlapWarning";
import { existingBookingMessage } from "./existingBookingMessage";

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

type MinorState = { isMinor: "" | "yes" | "no"; guardianName: string; guardianPhone: string };
type PersonProblems = { name?: string; events?: string; minor?: string; guardianName?: string; guardianPhone?: string };
type Problems = PersonProblems & { email?: string; consent?: string; places?: string };

/** Another person in the booking (not the contact). */
type OtherPerson = MinorState & { key: number; name: string; sameAsMe: boolean; chosen: Set<string> };

type AnswersHandle = { validate: () => Record<string, string>; payload: () => Record<string, unknown> };

function placesText(event: GroupFormEvent) {
  if (event.full) return "Full — you'll join the waitlist";
  if (event.placesLeft == null) return null;
  return event.placesLeft === 1 ? "1 place left" : `${event.placesLeft} places left`;
}

function toggled(current: ReadonlySet<string>, id: string, on: boolean) {
  const next = new Set(current);
  if (on) next.add(id);
  else next.delete(id);
  return next;
}

function EventPicker({ events, chosen, onToggle, activitiesNeedMainEntry, legend, error }: {
  events: GroupFormEvent[];
  chosen: ReadonlySet<string>;
  onToggle: (id: string, on: boolean) => void;
  activitiesNeedMainEntry: boolean;
  legend: string;
  error?: string;
}) {
  const mainEntry = events.filter((event) => event.role === "MAIN_ENTRY");
  const activities = events.filter((event) => event.role === "ACTIVITY");
  const option = (event: GroupFormEvent) => {
    const places = placesText(event);
    return (
      <CheckboxCard
        key={event.id}
        checked={chosen.has(event.id)}
        onCheckedChange={(value) => onToggle(event.id, value === true)}
        label={event.title}
        description={places ? `${event.when} · ${places}` : event.when}
      />
    );
  };
  return (
    <fieldset className="flex flex-col gap-3" data-question-key="__events">
      <legend className="mb-1 text-label text-ink">{legend}</legend>
      {activitiesNeedMainEntry && activities.length > 0 && mainEntry.length > 0 ? (
        <p className="text-caption text-ink-muted">To join an activity, also choose a main-entry event on the same day.</p>
      ) : null}
      {mainEntry.length > 0 ? (
        <div className="flex flex-col gap-2">
          <h3 className="text-caption font-semibold uppercase tracking-wide text-ink-muted">Main entry</h3>
          {mainEntry.map(option)}
        </div>
      ) : null}
      {activities.length > 0 ? (
        <div className="flex flex-col gap-2">
          <h3 className="text-caption font-semibold uppercase tracking-wide text-ink-muted">Activities</h3>
          {activities.map(option)}
        </div>
      ) : null}
      <OverlapWarning activities={activities.filter((event) => chosen.has(event.id))} />
      {error ? <p className="text-caption text-danger-fg">{error}</p> : null}
    </fieldset>
  );
}

function MinorFields({ question, minorAgeLimit, state, onChange, problems }: {
  /** "Is Ben under", "Are you under": completed with the age limit. */
  question: string;
  minorAgeLimit: number;
  state: MinorState;
  onChange: (next: Partial<MinorState>) => void;
  problems: PersonProblems;
}) {
  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="mb-2 text-label text-ink">{question} {minorAgeLimit}?</legend>
      <div data-question-key="__minor">
        <RadioGroup value={state.isMinor} onValueChange={(value) => onChange({ isMinor: value as "yes" | "no" })} aria-invalid={problems.minor ? true : undefined}>
          <Radio value="no" label="No" />
          <Radio value="yes" label="Yes" />
        </RadioGroup>
        {problems.minor ? <p className="mt-1 text-caption text-danger-fg">{problems.minor}</p> : null}
      </div>
      {state.isMinor === "yes" ? (
        <div className="flex flex-col gap-3 rounded-lg border border-line bg-subtle p-4">
          <div data-question-key="__guardianName">
            <Field label="Parent or guardian's name" required error={problems.guardianName}>
              <Input value={state.guardianName} maxLength={200} autoComplete="off" onChange={(event) => onChange({ guardianName: event.target.value })} />
            </Field>
          </div>
          <div data-question-key="__guardianPhone">
            <Field label="Parent or guardian's phone" required error={problems.guardianPhone}>
              <PhoneNumberInput value={state.guardianPhone} fieldLabel="Parent or guardian's phone" autoComplete="off" onChange={(guardianPhone) => onChange({ guardianPhone })} />
            </Field>
          </div>
        </div>
      ) : null}
    </fieldset>
  );
}

/** One other person's "each person" questions, with their own answers. */
function PersonQuestions({ questions, ref }: { questions: GroupFormQuestion[]; ref: Ref<AnswersHandle> }) {
  const controller = useRegistrationAnswers(questions);
  const { validate, payload } = controller;
  useImperativeHandle(ref, () => ({ validate, payload }), [validate, payload]);
  return <RegistrationQuestions controller={controller} />;
}

function minorProblems(state: MinorState, minorAgeLimit: number): PersonProblems {
  const next: PersonProblems = {};
  if (!state.isMinor) next.minor = `Say whether this person is under ${minorAgeLimit}.`;
  if (state.isMinor === "yes") {
    if (!state.guardianName.trim()) next.guardianName = "Enter the parent or guardian's name.";
    const phone = normalizeInternationalPhone(state.guardianPhone);
    if (!phone) next.guardianPhone = "Enter the parent or guardian's phone number.";
    else if (!isValidInternationalPhone(phone)) next.guardianPhone = phoneFormatError(phone);
  }
  return next;
}

function minorPayload(collect: boolean, state: MinorState) {
  if (!collect) return {};
  const minor = state.isMinor === "yes";
  return { isMinor: minor, ...(minor ? { guardianName: state.guardianName, guardianPhone: state.guardianPhone } : {}) };
}

const emptyMinor: MinorState = { isMinor: "", guardianName: "", guardianPhone: "" };
const nameKey = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();

type Booked = { passes: Array<{ name: string; viewToken: string }>; waitlisted: string[] };

/**
 * Registration on the public event-group page (docs/EVENT_GROUPS.md). With
 * "people per booking" above 1, the contact chooses **Just me** or **Me and
 * others** and adds people up to the limit: each other person has a name,
 * the "each person" questions, guardian details when the group asks, and
 * their own events ("Same events as me" by default). Only the contact gives
 * an email. The server re-checks everything; these checks only show
 * messages early.
 */
export function GroupRegistrationForm(props: {
  orgSlug: string;
  groupSlug: string;
  events: GroupFormEvent[];
  questions: GroupFormQuestion[];
  maxPeoplePerBooking: number;
  collectMinorDetails: boolean;
  minorAgeLimit: number;
  activitiesNeedMainEntry: boolean;
}) {
  const { orgSlug, groupSlug, events, maxPeoplePerBooking, collectMinorDetails, minorAgeLimit, activitiesNeedMainEntry } = props;
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const [pending, startTransition] = useTransition();
  const questions = useMemo(() => props.questions, [props.questions]);
  const personQuestions = useMemo(() => props.questions.filter((question) => question.askPer === "PERSON"), [props.questions]);
  const answers = useRegistrationAnswers(questions);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [minor, setMinor] = useState<MinorState>(emptyMinor);
  const [withOthers, setWithOthers] = useState(false);
  const [others, setOthers] = useState<OtherPerson[]>([]);
  const nextKey = useRef(1);
  const handles = useRef(new Map<number, AnswersHandle>());
  const [consent, setConsent] = useState(false);
  const [problems, setProblems] = useState<Problems>({});
  const [otherProblems, setOtherProblems] = useState<Record<number, PersonProblems>>({});
  const [error, setError] = useState<string | null>(null);
  /** A repeat registration: whether a manage link was emailed this time (null: not a repeat). */
  const [existing, setExisting] = useState<{ linkSent: boolean } | null>(null);
  const [booked, setBooked] = useState<Booked | null>(null);

  const canAddOthers = maxPeoplePerBooking > 1;
  const groupMode = canAddOthers && withOthers;
  const activeOthers = groupMode ? others : [];
  const eventsOf = (person: OtherPerson): ReadonlySet<string> => (person.sameAsMe ? chosen : person.chosen);
  const anyMinor = collectMinorDetails && (minor.isMinor === "yes" || activeOthers.some((person) => person.isMinor === "yes"));

  function addPerson() {
    if (others.length + 1 >= maxPeoplePerBooking) return;
    const key = nextKey.current++;
    setOthers((current) => [...current, { key, name: "", sameAsMe: true, chosen: new Set(), ...emptyMinor }]);
    return key;
  }

  function updatePerson(key: number, change: Partial<OtherPerson>) {
    setOthers((current) => current.map((person) => (person.key === key ? { ...person, ...change } : person)));
  }

  /** A newly marked minor starts with guardian details already entered for someone else in this booking (still editable). */
  function setPersonMinor(key: number, change: Partial<MinorState>) {
    if (change.isMinor === "yes") {
      const source = [minor, ...others].find((person) => person.isMinor === "yes" && person.guardianName.trim());
      const target = others.find((person) => person.key === key);
      if (source && target && !target.guardianName && !target.guardianPhone) change = { ...change, guardianName: source.guardianName, guardianPhone: source.guardianPhone };
    }
    updatePerson(key, change);
  }

  function check(): boolean {
    const who = identityErrors({ name, email, requireName: true, requireEmail: true });
    const next: Problems = { name: who.name, email: who.email };
    if (chosen.size === 0) next.events = "Choose at least one event.";
    if (collectMinorDetails) Object.assign(next, minorProblems(minor, minorAgeLimit));
    if (anyMinor && !consent) next.consent = "A parent or guardian must agree before a minor can be registered.";

    const perOther: Record<number, PersonProblems> = {};
    const seen = new Set([nameKey(name)]);
    for (const person of activeOthers) {
      const issues: PersonProblems = {};
      if (!person.name.trim()) issues.name = "Enter this person's name.";
      else if (seen.has(nameKey(person.name))) issues.name = "Someone in this booking already has this name.";
      seen.add(nameKey(person.name));
      if (!person.sameAsMe && person.chosen.size === 0) issues.events = "Choose at least one event.";
      if (collectMinorDetails) Object.assign(issues, minorProblems(person, minorAgeLimit));
      if (Object.values(issues).some(Boolean)) perOther[person.key] = issues;
    }

    const short = eventsShortOfPlaces(events, [chosen, ...activeOthers.map(eventsOf)]);
    if (short.length > 0) next.places = shortOfPlacesMessage(short[0]!);
    setProblems(next);
    setOtherProblems(perOther);

    const contactQuestionErrors = answers.validate();
    const contactFirst = ([
      ["__name", next.name],
      ["__email", next.email],
      ...questions.map((question): [string, unknown] => [question.key, contactQuestionErrors[question.key]]),
      ["__minor", next.minor],
      ["__guardianName", next.guardianName],
      ["__guardianPhone", next.guardianPhone],
      ["__events", next.events],
    ] as Array<[string, unknown]>).find(([, problem]) => Boolean(problem))?.[0];
    let focused = false;
    if (contactFirst) {
      focusQuestion(formRef.current?.querySelector<HTMLElement>('[data-person="contact"]') ?? null, contactFirst);
      focused = true;
    }
    let othersOk = true;
    for (const person of activeOthers) {
      const questionErrors = handles.current.get(person.key)?.validate() ?? {};
      const issues = perOther[person.key] ?? {};
      const first = ([
        ["__name", issues.name],
        ...personQuestions.map((question): [string, unknown] => [question.key, questionErrors[question.key]]),
        ["__minor", issues.minor],
        ["__guardianName", issues.guardianName],
        ["__guardianPhone", issues.guardianPhone],
        ["__events", issues.events],
      ] as Array<[string, unknown]>).find(([, problem]) => Boolean(problem))?.[0];
      if (first) {
        othersOk = false;
        if (!focused) {
          focusQuestion(formRef.current?.querySelector<HTMLElement>(`[data-person="${person.key}"]`) ?? null, first);
          focused = true;
        }
      }
    }
    if (!focused && next.consent) focusQuestion(formRef.current, "__consent");
    return !contactFirst && othersOk && !next.consent && !next.places;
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
        guardianConsent: anyMinor ? consent : false,
        people: [
          { name, eventIds: [...chosen], answers: personAnswers, ...minorPayload(collectMinorDetails, minor) },
          ...activeOthers.map((person) => ({
            name: person.name,
            eventIds: [...eventsOf(person)],
            answers: handles.current.get(person.key)?.payload() ?? {},
            ...minorPayload(collectMinorDetails, person),
          })),
        ],
      });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      if (res.data.kind === "existing") {
        setExisting({ linkSent: res.data.linkSent });
        return;
      }
      if (res.data.passes.length > 1) {
        setBooked({ passes: res.data.passes, waitlisted: res.data.waitlisted });
        return;
      }
      router.push(`${passViewPath(res.data.viewToken)}?welcome=1`);
    });
  }

  if (existing) {
    return (
      <div role="status" className="flex flex-col items-start gap-3 rounded-lg bg-success-bg p-5 text-success-fg">
        <CheckCircle2 aria-hidden className="size-8" />
        <p className="text-body font-semibold">
          {existingBookingMessage(existing.linkSent)}
        </p>
      </div>
    );
  }

  if (booked) {
    return (
      <div className="flex flex-col gap-4">
        <div role="status" className="flex flex-col items-start gap-2 rounded-lg bg-success-bg p-5 text-success-fg">
          <CheckCircle2 aria-hidden className="size-8" />
          <p className="text-body font-semibold">You&apos;re registered: {booked.passes.length} passes</p>
          <p className="text-body-ui">
            We&apos;ve emailed every pass and a link to change the booking. Each person shows their own QR code at each of their events.
            {booked.waitlisted.length > 0 ? ` Waitlisted at ${booked.waitlisted.map((title) => `“${title}”`).join(", ")}; we'll email you if places open.` : ""}
          </p>
        </div>
        <ul className="flex flex-col gap-2" aria-label="Passes in this booking">
          {booked.passes.map((pass) => (
            <li key={pass.viewToken} className="flex items-center justify-between gap-3 rounded-lg border border-line bg-canvas p-3">
              <span className="min-w-0 wrap-anywhere font-semibold text-ink">{pass.name}</span>
              <Link href={passViewPath(pass.viewToken)} className="shrink-0 text-sm font-semibold underline underline-offset-4">
                Open pass<span className="sr-only"> for {pass.name}</span>
              </Link>
            </li>
          ))}
        </ul>
        <Link href={passPrintPath(booked.passes.map((pass) => pass.viewToken))} className="inline-flex items-center gap-2 self-start text-sm font-semibold underline underline-offset-4">
          <Printer aria-hidden className="size-4" />
          Print all passes
        </Link>
      </div>
    );
  }

  if (events.length === 0) {
    return <Callout tone="info">Registration isn&apos;t open for any event in this group right now.</Callout>;
  }

  const contactLabel = name.trim() || "me";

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

      {canAddOthers ? (
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-label text-ink">Who are you registering?</legend>
          <RadioGroup
            value={withOthers ? "others" : "me"}
            onValueChange={(value) => {
              const on = value === "others";
              setWithOthers(on);
              if (on && others.length === 0) addPerson();
            }}
          >
            <Radio value="me" label="Just me" />
            <Radio value="others" label="Me and others" description={`Up to ${maxPeoplePerBooking} people in one booking, such as family or friends. Each gets their own pass.`} />
          </RadioGroup>
        </fieldset>
      ) : null}

      <div data-person="contact" className="flex flex-col gap-4">
        {groupMode ? <h3 className="text-h4 text-ink">You</h3> : null}
        <div data-question-key="__name">
          <Field label="Name" required error={problems.name}>
            <Input name="name" autoComplete="name" value={name} maxLength={200} onChange={(event) => setName(event.target.value)} />
          </Field>
        </div>
        <div data-question-key="__email">
          <Field
            label="Email"
            required
            error={problems.email}
            helperText={groupMode ? "We'll send every pass and a link to change the booking here. Only you need an email." : "We'll send your pass and a link to change your booking here."}
          >
            <Input name="email" type="email" autoComplete="email" value={email} maxLength={254} onChange={(event) => setEmail(event.target.value)} />
          </Field>
        </div>

        <RegistrationQuestions controller={answers} />

        {collectMinorDetails ? (
          <MinorFields question={groupMode ? "Are you under" : "Is this person under"} minorAgeLimit={minorAgeLimit} state={minor} onChange={(change) => setMinor((current) => ({ ...current, ...change }))} problems={problems} />
        ) : null}

        <EventPicker
          events={events}
          chosen={chosen}
          onToggle={(id, on) => {
            setChosen((current) => toggled(current, id, on));
            if (on && problems.events) setProblems((current) => ({ ...current, events: undefined }));
          }}
          activitiesNeedMainEntry={activitiesNeedMainEntry}
          legend="Choose your events"
          error={problems.events}
        />
      </div>

      {activeOthers.map((person, index) => {
        const issues = otherProblems[person.key] ?? {};
        const heading = `Person ${index + 2}`;
        const label = person.name.trim() || heading;
        return (
          <section key={person.key} data-person={person.key} aria-label={heading} className="flex flex-col gap-4 rounded-lg border border-line p-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-h4 text-ink">{heading}</h3>
              <Button
                type="button"
                variant="quiet"
                size="sm"
                startIcon={<Trash2 />}
                aria-label={`Remove ${label}`}
                onClick={() => {
                  handles.current.delete(person.key);
                  setOthers((current) => current.filter((row) => row.key !== person.key));
                }}
              >
                Remove
              </Button>
            </div>
            <div data-question-key="__name">
              <Field label="Name" required error={issues.name}>
                <Input name="person-name" autoComplete="off" value={person.name} maxLength={200} onChange={(event) => updatePerson(person.key, { name: event.target.value })} />
              </Field>
            </div>
            {personQuestions.length > 0 ? (
              <PersonQuestions
                questions={personQuestions}
                ref={(handle) => {
                  if (handle) handles.current.set(person.key, handle);
                }}
              />
            ) : null}
            {collectMinorDetails ? (
              <MinorFields question={`Is ${person.name.trim() || "this person"} under`} minorAgeLimit={minorAgeLimit} state={person} onChange={(change) => setPersonMinor(person.key, change)} problems={issues} />
            ) : null}
            <CheckboxField
              checked={person.sameAsMe}
              onCheckedChange={(value) => updatePerson(person.key, value === true ? { sameAsMe: true } : { sameAsMe: false, chosen: new Set(chosen) })}
              label={`Same events as ${contactLabel}`}
            />
            {person.sameAsMe ? (
              <OverlapWarning activities={events.filter((event) => event.role === "ACTIVITY" && chosen.has(event.id))} />
            ) : (
              <EventPicker
                events={events}
                chosen={person.chosen}
                onToggle={(id, on) => updatePerson(person.key, { chosen: toggled(person.chosen, id, on) })}
                activitiesNeedMainEntry={activitiesNeedMainEntry}
                legend={`Events for ${label}`}
                error={issues.events}
              />
            )}
          </section>
        );
      })}

      {groupMode ? (
        activeOthers.length + 1 < maxPeoplePerBooking ? (
          <Button type="button" variant="secondary" startIcon={<Plus />} className="self-start" onClick={() => addPerson()}>
            Add a person
          </Button>
        ) : (
          <p className="text-caption text-ink-muted">This booking has the most people allowed ({maxPeoplePerBooking}).</p>
        )
      ) : null}

      {anyMinor ? (
        <div data-question-key="__consent">
          <CheckboxField checked={consent} onCheckedChange={(value) => setConsent(value === true)} label={GUARDIAN_CONSENT_TEXT} />
          {problems.consent ? <p className="mt-1 text-caption text-danger-fg">{problems.consent}</p> : null}
        </div>
      ) : null}

      {problems.places ? <Callout tone="warning" role="alert">{problems.places}</Callout> : null}

      <Button variant="accent" size="lg" fullWidth type="submit" loading={pending} loadingLabel="Registering…">
        {activeOthers.length > 0 ? `Register ${activeOthers.length + 1} people` : "Register"}
      </Button>
    </form>
  );
}
