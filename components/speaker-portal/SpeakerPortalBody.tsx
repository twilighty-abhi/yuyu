import type { SpeakerPortalView } from "@/lib/core/speakerPortalPublic";
import { formatDayLong, formatTimeRange } from "@/lib/format/datetime";
import { formatDueOn } from "@/lib/sponsorPortal";
import { safeTimeZone } from "@/lib/timeZone";
import { accentStyle } from "@/lib/theme/accent";
import { Callout, Card, CardHeader, Chip } from "@/components/ui/display";
import { ShareKitPanel } from "@/components/share-kit/ShareKitPanel";
import type { PortalCredential } from "./credential";
import { SpeakerProfileForm } from "./SpeakerProfileForm";
import { SpeakerQuestionsForm } from "./SpeakerQuestionsForm";
import { SpeakerSessionItem } from "./SpeakerSessionItem";

/**
 * The speaker portal (docs/SPEAKER_PORTAL.md), shared by `/speaker/{token}`
 * and Account → Speaking: one speaker's own profile, sessions, slides,
 * private questions, ticket state and share kit. Never other speakers,
 * guests or a ticket link.
 */
export function SpeakerPortalBody({ view, credential, viaAccount }: { view: SpeakerPortalView; credential: PortalCredential; viaAccount: boolean }) {
  const timeZone = safeTimeZone(view.timezone);
  const start = new Date(view.eventStart);
  const end = new Date(view.eventEnd);
  const when = `${formatDayLong(start, timeZone)} · ${formatTimeRange(start, end, timeZone)}`;
  const closesOn = formatDueOn(view.closesAt.slice(0, 10));
  const confirmed = view.sessions.filter((session) => session.confirmedAt).length;
  return (
    <div style={accentStyle(view.accentColor)} className="yy-accent-scope mx-auto flex w-full max-w-[720px] flex-col gap-6 py-2 sm:py-6">
      <header className="flex flex-col gap-1.5">
        <p className="text-overline text-ink-muted">{view.organisationName} · Speaker portal</p>
        <h1 className="text-h1 wrap-anywhere text-ink">{view.profile.name} at {view.eventTitle}</h1>
        <p className="text-body-ui text-ink-secondary">{when}</p>
        <p className="text-body-ui text-ink-secondary">
          {viaAccount
            ? `This page is for ${view.profile.name}, the speaker. It works until ${closesOn}.`
            : `Hello ${view.profile.name}. This private page is for you as a speaker. Keep the link to yourself: anyone with it can change your profile. It works until ${closesOn}.`}
        </p>
      </header>

      <Card as="section" aria-labelledby="portal-sessions-title">
        <CardHeader
          title={<span id="portal-sessions-title">Your sessions</span>}
          description={view.sessions.length > 0 ? `${confirmed} of ${view.sessions.length} confirmed.` : "The organisers have not placed you in a session yet."}
        />
        {view.ticket ? (
          <Callout tone="success" className="mb-4" title="You have a speaker ticket">
            It was emailed to you; show it at check-in. It does not take a guest place.{view.ticket.checkedIn ? " You have checked in." : ""}
          </Callout>
        ) : null}
        {view.sessions.length > 0 ? (
          <ul className="flex flex-col gap-3">
            {view.sessions.map((session) => (
              <li key={session.id}>
                <SpeakerSessionItem credential={credential} session={session} timeZone={timeZone} canConfirm={view.canConfirm} ticketsOnConfirm={view.ticketsOnConfirm} hasTicket={view.ticket !== null} />
              </li>
            ))}
          </ul>
        ) : null}
      </Card>

      <Card as="section" aria-labelledby="portal-profile-title">
        <CardHeader
          title={<span id="portal-profile-title">Your speaker profile</span>}
          description={view.editsLive ? "Changes you save here appear on the event page straight away." : "Changes you send here are checked by the organisers before they appear on the event page."}
          action={view.profileComplete ? <Chip size="sm" tone="success">Complete</Chip> : <Chip size="sm" tone="warning">Add a headline, bio and photo</Chip>}
        />
        {!view.published ? <Callout tone="info" className="mb-4">The organisers have not shown your profile on the event page yet.</Callout> : null}
        {view.lastDecision?.status === "REJECTED" ? (
          <Callout tone="warning" title="The organisers did not accept your last change" className="mb-4">
            {view.lastDecision.note || "They did not leave a note. You can send a new change."}
          </Callout>
        ) : null}
        <SpeakerProfileForm credential={credential} live={view.profile} pending={view.pending} editsLive={view.editsLive} />
      </Card>

      {view.questions.length > 0 ? (
        <Card as="section" aria-labelledby="portal-questions-title">
          <CardHeader title={<span id="portal-questions-title">Questions from the organisers</span>} description="Only the organisers see your answers. They are never shown on the event page." />
          <SpeakerQuestionsForm credential={credential} questions={view.questions} answers={view.answers} />
        </Card>
      ) : null}

      <Card as="section" aria-labelledby="portal-share-title">
        <CardHeader
          title={<span id="portal-share-title">Share kit</span>}
          description={view.shareKit ? "A ready-made image, post and link to tell people about your session." : "Your share kit appears here once the organisers publish your profile and turn on share kits."}
        />
        {view.shareKit ? <ShareKitPanel imagePath={view.shareKit.imagePath} imageAlt={`I’m speaking at ${view.eventTitle}: ${view.profile.name}`} postText={view.shareKit.postText} link={view.shareKit.link} /> : null}
      </Card>
    </div>
  );
}
