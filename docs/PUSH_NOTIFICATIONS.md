# Push notifications

[Documentation index](README.md) · [Features](FEATURES.md#push-notifications) · [Mobile API](MOBILE_API.md)

People can turn on notifications on their browser, the installed web app or
the Yuyu apps and hear at once when something changes for them. This page
is the design contract for roadmap item 5.4. Part 1 (`feat/push-web`) built
the data, the queue, the per-device choices, web push and every
notification; part 2 (`feat/push-mobile`) added the Android app channel
(Firebase Cloud Messaging, HTTP v1), the iOS app channel (APNs with token
authentication) and the mobile API's device registration
([below](#the-yuyu-apps)). The Android and iOS app changes are planned in
their own repositories. The user guides are the help articles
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

### The app channels

Each app channel is off by default and separate from web push, in the same
settings section (`components/super-admin/AppPushSettingsForm.tsx`):

- **Android app (Firebase Cloud Messaging).** The super admin pastes the
  service account key file of the Firebase project the app is built with.
  Yuyu keeps its `project_id` (shown) and the account's address and RSA
  key, as AES-GCM ciphertext with a purpose prefix (never shown again).
  The file's `token_uri` is ignored.
- **iOS app (APNs).** The super admin enters the Team ID, the signing key's
  Key ID and the app's bundle ID (shown), pastes the `.p8` signing key (a
  P-256 key; never shown again; a blank key on a later save keeps the saved
  one, but only while the Team ID and Key ID stay the same, because the key
  belongs to them), and can choose **Apple's development service** for builds installed
  from Xcode.
- Each has its own switch, which needs saved credentials. Turning a channel
  off keeps its phones; nothing is queued for them or sent until it is on
  again.
- A device token belongs to one Firebase project, or to one bundle ID and
  APNs environment. Saving a different project, bundle ID or environment,
  or removing the credentials, deletes that platform's phones (the app
  registers again the next time it opens); a new key for the same project
  or app keeps them.
- Every change is audited as `APP_PUSH_SETTINGS_UPDATED` with the channel,
  what changed, the identifiers and how many devices were removed, never a
  key or the service account.

Push is **on** when any channel is: notices are queued (only for devices of
channels that are on), Account → Notifications opens, and organisers see
**Send push**. Browsers can turn notifications on only while web push is on.

## Data

Migrations `20270209080000_push_notifications` (the tables and web push
settings) and `20270210180000_push_app_channels` (the FCM and APNs settings
on `InstanceSetting`; no enum values).

### `PushSubscription`

One browser or app with exactly one owner (CHECK `PushSubscription_one_owner`):

| Column | Meaning |
| --- | --- |
| `userId` | The account it belongs to (cascades with the account). |
| `rsvpId` | Or one registration of a guest without an account, who turned notifications on from the ticket page (cascades with the registration). |
| `mobileSessionId` | The app session that registered a phone. Cascades, so deleting the session deletes the device; only for app platforms and accounts (CHECK). Signing the app out, **Sign out everywhere**, a password change or a refresh-token reuse deletes the phone at once; a phone whose session was revoked or can no longer be refreshed gets nothing and is purged hourly. |
| `platform` | `web`, `android` or `ios` (CHECK). Browsers register `web`; the apps register `android` or `ios` through the mobile API. |
| `endpointEncrypted` | The endpoint URL with its `p256dh` and `auth` keys (web) or the FCM or APNs device token (apps, bound to its platform inside the ciphertext), as AES-GCM ciphertext with a purpose prefix. A bearer value: whoever holds it can send that browser or phone notifications. |
| `endpointHash` | Hex SHA-256 of the endpoint, or of `<platform>:<token>` for a phone (CHECK on the shape). Finds a re-subscription of the same browser or phone; unique per owner (`endpointHash, userId` and `endpointHash, rsvpId`). |
| `sessionVersion` | The account's `sessionVersion` when a browser subscribed. After **Sign out everywhere**, a password change or reset, MFA turned on or off, an email change or anything else that bumps it, the device is off: nothing more is sent to it and Account → Notifications does not list it. When someone signs in to the account in that browser again and opens Account → Notifications, the browser (which still holds the subscription) turns it back on. Stale account devices are deleted after 30 days. |
| `mutedCategories` | Categories this device turned off (CHECK: known categories only). |
| `label` | "Firefox on Android": browser family and system from the user agent, never the version string. For a phone, the app's device name and the app ("Pixel 8 (Android app)"). |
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
- Only rows of devices whose channel is on are claimed; the others stay
  queued, and expire. Each message goes out on its device's channel.
- **Web push.** Each message is encrypted to the browser's own key (RFC 8291, `aes128gcm`)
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
- **Android (FCM HTTP v1, `lib/push/fcm.ts`).** The service account signs a
  JWT for an OAuth access token from `oauth2.googleapis.com` (scope
  `firebase.messaging`, cached until a minute before it expires; a refused
  account is asked again after a minute), and each message is one `POST` to
  `fcm.googleapis.com/v1/projects/<project>/messages:send` with the title,
  body, `data` (`url`, `kind`, `tag`), `android.priority` (`HIGH` for
  `essential`) and `android.ttl`. Only those two Google hosts are called,
  with no redirects and a 10-second timeout. `404`/`UNREGISTERED` deletes
  the phone; `401` forgets the access token and retries; `403` and
  `THIRD_PARTY_AUTH_ERROR` fail the message as the channel's fault;
  `SENDER_ID_MISMATCH` (one phone with a token from another Firebase
  project, such as a debug build) fails it against that phone, like
  `INVALID_ARGUMENT`; `429`/`5xx` retry. Concurrent sends share one access
  token request.
- **iOS (APNs token auth, `lib/push/apns.ts`).** One HTTP/2 connection per
  pass to `api.push.apple.com` (or `api.sandbox.push.apple.com`), an ES256
  provider token (`kid`, `iss`) reused for 50 minutes, and per message
  `apns-topic` (the bundle ID), `apns-push-type: alert`, `apns-priority` (10
  for `essential`, else 5), `apns-expiration` (the notice's expiry) and a
  body of `aps.alert` (title, body), `sound` and `url`, `kind`, `tag`. `410`
  deletes the phone; `400 BadDeviceToken` or `DeviceTokenNotForTopic` fails
  the message and counts toward the phone (so a wrong environment setting
  never wipes every phone at once); `403` (a refused provider token, or a
  disallowed topic) is the channel's fault, `ExpiredProviderToken` signs a
  new token and retries; `429`/`5xx` retry.
- A failure the service blames on our credentials or settings
  (`channelFault`) never counts toward deleting a device. Only FCM's error
  code or Apple's `reason` is kept in `lastError`, from a fixed shape; the
  token goes only into the request to Google or Apple.
- Ten sends at a time, 100 per batch, at most 30 seconds per pass.

Clean-up (hourly, `lib/retention.ts`): sent and failed rows after 7 days,
pending rows past their expiry, ticket-page devices 7 days after their
event ends, account devices left stale by a session change for 30 days,
and phones whose app session was revoked or can no longer be refreshed.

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

## The Yuyu apps

Contract 1.10.0 of the mobile API (`docs/mobile-api.openapi.yaml`), through
the same core as Account → Notifications (`lib/core/push.ts`):

| Route | What it does |
| --- | --- |
| `GET /api/mobile/v1/me/push-devices` | Which app channels are on (`available.android`, `available.ios`), the categories with their wording, and the account's devices (browsers too) with `thisApp` marking the phone this app session registered. Never an endpoint or token. |
| `POST /api/mobile/v1/me/push-devices` | Registers this phone: `platform` (`android` or `ios`), `token` (the FCM registration token, or the APNs device token in hex) and an optional `deviceName`. Idempotent for the same token; a new token from the same app session replaces the old one; a token another account registered becomes this account's (the other account's row is deleted). Keeps the device's categories. `409 CONFLICT` when the platform's channel is off. |
| `PATCH /api/mobile/v1/me/push-devices/{deviceId}` | Sets the categories a device turned off. |
| `DELETE /api/mobile/v1/me/push-devices/{deviceId}` | Removes a device. |

Each acts on the caller's own devices only; anyone else's device is
`NOT_FOUND`. A phone is tied to the app session that registered it and to
the account's `sessionVersion`, so the app registers again after each
sign-in, and whenever the platform gives it a new token. Changes use the
`pushDevice` limit (30 a minute per account) beside the mobile API's own,
and are personal preferences, not audited.

A notification's tap target is `data.url` on Android and the top-level
`url` on iOS: a path on this site, which the app opens in its own screens
or the browser. `tag` is the notification's id, so a repeat replaces
rather than stacks. Payloads never carry a token.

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
- **Endpoints and device tokens are bearer values**: encrypted at rest,
  never returned to a browser or an app (devices are named by id; "this
  browser" is found by the browser re-sending its own endpoint, which only
  it holds), never logged, audited or put in errors or exports. App tokens
  are checked for their platform's shape (FCM: letters, digits, `-`, `_`,
  `:`; APNs: hex) before they are stored or placed in a request path.
- **App channel credentials** (the FCM service account, the APNs signing
  key) are write-only in Settings, AES-GCM ciphertext with a purpose prefix
  under the domain-separated instance key, decrypted only by the worker to
  send, and never in logs, audits, errors or the page.
- **App devices follow the app session**: a phone registers only through a
  live mobile session of its own account, and signing out, **Sign out
  everywhere**, a password change or a refresh-token reuse deletes it.
- **Ownership**: account actions act on the signed-in person's own devices;
  a browser another account had subscribed becomes the new account's (the
  old row is deleted), so a shared computer never shows one person's
  notices to the next. A phone's app token is handed over the same way, and
  for the same reason: the token belongs to the app install, not the person,
  so after someone else signs in to the app (the earlier account's sign-out
  may never have reached the server: offline, or the app's data cleared) the
  phone must stop showing the earlier account's notices. Refusing the new
  account instead would keep sending them there. Taking a token over needs
  the token itself, which only the phone and its push service hold, and a
  live app session of the new account. Ticket actions take the ticket link as their only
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
  account's devices, phones included (description, platform, when added,
  last delivery, categories turned off), never the endpoint, token or
  digest. Account devices are deleted with the account; ticket-page devices
  when the registration is anonymised (account deletion, retention) and 7
  days after the event; phones when their app session signs out or can no
  longer be refreshed.
- `PushMessage`: a transient queue, not exported, deleted with its device and
  purged after 7 days.
