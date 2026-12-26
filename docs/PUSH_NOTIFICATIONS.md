# Push notifications

[Documentation index](README.md) · [Roadmap 2027, item 5.4](ROADMAP_2027.md#54-push-notifications--l) · [Features](FEATURES.md#push-notifications)

People can turn on notifications on their browser or the installed web app
and hear at once when something changes for them. This page is the design
contract for roadmap item 5.4. Part 1 (`feat/push-web`) built the data, the
queue, the per-device choices, web push and every notification; part 2
(`feat/push-mobile`) adds the Android (FCM HTTP v1) and iOS (APNs) apps and
the mobile API's device registration. The user guides are the help articles
`attending/push-notifications`, `guests/send-push` and
`instance/push-notifications`.

Push only ever repeats something the person can also see by email or in
Yuyu. Email keeps arriving exactly as before.

## Turning it on

Off by default (roadmap rule 1). In **Super admin → Settings → Push
notifications** a super admin:

1. **Generates a key pair.** Yuyu makes the VAPID key pair (P-256) itself.
   The public key is shown (browsers need it; it is not a secret). The
   private key is stored only as AES-GCM ciphertext under the
   domain-separated instance key (`lib/instanceConfigSecrets.ts`, with a
   purpose prefix inside the ciphertext), is never returned, logged or
   audited, and is decrypted only by the worker to sign.
2. **Turns push notifications on.** Until then no page offers
   notifications, nothing is queued and the worker sends nothing. Turning it
   off again keeps the devices, so turning it on resumes.
3. Optionally sets a **contact for push services** (`mailto:` or `https:`,
   the VAPID subject). Blank uses the instance's public address when it is
   `https:` (push services such as Apple's refuse an `http:` subject);
   otherwise there is no subject, the worker sends nothing and the settings
   form shows a warning until a contact is saved.

A browser's subscription works only with the key it was made with, so
**Replace key pair** and **Remove key pair** delete every browser device at
once (people turn notifications on again). Every change is audited as
`WEB_PUSH_SETTINGS_UPDATED` with what changed and how many devices were
removed, never a key.

## Data

Migration `20270209070000_push_notifications`.

### `PushSubscription`

One browser or app with exactly one owner (CHECK `PushSubscription_one_owner`):

| Column | Meaning |
| --- | --- |
| `userId` | The account it belongs to (cascades with the account). |
| `rsvpId` | Or one registration of a guest without an account, who turned notifications on from the ticket page (cascades with the registration). |
| `mobileSessionId` | The app session that registered a device (part 2). Cascades, so deleting the session deletes the device; only for app platforms and accounts (CHECK). |
| `platform` | `web`, `android` or `ios` (CHECK). Only `web` can be registered in part 1. |
| `endpointEncrypted` | The endpoint URL with its `p256dh` and `auth` keys (web) or the device token (apps), as AES-GCM ciphertext with a purpose prefix. A bearer value: whoever holds it can send that browser notifications. |
| `endpointHash` | Hex SHA-256 of the endpoint or token (CHECK on the shape). Finds a re-subscription of the same browser; unique per owner (`endpointHash, userId` and `endpointHash, rsvpId`). |
| `sessionVersion` | The account's `sessionVersion` when a browser subscribed. After **Sign out everywhere**, a password change or reset, MFA turned on or off, an email change or anything else that bumps it, the device is off: nothing more is sent to it and Account → Notifications does not list it. When someone signs in to the account in that browser again and opens Account → Notifications, the browser (which still holds the subscription) turns it back on. Stale account devices are deleted after 30 days. |
| `mutedCategories` | Categories this device turned off (CHECK: known categories only). |
| `label` | "Firefox on Android": browser family and system from the user agent, never the version string. |
| `lastSuccessAt`, `failureCount` | Last delivery, and messages in a row that finally failed. |

Limits: 20 devices per account and 5 per ticket (the oldest go first).

### `PushMessage`

The queue: one row per notification and device, outside the email outbox
and its send rate.

| Column | Meaning |
| --- | --- |
| `subscriptionId` | The device (cascade). |
| `organisationId` | For turn-taking only, not a foreign key (like `OutboxMessage`). |
| `kind`, `category` | What it is ([below](#what-is-pushed)); CHECKs keep both known. |
| `title`, `body` | Short text: at most 120 and 300 characters (CHECK). |
| `url` | Where tapping it goes: a path on this site. The CHECK `PushMessage_site_path` refuses absolute and protocol-relative URLs. Never a ticket, pass or other bearer link. |
| `dedupeKey` | Unique per device: the same notice is never queued twice for one device. |
| `status`, `attempts`, `availableAt`, `lockedAt`, `sentAt`, `lastError` | Delivery state, reusing `OutboxStatus`. `lastError` holds a status code or a short reason, never an endpoint. |
| `expiresAt` | A notification not delivered by then is dropped: a late "session moved" helps nobody. |

No enum values are added: the previous release ignores both tables and an
image-only rollback stays possible.

## Categories and choices

The categories from item 1.2 ([Email preferences](EMAIL_PREFERENCES.md)),
chosen **per channel and per device**: each device keeps its own list of
categories it turned off, separate from the person's email preferences.
Push adds one category email does not have, for organisers.

| Category | On a device it means | Turn off? |
| --- | --- | --- |
| `essential` | **Your registrations**: approved or off the waitlist, an event cancelled or moved, a starred session moved or running late | Yes |
| `event_messages` | **Messages from organisers** (Send push) | Yes |
| `org_announcements` | **Organisations you follow**: a new event the organisers announced | Yes |
| `organiser` | **For organisers**: new sign-ups waiting for approval | Yes |

Unlike email, every push category can be turned off: push repeats what email
and Yuyu already show, so turning it off never hides essential information.
A ticket-page device offers only `essential` and `event_messages` (the other
two never reach a guest without an account).

## What is pushed

Every notification is queued in the transaction of the change it describes
(`lib/push/notify.ts`), only while push is on, and only to devices that take
its category, whose account has not signed out everywhere since and is not
waiting to be deleted. A browser that is both an account's device and a
ticket's gets one copy.

| Kind | When | Who | Opens |
| --- | --- | --- | --- |
| `registration-approved` | A registration is approved or comes off the waitlist: wherever the registration status email is queued (`enqueueRsvpStatusNotification`), so team approvals and waitlist promotions are covered | The registration's account, and its ticket-page devices | Account → Registrations (account), the event page (ticket device) |
| `event-cancelled` | A live event is set to Cancelled (`updateEvent`) | Everyone confirmed, waitlisted or waiting for approval | The event page |
| `event-moved` | A live, not-ended event's start, end, place or online switch changes (`updateEvent`). Once per save that changes them: saving without a change sends nothing, and changing back to an earlier value is announced again | The same | The event page |
| `session-moved` | A starred, published session of a live event moves or runs late before it starts: an edit of the session (`upsertSession`) or a live delay (`setEventSessionDelayForUser`, web and mobile). A delay carries to later sessions of the track, so every session whose live start changes is checked | Registrations that starred it ([Personal agenda](FEATURES.md#personal-agenda)) | The session page |
| `event-message` | An organiser presses **Send push** ([below](#send-push)) | The chosen guests | The event page |
| `follower-new-event` | An organiser announces an event to followers (the same press and once-per-event rule as the email, [Followers](FOLLOWERS.md)) | Confirmed followers who follow with their account | The event page |
| `approval-digest` | At most once an hour, for each live event with new sign-ups still waiting for approval | Owners and admins, members whose custom role holds `guests.manage` or `events.manage`, and the event's co-organisers with **Manage registrations** | The event's Guests tab |

These are not the "automatic bulk sends" roadmap rule 6 forbids for email:
nobody gets a push they did not turn on, per device and category, and each
one answers a change to the person's own registration, agenda or follow.
Series dates are covered by "you're in"; changes to a series are not pushed
yet. The digest counts registrations only, never names.

## Send push

On the event's **Emails** tab, above the broadcast composer, while push is
on (`components/push/SendPushCard.tsx`, `lib/core/push.ts`):

- The same permission as broadcasts: `guests.email` in the event's
  organisation. A co-organiser grant alone is not enough, as for broadcasts.
- The organiser picks guests by status (Confirmed, Waitlisted, Waiting for
  approval) and writes up to 180 characters of plain text. The title is the
  event's title and the link its public page; the organiser cannot set a
  link.
- The card shows how many devices the choice reaches before anything is sent
  and asks for confirmation. Each press carries an idempotency key: a repeat
  queues nothing new.
- Rate limited (`eventPush`, 10 an hour per organiser) and audited as
  `EVENT_PUSH_QUEUED` with the device count, statuses and attendance filter,
  never the text.

## Delivery

`lib/push/worker.ts`, run every minute beside the email drain
(`lib/outboxWorker.ts`) and by `POST /api/internal/outbox`:

- Due rows are claimed with `FOR UPDATE SKIP LOCKED` under a five-minute
  lease, taking turns between organisations like email (`DeliveryTurn`,
  queue `push`), so one organisation's large send never holds back another's
  "you're in". Overlapping passes never send one message twice.
- At delivery a message is **dropped** when its device has since turned the
  category off, the account signed out everywhere or asked to be deleted,
  and **failed** when it expired.
- Each message is encrypted to the browser's own key (RFC 8291, `aes128gcm`)
  with a fresh key pair and salt, and signed with VAPID (RFC 8292, ES256,
  12-hour tokens), on Node's crypto only (`lib/push/webPushCrypto.ts`,
  checked against RFC 8291's published example). `TTL` is the time left
  before it expires; `essential` messages go with `Urgency: high`.
- The push service decides the rest: `404`/`410` (gone) delete the device
  and its queued messages; `429` and `5xx` retry after 30 s, 2 m, 10 m and
  30 m (or the service's `Retry-After`), up to five attempts; other answers,
  `401`/`403` included, fail the message. A `401`/`403` is a problem with our
  signing (subject, clock), never a replaced key (replacing the key pair
  already deletes every web device), so it must not wipe devices. Five messages in a row
  that finally fail delete the device. A batch whose every message had to be
  retried ends the pass.
- Ten sends at a time, 100 per batch, at most 30 seconds per pass.

Clean-up (hourly, `lib/retention.ts`): sent and failed rows after 7 days,
pending rows past their expiry, ticket-page devices 7 days after their
event ends, and account devices left stale by a session change for 30 days.

## Where people turn it on

- **Account → Notifications** (`/account/notifications`): **Turn on
  notifications** in this browser, and every device of the account with its
  categories and **Remove**. Shows device descriptions and dates only.
- **Ticket page**, for a guest without an account, while the registration is
  not declined and the event has not ended: **Notifications** with **Turn on
  notifications** and the two categories (owner decision: open question 7).
  A ticket that belongs to an account points to Account → Notifications
  instead.
- The browser asks for permission only after the person presses the button.
  On iPhone and iPad, web push works only for a site added to the Home Screen
  (iOS 16.4 and later); the card says so.
- **Signing out** in this browser removes the account's device here
  (`lib/signOut.client.ts`, best effort). The browser's own subscription
  stays, in case a guest ticket on this browser uses it.

The service worker (`/sw.js`, registered for scope `/`) shows the
notification and opens its link. It accepts only a path on this site:
anything else opens the home page.

## Security

- **Endpoints are input.** A subscription comes from the page, so the endpoint
  must be on a push service of the major browsers (`lib/push/endpoint.ts`:
  `fcm.googleapis.com`, `android.googleapis.com`,
  `updates.push.services.mozilla.com`, `web.push.apple.com`, hosts under
  `.push.apple.com` and `.notify.windows.com`), over HTTPS on the default
  port, without credentials. Checked when subscribing and again before every
  send; redirects are not followed; requests time out after 10 seconds and
  the response body is never read. The browser's `p256dh` key must be a
  point on P-256.
- **Endpoints are bearer values**: encrypted at rest, never returned to a
  browser (devices are named by id; "this browser" is found by the browser
  re-sending its own endpoint, which only it holds), never logged, audited or
  put in errors or exports.
- **Ownership**: account actions act on the signed-in person's own devices;
  a browser another account had subscribed becomes the new account's (the
  old row is deleted), so a shared computer never shows one person's
  notices to the next. Ticket actions take the ticket link as their only
  credential and reach that registration's devices only; an unknown,
  declined, account-owned or past ticket is "Registration not found." for
  all.
- **Payloads** carry short text and a site path, never a token; the
  database refuses any other link.
- **Rate limits**: `pushDevice` (30 a minute per account or per ticket) and
  `pushDeviceIp` (3,000 a minute per address for ticket holders, venue-sized
  like the agenda), `eventPush` for organisers. Device changes are personal
  preferences and not audited.
- Server Actions keep Next.js's origin check.

## Personal data

Both tables are in the [personal data registry](PERSONAL_DATA.md):

- `PushSubscription`: the personal export's `pushDevices` section lists the
  account's devices (description, platform, when added, last delivery,
  categories turned off), never the endpoint, token or digest. Account
  devices are deleted with the account; ticket-page devices when the
  registration is anonymised (account deletion, retention) and 7 days after
  the event.
- `PushMessage`: a transient queue, not exported, deleted with its device and
  purged after 7 days.
