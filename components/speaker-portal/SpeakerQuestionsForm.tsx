"use client";

import { useRef, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Save } from "lucide-react";
import { saveSpeakerAnswersAction } from "@/app/actions/speaker-portal";
import { focusQuestion, RegistrationQuestions, useRegistrationAnswers } from "@/components/rsvp/QuestionField";
import type { RegistrationFieldDefinition } from "@/components/rsvp/registrationTypes";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";
import { credentialFields, type PortalCredential } from "./credential";

/**
 * The organisers' private questions in the speaker portal (travel, AV needs,
 * dietary needs; docs/SPEAKER_PORTAL.md), with the registration form's
 * question fields. Only organisers with the Speakers permission see the
 * answers; saving replaces the speaker's earlier answers.
 */
export function SpeakerQuestionsForm({ credential, questions, answers }: { credential: PortalCredential; questions: RegistrationFieldDefinition[]; answers: Record<string, unknown> }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [busy, startTransition] = useTransition();
  const root = useRef<HTMLFormElement>(null);
  const controller = useRegistrationAnswers(questions, answers);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const problems = controller.validate();
    const first = Object.keys(problems)[0];
    if (first) {
      focusQuestion(root.current, first);
      return;
    }
    startTransition(async () => {
      const result = await saveSpeakerAnswersAction({ ...credentialFields(credential), answers: controller.payload() });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      showToast("Answers saved", "success");
      router.refresh();
    });
  }

  return (
    <form ref={root} onSubmit={submit} className="flex flex-col gap-4" aria-busy={busy || undefined} noValidate>
      <RegistrationQuestions controller={controller} />
      <Button type="submit" startIcon={<Save />} loading={busy} className="self-start">
        Save answers
      </Button>
    </form>
  );
}
