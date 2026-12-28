# Wallet passes

[Documentation index](README.md) · [Features](FEATURES.md#wallet-passes) · [Roadmap 2027, item 5.3](ROADMAP_2027.md)

Guests can keep a confirmed ticket in Apple Wallet or Google Wallet. This page
is the design contract for wallet passes: static passes (version 1) and, when
a super admin turns them on, [live updates](#live-updates) (version 2).

## What a guest sees

- **Add to Apple Wallet** and **Save to Google Wallet** on a confirmed ticket
  page (`/ticket/:token`), on an event-group pass page (`/pass/:viewToken`),
  and in the confirmation email (also on each confirmed child's ticket listed
  in a parent's email, and in the crew ticket email).
- Only organisations that turn wallet passes on show them: an owner or admin
  switches on **Offer wallet passes** in the organisation's settings
  (`Organisation.walletPassesEnabled`, default off, `org.settings`). An
  organisation that never turns it on sees no change.
- Only the wallets a super-admin has set up are shown. With neither set up,
  nothing changes anywhere, whatever organisations chose.
- The pass shows the event title, date and time in the event's time zone, the
  venue (or "Online"), the guest's name, the organisation, the event colour as
  the background, the event cover as the strip image (Apple) or hero image
  (Google), the organisation logo when there is one, and the same QR value as
  the ticket: the registration's check-in code
  ([Ticket check-in codes](SECURITY.md#ticket-check-in-codes)), which only
  lets staff check the holder in. A crew ticket says so.
- With venue coordinates on the event, Apple Wallet suggests the pass on the
  lock screen near the venue.
- **Static** while live updates are off (the default): if the event changes,
  the guest adds the pass again. Apple replaces the old copy (same serial
  number). Google keeps the first copy of a pass id, so a changed event is
  saved as a new pass and the old one can be removed in the app.
- **Live** once a super admin turns on [live updates](#live-updates): passes
  handed out from then on update themselves when the event's time or place
  changes, and are voided when the ticket is cancelled or used at check-in.

## Who gets a pass

A ticket gets a pass only while all of these hold (`ticketWalletEligible` in
`lib/wallet/source.ts`, shared by the ticket page and the routes):

- the event's or series' organisation has turned wallet passes on;
- the registration is `CONFIRMED` (waitlisted, pending and declined get none);
- it is an ordinary ticket, not an event-group pass registration (those use
  their pass);
- the event or series is not cancelled;
- it has not been used at the door, unless the event checks guests in each day
  ([Daily check-in](DAILY_CHECK_IN.md)), whose QR is shown again the next day.

An event-group pass of an organisation that turned wallet passes on gets one
wallet pass when it has at least one confirmed
place at an event that isn't cancelled. Its QR is the pass's scan code, which
checks the holder in to each of their events. Every child has their own ticket
or pass, so every child gets their own wallet pass.

## Routes

| Route | Credential | Answer |
| --- | --- | --- |
| `GET /api/ticket/:token/wallet/apple` | The ticket token in the path | A signed `.pkpass` (`application/vnd.apple.pkpass`) |
| `GET /api/ticket/:token/wallet/google` | The ticket token in the path | `303` to `https://pay.google.com/gp/v/save/<jwt>` |
| `GET /api/pass/:viewToken/wallet/apple` and `/google` | The pass view token in the path | As above, for the group pass |
| `GET /api/wallet/images/:variant/<key>.png` | None (public) | A PNG rendition of a public event cover or organisation logo, for Google's image fetcher |
| `/api/wallet/apple/v1/…` | A live pass's authentication token | The PassKit web service, see [Live updates](#live-updates) |

- Every refusal (unknown or malformed token, a ticket without a pass, an
  organisation that hasn't turned passes on, an unknown provider, a provider
  that isn't set up) is the same plain 404.
- `Cache-Control: private, no-store`, `Referrer-Policy: no-referrer` and
  `X-Robots-Tag: noindex`; `next.config.ts` also sends `no-referrer` for
  everything under `/api/ticket/:token/` and `/api/pass/:viewToken/`.
- Rate limited per client address: `walletPass` 60 a minute, `walletImage`
  120 a minute (`lib/rateLimit.ts`).
- Saved credentials that cannot be decrypted (a changed
  `MFA_ENCRYPTION_KEY`) or a signing failure give a plain `503` and a redacted
  operational alert (`source: wallet`), never the token.
- The image route only accepts event-cover and organisation-logo derivatives
  (the same files `/api/uploads` already serves publicly), renders them under
  the shared heavy-image slots, and caches the result per process.

## Organisation switch

**Settings → Wallet passes → Offer wallet passes** on the organisation
dashboard, for owners and admins (`org.settings`). The thin action
`setOrganisationWalletPassesAction` calls `setOrganisationWalletPasses` in
`lib/core/organisationWallet.ts`, which validates strictly, rate limits,
checks the membership and records `ORGANISATION_WALLET_PASSES_UPDATED`
(`{ enabled }`). The ticket page, the pass page, both wallet routes and the
confirmation and crew emails (`getOrganisationWalletAvailability`) read the
flag on every request, so turning it off hides the buttons and refuses new
passes at once; passes already on guests' phones still scan, because they
carry the ticket's own QR value.

## Instance settings

Super admin → **Settings** → **Wallet passes** (`app/actions/wallet-settings.ts`,
`lib/core/walletSettings.ts`), super-admin with MFA step-up only:

- **Apple Wallet**: pass type ID, team ID, the Pass Type ID certificate (PEM),
  its private key (PEM, optional passphrase) and the Apple WWDR intermediate
  (PEM). On save the server checks that the key belongs to the certificate,
  that the WWDR certificate issued it, that it is current, and that its UID
  and OU match the pass type and team IDs. The key is stored unencrypted-PEM
  inside the encrypted bundle; the passphrase is used once and not kept.
- **Google Wallet**: issuer ID and the service account key file (JSON). Only
  the service account address and private key are kept. The issuer ID can be
  corrected without pasting the key again.
- The certificates and keys are one AES-GCM ciphertext per provider under the
  domain-separated instance key (`lib/instanceConfigSecrets.ts`): the
  `appleWalletKeysEncrypted` and `googleWalletKeyEncrypted` columns. The pass
  type ID, team ID, certificate expiry, issuer ID and service account address
  are plain columns, because the settings page shows them.
- Write-only: the form starts empty and never receives a key, certificate or
  file. Audit events `WALLET_SETTINGS_UPDATED` (provider and identifiers only)
  and `WALLET_SETTINGS_REMOVED`.
- An expired Apple certificate hides the Apple button until a new one is
  saved; the settings page says so.

## How passes are built

- `lib/wallet/source.ts` loads what a pass shows (`WalletPassContent`) from a
  ticket or pass token.
- Apple (`lib/wallet/apple.ts`): `pass.json` (event ticket style,
  `sharingProhibited`, `relevantDate`/`relevantDates`, up to 10 `locations`,
  QR barcode), PNG images (`icon` always, `logo` and `strip` when there is a
  logo or cover), `manifest.json` with SHA-1 digests, and a detached CMS
  signature (`lib/wallet/cms.ts`: SHA-256, signed attributes, the pass
  certificate and the WWDR intermediate), zipped by `lib/wallet/zip.ts`. No
  `webServiceURL` or `authenticationToken`: a v1 pass never calls back.
- Google (`lib/wallet/google.ts`): an event ticket class per event (or series,
  or group) and an object per ticket, inside a "Save to Google Wallet" JWT
  signed RS256 with the service account key. Yuyu makes no call to Google; the
  guest's browser opens the save link. Class and object ids are
  `<issuer>.yuyu-…-<id>-<digest of the shown details>`, so they never carry
  the QR value.
- No new dependencies: CMS, ZIP and JWT use Node's `crypto`, `zlib` and the
  existing `jose`.

## Privacy

- With live updates off, no table and nothing stored per guest: passes are
  built on request. Live updates store the delivery state described under
  [Live updates](#live-updates), never the QR value or a token.
- An Apple pass goes only to the guest's device. Saving to Google Wallet sends
  the guest's name, the event details and the QR value to Google, because the
  guest chose to; the confirmation and ticket page make that a separate button.
  With live updates, later changes to a saved Google pass (the event details,
  the holder's name, its state) go to Google too, and Apple's push service
  learns only that a pass type's device should check for an update. The
  built-in privacy policy says both.
- The QR value is the same value as on the ticket page: the registration's
  check-in code, never the ticket token that the wallet route takes in its
  path. The QR value is never logged, audited, put in a webhook, an error,
  an identifier or a URL other than the guest's own save link.
- A pass saved before check-in codes existed holds the ticket token in its
  barcode; check-in accepts both, but that barcode contains the guest's
  ticket link. The digests carry a constant that says which kind of value
  the QR holds (`TICKET_QR_GENERATION` in `lib/wallet/content.ts`, never the
  value), so older passes are replaced as follows:
  - **Live updates on.** The migration that added check-in codes marks the
    live passes of confirmed registrations due, and the update worker
    delivers each one again once: Apple devices are pushed and download the
    pass with the check-in code, and the Google object is patched with it.
    This runs at the worker's usual pace (see [Live updates](#live-updates)).
  - **Live updates off (static passes).** Nothing reaches a pass that is
    already saved. An Apple pass keeps its old barcode until the guest adds
    it again from the ticket page. A Google pass that is saved again gets a
    new object with the check-in code (its id includes the digest); the
    older object stays in the guest's wallet until they remove it.

## Venue coordinates

`Event.latitude` and `Event.longitude` (WGS 84 decimal degrees, both or
neither, CHECK `Event_venue_coordinates`) are set in the event's **Details**
under **Venue coordinates**. They are optional, cleared for online events,
copied when an event is cloned, not part of any public page or API, and used
only for wallet pass locations. A group pass lists the coordinates of its
confirmed events (up to ten).

## Live updates

Off by default. A super admin turns on **Keep wallet passes up to date** under
Super admin → Settings → Wallet passes (`InstanceSetting.walletLiveUpdatesEnabled`,
`setWalletLiveUpdatesAction`, audited as `WALLET_LIVE_UPDATES_UPDATED` with
`{ enabled }`). Only passes handed out while it is on are kept up to date;
passes saved earlier stay static. The organisation switch still applies:
an organisation that turns wallet passes off gets no new passes and no more
updates, and the web service stops answering for its passes.

### What updates

| Change | Apple Wallet | Google Wallet |
| --- | --- | --- |
| Time, date, time zone, place, online/in person, coordinates, title, cover, colour, organisation name or logo, the holder's name, a group pass's places | Push; the device downloads the new pass. Date, time and venue changes show a lock-screen message | Class and object patched |
| Registration cancelled, declined, waitlisted, deleted; event, series or every place of a group pass cancelled | Pass **voided** (status "Cancelled", no QR code) | Object `INACTIVE` |
| Ticket used at check-in (single-use events only; daily check-in keeps the QR) | Pass **voided** (status "Checked in", no QR code) | Object `COMPLETED` |

A guest's account name is picked up at the pass's next update; everything
else in the table is noticed by the database triggers below.

### How it works

- **Recording** (`lib/wallet/live.ts`). A download while live updates are on
  creates or updates one `WalletPass` row per ticket or group pass (serial
  number `ticket-<rsvpId>` or `pass-<passId>`), holding the source link, the
  event, series or group key, a snapshot of the title, dates and time zone, a
  digest of what the pass shows (`contentVersion`), what devices were last
  told (`deliveredVersion`) and `changedAt` in whole seconds.
- **Apple**. A live pass gets `webServiceURL` =
  `<NEXT_PUBLIC_BASE_URL>/api/wallet/apple` and a fresh random 256-bit
  `authenticationToken` per download, stored only as a SHA-256 digest
  (`WalletPassToken`); the newest ten per pass stay valid, so every device the
  guest added it to keeps updating. Apple requires https: without a public
  https address, Apple passes stay static (the settings page says so).
- **Google**. A live save link uses stable ids,
  `<issuer>.yuyu-live-ticket-<rsvpId>` (or `-pass-<passId>`) for the object and
  `<issuer>.yuyu-live-e-<eventId>` (`-s-<seriesId>`, `-g-<groupId>`) for the
  class, and marks the row `googleIssued`.
- **Change triggers** (migration `20270205153140_wallet_pass_updates`). One
  trigger function marks matching `WalletPass` rows due (`refreshAt`) after a
  shown column changes on `RSVP` (status, check-in, crew, guest name or email,
  account, pass link; a group pass also on a new or deleted place), `Event`,
  `EventPage` (colour, published), `EventInstance`, `EventSeries`,
  `EventGroup`, `Organisation` (name, slug, logo, wallet switch) and `Pass`
  (name). A deleted registration or group pass clears the row's link through
  `ON DELETE SET NULL`, and a `BEFORE UPDATE` trigger on `WalletPass` marks it
  due, so a cancellation is delivered as a voided pass built from the
  snapshot (no guest details). The triggers only write `WalletPass`, catch
  every error (logged as a SQLSTATE warning) and never fail the original write.
- **Worker** (`lib/wallet/updates.ts`). Every minute beside the outbox drain
  (and in `POST /api/internal/outbox`), only while the switch is on: claims
  due rows with `FOR UPDATE SKIP LOCKED` under a five-minute lease, rebuilds
  each pass and compares a digest of what it shows (status included). Only a
  real change moves `changedAt` on and is delivered:
  - Apple: an empty push to each registered device's push token over HTTP/2
    to `api.push.apple.com`, with the pass type certificate as the TLS client
    certificate and the pass type ID as topic (`lib/wallet/apns.ts`). Apple's
    "gone" answers (410, `BadDeviceToken`, `DeviceTokenNotForTopic`) delete
    the registration.
  - Google: a PATCH of the class (once per class per pass of the worker) and
    of the object (`lib/wallet/googleApi.ts`), with a service-account access
    token (scope `wallet_object.issuer`). A 404 means nobody saved it yet.
    Only a pass built from its ticket or group pass patches the class, which
    every pass of the event, series or group shares; a pass built from a
    deleted registration's snapshot patches only its own object. A voided
    object is patched with its state and the "About this pass" text alone,
    and its stored QR value is cleared (`barcode: null`; if Google refuses
    that, the state is sent without it), so the check-in value is never sent
    again. A failed token request is remembered for a minute.
  - Each run stays well inside its five-minute lease: the 40-second budget is
    checked before every pass, Google is left alone for the rest of a run
    after its first temporary failure (the remaining passes are retried), and
    passes a run didn't get to are released for the next run without
    counting as a failed attempt.
  - Apple pushes are paced at 120 devices per run (one run a minute). Every
    pushed phone asks for its changed serials and downloads the pass at
    once, and phones on one venue Wi-Fi or carrier network share an address,
    so this keeps a venue under the web service's and the proxy's per-address
    limits (300 requests a minute). A change to a large event therefore
    reaches every phone over several minutes (about 1,200 devices in ten).
  - Network errors, 429 and 5xx are retried after 1 min, 5 min, 15 min, 1 h
    and 3 h (six attempts in all), then given up with one warning. A refused
    certificate, topic or Google permission raises one redacted alert
    (`source: wallet`) per pass of the worker.
- A change found while serving a pass (before the worker ran) moves the
  version on there and leaves the pushes to the worker, so a device never gets
  a stale 304.

### PassKit web service

Under `/api/wallet/apple/v1/`, as Apple Wallet calls it
(`lib/wallet/webService.ts`, thin routes in `app/api/wallet/apple/v1/`):

| Route | Credential | Answer |
| --- | --- | --- |
| `POST devices/:device/registrations/:passType/:serial` | `Authorization: ApplePass <token>` of that serial | `201` new, `200` known; body `{ "pushToken": "<hex>" }` (4 KB cap) |
| `DELETE devices/:device/registrations/:passType/:serial` | The same | `200` |
| `GET devices/:device/registrations/:passType?passesUpdatedSince=<tag>` | None (Apple sends none) | `200 { serialNumbers, lastUpdated }` or `204` |
| `GET passes/:passType/:serial` | The same as `POST` | The pass with `Last-Modified`, or `304` for `If-Modified-Since` |
| `POST log` | None | `200`; the body (64 KB cap) is read and discarded, never logged |

- With live updates off, Apple Wallet not set up, another pass type, a
  malformed path, an unknown, altered or other pass's token, or an
  organisation that turned passes off, the answer is the same `401` (`204`
  for the serials list), so nothing tells which passes exist.
- A device's pass answer carries the same token the device sent, so Yuyu
  never needs a token it cannot recompute.
- The serials list repeats passes changed up to 60 seconds before the tag;
  `If-Modified-Since` makes the repeat a cheap `304`.
- At most ten devices per pass (the longest-quiet ones go first).
- Rate limited per client address: `walletService`, 300 a minute.
- `Cache-Control: private, no-store`, `X-Robots-Tag: noindex`.

### Live-update data

| Table | Holds | Gone when |
| --- | --- | --- |
| `WalletPass` | Serial number, ticket or group pass link, event/series/group key, title, dates, time zone, version digests, `changedAt`, retry state | 30 days after the event ends (`lib/retention.ts`), when its registration is anonymised (personal data registry), or with its organisation |
| `WalletPassToken` | SHA-256 digests of authentication tokens, last use | With its pass; beyond the newest ten |
| `WalletDeviceRegistration` | Wallet's device library id and the push token, AES-GCM encrypted under the instance key with a purpose prefix (`lib/wallet/pushTokens.ts`) | When the device unregisters, Apple reports it gone, or with its pass |

None of them is in the personal export (delivery state, digests and device
ids); see [Personal data](PERSONAL_DATA.md).

### Operating it

- Outbound HTTPS to `api.push.apple.com:443`, `oauth2.googleapis.com` and
  `walletobjects.googleapis.com` must be allowed.
- The Google service account must be allowed to manage the issuer's passes in
  the Google Pay & Wallet Console (the same access the save links need) and
  the Google Wallet API enabled in its Cloud project.
- Removing a provider's credentials stops its deliveries; turning the switch
  off stops the worker and the web service and keeps the rows until they
  expire, so turning it back on resumes.

## Not yet

- Wallet links in the event-group booking email (its pass links open the pass
  page, which has the buttons) and in the mobile API.
- Official Apple and Google badge artwork: the buttons are plain text buttons.
- Updating passes saved before live updates were turned on (their Google ids
  carry a version digest, and their Apple copies have no web service).
