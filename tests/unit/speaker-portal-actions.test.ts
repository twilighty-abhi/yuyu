import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * app/actions/speaker-portal.ts: the organiser actions pass the signed-in
 * user to lib/core/speakerPortal.ts; the portal actions build the speaker's
 * credential (a link token, or the signed-in user plus a speaker id) and
 * refuse without one before any core call. The outbox worker starts only
 * after a change that queued email.
 */

const core = vi.hoisted(() => {
  const ok = () => vi.fn(async () => ({ ok: true }) as { ok: boolean; data?: unknown; error?: string });
  return {
    auth: vi.fn(),
    startOutboxWorker: vi.fn(),
    setSpeakerEmailForUser: ok(),
    inviteSpeakerForUser: ok(),
    revokeSpeakerAccessForUser: ok(),
    saveSpeakerPortalSettingsForUser: ok(),
    reviewSpeakerRevisionForUser: ok(),
    setSlidesVisibilityForUser: ok(),
    giveSpeakerTicketForUser: ok(),
    removeSpeakerTicketForUser: ok(),
    emailSpeakerShareKitForUser: ok(),
    saveSpeakerQuestionForUser: ok(),
    deleteSpeakerQuestionForUser: ok(),
    reorderSpeakerQuestionsForUser: ok(),
    submitSpeakerProfile: ok(),
    confirmSpeakerSession: ok(),
    saveSpeakerAnswers: ok(),
    uploadSlidesChunk: ok(),
    finishSlidesUpload: ok(),
    removeSlides: ok(),
  };
});

vi.mock("@/lib/auth", () => ({ auth: core.auth }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: core.startOutboxWorker }));
vi.mock("@/lib/core/speakerPortal", () => core);
vi.mock("@/lib/core/speakerPortalPublic", () => core);

import * as actions from "@/app/actions/speaker-portal";

const TOKEN = "K".repeat(43);
const CLOSED = { ok: false, error: "This speaker portal link no longer works. Ask the organisers for a new one." };

function form(values: Record<string, string | File>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}

beforeEach(() => {
  vi.clearAllMocks();
  core.auth.mockResolvedValue({ user: { id: "user-1" } });
});

describe("organiser speaker actions", () => {
  const cases: Array<[keyof typeof actions, keyof typeof core, boolean]> = [
    ["setSpeakerEmail", "setSpeakerEmailForUser", false],
    ["inviteSpeaker", "inviteSpeakerForUser", true],
    ["revokeSpeakerAccess", "revokeSpeakerAccessForUser", false],
    ["saveSpeakerPortalSettings", "saveSpeakerPortalSettingsForUser", false],
    ["reviewSpeakerRevision", "reviewSpeakerRevisionForUser", false],
    ["setSlidesVisibility", "setSlidesVisibilityForUser", false],
    ["giveSpeakerTicket", "giveSpeakerTicketForUser", true],
    ["removeSpeakerTicket", "removeSpeakerTicketForUser", false],
    ["emailSpeakerShareKit", "emailSpeakerShareKitForUser", true],
    ["saveSpeakerQuestionAction", "saveSpeakerQuestionForUser", false],
    ["deleteSpeakerQuestionAction", "deleteSpeakerQuestionForUser", false],
    ["reorderSpeakerQuestionsAction", "reorderSpeakerQuestionsForUser", false],
  ];

  it.each(cases)("%s passes the signed-in user to the core and starts the outbox only after queued email", async (name, coreName, emails) => {
    const action = actions[name] as (input: unknown) => Promise<unknown>;
    const input = { eventId: "event-1" };
    expect(await action(input)).toEqual({ ok: true });
    expect(core[coreName]).toHaveBeenCalledWith("user-1", input);
    expect(core.startOutboxWorker).toHaveBeenCalledTimes(emails ? 1 : 0);

    core.auth.mockResolvedValueOnce(null);
    (core[coreName] as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: false, error: "No" });
    expect(await action(input)).toEqual({ ok: false, error: "No" });
    expect(core[coreName]).toHaveBeenLastCalledWith(null, input);
    expect(core.startOutboxWorker).toHaveBeenCalledTimes(emails ? 1 : 0);
  });
});

describe("speaker portal actions", () => {
  it("use the link token when there is one, and the signed-in user with a speaker id otherwise", async () => {
    await actions.confirmSpeakerSessionAction({ token: TOKEN, speakerId: "speaker-1", sessionId: "s1" });
    expect(core.confirmSpeakerSession).toHaveBeenLastCalledWith({ kind: "token", token: TOKEN }, { sessionId: "s1" });
    await actions.confirmSpeakerSessionAction({ speakerId: "speaker-1", sessionId: "s1" });
    expect(core.confirmSpeakerSession).toHaveBeenLastCalledWith({ kind: "account", userId: "user-1", speakerId: "speaker-1" }, { sessionId: "s1" });
  });

  it("refuse without a credential, or with a speaker id but no sign-in, before any core call", async () => {
    core.auth.mockResolvedValue(null);
    expect(await actions.confirmSpeakerSessionAction({ speakerId: "speaker-1", sessionId: "s1" })).toEqual(CLOSED);
    expect(await actions.saveSpeakerAnswersAction({ answers: {} })).toEqual(CLOSED);
    expect(await actions.finishSlidesUploadAction({ sessionId: "s1", uploadId: "u", parts: 1, fileName: "a.pdf" })).toEqual(CLOSED);
    expect(await actions.removeSlidesAction({ token: "", sessionId: "s1" })).toEqual(CLOSED);
    expect(await actions.submitSpeakerProfileAction(form({ speakerId: "speaker-1", name: "Ada" }))).toEqual(CLOSED);
    expect(await actions.uploadSlidesChunkAction(form({ sessionId: "s1" }))).toEqual(CLOSED);
    for (const name of ["confirmSpeakerSession", "saveSpeakerAnswers", "finishSlidesUpload", "removeSlides", "submitSpeakerProfile", "uploadSlidesChunk"] as const) {
      expect(core[name]).not.toHaveBeenCalled();
    }
  });

  it("start the outbox only when a confirmation sent a ticket", async () => {
    core.confirmSpeakerSession.mockResolvedValueOnce({ ok: true, data: { ticketSent: false } });
    await actions.confirmSpeakerSessionAction({ token: TOKEN, sessionId: "s1" });
    expect(core.startOutboxWorker).not.toHaveBeenCalled();
    core.confirmSpeakerSession.mockResolvedValueOnce({ ok: true, data: { ticketSent: true } });
    await actions.confirmSpeakerSessionAction({ token: TOKEN, sessionId: "s1" });
    expect(core.startOutboxWorker).toHaveBeenCalledTimes(1);
  });

  it("pass the form fields, files and inputs through to the core", async () => {
    const photo = new File([new Uint8Array([1, 2, 3])], "me.png", { type: "image/png" });
    await actions.submitSpeakerProfileAction(form({ token: TOKEN, name: "Ada", headline: "Engineer", organisation: "Example Labs", bioHtml: "<p>Hi</p>", websiteUrl: "https://example.test", photo }));
    expect(core.submitSpeakerProfile).toHaveBeenLastCalledWith(
      { kind: "token", token: TOKEN },
      { name: "Ada", headline: "Engineer", organisation: "Example Labs", bioHtml: "<p>Hi</p>", websiteUrl: "https://example.test", linkedinUrl: "", xUrl: "" },
      expect.any(File),
    );
    // An empty file field is no photo.
    await actions.submitSpeakerProfileAction(form({ token: TOKEN, name: "Ada", photo: new File([], "empty.png") }));
    expect((core.submitSpeakerProfile.mock.lastCall as unknown[] | undefined)?.[2]).toBeNull();

    const chunk = new File([new Uint8Array([37, 80, 68, 70])], "part");
    await actions.uploadSlidesChunkAction(form({ speakerId: "speaker-1", sessionId: "s1", uploadId: "u1", index: "0", chunk }));
    expect(core.uploadSlidesChunk).toHaveBeenLastCalledWith({ kind: "account", userId: "user-1", speakerId: "speaker-1" }, { sessionId: "s1", uploadId: "u1", index: "0" }, expect.any(File));

    await actions.saveSpeakerAnswersAction({ token: TOKEN, answers: { diet: "None" } });
    expect(core.saveSpeakerAnswers).toHaveBeenLastCalledWith({ kind: "token", token: TOKEN }, { diet: "None" });

    await actions.finishSlidesUploadAction({ token: TOKEN, sessionId: "s1", uploadId: "u1", parts: 2, fileName: "talk.pdf" });
    expect(core.finishSlidesUpload).toHaveBeenLastCalledWith({ kind: "token", token: TOKEN }, { sessionId: "s1", uploadId: "u1", parts: 2, fileName: "talk.pdf" });

    await actions.removeSlidesAction({ token: TOKEN, sessionId: "s1" });
    expect(core.removeSlides).toHaveBeenLastCalledWith({ kind: "token", token: TOKEN }, { sessionId: "s1" });
  });
});
