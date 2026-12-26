"use client";

import { useId, useImperativeHandle, useMemo, useRef, useState, useTransition, type Ref } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CalendarDays, CheckCircle2, MapPin, Plus, Printer, Trash2 } from "lucide-react";
import { ChildrenNote } from "@/components/rsvp/ChildrenFields";
import { Button } from "@/components/ui/button";
import { Callout, Chip } from "@/components/ui/display";
import { Field, Input } from "@/components/ui/field";
import { CheckboxCard, CheckboxField, Radio, RadioGroup } from "@/components/ui/choice";
import { RegistrationQuestions, focusQuestion, useRegistrationAnswers } from "@/components/rsvp/QuestionField";
import { PhoneNumberInput } from "@/components/rsvp/PhoneNumberInput";
import { isValidInternationalPhone, normalizeInternationalPhone, phoneFormatError } from "@/lib/phone";
import { identityErrors } from "@/components/rsvp/registrationAnswers";
import type { RegistrationFieldDefinition } from "@/components/rsvp/registrationTypes";
import { bookGroupPassesAction } from "@/app/actions/group-passes";
import { GUARDIAN_CONSENT_TEXT } from "@/lib/guardianConsent";
import { GUARDIAN_IS_PARENT_TEXT, parentPhoneQuestion, questionsForChildren } from "@/lib/childRegistration";
import { passPrintPath, passViewPath } from "@/lib/passPaths";
import { eventsShortOfPlaces, shortOfPlacesMessage } from "@/lib/groupBookingPlaces";
import { OverlapWarning } from "@/components/group-passes/OverlapWarning";
import { existingBookingMessage } from "./existingBookingMessage";
import { groupVisitKey, readVisitSource } from "@/components/analytics/visitSource";
import { useFormFunnel } from "@/components/analytics/useFormFunnel";
import { childWrapperKey } from "@/components/analytics/formFunnel";

export type GroupFormEvent = {
  id: string;
  title: string;
  role: "MAIN_ENTRY" | "ACTIVITY";
  /** Day and time range, pre-formatted in the event's time zone on the server. */
  when: string;
  /** The event's own place, if it has one. */
  location: string;
  /** ISO instants, for the overlap warning. */
  startDateTime: string;
  endDateTime: string;
  placesLeft: number | null;
  full: boolean;
  /** Walk-in only: listed for information, never chosen (docs/EVENT_GROUPS.md, "Walk-in entry"). */
  noRegistration?: boolean;
};

/** `settings.askChildren`: an "each person" question also asked of children (lib/childRegistration.ts). */
export type GroupFormQuestion = RegistrationFieldDefinition & { askPer: "BOOKING" | "PERSON" };

type MinorState = { isMinor: "" | "yes" | "no"; guardianName: string; guardianPhone: string };
type PersonProblems = { name?: string; events?: string; minor?: string; guardianName?: string; guardianPhone?: string; age?: string };
type Problems = PersonProblems & { email?: string; consent?: string; places?: string; parentPhone?: string };

/** A child the parent registers in the same form (docs/EVENT_GROUPS.md, "Registering children"). */
type Child = { key: number; name: string; age: string; sameAsMe: boolean; chosen: Set<string> };

type AnswersHandle = { validate: () => Record<string, string>; payload: () => Record<string, unknown> };

function placesChip(event: GroupFormEvent) {
  if (event.noRegistration) return <Chip size="sm" tone="success">No registration needed</Chip>;
  if (event.full) return <Chip size="sm" tone="warning">Full · waitlist</Chip>;
  if (event.placesLeft == null) return null;
  return <Chip size="sm">{event.placesLeft === 1 ? "1 place left" : `${event.placesLeft} places left`}</Chip>;
}

function toggled(current: ReadonlySet<string>, id: string, on: boolean) {
  const next = new Set(current);
  if (on) next.add(id);
  else next.delete(id);
  return next;
}

/** One event as a choice: its name, role, day and time, place, and places left or Full. */
function EventSummary({ event }: { event: GroupFormEvent }) {
  return (
    <>
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 break-words">{event.title}</span>
        <Chip size="sm" tone={event.role === "MAIN_ENTRY" ? "accent" : "neutral"}>{event.role === "MAIN_ENTRY" ? "Main entry" : "Activity"}</Chip>
        {placesChip(event)}
      </span>
    </>
  );
}

function eventDetails(event: GroupFormEvent) {
  return (
    <span className="mt-0.5 flex flex-col gap-0.5 break-words">
      <span className="flex items-start gap-1.5">
        <CalendarDays aria-hidden className="mt-0.5 size-3.5 shrink-0" />
        <span className="min-w-0">{event.when}</span>
      </span>
      {event.location ? (
        <span className="flex items-start gap-1.5">
          <MapPin aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0">{event.location}</span>
        </span>
      ) : null}
      {event.noRegistration ? <span>Come along and show your pass at the door.</span> : event.full ? <span>Full: you&apos;ll join the waitlist and we&apos;ll email you if a place opens.</span> : null}
    </span>
  );
}

/**
 * The group's events as the choices to attend: main entry first, then
 * activities (the server's order). Walk-in-only events are listed but can't
 * be chosen.
 */
function EventPicker({ events, chosen, onToggle, activitiesNeedMainEntry, legend, hint, error, showWalkIns = true }: {
  events: GroupFormEvent[];
  chosen: ReadonlySet<string>;
  onToggle: (id: string, on: boolean) => void;
  activitiesNeedMainEntry: boolean;
  legend: string;
  hint?: string;
  error?: string;
  showWalkIns?: boolean;
}) {
  const choosable = events.filter((event) => !event.noRegistration);
  const hasMainEntry = choosable.some((event) => event.role === "MAIN_ENTRY");
  const activities = choosable.filter((event) => event.role === "ACTIVITY");
  const id = useId();
  const mainEntryRule = activitiesNeedMainEntry && activities.length > 0 && hasMainEntry;
  // The hint, the main-entry rule and any error describe the whole group of choices.
  const describedBy = [hint ? `${id}-hint` : null, mainEntryRule ? `${id}-rule` : null, error ? `${id}-error` : null].filter(Boolean).join(" ") || undefined;
  return (
    <fieldset className="flex min-w-0 flex-col gap-2.5" data-question-key="__events" aria-describedby={describedBy} aria-invalid={error ? true : undefined}>
      <legend className="mb-1 text-label text-ink">{legend}</legend>
      {hint ? <p id={`${id}-hint`} className="-mt-1 text-caption text-ink-muted">{hint}</p> : null}
      {mainEntryRule ? (
        <p id={`${id}-rule`} className="text-caption text-ink-muted">To join an activity, also choose a main-entry event on the same day.</p>
      ) : null}
      <ul className="flex flex-col gap-2.5">
        {events.map((event) =>
          event.noRegistration ? (
            showWalkIns ? (
              <li key={event.id} className="rounded-lg border border-dashed border-line bg-canvas p-4">
                <span className="block text-label text-ink"><EventSummary event={event} /></span>
                <span className="block text-caption text-ink-muted">{eventDetails(event)}</span>
              </li>
            ) : null
          ) : (
            <li key={event.id}>
              <CheckboxCard
                checked={chosen.has(event.id)}
                onCheckedChange={(value) => onToggle(event.id, value === true)}
                label={<EventSummary event={event} />}
                description={eventDetails(event)}
              />
            </li>
          ),
        )}
      </ul>
      <OverlapWarning activities={activities.filter((event) => chosen.has(event.id))} />
      {error ? <p id={`${id}-error`} className="text-caption text-danger-fg">{error}</p> : null}
    </fieldset>
  );
}

/**
 * The group's events when none can be chosen (registration closed): a plain
 * list with the same details, so nothing looks or announces as a choice.
 */
function EventList({ events }: { events: GroupFormEvent[] }) {
  return (
    <section aria-label="Events in this group" className="flex flex-col gap-2.5">
      <h3 className="text-label text-ink">Events</h3>
      <ul className="flex flex-col gap-2.5">
        {events.map((event) => (
          <li key={event.id} className="rounded-lg border border-line bg-canvas p-4">
            <span className="block text-label text-ink"><EventSummary event={event} /></span>
            <span className="block text-caption text-ink-muted">{eventDetails(event)}</span>
          </li>
        ))}
      </ul>
    </section>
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

/** A whole number of years, or null. */
function parseAge(raw: string): number | null {
  const value = raw.trim();
  if (!/^\d{1,3}$/.test(value)) return null;
  return Number(value);
}

/**
 * Registration on the public event-group page (docs/EVENT_GROUPS.md): the
 * main element of the page. The person registers themself and chooses from
 * the group's events, listed here as the choices. With "Allow registering
 * children" on, they can tick "I'm also registering my child(ren)" and add
 * each child: name, age when the group asks about minors, the "each person"
 * questions the organiser also asks children, and their events ("Same events
 * as me" by default). Children use the parent's email, and the parent is
 * their guardian from the details they already gave (their phone comes from
 * the group's phone question when it has one); the parent agrees to the
 * guardian consent once.
 * Registering other adults ("Me and others") is no longer offered. The
 * server re-checks everything; these checks only show messages early.
 * With `funnelGroupId` (a counted visitor, never an owner, admin or preview),
 * how the form is used is counted by question key only (docs/EVENT_GROUPS.md,
 * "Registration form"); every child's part counts as one shared "Children".
 */
export function GroupRegistrationForm(props: {
  orgSlug: string;
  groupSlug: string;
  events: GroupFormEvent[];
  questions: GroupFormQuestion[];
  allowChildren: boolean;
  maxChildren: number;
  collectMinorDetails: boolean;
  minorAgeLimit: number;
  activitiesNeedMainEntry: boolean;
  /** The group's id when this visit is counted, else null: nothing is sent. */
  funnelGroupId?: string | null;
}) {
  const { orgSlug, groupSlug, events, allowChildren, maxChildren, collectMinorDetails, minorAgeLimit, activitiesNeedMainEntry } = props;
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const [pending, startTransition] = useTransition();
  const [withChildren, setWithChildren] = useState(false);
  const [children, setChildren] = useState<Child[]>([]);
  const activeChildren = allowChildren && withChildren ? children : [];
  // The parent's phone, kept on their children's passes, is their answer to
  // the group's phone question when it has one: required while children are
  // added, and never asked a second time.
  const phoneQuestion = useMemo(() => parentPhoneQuestion(props.questions), [props.questions]);
  const needParentPhone = activeChildren.length > 0 && collectMinorDetails;
  const questions = useMemo(
    () => (needParentPhone && phoneQuestion ? props.questions.map((question) => (question === phoneQuestion ? { ...question, required: true } : question)) : props.questions),
    [props.questions, phoneQuestion, needParentPhone],
  );
  const childQuestions = useMemo(() => questionsForChildren(props.questions), [props.questions]);
  const answers = useRegistrationAnswers(questions);
  const questionKeys = useMemo(() => props.questions.map((question) => question.key), [props.questions]);
  const funnel = useFormFunnel(props.funnelGroupId ? { kind: "group", id: props.funnelGroupId } : null, questionKeys);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [minor, setMinor] = useState<MinorState>(emptyMinor);
  const [parentPhone, setParentPhone] = useState("");
  const nextKey = useRef(1);
  const handles = useRef(new Map<number, AnswersHandle>());
  const [consent, setConsent] = useState(false);
  const [problems, setProblems] = useState<Problems>({});
  const [childProblems, setChildProblems] = useState<Record<number, PersonProblems>>({});
  const [error, setError] = useState<string | null>(null);
  /** A repeat registration: whether a manage link was emailed this time (null: not a repeat). */
  const [existing, setExisting] = useState<{ linkSent: boolean } | null>(null);
  const [booked, setBooked] = useState<Booked | null>(null);

  const eventsOf = (child: Child): ReadonlySet<string> => (child.sameAsMe ? chosen : child.chosen);
  const anyMinor = activeChildren.length > 0 || (collectMinorDetails && minor.isMinor === "yes");
  const choosable = events.filter((event) => !event.noRegistration);

  function addChild() {
    if (children.length >= maxChildren) return;
    const key = nextKey.current++;
    setChildren((current) => [...current, { key, name: "", age: "", sameAsMe: true, chosen: new Set() }]);
  }

  function updateChild(key: number, change: Partial<Child>) {
    setChildren((current) => current.map((child) => (child.key === key ? { ...child, ...change } : child)));
  }

  function check(): boolean {
    const who = identityErrors({ name, email, requireName: true, requireEmail: true });
    const next: Problems = { name: who.name, email: who.email };
    if (chosen.size === 0) next.events = "Choose at least one event.";
    if (collectMinorDetails) Object.assign(next, minorProblems(minor, minorAgeLimit));
    if (needParentPhone && !phoneQuestion) {
      const phone = normalizeInternationalPhone(parentPhone);
      if (!phone) next.parentPhone = "Enter your phone number, with the country code.";
      else if (!isValidInternationalPhone(phone)) next.parentPhone = phoneFormatError(phone);
    }
    if (anyMinor && !consent) next.consent = activeChildren.length > 0 ? "Agree to registering your children before you register." : "A parent or guardian must agree before a minor can be registered.";

    const perChild: Record<number, PersonProblems> = {};
    const seen = new Set([nameKey(name)]);
    for (const child of activeChildren) {
      const issues: PersonProblems = {};
      if (!child.name.trim()) issues.name = "Enter your child's name.";
      else if (nameKey(child.name) === nameKey(name)) issues.name = "This is your name. Enter your child's own name.";
      else if (seen.has(nameKey(child.name))) issues.name = "You've already added a child with this name.";
      seen.add(nameKey(child.name));
      if (collectMinorDetails) {
        const age = parseAge(child.age);
        if (age == null) issues.age = "Enter their age in whole years.";
        else if (age >= minorAgeLimit) issues.age = `Only children under ${minorAgeLimit} can be registered by a parent. Adults register themselves.`;
      }
      if (!child.sameAsMe && child.chosen.size === 0) issues.events = "Choose at least one event.";
      if (Object.values(issues).some(Boolean)) perChild[child.key] = issues;
    }

    const short = eventsShortOfPlaces(choosable, [chosen, ...activeChildren.map(eventsOf)]);
    if (short.length > 0) next.places = shortOfPlacesMessage(short[0]!);
    setProblems(next);
    setChildProblems(perChild);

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
    let childrenOk = true;
    const childFlagged: string[] = [];
    for (const child of activeChildren) {
      const questionErrors = handles.current.get(child.key)?.validate() ?? {};
      const issues = perChild[child.key] ?? {};
      const flagged = ([
        ["__name", issues.name],
        ["__age", issues.age],
        ...childQuestions.map((question): [string, unknown] => [question.key, questionErrors[question.key]]),
        ["__events", issues.events],
      ] as Array<[string, unknown]>).filter(([, problem]) => Boolean(problem)).map(([key]) => key);
      childFlagged.push(...flagged.map(childWrapperKey));
      const first = flagged[0];
      if (first) {
        childrenOk = false;
        if (!focused) {
          focusQuestion(formRef.current?.querySelector<HTMLElement>(`[data-person="${child.key}"]`) ?? null, first);
          focused = true;
        }
      }
    }
    if (!focused && next.parentPhone) {
      focusQuestion(formRef.current, "__parentPhone");
      focused = true;
    }
    if (!focused && next.consent) focusQuestion(formRef.current, "__consent");
    const ok = !contactFirst && childrenOk && !next.consent && !next.places && !next.parentPhone;
    if (!ok) {
      // Which parts asked for a fix: their keys only, in form order; a child's as the shared "Children".
      funnel.blocked([
        next.name ? "__name" : null,
        next.email ? "__email" : null,
        ...questions.filter((question) => contactQuestionErrors[question.key]).map((question) => question.key),
        next.minor ? "__minor" : null,
        next.guardianName ? "__guardianName" : null,
        next.guardianPhone ? "__guardianPhone" : null,
        // Too few places left for the chosen events: the event choice is what needs changing.
        next.events || next.places ? "__events" : null,
        ...childFlagged,
        next.parentPhone ? "__parentPhone" : null,
        next.consent ? "__consent" : null,
      ]);
    }
    return ok;
  }

  function submit() {
    setError(null);
    if (!check()) return;
    const all = answers.payload();
    const bookingKeys = new Set(questions.filter((question) => question.askPer === "BOOKING").map((question) => question.key));
    const bookingAnswers = Object.fromEntries(Object.entries(all).filter(([key]) => bookingKeys.has(key)));
    const personAnswers = Object.fromEntries(Object.entries(all).filter(([key]) => !bookingKeys.has(key)));
    // How this tab's visit to the group page began, so a new booking is credited to it (docs/EVENT_GROUPS.md, "Page visits").
    const visit = readVisitSource(groupVisitKey(orgSlug, groupSlug));
    startTransition(async () => {
      const res = await bookGroupPassesAction({
        orgSlug,
        groupSlug,
        ...(visit ? { visit } : {}),
        // Counted as a registration form use only; it changes nothing else (docs/EVENT_GROUPS.md, "Registration form").
        ...(funnel.tracked() ? { funnel: true } : {}),
        contactName: name,
        contactEmail: email,
        bookingAnswers,
        guardianConsent: anyMinor ? consent : false,
        ...(needParentPhone && !phoneQuestion ? { guardianPhone: parentPhone } : {}),
        people: [
          { name, eventIds: [...chosen], answers: personAnswers, ...minorPayload(collectMinorDetails, minor) },
          ...activeChildren.map((child) => ({
            name: child.name,
            eventIds: [...eventsOf(child)],
            answers: handles.current.get(child.key)?.payload() ?? {},
            ...(collectMinorDetails ? { age: parseAge(child.age) ?? undefined } : {}),
          })),
        ],
      });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      // Done with the form, a new booking or "already registered" alike: the server counts which.
      funnel.registered();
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
            We&apos;ve emailed every pass and a link to change the registration. Each person shows their own QR code at each of their events.
            {booked.waitlisted.length > 0 ? ` Waitlisted at ${booked.waitlisted.map((title) => `“${title}”`).join(", ")}; we'll email you if places open.` : ""}
          </p>
        </div>
        <ul className="flex flex-col gap-2" aria-label="Passes in this registration">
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

  if (choosable.length === 0) {
    return (
      <div className="flex flex-col gap-4">
        <Callout tone="info">Registration isn&apos;t open for any event in this group right now.</Callout>
        {events.length > 0 ? <EventList events={events} /> : null}
      </div>
    );
  }

  const parentLabel = name.trim() || "me";
  const childWord = maxChildren === 1 ? "child" : "children";

  return (
    <form
      ref={formRef}
      noValidate
      className="flex flex-col gap-6"
      {...funnel.rootProps}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}

      {allowChildren ? <ChildrenNote max={maxChildren} /> : null}

      <div data-person="contact" className="flex flex-col gap-6">
        <section aria-labelledby="group-you-title" className="flex flex-col gap-4">
          <h3 id="group-you-title" className="text-h4 text-ink">Your details</h3>
          <div className="grid gap-4 sm:grid-cols-2">
            <div data-question-key="__name" className="min-w-0">
              <Field label="Name" required error={problems.name}>
                <Input name="name" autoComplete="name" value={name} maxLength={200} onChange={(event) => setName(event.target.value)} />
              </Field>
            </div>
            <div data-question-key="__email" className="min-w-0">
              <Field
                label="Email"
                required
                error={problems.email}
                helperText={activeChildren.length > 0 ? "We'll send every pass, yours and your children's, and a link to change the registration here." : "We'll send your pass and a link to change your registration here."}
              >
                <Input name="email" type="email" autoComplete="email" value={email} maxLength={254} onChange={(event) => setEmail(event.target.value)} />
              </Field>
            </div>
          </div>

          <RegistrationQuestions controller={answers} />

          {collectMinorDetails ? (
            <MinorFields question="Are you under" minorAgeLimit={minorAgeLimit} state={minor} onChange={(change) => setMinor((current) => ({ ...current, ...change }))} problems={problems} />
          ) : null}
        </section>

        <EventPicker
          events={events}
          chosen={chosen}
          onToggle={(id, on) => {
            setChosen((current) => toggled(current, id, on));
            if (on && problems.events) setProblems((current) => ({ ...current, events: undefined }));
          }}
          activitiesNeedMainEntry={activitiesNeedMainEntry}
          legend="Choose your events"
          hint="Tick every event you want to attend. You can add or cancel events later from the link we email you."
          error={problems.events}
        />
      </div>

      {allowChildren ? (
        <section aria-labelledby="group-children-title" className="flex flex-col gap-4 border-t border-line pt-5">
          <h3 id="group-children-title" className="sr-only">Children</h3>
          <CheckboxField
            checked={withChildren}
            onCheckedChange={(value) => {
              const on = value === true;
              setWithChildren(on);
              if (on && children.length === 0) addChild();
            }}
            label="I'm also registering my child(ren)"
            description={`Add up to ${maxChildren} ${childWord}. Each child gets their own pass and place, and uses your email.`}
          />

          {activeChildren.map((child, index) => {
            const issues = childProblems[child.key] ?? {};
            const heading = `Child ${index + 1}`;
            const label = child.name.trim() || heading;
            return (
              <section key={child.key} data-person={child.key} data-funnel-child="" aria-label={heading} className="flex min-w-0 flex-col gap-4 rounded-lg border border-line p-4">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="min-w-0 break-words text-label text-ink">{heading}</h4>
                  <Button
                    type="button"
                    variant="quiet"
                    size="sm"
                    startIcon={<Trash2 />}
                    aria-label={`Remove ${label}`}
                    onClick={() => {
                      handles.current.delete(child.key);
                      setChildren((current) => current.filter((row) => row.key !== child.key));
                    }}
                  >
                    Remove
                  </Button>
                </div>
                <div className={collectMinorDetails ? "grid gap-4 sm:grid-cols-[minmax(0,1fr)_8rem]" : "flex flex-col"}>
                  <div data-question-key="__name" className="min-w-0">
                    <Field label="Child's name" required error={issues.name}>
                      <Input name="child-name" autoComplete="off" value={child.name} maxLength={200} onChange={(event) => updateChild(child.key, { name: event.target.value })} />
                    </Field>
                  </div>
                  {collectMinorDetails ? (
                    <div data-question-key="__age" className="min-w-0">
                      <Field label="Age" required error={issues.age} helperText="In years.">
                        <Input name="child-age" type="text" inputMode="numeric" autoComplete="off" value={child.age} maxLength={3} onChange={(event) => updateChild(child.key, { age: event.target.value })} />
                      </Field>
                    </div>
                  ) : null}
                </div>
                {childQuestions.length > 0 ? (
                  <PersonQuestions
                    questions={childQuestions}
                    ref={(handle) => {
                      if (handle) handles.current.set(child.key, handle);
                    }}
                  />
                ) : null}
                <CheckboxField
                  checked={child.sameAsMe}
                  onCheckedChange={(value) => updateChild(child.key, value === true ? { sameAsMe: true } : { sameAsMe: false, chosen: new Set(chosen) })}
                  label={`Same events as ${parentLabel}`}
                />
                {child.sameAsMe ? (
                  <OverlapWarning activities={choosable.filter((event) => event.role === "ACTIVITY" && chosen.has(event.id))} />
                ) : (
                  <EventPicker
                    events={events}
                    chosen={child.chosen}
                    onToggle={(id, on) => updateChild(child.key, { chosen: toggled(child.chosen, id, on) })}
                    activitiesNeedMainEntry={activitiesNeedMainEntry}
                    legend={`Events for ${label}`}
                    error={issues.events}
                    showWalkIns={false}
                  />
                )}
              </section>
            );
          })}

          {activeChildren.length > 0 ? (
            activeChildren.length < maxChildren ? (
              <Button type="button" variant="secondary" startIcon={<Plus />} className="self-start" onClick={() => addChild()}>
                Add another child
              </Button>
            ) : (
              <p className="text-caption text-ink-muted">You&apos;ve added the most children allowed ({maxChildren}).</p>
            )
          ) : null}

          {activeChildren.length > 0 ? <p className="text-body-ui text-ink-muted">{GUARDIAN_IS_PARENT_TEXT}</p> : null}

          {needParentPhone && !phoneQuestion ? (
            // Only when the group asks no phone question: the parent hasn't given one yet.
            <div data-question-key="__parentPhone" className="max-w-sm">
              <Field label="Your phone number" required error={problems.parentPhone} helperText="So the organisers can reach you about your children. Choose your country code, or type the full number starting with +.">
                <PhoneNumberInput value={parentPhone} fieldLabel="Your phone number" autoComplete="tel-national" onChange={setParentPhone} />
              </Field>
            </div>
          ) : null}
        </section>
      ) : null}

      {anyMinor ? (
        <div data-question-key="__consent">
          <CheckboxField checked={consent} onCheckedChange={(value) => setConsent(value === true)} label={GUARDIAN_CONSENT_TEXT} />
          {problems.consent ? <p className="mt-1 text-caption text-danger-fg">{problems.consent}</p> : null}
        </div>
      ) : null}

      {problems.places ? <Callout tone="warning" role="alert">{problems.places}</Callout> : null}

      <Button variant="accent" size="lg" fullWidth type="submit" loading={pending} loadingLabel="Registering…">
        {activeChildren.length > 0 ? `Register me and ${activeChildren.length === 1 ? "1 child" : `${activeChildren.length} children`}` : "Register"}
      </Button>
    </form>
  );
}
