# Wallet passes

[Documentation index](README.md) · [Features](FEATURES.md#wallet-passes) · [Roadmap 2027, item 5.3](ROADMAP_2027.md)

Guests can keep a confirmed ticket in Apple Wallet or Google Wallet. This page
is the design contract for version 1 (static passes). Live updates (version 2)
are planned separately.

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
  the ticket. A crew ticket says so.
- With venue coordinates on the event, Apple Wallet suggests the pass on the
  lock screen near the venue.
- **Static**: if the event changes, the guest adds the pass again. Apple
  replaces the old copy (same serial number). Google keeps the first copy of a
  pass id, so a changed event is saved as a new pass and the old one can be
  removed in the app.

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

- No new table and nothing stored per guest: passes are built on request.
- An Apple pass goes only to the guest's device. Saving to Google Wallet sends
  the guest's name, the event details and the QR value to Google, because the
  guest chose to; the confirmation and ticket page make that a separate button.
- The QR value is the same bearer value as on the ticket page. It is never
  logged, audited, put in a webhook, an error, an identifier or a URL other
  than the guest's own save link.

## Venue coordinates

`Event.latitude` and `Event.longitude` (WGS 84 decimal degrees, both or
neither, CHECK `Event_venue_coordinates`) are set in the event's **Details**
under **Venue coordinates**. They are optional, cleared for online events,
copied when an event is cloned, not part of any public page or API, and used
only for wallet pass locations. A group pass lists the coordinates of its
confirmed events (up to ten).

## Not in version 1

- Live updates: the PassKit web service, per-pass authentication tokens, APNs
  pushes when the time or place changes or the ticket is cancelled or checked
  in, and patching Google objects (version 2).
- Wallet links in the event-group booking email (its pass links open the pass
  page, which has the buttons) and in the mobile API.
- Official Apple and Google badge artwork: the buttons are plain text buttons.
