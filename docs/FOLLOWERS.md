# Follow an organisation

[Documentation index](README.md) · [Roadmap 2027, item 3.3](ROADMAP_2027.md#33-follow-an-organisation--m) · [Email preferences](EMAIL_PREFERENCES.md)

People can follow an organisation to get an email when it announces a new
event. Organisers choose, event by event, whether to tell their followers;
they see how many people follow them and never who. The user guide is the
help articles `attending/following-organisations` and
`events/telling-followers`.

This page is the design contract.

## Following

A **Follow** button sits on the organisation page (`/:orgSlug`, by the
organisation's name) and on every event page (under **Hosted by**, not in an
organiser's preview). The registration confirmation offers a tick box,
**Hear about future events from *organisation***, off until ticked; it is not
shown to a signed-in person who already follows, on team join links or on
series dates.

- **Signed in with a verified address**: the follow is confirmed at once and
  the button turns into **Following** (press it again to unfollow).
- **Everyone else** (not signed in, or an account whose address is not
  verified yet) gets a confirmation email first (double opt-in). A guest types
  an address in a small dialog; the registration tick box uses the address
  the guest registered with. Nothing changes until the link is used, so nobody
  can make another address follow.

The confirmation link (`/follow/confirm/:token`) shows the organisation's
name and a **Yes, follow** button. Opening the link changes nothing, because
mail scanners open links; only the button's `POST /api/follow/confirm` does.
The link works once and for 7 days.

`lib/core/followers.ts` holds every rule; the Server Actions
(`app/actions/followers.ts`), the public routes and the mobile API are thin
layers on top.

## Data

`OrganisationFollower` (migration `20270205020100_organisation_followers`):

| Column | Meaning |
| --- | --- |
| `organisationId` | The organisation followed (cascades on delete). |
| `userId` | The account that followed, set only for a signed-in follow with a verified address (cascades on account deletion). |
| `email` | Where announcements go: trimmed, NFC, lower case (`normaliseEmailAddress`). Unique per organisation. |
| `emailKey` | HMAC of the address (`lib/email/emailKey.ts`), so an unsubscribe, which carries only the key, can end the follow. Null when the instance has no `MFA_ENCRYPTION_KEY`. |
| `confirmedAt` | Null until confirmed; only confirmed rows count or receive email. |
| `source` | `organisation_page`, `event_page`, `registration` or `mobile_app` (a CHECK keeps it to these). |
| `confirmTokenHash`, `confirmExpiresAt`, `confirmSentAt` | The confirmation link's SHA-256 digest (the token is only in the email), when it stops working, and when the last email was queued. |

`Event.followersNotifiedAt` and `Event.followersNotifiedCount` record the one
announcement each event may have.

A follow belongs to an account when its `userId` is the account, or its
`email` is the account's **verified** address (a follow made before signing
in). An unverified address matches nothing, so an account can never see or
remove a follow made with an address it has not proved.

## The same answer for every address

`POST /api/follow` (`{ organisationSlug, email, source }`) answers
`{ ok: true, status: "confirmation_sent" }` for every valid address: one that
already follows (no email is sent), one that was sent a link in the last 10
minutes (no new email; that link still works), and a new one. It is
same-origin JSON only (a cross-site page can't make visitors send
confirmation emails), at most 4 KB, and rate limited per client address
(`followRequestIp`, 30 an hour) and per mailbox (`followRequestEmail`, 5 an
hour, through `lib/mailboxKey.ts`) before any database work. An unknown
organisation is a 404 (organisation pages are public).

A new request after the 10 minutes replaces the link: the earlier email, if
still queued, is dropped at delivery, and the earlier link stops working.

## Telling followers

When a draft that qualifies is published from the event's Overview, the
publish dialog offers **Email *N* followers about this event** (not ticked).
The same announcement is on the **Emails** tab as **Tell your followers**, for
an event published from the event form or before anyone followed.

- **Only qualifying events**: live (`PUBLISHED` with its page released), a
  listed audience (**Everyone**, or approval with **list it publicly**), not
  ended. Invite-only, unlisted approval and hidden-link events never notify
  (`announcementBlock` in `lib/followers/rules.ts`).
- **At most once per event**: `Event.followersNotifiedAt` is set in the
  transaction that queues the emails, under the `Event` row lock, so two
  organisers pressing at once send one announcement. With no followers to
  email, nothing is queued and the event keeps its announcement for later.
- **Never automatic** (roadmap rule 6): only the organiser's click sends.
- **Who**: holders of the `followers.email` permission (owners and admins;
  [Permissions](PERMISSIONS.md#organisation-permission-catalogue)). Audited as
  `EVENT_FOLLOWERS_NOTIFIED` with the recipient count only.
- **Kind** `follower-new-event`, category `org_announcements`, in
  `BULK_OUTBOX_KINDS` and `OUTBOX_KINDS_ADDED_AFTER_1_1`. Each queued row holds
  the address and the event id only. At delivery the worker drops it if the
  event no longer qualifies (taken offline, made private, cancelled or ended),
  if the person stopped following, or if they unsubscribed; otherwise it reads
  the event's current title, time and place and sends it with unsubscribe
  headers and a footer link.

The confirmation email is kind `follower-confirm`, category `essential` (a
link the person asked for), a capability deleted after delivery, sent after
the organisation's other transactional mail (like other emails triggered by a
public form). Both are organisation emails with catalogue kinds and Standard
presets ([Email templates](EMAIL_TEMPLATES.md), group **Followers**).

## Unsubscribing and unfollowing

- Every announcement carries the organisation-wide unsubscribe link
  ([Email preferences](EMAIL_PREFERENCES.md)). Unsubscribing from an
  organisation's announcements **ends the follow** of that address
  (`optOutOfEmail` deletes the matching rows by email key): the follow exists
  only to send those emails, so the count never includes people who stopped
  them.
  The one-click answer for these tokens says so ("no longer follow this
  organisation", with following again from its page) rather than pointing
  back to the email link. Removing the opt-out later (`resubscribeToEmail`,
  the preferences page in part 2) does not restore the follow.
- Following again, or confirming a follow, removes that address's
  announcements opt-out for the organisation: the person is asking for them
  again.
- Signed-in people unfollow from the button or **Account → Organisations →
  Organisations you follow**; the mobile app has the same.

## Organisers see counts

**Organisation analytics** (Overview tab, `analytics.view`) has a
**Followers** card: following now, new in the last 30 days and new followers
per month for 12 months (by the month people started following; people who
stopped are not counted). The publish dialog and the Emails tab show the
count. No screen, export, API or webhook gives an organiser follower
addresses (owner decision, open question 2).

## Mobile API

- `GET /api/mobile/v1/me/following`: the organisations the caller follows
  (slug, name, logo, since).
- `PUT /api/mobile/v1/me/following/:orgSlug`: follow; `following`, or
  `confirmation_sent` for an unverified account.
- `DELETE /api/mobile/v1/me/following/:orgSlug`: unfollow.

Idempotent, rate limited per user (`follow`, shared with the website), strict
DTOs ([OpenAPI](mobile-api.openapi.yaml), fixtures `following.json` and
`follow-result.json`).

## Personal data

- **Export**: `organisationFollows` lists the account's follows (organisation,
  address, source, requested and confirmed times); never the token digest or
  email key.
- **Account deletion**: follows tied to the account cascade, and
  `deleteOrganisationFollowsForAccount` removes those made with its address.
- **Retention**: unconfirmed requests are deleted when their link expires
  (`lib/retention.ts`, hourly); a confirmed follow lasts until the person
  unfollows or unsubscribes, or the organisation is deleted.

## Rollout

The migration adds one table and two nullable `Event` columns, and no enum
values: the previous release ignores them, and an image-only rollback stays
possible. While both releases run, a previous-release worker that claims a
`follower-confirm` or `follower-new-event` row fails it permanently; this
release requeues those rows once (`OUTBOX_KINDS_ADDED_AFTER_1_1`). Nothing is
sent until someone follows and an organiser presses the button.
