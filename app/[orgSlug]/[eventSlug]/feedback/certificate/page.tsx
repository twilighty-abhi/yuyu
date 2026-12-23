import type { Metadata } from "next";
import { prisma } from "@/lib/db";
import { readFeedbackCertificateClaim } from "@/lib/feedbackCertificateClaim";
import { ClaimCertificateButton } from "@/components/feedback/ClaimCertificateButton";
import { accentStyle } from "@/lib/theme/accent";

type Props = { params: Promise<{ orgSlug: string; eventSlug: string }>; searchParams?: Promise<{ c?: string | string[] }> };
export const dynamic = "force-dynamic";
// The address carries a signed claim: never index it or send it on as a referrer.
export async function generateMetadata(): Promise<Metadata> { return { title: "Your certificate", robots: { index: false, follow: false }, referrer: "no-referrer" }; }

function answerText(answer: { valueText: string | null; valueBool: boolean | null; valueNumber: number | null; valueDate: Date | null }) {
  if (answer.valueText !== null) return answer.valueText;
  if (answer.valueBool !== null) return answer.valueBool ? "Yes" : "No";
  if (answer.valueNumber !== null) return String(answer.valueNumber);
  return answer.valueDate ? answer.valueDate.toISOString().slice(0, 10) : "";
}

/**
 * The page an e-mailed certificate link opens (lib/feedbackCertificateMail.ts).
 * Opening it changes nothing, so a mail scanner that follows links claims
 * nothing: the guest confirms with the button, which posts the claim.
 */
export default async function FeedbackCertificatePage({ params, searchParams }: Props) {
  const { orgSlug, eventSlug } = await params;
  const raw = (await searchParams)?.c;
  const claim = typeof raw === "string" ? readFeedbackCertificateClaim(raw) : null;
  const response = claim ? await prisma.eventFeedbackResponse.findUnique({
    where: { id: claim.responseId },
    select: {
      rsvpId: true,
      answers: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 50, select: { id: true, fieldLabel: true, valueText: true, valueBool: true, valueNumber: true, valueDate: true } },
      form: { select: { event: { select: { title: true, slug: true, page: { select: { accentColor: true } }, organisation: { select: { slug: true } } } } } },
    },
  }) : null;
  const event = response?.form.event;
  const valid = Boolean(claim && event && event.slug === eventSlug && event.organisation.slug === orgSlug);
  return (
    <div style={accentStyle(event?.page?.accentColor)} className="yy-accent-scope mx-auto flex w-full max-w-[592px] flex-col gap-6 py-2 sm:py-6">
      <header className="flex flex-col gap-2">
        {valid && event ? <p className="text-sm font-bold text-accent-text">{event.title}</p> : null}
        <h1 className="text-display-m wrap-anywhere text-ink">Your certificate</h1>
      </header>
      <div className="flex flex-col gap-4 rounded-xl border border-line bg-canvas p-5 shadow-raised sm:p-7">
        {valid && typeof raw === "string" ? (
          <>
            <p className="text-body text-ink-secondary">Someone sent feedback for this event and gave your email address. If that was you, confirm below: your answers are then linked to your registration and your certificate of participation is ready to download. If it wasn&apos;t you, or these aren&apos;t your answers, close this page and nothing changes.</p>
            {response && response.rsvpId === null && response.answers.length > 0 ? (
              <dl className="flex flex-col gap-3 rounded-lg border border-line bg-subtle p-4">
                {response.answers.map((answer) => (
                  <div key={answer.id}>
                    <dt className="text-caption text-ink-muted">{answer.fieldLabel}</dt>
                    <dd className="whitespace-pre-line wrap-anywhere text-body text-ink">{answerText(answer)}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
            <ClaimCertificateButton claim={raw} />
          </>
        ) : (
          <p className="text-body text-ink-secondary">This certificate link has expired or no longer works. Send the event&apos;s feedback form again to get a new one.</p>
        )}
      </div>
    </div>
  );
}
