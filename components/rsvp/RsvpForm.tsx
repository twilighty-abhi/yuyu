"use client";

import { FollowAfterRegistration, type RegistrationFollowOffer } from "@/components/followers/FollowAfterRegistration";
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useAuthSession } from "@/components/auth/useAuthSession";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { RsvpStatus } from "@prisma/client";
import { CheckCircle2, Download } from "lucide-react";
import type { RegistrationFieldDefinition } from "@/components/rsvp/registrationTypes";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";
import { Field, Input } from "@/components/ui/field";
import { RegistrationQuestions, focusQuestion, useRegistrationAnswers } from "@/components/rsvp/QuestionField";
import { identityErrors } from "@/components/rsvp/registrationAnswers";
import { TeamRegistrationFields, useTeamRegistration, type TeamRegistrationConfig } from "@/components/rsvp/TeamRegistrationFields";
import { ChildrenFields, ChildrenNote, useChildren } from "@/components/rsvp/ChildrenFields";
import { readVisitSource, visitKey } from "@/components/analytics/visitSource";
import { useFormFunnel } from "@/components/analytics/useFormFunnel";
import { AddToCalendarMenu } from "@/components/calendar/AddToCalendarMenu";
import { AgendaKeepOffer } from "@/components/agenda/AgendaKeepOffer";
import type { AddToCalendarLinks } from "@/lib/calendarLinks";

type ChildTicket = { name: string; ticketToken: string | null };

function visitPayload(orgSlug: string, eventSlug: string) {
  const visit = readVisitSource(visitKey(orgSlug, eventSlug));
  return visit ? { visit } : {};
}

async function postRsvp(body: unknown) {
  const res = await fetch("/api/rsvp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  let data: { ok?: boolean; error?: string; data?: { ticketToken?: string; status?: RsvpStatus; emailDelayed?: boolean; children?: ChildTicket[] } } = {};
  try {
    data = (await res.json()) as {
      ok?: boolean;
      error?: string;
      data?: { ticketToken?: string; status?: RsvpStatus; emailDelayed?: boolean; children?: ChildTicket[] };
    };
  } catch {
    /* empty */
  }
  if (res.status === 429) {
    return {
      ok: false as const,
      error: data.error ?? "Too many requests. Try again later.",
    };
  }
  if (!res.ok) {
    return {
      ok: false as const,
      error: data.error ?? "Could not save your RSVP.",
    };
  }
  if (data.ok) {
    return {
      ok: true as const,
      ticketToken: data.data?.ticketToken ?? "",
      status: data.data?.status ?? null,
      emailDelayed: data.data?.emailDelayed === true,
      children: Array.isArray(data.data?.children) ? data.data.children : [],
    };
  }
  return {
    ok: false as const,
    error: data.error ?? "Could not save your RSVP.",
  };
}

function storageKey(params: {
  orgSlug: string;
  eventSlug?: string;
  eventInstanceId?: string;
}) {
  const suffix = params.eventInstanceId
    ? `i:${params.eventInstanceId}`
    : `e:${params.eventSlug ?? ""}`;
  return `yuyu:rsvp:${params.orgSlug}:${suffix}`;
}

function safeJsonParse<T>(v: string | null): T | null {
  if (!v) return null;
  try {
    return JSON.parse(v) as T;
  } catch {
    return null;
  }
}

export function RsvpForm(props: {
  orgSlug: string;
  eventSlug?: string;
  eventInstanceId?: string;
  registrationFields?: RegistrationFieldDefinition[];
  /** Team event settings (docs/TEAMS.md); omit for individual registration. */
  team?: TeamRegistrationConfig | null;
  /** Parents may also register their own children, up to this many (docs/FEATURES.md, "Registering children"); null when off. */
  maxChildren?: number | null;
  /** Lets a containing event page update immediately after this tab saves an RSVP. */
  onRsvpSaved?: (rsvp: { ticketToken: string; status: RsvpStatus | null; teamMode: "create" | "join" | "solo" | null }) => void;
  /**
   * Re-render the surrounding server page after a save, so counts such as
   * "N going" update at once (`/api/rsvp` revalidates the page). This form's
   * confirmation is client state and survives the refresh.
   */
  refreshPageOnSave?: boolean;
  /**
   * Count how this form is used (docs/FEATURES.md, "Registration form"): the
   * event's id, passed only where the page counts visits (a live event page,
   * never an organiser's preview, a team join link or a series date).
   */
  funnelEventId?: string | null;
  /**
   * "Hear about future events from <organisation>" on the confirmation
   * (docs/FOLLOWERS.md); null hides it (previews, team join links, series dates).
   */
  followOffer?: RegistrationFollowOffer | null;
  /**
   * "Add to calendar" on the confirmation (docs/FEATURES.md, "Calendar
   * feeds"), built by the page; shown once a registration is confirmed.
   */
  calendarLinks?: AddToCalendarLinks | null;
  /** The event's title, for the calendar menu's accessible name. */
  calendarTitle?: string;
}) {
  const { orgSlug, eventSlug, eventInstanceId, registrationFields, team, onRsvpSaved, refreshPageOnSave = false } = props;
  // Children: one-off individual events only (never teams or series dates).
  const childrenState = useChildren(!team && !eventInstanceId ? props.maxChildren ?? null : null);
  const [childTickets, setChildTickets] = useState<ChildTicket[]>([]);
  // A guest who ticked children: the answer never says whether they were added.
  const [guestAddedChildren, setGuestAddedChildren] = useState(false);
  const router = useRouter();
  const { data: session, status } = useAuthSession();
  const lsKey = storageKey({ orgSlug, eventSlug, eventInstanceId });
  const [guestEmail, setGuestEmail] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [rsvpStatus, setRsvpStatus] = useState<RsvpStatus | null>(null);
  const [ticketToken, setTicketToken] = useState("");
  const [registeredAs, setRegisteredAs] = useState<"create" | "join" | "solo" | null>(null);
  // Many guests registered for this event in the last hour: their ticket emails are spread out (lib/outbox.ts).
  const [emailDelayed, setEmailDelayed] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const saved = safeJsonParse<{ ticketToken?: string }>(
        window.localStorage.getItem(lsKey),
      );
      setTicketToken(saved?.ticketToken ?? "");
    }, 0);
    return () => window.clearTimeout(timer);
  }, [lsKey]);
  const [pending, startTransition] = useTransition();

  const fields = useMemo(() => registrationFields ?? [], [registrationFields]);
  const questionKeys = useMemo(() => fields.map((field) => field.key), [fields]);
  const funnel = useFormFunnel(eventSlug && !eventInstanceId ? props.funnelEventId : null, questionKeys);
  const questionsState = useRegistrationAnswers(fields);
  const teamState = useTeamRegistration(team);
  const [identity, setIdentity] = useState<{ name?: string; email?: string }>({});
  const formRef = useRef<HTMLDivElement & HTMLFormElement>(null);
  const requireName = !session?.user?.name?.trim();
  const isGuest = !session?.user;
  const problemCount = Object.keys(questionsState.errors).length + Object.values(identity).filter(Boolean).length + teamState.problemCount() + childrenState.problemCount();

  /** Client-side checks first, so each question shows its own message; the server still decides. */
  function checkBeforeSubmit() {
    const firstTeamProblem = teamState.validate();
    const who = identityErrors({ name, email: guestEmail, requireName: isGuest || requireName, requireEmail: isGuest });
    const questionErrors = questionsState.validate();
    setIdentity(who);
    const firstQuestion = fields.find((field) => questionErrors[field.key])?.key;
    const firstChild = childrenState.validate(name.trim() || session?.user?.name || "");
    const first = firstTeamProblem ?? (who.name ? "__name" : who.email ? "__email" : firstQuestion ?? firstChild);
    if (first) {
      // Which questions asked for a fix: their keys only, in form order.
      funnel.blocked([firstTeamProblem, who.name ? "__name" : null, who.email ? "__email" : null, ...fields.filter((field) => questionErrors[field.key]).map((field) => field.key), firstChild]);
      focusQuestion(formRef.current, first);
    }
    return !first;
  }

  function submit() {
    setError(null);
    if (teamState.awaitingLink) return;
    if (!checkBeforeSubmit()) return;
    const teamIntent = teamState.payload();
    startTransition(async () => {
      const res = await postRsvp({
        orgSlug,
        ...(eventInstanceId ? { eventInstanceId } : { eventSlug: eventSlug! }),
        ...(isGuest ? { guestEmail } : {}),
        name,
        answers: questionsState.payload(),
        ...(teamIntent ? { team: teamIntent } : {}),
        ...childrenState.payload(),
        // How this tab's visit began, so the registration is credited to it (docs/FEATURES.md, "Page visits").
        ...(eventSlug && !eventInstanceId ? visitPayload(orgSlug, eventSlug) : {}),
        // Counted as a registration form use only; it changes nothing else (docs/FEATURES.md, "Registration form").
        ...(funnel.tracked() ? { funnel: true } : {}),
      });
      if (!res.ok) setError(res.error);
      else {
        setRegisteredAs(teamIntent?.mode ?? null);
        setEmailDelayed(res.emailDelayed);
        setChildTickets(res.children);
        setGuestAddedChildren(isGuest && childrenState.active.length > 0);
        funnel.registered();
        saveSuccessfulRsvp({ ticketToken: res.ticketToken, status: res.status }, teamIntent?.mode ?? null);
      }
    });
  }

  function saveSuccessfulRsvp(rsvp: { ticketToken: string; status: RsvpStatus | null }, teamMode: "create" | "join" | "solo" | null = null) {
    setTicketToken(rsvp.ticketToken);
    setRsvpStatus(rsvp.status);
    if (rsvp.ticketToken) {
      try {
        window.localStorage.setItem(
          lsKey,
          JSON.stringify({
            ticketToken: rsvp.ticketToken,
            status: rsvp.status,
            registeredAt: new Date().toISOString(),
          }),
        );
      } catch {
        // The confirmed server state remains usable in this open page even if
        // this browser has disabled local storage.
      }
    }
    onRsvpSaved?.({ ...rsvp, teamMode });
    setDone(true);
    if (refreshPageOnSave) router.refresh();
  }

  if (status === "loading") {
    return <p className="text-body-ui text-ink-muted">Loading…</p>;
  }

  if (done && isGuest && !ticketToken) {
    // A guest's ticket goes only to the email address
    // (lib/rsvpPublicResult.ts), and the answer is the same whether the address is
    // new, already registered, or has an account (the embed never sends the
    // session cookie), on any kind of event, so say only where to look.
    return (
      <div role="status" className="flex flex-col items-start gap-3 rounded-lg bg-success-bg p-5 text-success-fg">
        <CheckCircle2 aria-hidden className="yy-success-in size-8" />
        <p className="text-body font-semibold">Check your email.</p>
        {guestAddedChildren ? (
          // The same words for every address: the email says which tickets were issued
          // (an address already registered gets no new children, docs/FEATURES.md).
          <p className="text-body-ui">If you added children, the email says which tickets were issued.</p>
        ) : null}
        {eventSlug && !eventInstanceId ? <AgendaKeepOffer orgSlug={orgSlug} eventSlug={eventSlug} ticketToken={null} /> : null}
        {emailDelayed ? (
          // Many guests registered for this event in the last hour: their
          // ticket emails are spread out (lib/outbox.ts), up to shortly before
          // the event starts. Every address gets this same answer.
          <p className="text-body-ui">
            We’ve emailed the next step to {guestEmail.trim()}. Lots of people are registering right now, so it may take a while to arrive; it will arrive before the event starts. Check your spam folder too.
          </p>
        ) : (
          <p className="text-body-ui">
            We’ve emailed the next step to {guestEmail.trim()}. If it doesn’t arrive in a few minutes, check your spam folder.
          </p>
        )}
        {props.followOffer ? <FollowAfterRegistration offer={props.followOffer} guestEmail={guestEmail} /> : null}
      </div>
    );
  }

  if (done) {
    const href = ticketToken ? `/ticket/${ticketToken}` : null;
    const ticketDownloadUrl = ticketToken ? `/api/ticket/${ticketToken}/download` : null;
    const isConfirmed = rsvpStatus === "CONFIRMED";
    return (
      <div role="status" className="flex flex-col items-start gap-3 rounded-lg bg-success-bg p-5 text-success-fg">
        <CheckCircle2 aria-hidden className="yy-success-in size-8" />
        <p className="text-body font-semibold">
          {isConfirmed
            ? "Registration confirmed. Download and save your ticket now — you’ll need it for check-in."
            : "Registration received. We’ll let you know when its status changes."}
        </p>
        {registeredAs === "create" ? (
          <p className="text-body-ui">
            Your team is registered. Check your email for your team page link, where you manage the team, and the join link to share with your teammates.
          </p>
        ) : registeredAs === "join" && team?.joinTeam ? (
          <p className="text-body-ui">You’re on {team.joinTeam.name}. Your registration follows the team’s status.</p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {isConfirmed && ticketDownloadUrl ? (
            <Button asChild variant="primary" size="sm">
              <a href={ticketDownloadUrl} download>
                <Download aria-hidden className="size-4" />
                Download and save ticket
              </a>
            </Button>
          ) : null}
          {isConfirmed && href ? (
            <Button asChild variant="secondary" size="sm">
              <Link href={href}>View ticket</Link>
            </Button>
          ) : null}
          {isConfirmed && props.calendarLinks ? (
            <AddToCalendarMenu links={props.calendarLinks} eventTitle={props.calendarTitle ?? "this event"} size="sm" align="start" />
          ) : null}
        </div>
        {eventSlug && !eventInstanceId ? <AgendaKeepOffer orgSlug={orgSlug} eventSlug={eventSlug} ticketToken={ticketToken || null} /> : null}
        {childTickets.length > 0 ? (
          <ul className="flex w-full flex-col gap-2" aria-label="Your children's tickets">
            {childTickets.map((child, index) => (
              <li key={`${index}-${child.name}`} className="flex items-center justify-between gap-3 rounded-lg bg-canvas p-3 text-ink">
                <span className="min-w-0 break-words font-semibold">{child.name}</span>
                {child.ticketToken ? (
                  <Link href={`/ticket/${child.ticketToken}`} className="shrink-0 text-sm font-semibold underline underline-offset-4">
                    View ticket<span className="sr-only"> for {child.name}</span>
                  </Link>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        {props.followOffer ? <FollowAfterRegistration offer={props.followOffer} guestEmail={isGuest ? guestEmail : undefined} /> : null}
      </div>
    );
  }

  const questions = <RegistrationQuestions controller={questionsState} />;
  const teamFields = <TeamRegistrationFields controller={teamState} />;
  const problems = problemCount > 0 ? (
    <Callout tone="danger" role="alert">
      {problemCount === 1 ? "One answer needs a quick fix before you can register." : `${problemCount} answers need a quick fix before you can register.`}
    </Callout>
  ) : null;

  // "Join with a link" without a link: only the explanation, nothing to
  // submit. The team choice stays in the same element either way, so moving
  // between the options with the arrow keys never remounts the radio group
  // (which would drop keyboard focus out of it).
  const awaitingLink = teamState.awaitingLink;
  const childCount = childrenState.active.length;
  const childrenNote = childrenState.max != null ? <ChildrenNote max={childrenState.max} /> : null;
  const registerLabel = childCount > 0 ? `Register me and ${childCount === 1 ? "1 child" : `${childCount} children`}` : "Register";

  if (session?.user) {
    return (
      <div ref={formRef} className="flex flex-col gap-3.5" {...funnel.rootProps}>
        {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
        {problems}
        {teamFields}
        {awaitingLink ? null : (
          <>
            {childrenNote}
            <div data-question-key="__name">
              <Field label="Name" optional={!requireName} required={requireName} error={identity.name} helperText={!requireName ? `Leave blank to use ${session.user.name}.` : undefined}>
                <Input
                  name="name"
                  autoComplete="name"
                  value={name}
                  placeholder={session.user.name ?? ""}
                  onChange={(event) => {
                    setName(event.target.value);
                    if (identity.name && event.target.value.trim()) setIdentity((current) => ({ ...current, name: undefined }));
                  }}
                  maxLength={200}
                />
              </Field>
            </div>
            {questions}
            <ChildrenFields controller={childrenState} />
            <Button variant="accent" size="lg" fullWidth loading={pending} loadingLabel="Registering…" onClick={submit}>
              {registerLabel}
            </Button>
          </>
        )}
      </div>
    );
  }

  return (
    <form
      ref={formRef}
      noValidate
      className="flex flex-col gap-3.5"
      {...funnel.rootProps}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
      {problems}
      {teamFields}
      {awaitingLink ? null : (
        <>
          {childrenNote}
          <p className="text-body-ui text-ink-muted">Register with your email</p>
          <div data-question-key="__name">
            <Field label="Name" required error={identity.name}>
              <Input
                name="name"
                autoComplete="name"
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  if (identity.name && event.target.value.trim()) setIdentity((current) => ({ ...current, name: undefined }));
                }}
                maxLength={200}
              />
            </Field>
          </div>
          <div data-question-key="__email">
            <Field label="Email" required error={identity.email} helperText="We’ll send your ticket here.">
              <Input
                name="guestEmail"
                type="email"
                autoComplete="email"
                value={guestEmail}
                onChange={(event) => {
                  setGuestEmail(event.target.value);
                  if (identity.email) {
                    const recheck = identityErrors({ name, email: event.target.value, requireName: false, requireEmail: true }).email;
                    setIdentity((current) => ({ ...current, email: recheck }));
                  }
                }}
              />
            </Field>
          </div>
          {questions}
          <ChildrenFields controller={childrenState} />
          <Button variant="accent" size="lg" fullWidth type="submit" loading={pending} loadingLabel="Registering…">
            {registerLabel}
          </Button>
        </>
      )}
    </form>
  );
}
