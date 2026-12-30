import { notFound, redirect } from "next/navigation";
import { passViewTokenForTicket } from "@/lib/core/groupPasses";
import { passViewPath } from "@/lib/passTokens";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import { DotFace } from "@/components/brand/DotFace";
import { ArrowLeft, ArrowUpRight, BadgeCheck, Check, MessageSquare, Users, Video } from "lucide-react";
import { prisma } from "@/lib/db";
import { TicketQrPanel } from "@/components/ticket/TicketQrPanel";
import { CancelRsvpButton } from "@/components/ticket/CancelRsvpButton";
import { TicketDownloadButton } from "@/components/ticket/TicketDownloadButton";
import { TicketStatusStorageSync } from "@/components/ticket/TicketStatusStorageSync";
import { HideAfterLiveCheckIn, LiveCheckedInChip, LiveTicketCard, LiveTicketProvider } from "@/components/ticket/LiveTicket";
import { findTicketCheckIn, ticketCheckedInAt } from "@/lib/ticketCheckInState";
import { safeTimeZone } from "@/lib/timeZone";
import { safeHttpUrl } from "@/lib/safeHttpUrl";
import { onlineMeetingUrl, ticketJoinUrl } from "@/lib/onlineJoinLink";
import type { CalendarEvent } from "@/lib/calendarInvite";
import { addToCalendarLinks } from "@/lib/calendarLinks";
import { ticketCalendarPath } from "@/lib/calendarPaths";
import { AddToCalendarMenu } from "@/components/calendar/AddToCalendarMenu";
import { accentStyle, INK_ACCENT } from "@/lib/theme/accent";
import { formatDayShort, formatTime, formatTimeZoneName } from "@/lib/format/datetime";
import { Button } from "@/components/ui/button";
import { Callout, Chip, type ChipTone } from "@/components/ui/display";
import { RegistrationMode, SoloPolicy } from "@prisma/client";
import { auth } from "@/lib/auth";
import {
  listSeekersForSeeker,
  listTeamsLookingForMembers,
  loadMemberTeamView,
  loadSeekerView,
  type TicketHolder,
} from "@/lib/core/teams";
import { TicketSeekerPanel, TicketTeamCard } from "@/components/team/TicketTeamSection";
import { TicketSubmissionCard, type TicketSubmissionMode } from "@/components/submission/TicketSubmissionCard";
import { TicketJoinTeamForm } from "@/components/team/JoinTeamWithRegistration";
import { WalletPassButtons } from "@/components/ticket/WalletPassButtons";
import { getWalletAvailability } from "@/lib/wallet/settings";
import { ticketWalletEligible } from "@/lib/wallet/source";
import { TicketShareKit } from "@/components/share-kit/TicketShareKit";
import { getRequestOrigin } from "@/lib/publicUrl";
import { shareDateLine } from "@/lib/shareKitData";
import { attendeeShareLink, sharePostText } from "@/lib/shareKits";
import { takesOnlineRegistration } from "@/lib/walkInRules";
import { AgendaPanel } from "@/components/agenda/AgendaPanel";
import { loadAgendaView } from "@/lib/core/agenda";
import { loadTicketShifts } from "@/lib/core/crewShifts";
import { TicketCrewShifts } from "@/components/ticket/TicketCrewShifts";
import { holderIdentity, loadTicketSponsorLeads, ticketCanShare } from "@/lib/core/sponsorLeads";
import { maskLeadEmail } from "@/lib/sponsorLeads";
import { TicketSponsorShares } from "@/components/sponsor-leads/TicketSponsorShares";
import { TicketPushCard } from "@/components/push/TicketPushCard";
import { ticketPushOffer } from "@/lib/core/push";
import { enabledPushPlatforms } from "@/lib/push/appSettings";

type Props = {
  params: Promise<{ token: string }>;
};

export const dynamic = "force-dynamic";

function validToken(value: string | undefined) {
  const token = value?.trim() ?? "";
  return /^[A-Za-z0-9_-]{8,128}$/.test(token) ? token : null;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { token } = await params;
  const safeToken = validToken(token);
  if (!safeToken) return { title: "Your Ticket", robots: { index: false, follow: false }, referrer: "no-referrer" };
  const rsvp = await prisma.rSVP.findUnique({
    where: { checkInToken: safeToken },
    select: {
      event: { select: { title: true } },
      eventInstance: { select: { series: { select: { title: true } } } },
    },
  });
  const title = rsvp?.event?.title ?? rsvp?.eventInstance?.series?.title;
  return {
    title: title ? `Ticket · ${title}` : "Your Ticket",
    robots: { index: false, follow: false },
    referrer: "no-referrer",
  };
}

function displayName(r: {
  user: { name: string | null } | null;
  guestName?: string | null;
  guestEmail: string | null;
}) {
  const n = r.user?.name?.trim();
  if (n) return n;
  const gn = r.guestName?.trim();
  if (gn) return gn;
  if (r.guestEmail) return r.guestEmail.split("@")[0] ?? "Guest";
  return "Guest";
}

function statusLabel(status: string) {
  switch (status) {
    case "CONFIRMED":
      return { label: "Confirmed", tone: "success" as ChipTone };
    case "WAITLISTED":
      return { label: "Waitlisted", tone: "warning" as ChipTone };
    case "PENDING_APPROVAL":
      return { label: "Pending approval", tone: "warning" as ChipTone };
    case "REJECTED":
      return { label: "Rejected", tone: "danger" as ChipTone };
    default:
      return { label: status, tone: "neutral" as ChipTone };
  }
}

export default async function TicketPage({ params }: Props) {
  const { token } = await params;
  const safeToken = validToken(token);
  if (!safeToken) notFound();

  // A registration made with an event-group pass lives on its pass page,
  // whose QR works at every event in the group (docs/EVENT_GROUPS.md). The
  // pass page never shows the booking's manage link.
  const passViewToken = await passViewTokenForTicket(safeToken);
  if (passViewToken) redirect(passViewPath(passViewToken));

  const rsvp = await prisma.rSVP.findUnique({
    where: { checkInToken: safeToken },
    include: {
      user: { select: { name: true, email: true } },
      sponsor: { select: { name: true } },
      // A parent's children registered with them (docs/FEATURES.md, "Registering children"): cancelling this ticket cancels theirs too.
      childRsvps: { where: { status: { not: "REJECTED" } }, select: { guestName: true }, orderBy: { attendeeKey: "asc" } },
      event: {
        select: {
          title: true,
          startDateTime: true,
          endDateTime: true,
          timezone: true,
          location: true,
          mapLinkUrl: true,
          isOnline: true,
          slug: true,
          organisationId: true,
          registrationMode: true,
          soloPolicy: true,
          status: true,
          dailyCheckIn: true,
          privacyType: true,
          submissionsEnabled: true,
          feedbackForm: { select: { isOpen: true } },
          page: { select: { accentColor: true, isPublished: true, shareKitsEnabled: true } },
          eventGroupId: true,
          entryMode: true,
          organisation: { select: { slug: true, name: true, walletPassesEnabled: true } },
        },
      },
      eventInstance: {
        select: {
          startDateTime: true,
          endDateTime: true,
          series: {
            select: {
              title: true,
              timezone: true,
              status: true,
              organisation: { select: { slug: true, name: true, walletPassesEnabled: true } },
            },
          },
        },
      },
    },
  });

  if (!rsvp) notFound();

  let orgName: string;
  let orgSlug: string;
  let eventSlug: string | null = null;
  let title: string;
  let start: Date;
  let timeZone: string;
  let location: string | null = null;
  let mapHref: string | null = null;
  // Online events (docs/FEATURES.md, "Joining an online event"): the meeting
  // link is a "Join online event" button for a confirmed guest only.
  let isOnline = false;
  let joinUrl: string | null = null;
  let joinLinkPending = false;
  let accent: string | null | undefined;
  let calendarEvent: CalendarEvent;

  if (rsvp.eventId && rsvp.event) {
    const ev = rsvp.event;
    orgName = ev.organisation.name;
    orgSlug = ev.organisation.slug;
    eventSlug = ev.slug;
    title = ev.title;
    start = ev.startDateTime;
    timeZone = safeTimeZone(ev.timezone);
    isOnline = ev.isOnline;
    if (ev.isOnline) {
      const meetingUrl = onlineMeetingUrl(ev);
      joinUrl = ticketJoinUrl({ registrationStatus: rsvp.status, event: ev });
      // Waitlisted and pending guests learn the link comes with confirmation; nobody else sees it.
      joinLinkPending = meetingUrl !== null && (rsvp.status === "WAITLISTED" || rsvp.status === "PENDING_APPROVAL");
      // An older online event may hold plain text rather than a link: only a confirmed guest sees it.
      location = rsvp.status === "CONFIRMED" && !meetingUrl && ev.location.trim() ? ev.location.trim() : "Online event";
    } else {
      location = ev.location || null;
      mapHref = safeHttpUrl(ev.mapLinkUrl);
    }
    accent = ev.page?.accentColor;
    calendarEvent = {
      title: ev.title,
      startDateTime: ev.startDateTime,
      endDateTime: ev.endDateTime,
      timezone: ev.timezone,
      location: ev.location,
    };
  } else if (rsvp.eventInstanceId && rsvp.eventInstance) {
    const inst = rsvp.eventInstance;
    orgName = inst.series.organisation.name;
    orgSlug = inst.series.organisation.slug;
    title = inst.series.title;
    start = inst.startDateTime;
    timeZone = safeTimeZone(inst.series.timezone);
    accent = INK_ACCENT;
    calendarEvent = {
      title: inst.series.title,
      startDateTime: inst.startDateTime,
      endDateTime: inst.endDateTime,
      timezone: inst.series.timezone,
    };
  } else {
    notFound();
  }

  const status = statusLabel(rsvp.status);
  // Per-day check-in events (docs/DAILY_CHECK_IN.md) show today's entry; others the single check-in.
  const live = await findTicketCheckIn(rsvp.checkInToken);
  const liveCheckedInAt = live ? ticketCheckedInAt(live) : rsvp.checkedInAt;
  const isCheckedIn = Boolean(liveCheckedInAt);

  const confirmed = rsvp.status === "CONFIRMED";
  // Wallet passes (docs/WALLET_PASSES.md): the same rule as the wallet routes.
  const walletAvailability = ticketWalletEligible(rsvp) ? await getWalletAvailability() : null;
  // Crew tickets (docs/CREW.md) are issued and removed by the organisers: no
  // self-cancel (the server refuses it too) and no team joining.
  const isCrew = rsvp.isCrew;
  // A sponsor staff pass (docs/SPONSOR_PORTAL.md) is issued and removed by its
  // sponsor or the organisers: no self-cancel, team or project either.
  const staffSponsor = rsvp.sponsor?.name ?? null;
  // A speaker ticket (docs/SPEAKER_PORTAL.md) is issued and removed by the organisers.
  const speakerTicket = rsvp.speakerId !== null;
  const issued = isCrew || staffSponsor !== null || speakerTicket;
  const name = displayName(rsvp);
  const eventPageHref = eventSlug ? `/${orgSlug}/${eventSlug}` : `/${orgSlug}`;

  // Team section (docs/TEAMS.md). The ticket token identifies a member for
  // viewing their team and for their own leave and seeker actions only; it
  // never grants team management. Like cancellation, an account-owned
  // registration needs that account signed in before anything can change,
  // and the private seeker lists are only shown to someone who can act.
  const teamEvent = rsvp.event?.registrationMode === RegistrationMode.TEAM && rsvp.eventId && !issued ? rsvp.event : null;
  // Same publication rule as the submission pages themselves (loadEntrantSubmission).
  // Crew tickets (docs/CREW.md) never enter a project.
  const submissionsEvent =
    !issued && rsvp.event?.submissionsEnabled && rsvp.event.status === "PUBLISHED" && rsvp.event.page?.isPublished && rsvp.eventId
      ? rsvp.event
      : null;
  // Volunteer shifts (docs/VOLUNTEER_SHIFTS.md): a confirmed crew ticket shows My shifts.
  const crewShifts = isCrew && confirmed && rsvp.eventId ? await loadTicketShifts(rsvp.id) : null;
  // Push notifications (docs/PUSH_NOTIFICATIONS.md): a guest without an
  // account turns them on here; an account's ticket points to its settings.
  const pushOffer = rsvp.userId ? null : await ticketPushOffer(rsvp.checkInToken);
  // The hint names the app only when a phone channel (Android or iOS) is on.
  const accountPushPlatforms = rsvp.userId && rsvp.status !== "REJECTED" ? await enabledPushPlatforms() : [];
  const accountPush = accountPushPlatforms.length > 0;
  const accountPushApp = accountPushPlatforms.some((platform) => platform === "android" || platform === "ios");
  const session = teamEvent || submissionsEvent || crewShifts ? await auth() : null;
  const viewerId = session?.user?.id ?? null;
  let teamSection: ReactNode = null;
  if (teamEvent && rsvp.eventId) {
    const canAct = !rsvp.userId || rsvp.userId === viewerId;
    const holder: TicketHolder = {
      rsvpId: rsvp.id,
      eventId: rsvp.eventId,
      organisationId: teamEvent.organisationId,
      userId: rsvp.userId,
      teamId: rsvp.teamId,
    };
    if (rsvp.teamId) {
      const team = await loadMemberTeamView(holder);
      if (team) {
        teamSection = (
          <TicketTeamCard
            ticketToken={rsvp.checkInToken}
            team={team}
            manageHref={team.isLeader && rsvp.userId && rsvp.userId === viewerId ? `/account/teams/${rsvp.teamId}` : null}
            canLeave={canAct && !isCheckedIn && rsvp.status !== "REJECTED"}
            eventPageHref={eventPageHref}
          />
        );
      }
    } else if (rsvp.status !== "REJECTED" && !canAct) {
      teamSection = <Callout tone="info">Sign in to the account you registered with to join or find a team.</Callout>;
    } else if (rsvp.status !== "REJECTED") {
      // A solo registrant can join a team with its join link (and, on
      // SOLO_WITH_MATCHING events, list themselves as looking for a team).
      const joinForm = teamEvent.endDateTime > new Date() ? <TicketJoinTeamForm ticketToken={rsvp.checkInToken} /> : null;
      teamSection = joinForm;
      if (teamEvent.soloPolicy === SoloPolicy.SOLO_WITH_MATCHING) {
        const [seekerView, seekers, teams] = await Promise.all([
          loadSeekerView(holder),
          listSeekersForSeeker(holder),
          listTeamsLookingForMembers(holder),
        ]);
        if (seekerView) {
          teamSection = (
            <>
              <TicketSeekerPanel
                ticketToken={rsvp.checkInToken}
                profile={seekerView.profile}
                invites={seekerView.invites}
                requests={seekerView.requests}
                seekers={seekers}
                teams={teams}
              />
              {joinForm}
            </>
          );
        }
      }
    }
  }

  // Hackathon submissions (docs/HACKATHON.md). The ticket token never edits a
  // project: a signed-in owner opens their account submission page, and a
  // solo guest registration can only have its submission link emailed to the
  // registration's own address.
  let submissionSection: ReactNode = null;
  if (submissionsEvent && rsvp.eventId && rsvp.status !== "REJECTED") {
    const ownsAccount = Boolean(rsvp.userId && rsvp.userId === viewerId);
    const mode: TicketSubmissionMode = ownsAccount
      ? { kind: "account", href: `/account/submissions/${encodeURIComponent(rsvp.eventId)}`, isTeam: Boolean(rsvp.teamId) }
      : rsvp.teamId
        ? { kind: "team-info" }
        : rsvp.userId
          ? { kind: "sign-in" }
          : confirmed
            ? { kind: "email" }
            : { kind: "not-confirmed" };
    submissionSection = <TicketSubmissionCard ticketToken={rsvp.checkInToken} mode={mode} />;
  } else if (
    !issued &&
    rsvp.event?.submissionsEnabled &&
    (rsvp.event.status === "DRAFT" || rsvp.event.status === "HIDDEN") &&
    rsvp.status !== "REJECTED"
  ) {
    // Submissions are on but the event isn't live: say why there is no form
    // yet instead of nothing (the submission pages themselves stay 404).
    submissionSection = <TicketSubmissionCard ticketToken={rsvp.checkInToken} mode={{ kind: "not-live", offline: rsvp.event.status === "HIDDEN" }} />;
  }

  // The guest's personal feedback link: their ticket token opens the form even
  // for an invite-only event and issues the certificate without an address.
  const feedbackHref = confirmed && rsvp.event?.status === "PUBLISHED" && rsvp.event.feedbackForm?.isOpen && eventSlug
    ? `/${encodeURIComponent(orgSlug)}/${encodeURIComponent(eventSlug)}/feedback?t=${encodeURIComponent(rsvp.checkInToken)}`
    : null;

  // "Share that you're going" (docs/FEATURES.md, "Share kits"): confirmed
  // guests of a public, published event whose organiser left kits on. The
  // image and link never carry the ticket token's QR code or the guest's
  // identity; the image route finds the registration by token and is private.
  let shareKit: ReactNode = null;
  if (confirmed && rsvp.event && eventSlug && rsvp.event.status === "PUBLISHED" && rsvp.event.page?.isPublished && rsvp.event.page.shareKitsEnabled && rsvp.event.privacyType !== "INVITE_ONLY") {
    const link = attendeeShareLink(await getRequestOrigin(), orgSlug, eventSlug);
    const dateLine = shareDateLine(rsvp.event.startDateTime, rsvp.event.endDateTime, rsvp.event.timezone);
    shareKit = (
      <TicketShareKit
        imagePath={`/api/ticket/${encodeURIComponent(rsvp.checkInToken)}/share-card`}
        eventTitle={title}
        postText={sharePostText({ kind: "attendee", eventTitle: title, dateLine, link, takesRegistration: takesOnlineRegistration(rsvp.event) })}
        link={link}
        // Only a name the guest gave; never one made from their email address.
        guestName={rsvp.user?.name?.trim() || rsvp.guestName?.trim() || null}
      />
    );
  }

  // "My agenda" (docs/FEATURES.md, "Personal agenda"): any registration that
  // isn't declined, for a live event with personal agendas turned on and a
  // published programme (loadAgendaView answers closed otherwise). The ticket
  // token is the holder's proof here, as it is for the ticket itself.
  const agenda = rsvp.eventId && rsvp.event && eventSlug && rsvp.status !== "REJECTED" ? await loadAgendaView({ rsvpId: rsvp.id, eventId: rsvp.eventId }) : null;
  const agendaSection =
    agenda?.open && agenda.programme.length > 0 && rsvp.eventId && eventSlug ? (
      <AgendaPanel
        holder={{ kind: "ticket", ticketToken: rsvp.checkInToken }}
        orgSlug={orgSlug}
        eventSlug={eventSlug}
        eventId={rsvp.eventId}
        timeZone={timeZone}
        programme={agenda.programme}
        initialStarredIds={agenda.starredIds}
        offerLocalStars
      />
    ) : null;

  // "Share with sponsors" (docs/SPONSOR_PORTAL.md, "Leads"): the event's
  // sponsors that take details, and what this registration shared. The
  // guest starts every share here or at the sponsor's booth page; the ticket
  // itself is never scanned for leads. An account's ticket shares only with
  // that account signed in; withdrawing is always offered.
  let sponsorSection: ReactNode = null;
  const sponsorLeads = rsvp.eventId && rsvp.event && rsvp.status !== "REJECTED" ? await loadTicketSponsorLeads({ id: rsvp.id, eventId: rsvp.eventId }) : null;
  // A ticket that can never share (waitlisted, a child's) shows the section only to withdraw an earlier share.
  if (sponsorLeads && rsvp.event && (ticketCanShare(rsvp) || sponsorLeads.leads.length > 0)) {
    const identity = holderIdentity(rsvp);
    const leadViewerId = rsvp.userId ? (session ?? (await auth()))?.user?.id ?? null : null;
    const blockedReason = !ticketCanShare(rsvp) || !identity.email
      ? "This ticket can't be used to share details with sponsors."
      : rsvp.userId && rsvp.userId !== leadViewerId
        ? "Sign in to the account you registered with to share your details."
        : null;
    // A staff pass never shares with its own sponsor.
    const sponsors = sponsorLeads.sponsors.filter((sponsor) => sponsor.id !== rsvp.sponsorId);
    if (sponsors.length > 0 || sponsorLeads.leads.length > 0) {
      sponsorSection = (
        <TicketSponsorShares
          ticketToken={rsvp.checkInToken}
          organiserName={orgName}
          holder={{ name: identity.name, email: identity.email ? maskLeadEmail(identity.email) : null }}
          open={sponsorLeads.open}
          blockedReason={blockedReason}
          sponsors={sponsors}
          leads={sponsorLeads.leads}
        />
      );
    }
  }

  const ticketMain = (
    <>
      <header className="bg-accent px-6 py-5 text-on-accent">
        <p className="text-sm font-semibold opacity-90">{orgName}</p>
        <h1 className="mt-1 wrap-anywhere font-display text-[26px] font-extrabold leading-tight tracking-[-0.02em] text-on-accent">{title}</h1>
      </header>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 px-6 py-5">
        <div>
          <dt className="text-overline text-ink-muted">Date</dt>
          <dd className="text-[15px] font-bold text-ink">{formatDayShort(start, timeZone)}</dd>
        </div>
        <div>
          <dt className="text-overline text-ink-muted">Time</dt>
          <dd className="text-[15px] font-bold text-ink">{formatTime(start, timeZone)} {formatTimeZoneName(start, timeZone)}</dd>
        </div>
        {location ? (
          <div className="col-span-2">
            <dt className="text-overline text-ink-muted">{isOnline ? "Where" : "Venue"}</dt>
            <dd className="wrap-anywhere text-[15px] font-bold text-ink">
              {mapHref ? (
                <a
                  href={mapHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline-offset-4 decoration-accent hover:underline focus-visible:underline"
                >
                  {location}
                  <ArrowUpRight aria-hidden className="ml-0.5 inline-block size-4 align-[-2px] text-ink-muted" />
                  <span className="sr-only"> (opens in a new tab)</span>
                </a>
              ) : (
                location
              )}
            </dd>
          </div>
        ) : null}
        <div className="col-span-2">
          <dt className="text-overline text-ink-muted">Guest</dt>
          <dd className="wrap-anywhere text-[15px] font-bold text-ink">{name}</dd>
        </div>
      </dl>
    </>
  );

  return (
    <LiveTicketProvider
      token={rsvp.checkInToken}
      initialCheckedIn={isCheckedIn}
      initialCheckedInAt={liveCheckedInAt?.toISOString() ?? null}
      enabled={confirmed && !isCheckedIn}
    >
      <TicketStatusStorageSync checkInToken={rsvp.checkInToken} status={rsvp.status} />
      <div style={accentStyle(accent)} className="yy-accent-scope mx-auto flex w-full max-w-[400px] flex-col gap-4 py-2 sm:py-6">
        <div className="flex items-center justify-between gap-3">
          <Link href={eventPageHref} className="inline-flex min-h-10 items-center gap-1.5 text-[15px] font-semibold text-ink-secondary hover:text-ink">
            <ArrowLeft aria-hidden className="size-4" />
            Event page
          </Link>
          <div className="flex flex-wrap justify-end gap-1.5">
            {isCheckedIn ? <Chip tone="success" icon={<Check />}>Checked in</Chip> : <LiveCheckedInChip />}
            {isCrew ? <Chip tone="ink" icon={<Users />}>Crew</Chip> : null}
            {staffSponsor ? <Chip tone="ink" icon={<BadgeCheck />}>Staff · {staffSponsor}</Chip> : null}
            {speakerTicket ? <Chip tone="ink" icon={<BadgeCheck />}>Speaker</Chip> : null}
            <Chip tone={status.tone} icon={confirmed ? <Check /> : undefined}>{status.label}</Chip>
          </div>
        </div>
        {confirmed ? (
          <div className="flex items-center gap-4">
            <DotFace mood="cheering" size={64} />
            <p className="text-display-m wrap-anywhere text-ink">You&apos;re in, {name}!</p>
          </div>
        ) : rsvp.status === "WAITLISTED" ? (
          <DotFace mood="waiting" size={64} />
        ) : null}

        {confirmed ? (
          // Once checked in, the QR is never rendered again: the card shows its torn, checked-in state.
          <LiveTicketCard main={ticketMain} stub={isCheckedIn ? null : <TicketQrPanel token={rsvp.scanCode} />} timeZone={timeZone} />
        ) : (
          <article className="overflow-hidden rounded-xl border border-line bg-canvas shadow-raised">
            {ticketMain}
            <div className="px-6 pb-6">
              <Callout tone={rsvp.status === "REJECTED" ? "danger" : "info"}>
                {joinLinkPending
                  ? "The joining link and a scannable ticket will be available here after this registration is confirmed."
                  : "A scannable ticket will be available after this registration is confirmed."}
              </Callout>
            </div>
          </article>
        )}

        {joinUrl ? (
          <Button asChild variant="primary" size="lg" fullWidth>
            <a href={joinUrl} target="_blank" rel="noopener noreferrer">
              <Video aria-hidden className="size-[18px]" />
              Join online event
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
          </Button>
        ) : null}

        {confirmed ? (
          // Stacked: side by side, the large labels don't fit the 400px ticket column on a phone.
          <div className="grid grid-cols-1 gap-3">
            {/* Google, Outlook or an .ics file. The Google and Outlook links and the downloaded file never carry this ticket's link (lib/calendarLinks.ts); the .ics download address itself is the ticket-token route, private like the ticket. */}
            <AddToCalendarMenu links={addToCalendarLinks(calendarEvent, ticketCalendarPath(rsvp.checkInToken))} eventTitle={title} variant={joinUrl ? "secondary" : "primary"} size="lg" fullWidth />
            <TicketDownloadButton downloadUrl={`/api/ticket/${rsvp.checkInToken}/download`} />
          </div>
        ) : null}

        {walletAvailability ? (
          rsvp.event?.dailyCheckIn ? (
            <WalletPassButtons basePath={`/api/ticket/${rsvp.checkInToken}`} availability={walletAvailability} label={`your ticket for ${title}`} />
          ) : (
            <HideAfterLiveCheckIn>
              <WalletPassButtons basePath={`/api/ticket/${rsvp.checkInToken}`} availability={walletAvailability} label={`your ticket for ${title}`} />
            </HideAfterLiveCheckIn>
          )
        ) : null}

        {pushOffer ? <TicketPushCard ticketToken={rsvp.checkInToken} publicKey={pushOffer.publicKey} /> : null}
        {accountPush ? (
          <p className="text-caption text-ink-muted">
            Want a notification when this changes? Turn on notifications in{" "}
            <Link href="/account/notifications" className="underline underline-offset-4">Account → Notifications</Link>
            {accountPushApp ? " or in the Yuyu app" : ""}.
          </p>
        ) : null}

        {agendaSection}

        {shareKit}

        {sponsorSection}

        {crewShifts ? (
          <TicketCrewShifts ticketToken={rsvp.checkInToken} shifts={crewShifts} canAct={!rsvp.userId || rsvp.userId === viewerId} now={new Date().toISOString()} />
        ) : null}

        {teamSection}

        {submissionSection}

        {feedbackHref ? (
          <Button asChild variant="secondary" size="lg" fullWidth>
            <a href={feedbackHref}>
              <MessageSquare aria-hidden className="size-[18px]" />
              Give feedback
            </a>
          </Button>
        ) : null}

        {!isCheckedIn && rsvp.status !== "REJECTED" && !rsvp.teamId && !issued ? (
          <HideAfterLiveCheckIn>
            <CancelRsvpButton checkInToken={rsvp.checkInToken} eventPageHref={eventPageHref} childNames={rsvp.childRsvps.map((child) => child.guestName ?? "Your child")} />
          </HideAfterLiveCheckIn>
        ) : null}
      </div>
    </LiveTicketProvider>
  );
}
