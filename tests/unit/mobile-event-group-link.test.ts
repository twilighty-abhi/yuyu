import { describe, expect, it } from "vitest";
import { toEventGroupLink } from "@/lib/mobile/dto";
import { eventGroupLinkSchema, publicEventDtoSchema } from "@/lib/mobile/schemas";

/* Contract 1.3.0: the event-group link on the mobile public event (docs/MOBILE_API.md). */

const base = "https://yuyu.example/";
const now = new Date("2031-03-06T09:00:00.000Z");
const event = {
  status: "PUBLISHED" as const,
  endDateTime: new Date("2031-03-06T16:00:00.000Z"),
  entryMode: "REGISTRATION_ONLY" as const,
  organisationId: "org1",
  organisation: { slug: "civic tech" },
};
const group = { title: "Community Open Day", slug: "open-day", isPublished: true, organisationId: "org1" };

describe("toEventGroupLink", () => {
  it("links a published group by its absolute page URL", () => {
    const link = toEventGroupLink(event, group, base, now);
    expect(link).toEqual({ title: "Community Open Day", url: "https://yuyu.example/civic%20tech/g/open-day", entry: "registration" });
    expect(eventGroupLinkSchema.safeParse(link).success).toBe(true);
  });

  it("maps every entry mode", () => {
    expect(toEventGroupLink({ ...event, entryMode: "WALK_IN" }, group, base, now)?.entry).toBe("walk_in");
    expect(toEventGroupLink({ ...event, entryMode: "BOTH" }, group, base, now)?.entry).toBe("both");
  });

  it("never reveals an unpublished group", () => {
    expect(toEventGroupLink(event, { ...group, isPublished: false }, base, now)).toBeUndefined();
  });

  it("leaves ordinary events, other organisations' groups, unpublished and ended events without a link", () => {
    expect(toEventGroupLink(event, null, base, now)).toBeUndefined();
    expect(toEventGroupLink(event, undefined, base, now)).toBeUndefined();
    expect(toEventGroupLink(event, { ...group, organisationId: "org2" }, base, now)).toBeUndefined();
    expect(toEventGroupLink({ ...event, status: "CANCELLED" }, group, base, now)).toBeUndefined();
    expect(toEventGroupLink({ ...event, status: "DRAFT" }, group, base, now)).toBeUndefined();
    expect(toEventGroupLink(event, group, base, new Date("2031-03-06T16:00:00.000Z"))).toBeUndefined();
  });

  it("is strict: no extra fields such as tokens, and only known entry values", () => {
    const link = { title: "G", url: "https://yuyu.example/o/g/g", entry: "both" };
    expect(eventGroupLinkSchema.safeParse({ ...link, manageToken: "secret" }).success).toBe(false);
    expect(eventGroupLinkSchema.safeParse({ ...link, entry: "WALK_IN" }).success).toBe(false);
    expect(eventGroupLinkSchema.safeParse({ ...link, url: "/o/g/g" }).success).toBe(false);
  });

  it("keeps eventGroup optional on the public event, so ordinary events are unchanged", () => {
    const eventShape = publicEventDtoSchema.shape.event;
    expect(eventShape.shape.eventGroup.safeParse(undefined).success).toBe(true);
  });
});
