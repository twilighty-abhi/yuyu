import "server-only";

import { ContentVisibility, RegistrationFieldType, SpeakerRevisionStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { formatDate } from "@/lib/format/datetime";
import { toFieldDefinition } from "@/lib/registrationFields";
import { richTextToPlainText } from "@/lib/richText";
import { speakerAccessStatus, speakerProfileComplete, type SpeakerAccessStatus, type SpeakerProgress } from "@/lib/speakerPortal";

/*
 * Event page · Speakers (docs/SPEAKER_PORTAL.md): what the organiser's
 * speaker portal panel shows. Only for viewers with MANAGE_SPEAKERS (the
 * panel checks `canManageSpeakers` before calling). Never selects a portal
 * token digest into the result (a speaker only says whether the link is on)
 * and never a ticket token.
 */

export type SpeakerSessionRow = {
  id: string;
  title: string;
  start: string;
  end: string;
  track: string;
  published: boolean;
  confirmedAt: string | null;
  slides: { resourceId: string; name: string; size: number; visible: boolean } | null;
};

export type SpeakerAnswerRow = { question: string; answer: string };

export type SpeakerPortalRow = {
  id: string;
  name: string;
  headline: string;
  organisation: string;
  bioHtml: string;
  photoUrl: string | null;
  websiteUrl: string | null;
  linkedinUrl: string | null;
  xUrl: string | null;
  visibility: ContentVisibility;
  email: string | null;
  access: SpeakerAccessStatus;
  invitedAt: string | null;
  lastOpenedAt: string | null;
  progress: SpeakerProgress;
  sessions: SpeakerSessionRow[];
  pending: {
    id: string;
    name: string;
    headline: string;
    organisation: string;
    bioHtml: string;
    photoUrl: string | null;
    websiteUrl: string | null;
    linkedinUrl: string | null;
    xUrl: string | null;
    submittedAt: string;
  } | null;
  answers: SpeakerAnswerRow[];
  /** The speaker's ticket: never its token. */
  ticket: { checkedInAt: string | null; createdAt: string } | null;
};

export type SpeakerPortalSettings = { editsLive: boolean; tickets: boolean };

export type SpeakerQuestionRow = {
  id: string;
  key: string;
  label: string;
  type: RegistrationFieldType;
  required: boolean;
  sortOrder: number;
  options: string[];
  helpText: string;
  placeholder: string;
  settings: ReturnType<typeof toFieldDefinition>["settings"];
};

export type SpeakerPortalData = { settings: SpeakerPortalSettings; questions: SpeakerQuestionRow[]; speakers: SpeakerPortalRow[] };

type AnswerValues = { valueText: string | null; valueBool: boolean | null; valueNumber: number | null; valueDate: Date | null };

/** One stored answer as text for the organiser. Multi-select answers are several rows, joined by the caller. */
export function speakerAnswerText(answer: AnswerValues): string {
  if (answer.valueBool != null) return answer.valueBool ? "Yes" : "No";
  if (answer.valueNumber != null) return String(answer.valueNumber);
  // Date answers are calendar dates stored at UTC midnight.
  if (answer.valueDate != null) return formatDate(answer.valueDate, "UTC");
  return answer.valueText ?? "";
}

export async function loadSpeakerPortalData(eventId: string): Promise<SpeakerPortalData> {
  const [page, questions, speakers] = await Promise.all([
    prisma.eventPage.findUnique({ where: { eventId }, select: { speakerEditsLive: true, speakerTickets: true } }),
    prisma.eventSpeakerQuestion.findMany({
      where: { eventId },
      orderBy: { sortOrder: "asc" },
      select: { id: true, key: true, label: true, type: true, required: true, sortOrder: true, options: true, helpText: true, placeholder: true, settings: true },
    }),
    prisma.eventSpeaker.findMany({
      where: { eventId },
      orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
      select: {
        id: true,
        name: true,
        headline: true,
        organisation: true,
        bioHtml: true,
        photoUrl: true,
        websiteUrl: true,
        linkedinUrl: true,
        xUrl: true,
        visibility: true,
        email: true,
        invitedAt: true,
        lastOpenedAt: true,
        portalTokenHash: true,
        sessions: {
          where: { session: { eventId } },
          orderBy: [{ session: { startDateTime: "asc" } }, { session: { sortOrder: "asc" } }],
          select: { confirmedAt: true, session: { select: { id: true, title: true, startDateTime: true, endDateTime: true, visibility: true, track: { select: { name: true } } } } },
        },
        slides: { select: { id: true, eventSessionId: true, fileName: true, fileSize: true, visibility: true } },
        revisions: {
          where: { status: SpeakerRevisionStatus.PENDING },
          take: 1,
          select: { id: true, name: true, headline: true, organisation: true, bioHtml: true, photoUrl: true, websiteUrl: true, linkedinUrl: true, xUrl: true, submittedAt: true },
        },
        answers: { select: { questionId: true, valueText: true, valueBool: true, valueNumber: true, valueDate: true } },
        tickets: { take: 1, select: { checkedInAt: true, createdAt: true } },
      },
    }),
  ]);
  const questionRows: SpeakerQuestionRow[] = questions.map((question) => {
    const definition = toFieldDefinition(question);
    return { id: question.id, key: question.key, label: question.label, type: question.type, required: question.required, sortOrder: question.sortOrder, options: definition.options, helpText: definition.helpText, placeholder: definition.placeholder, settings: definition.settings };
  });
  return {
    settings: { editsLive: page?.speakerEditsLive === true, tickets: page?.speakerTickets !== false },
    questions: questionRows,
    speakers: speakers.map((speaker) => {
      const slidesBySession = new Map(speaker.slides.map((row) => [row.eventSessionId, row]));
      const sessions: SpeakerSessionRow[] = speaker.sessions.map(({ confirmedAt, session }) => {
        const file = slidesBySession.get(session.id);
        return {
          id: session.id,
          title: session.title,
          start: session.startDateTime.toISOString(),
          end: session.endDateTime.toISOString(),
          track: session.track.name,
          published: session.visibility === ContentVisibility.PUBLISHED,
          confirmedAt: confirmedAt?.toISOString() ?? null,
          slides: file?.fileName && file.fileSize ? { resourceId: file.id, name: file.fileName, size: file.fileSize, visible: file.visibility === ContentVisibility.PUBLISHED } : null,
        };
      });
      const answersByQuestion = new Map<string, string[]>();
      for (const answer of speaker.answers) {
        const list = answersByQuestion.get(answer.questionId) ?? [];
        list.push(speakerAnswerText(answer));
        answersByQuestion.set(answer.questionId, list);
      }
      const pending = speaker.revisions[0];
      const hasLink = speaker.portalTokenHash !== null;
      return {
        id: speaker.id,
        name: speaker.name,
        headline: speaker.headline,
        organisation: speaker.organisation,
        bioHtml: speaker.bioHtml,
        photoUrl: speaker.photoUrl,
        websiteUrl: speaker.websiteUrl,
        linkedinUrl: speaker.linkedinUrl,
        xUrl: speaker.xUrl,
        visibility: speaker.visibility,
        email: speaker.email,
        access: speakerAccessStatus({ email: speaker.email, hasLink, invitedAt: speaker.invitedAt, lastOpenedAt: speaker.lastOpenedAt }),
        invitedAt: speaker.invitedAt?.toISOString() ?? null,
        lastOpenedAt: speaker.lastOpenedAt?.toISOString() ?? null,
        progress: {
          invited: speaker.invitedAt !== null && hasLink,
          opened: speaker.lastOpenedAt !== null,
          profileComplete: speakerProfileComplete({ name: speaker.name, headline: speaker.headline, bioText: richTextToPlainText(speaker.bioHtml), photoUrl: speaker.photoUrl }),
          sessions: sessions.length,
          slides: sessions.filter((session) => session.slides !== null).length,
          confirmed: sessions.filter((session) => session.confirmedAt !== null).length,
        },
        sessions,
        pending: pending
          ? { id: pending.id, name: pending.name, headline: pending.headline, organisation: pending.organisation, bioHtml: pending.bioHtml, photoUrl: pending.photoUrl, websiteUrl: pending.websiteUrl, linkedinUrl: pending.linkedinUrl, xUrl: pending.xUrl, submittedAt: pending.submittedAt.toISOString() }
          : null,
        answers: questionRows.flatMap((question) => {
          const values = answersByQuestion.get(question.id);
          return values && values.length > 0 ? [{ question: question.label, answer: values.join(", ") }] : [];
        }),
        ticket: speaker.tickets[0] ? { checkedInAt: speaker.tickets[0].checkedInAt?.toISOString() ?? null, createdAt: speaker.tickets[0].createdAt.toISOString() } : null,
      };
    }),
  };
}

