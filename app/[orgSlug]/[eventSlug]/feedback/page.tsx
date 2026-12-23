import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { EventStatus } from "@prisma/client";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { canReachFeedbackForm, feedbackCertificateIdentity } from "@/lib/feedback";
import { PublicFeedbackForm } from "@/components/feedback/PublicFeedbackForm";
import { accentStyle } from "@/lib/theme/accent";
import { formatDayShort } from "@/lib/format/datetime";

type Props = { params: Promise<{ orgSlug: string; eventSlug: string }>; searchParams?: Promise<{ t?: string | string[] }> };
export const dynamic = "force-dynamic";
// A personal feedback link carries the guest's ticket token: never send it on as a referrer.
export async function generateMetadata(): Promise<Metadata> { return { title: "Event feedback", robots: { index: false, follow: false }, referrer: "no-referrer" }; }
export default async function FeedbackPage({ params, searchParams }: Props) {
  const { orgSlug, eventSlug } = await params;
  const rawTicket = (await searchParams)?.t;
  const ticketToken = typeof rawTicket === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(rawTicket) ? rawTicket : null;
  const event = await prisma.event.findFirst({ where: { organisation: { slug: orgSlug }, slug: eventSlug, status: EventStatus.PUBLISHED }, include: { page: { select: { accentColor: true, isPublished: true } }, feedbackForm: { include: { fields: { orderBy: { sortOrder: "asc" } } } } } });
  if (!event?.feedbackForm?.isOpen) notFound();
  // The same audience as the event page (an unreleased or invite-only event is
  // a 404 here too), plus guests holding a personal link with their ticket.
  const session = await auth();
  const viewerUserId = session?.user?.id ?? null;
  if (!(await canReachFeedbackForm(viewerUserId, event, { ticketToken }))) notFound();
  const certificateIdentity = event.feedbackForm.certificateEnabled ? await feedbackCertificateIdentity(event.id, { viewerUserId, ticketToken }) : null;
  const fields = event.feedbackForm.fields.map((field) => ({ id: field.id, key: field.key, label: field.label, type: field.type, required: field.required, sortOrder: field.sortOrder, options: Array.isArray(field.options) ? field.options.filter((value): value is string => typeof value === "string") : [] }));
  return (
    <div style={accentStyle(event.page?.accentColor)} className="yy-accent-scope mx-auto flex w-full max-w-[592px] flex-col gap-6 py-2 sm:py-6">
      <header className="flex flex-col gap-2">
        <p className="text-sm font-bold text-accent-text">{event.title} · {formatDayShort(event.startDateTime, event.timezone)}</p>
        <h1 className="text-display-m wrap-anywhere text-ink">{event.feedbackForm.title}</h1>
      </header>
      <div className="rounded-xl border border-line bg-canvas p-5 shadow-raised sm:p-7">
        <PublicFeedbackForm
          orgSlug={orgSlug}
          eventSlug={eventSlug}
          fields={fields}
          thankYouMessage={event.feedbackForm.thankYouMessage}
          certificateEnabled={event.feedbackForm.certificateEnabled}
          certificateIdentity={certificateIdentity}
          ticketToken={certificateIdentity === "ticket" || !event.feedbackForm.certificateEnabled ? ticketToken : null}
        />
      </div>
    </div>
  );
}
