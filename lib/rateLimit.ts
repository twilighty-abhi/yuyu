import crypto from "crypto";
import type { NextRequest } from "next/server";
import Redis from "ioredis";
import { REDIS_FAIL_FAST_OPTIONS } from "@/lib/redisOptions";
import { looksLikeEmailAddress, mailboxKey } from "@/lib/mailboxKey";
import { rateLimitAddress, resolveClientIp } from "@/lib/clientIp";
import { insecureTestModeEnabled } from "@/scripts/transport-relaxations.mjs";

export type Bucket =
  | "global"
  | "action"
  | "create"
  | "auth"
  | "signInAccountClient"
  | "signInAccount"
  | "signInFailureAudit"
  | "signup"
  | "emailVerification"
  | "passwordReset"
  | "rsvp"
  | "rsvpIp"
  | "rsvpIpDaily"
  | "rsvpEmail"
  | "rsvpEmailHourly"
  | "rsvpEmailDaily"
  | "doorRegistrationKeyHourly"
  | "doorRegistrationKeyDaily"
  | "doorRegistrationIpHourly"
  | "doorRegistrationIpDaily"
  | "groupBookingPlacesIp"
  | "passManageLinkIp"
  | "passManageLinkEmail"
  | "registrationNotice"
  | "feedback"
  | "upload"
  | "invite"
  | "broadcast"
  | "broadcastTest"
  | "broadcastDraft"
  | "checkin"
  | "checkinUser"
  | "checkinStation"
  | "checkinSync"
  | "globalVerified"
  | "actionVerified"
  | "verifiedIp"
  | "checkinStationPin"
  | "checkinStationPinFailures"
  | "checkinStationPinIpFailures"
  | "checkinStationUnlockIp"
  | "search"
  | "page"
  | "pageVerified"
  | "pagePrefetch"
  | "apiRead"
  | "apiCredentialFailure"
  | "mcpOAuthRegister"
  | "mcpOAuthRegisterCeilingAlert"
  | "mcpOAuthToken"
  | "apiWrite"
  | "apiMutation"
  | "apiConfirmationEmail"
  | "dataExport"
  | "orgAnalyticsExport"
  | "analyticsLive"
  | "orgAnalyticsView"
  | "pageView"
  | "formEvent"
  | "ticketStatus"
  | "ticketEvents"
  | "nowScreen"
  | "shortLink"
  | "mobileAuth"
  | "googleIdTokenUse"
  | "mobileApi"
  | "clientError"
  | "webhookManage"
  | "integrationManage"
  | "emailTemplateManage"
  | "badgeDesign"
  | "badgePrintRun"
  | "badgePrintBatch"
  | "emailTemplatePreview"
  | "emailTemplateTest"
  | "webhookTest"
  | "attendanceCheckSend"
  | "attendanceCheckSettings"
  | "attendanceCheckLink"
  | "attendanceCheckReply"
  | "report"
  | "certificateDownload"
  | "ticketDownload"
  | "walletPass"
  | "walletImage"
  | "slidesDownload"
  | "speakerPortalUpload"
  | "speakerPortalUploadIp"
  | "walletService"
  | "ogImage"
  | "certificateMail"
  | "crewShiftEmail"
  | "crewShiftScheduleEvent"
  | "calendarFeed"
  | "calendarFeedManage"
  | "agenda"
  | "agendaIp"
  | "sponsorLead"
  | "sponsorLeadIp"
  | "sponsorLeadExport"
  | "sponsorCountIp"
  | "sponsorCountRepeat"
  | "emailUnsubscribe"
  | "emailPreferences"
  | "proposalSubmit"
  | "proposalManage"
  | "followRequestIp"
  | "followRequestEmail"
  | "follow"
  | "followConfirm"
  | "followerAnnouncement"
  | "pushDevice"
  | "pushDeviceIp"
  | "eventPush"
  | "guestDataRequestIp"
  | "guestDataRequestEmail"
  | "guestDataAction"
  | "guestDataActionIp";

const limits: Record<Bucket, { max: number; windowMs: number }> = {
  global: { max: 300, windowMs: 60_000 },
  action: { max: 180, windowMs: 60_000 },
  create: { max: 20, windowMs: 60 * 60_000 },
  auth: { max: 10, windowMs: 60_000 },
  // Password sign-in, web and mobile (checkSignInRateLimit in
  // lib/actionRateLimit.ts), on top of `auth` per client address. First: one
  // client address against one account.
  signInAccountClient: { max: 10, windowMs: 10 * 60_000 },
  // Then: one account across all client addresses. A single address adds at
  // most 10 per 10 minutes (60 an hour), so it takes at least ten addresses to
  // reach this within the hour and many more to hold an account closed.
  signInAccount: { max: 600, windowMs: 60 * 60_000 },
  // One SIGN_IN_PASSWORD_FAILED audit row per account per window (lib/credentialsAuth.ts).
  signInFailureAudit: { max: 1, windowMs: 15 * 60_000 },
  signup: { max: 5, windowMs: 60 * 60_000 },
  emailVerification: { max: 5, windowMs: 60 * 60_000 },
  passwordReset: { max: 5, windowMs: 60 * 60_000 },
  // Organiser attendee updates and cancelling by ticket link (per user or token, and per IP).
  rsvp: { max: 10, windowMs: 60_000 },
  // Public sign-ups (web form, POST /api/rsvp, mobile RSVP, crew link, and
  // event-group bookings): generous per address, because a school, college,
  // office or venue network puts many people behind one IP, and tight per
  // email, which is what actually stops one person flooding an event.
  rsvpIp: { max: 100, windowMs: 60_000 },
  // Guest sign-ups (an email typed on the form) per address per day: a busy
  // venue stays well under it, a script mailing strangers does not. Door
  // registrations have their own per-address caps below instead.
  rsvpIpDaily: { max: 1000, windowMs: 24 * 60 * 60_000 },
  // Per mailbox (`+tag` and Gmail dots ignored, lib/mailboxKey.ts).
  rsvpEmail: { max: 10, windowMs: 60_000 },
  // Emails queued for one mailbox by guest sign-ups, per hour and per day,
  // on top of the per-minute limit. Counted only when one was really queued
  // (recordGuestConfirmation): never for a request that was refused or
  // failed validation, nor for a repeat that sent nothing. A request is
  // refused while a count is full.
  // A person or family sharing one inbox stays far under both; a class of up
  // to 60 registered one by one within an hour through one inbox still fits.
  rsvpEmailHourly: { max: 60, windowMs: 60 * 60_000 },
  rsvpEmailDaily: { max: 120, windowMs: 24 * 60 * 60_000 },
  // Door registration (POST /api/door-registration), per door link, from
  // every address together, with or without an email. Counts registrations
  // actually created (recordDoorRegistration): an invalid form, a wrong key,
  // a full or closed event cost the link nothing. Guests register on their
  // own phones in parallel, so the pace is set by arrivals: 20 a minute for
  // a whole hour. Replacing the link starts a new count.
  doorRegistrationKeyHourly: { max: 1200, windowMs: 60 * 60_000 },
  doorRegistrationKeyDaily: { max: 6000, windowMs: 24 * 60 * 60_000 },
  // Door registration attempts per client address, across every door link,
  // counted for every request. Each is half of one link's cap: the windows
  // are fixed and start independently, so an address can spend the end of
  // one of its windows and the start of the next inside a single window of
  // the link, and two halves still do not exceed the link's cap. A venue
  // whose guests share one network has room for 10 attempts a minute all
  // hour and 3,000 a day through it (guests on mobile data count apart);
  // the first refusal in a window raises one operator alert. Door
  // registrations do not count against `rsvpIpDaily`.
  doorRegistrationIpHourly: { max: 600, windowMs: 60 * 60_000 },
  doorRegistrationIpDaily: { max: 3000, windowMs: 24 * 60 * 60_000 },
  // Event-group bookings, weighted by the registrations each one creates
  // (people x events, at most 40 a booking): about fifteen full-size family
  // bookings a minute from one network, so one client can't book an event's
  // places away faster than door staff can react.
  groupBookingPlacesIp: { max: 600, windowMs: 60_000 },
  // Event-group manage-link emails (lost pass, repeat registration): strict
  // per email, because each one goes to that inbox and rotates its link, and
  // generous per address, because a whole venue's families share one network.
  // Kept apart from `passwordReset` so neither can use up the other.
  passManageLinkIp: { max: 100, windowMs: 60 * 60_000 },
  passManageLinkEmail: { max: 5, windowMs: 60 * 60_000 },
  // The guest form's repeat answer for an address that is already registered
  // or belongs to an account (lib/rsvpCore.ts): at most one resent ticket or
  // "sign in to register" email per address and event every 15 minutes. The
  // on-screen answer is the same either way; extra emails are skipped silently.
  registrationNotice: { max: 1, windowMs: 15 * 60_000 },
  // Call for speakers (docs/SPEAKER_CALL.md): proposals per client address
  // and per email (each sends a receipt), and edits or withdrawals per
  // manage link or account.
  proposalSubmit: { max: 20, windowMs: 60 * 60_000 },
  proposalManage: { max: 30, windowMs: 60_000 },
  feedback: { max: 8, windowMs: 60_000 },
  // Shared by every image upload (covers, logos, speaker photos, sponsor logos,
  // media, certificates, crew photos). Building one event page can take dozens.
  upload: { max: 60, windowMs: 60 * 60_000 },
  invite: { max: 30, windowMs: 60 * 60_000 },
  broadcast: { max: 10, windowMs: 60 * 60_000 },
  // Tests only reach the organiser's own inbox; kept apart so testing never blocks the real send.
  broadcastTest: { max: 20, windowMs: 60 * 60_000 },
  // Draft autosave and discard in the Emails tab. Saves fire about 1.5s after
  // typing stops, so a steady writer stays well under this.
  broadcastDraft: { max: 60, windowMs: 60_000 },
  checkin: { max: 180, windowMs: 60_000 },
  // Event-day check-in (docs/SECURITY.md, "Rate limits"): a signed-in desk is
  // limited per user and an unlocked PIN station per device, never by the
  // venue IP that every gate device shares.
  checkinUser: { max: 300, windowMs: 60_000 },
  checkinStation: { max: 300, windowMs: 60_000 },
  // Offline sync writes per user, charged per item that needs a write; kept
  // apart from `checkinUser` so syncing a backlog never refuses live scans.
  checkinSync: { max: 300, windowMs: 60_000 },
  // proxy.ts: requests that carry a verified session or station proof are
  // limited per user/device instead of the per-IP `global`/`action` buckets,
  // under a per-IP ceiling ten times the anonymous one.
  globalVerified: { max: 600, windowMs: 60_000 },
  actionVerified: { max: 360, windowMs: 60_000 },
  verifiedIp: { max: 3000, windowMs: 60_000 },
  checkinStationPin: { max: 5, windowMs: 60_000 },
  // Wrong station PINs per event and PIN version from every address together
  // (docs/SECURITY.md): a PIN guess spread over many addresses still runs
  // out. Each attempt is reserved before the PIN is compared and given back
  // when it is right, so only failures count and parallel guesses can't
  // overshoot. Already-unlocked devices are not affected, and a new PIN
  // starts a new count. Devices that unlocked this event with this PIN
  // before, and signed-in check-in staff, neither count nor are refused
  // here: they have their own allowance below.
  checkinStationPinFailures: { max: 50, windowMs: 60 * 60_000 },
  // The same, per client address: a fifth of the event ceiling, so it takes
  // many addresses to lock a station for everyone. Also the own allowance
  // of a device that unlocked before (keyed by its signed device id) and of
  // a signed-in check-in staff member (keyed by account).
  checkinStationPinIpFailures: { max: 10, windowMs: 60 * 60_000 },
  // Station unlock attempts per client address across every event, existing
  // or not: bounds the bcrypt work one address can cause by inventing event
  // addresses, the same way whether or not a station exists.
  checkinStationUnlockIp: { max: 30, windowMs: 60_000 },
  search: { max: 60, windowMs: 60_000 },
  // proxy.ts: anonymous page and share-image renders per client address
  // (verified sessions and stations are exempt), and the router's own
  // prefetches, which Next answers without rendering the page body.
  page: { max: 240, windowMs: 60_000 },
  pageVerified: { max: 1200, windowMs: 60_000 },
  pagePrefetch: { max: 1200, windowMs: 60_000 },
  apiRead: { max: 600, windowMs: 60_000 },
  // Wrong secrets presented for an existing machine API credential id, per
  // credential (lib/api/v1/credentials.ts); the first in each hour is audited.
  apiCredentialFailure: { max: 10, windowMs: 60 * 60_000 },
  // MCP OAuth (docs/MCP.md): dynamic client registration per client address
  // (an assistant registers once per person, not per request; unused
  // registrations are deleted after three hours), and token and revocation
  // requests per client address (an assistant refreshes about once an hour).
  mcpOAuthRegister: { max: 20, windowMs: 60 * 60_000 },
  // One operator alert a day, instance-wide, when registration is paused at
  // its ceiling of unused registrations (lib/core/mcpOAuth.ts).
  mcpOAuthRegisterCeilingAlert: { max: 1, windowMs: 24 * 60 * 60_000 },
  mcpOAuthToken: { max: 60, windowMs: 60_000 },
  apiWrite: { max: 60, windowMs: 60_000 },
  // Core mutations made by a machine API client (lib/core/actor.ts), per
  // client: the same size as `apiWrite`, checked again inside lib/core so a
  // caller that skipped the route limit is still bounded.
  apiMutation: { max: 60, windowMs: 60_000 },
  // Registration confirmation emails a machine API client asked for with
  // `notify` (off by default), per client and day: an integration can
  // never turn Yuyu into a bulk mailer.
  apiConfirmationEmail: { max: 200, windowMs: 24 * 60 * 60_000 },
  dataExport: { max: 5, windowMs: 60 * 60_000 },
  // Organisation analytics CSV per signed-in owner/admin: counts only, but each one reads every event in the window.
  orgAnalyticsExport: { max: 20, windowMs: 60 * 60_000 },
  // The event Analytics tab's "Live now" card (GET /api/events/:eventId/analytics/live)
  // per signed-in user: it polls every 15 seconds while visible, so this leaves
  // room for several open tabs while capping what one account can make it count.
  analyticsLive: { max: 60, windowMs: 60_000 },
  // Organisation analytics page loads per signed-in owner/admin. Generous for
  // normal clicking through tabs and filters; past it the page shows a "slow
  // down" notice instead of running its queries.
  orgAnalyticsView: { max: 120, windowMs: 60_000 },
  // Page visit beacons (POST /api/visits) per client address. Generous, as
  // a venue or office shares one address; past it views are simply not counted.
  pageView: { max: 120, windowMs: 60_000 },
  // Registration form steps (POST /api/form-events) per client address: a few
  // per form a visitor opens; past it steps are simply not counted.
  formEvent: { max: 60, windowMs: 60_000 },
  // Public ticket check-in state. Attendees at one venue often share a NAT
  // address, so these stay generous while still bounding polling/reconnects.
  ticketStatus: { max: 120, windowMs: 60_000 },
  ticketEvents: { max: 60, windowMs: 60_000 },
  // "Now and next" venue screens poll every 30 seconds; many screens at one
  // venue share a NAT address, so this allows about a hundred per address.
  nowScreen: { max: 240, windowMs: 60_000 },
  // Public short-link lookups. Kept tight so the code space cannot be scanned.
  shortLink: { max: 30, windowMs: 60_000 },
  // Mobile app token refreshes per IP (one per device every ~15 minutes;
  // generous because a venue's organisers often share one NAT address).
  mobileAuth: { max: 30, windowMs: 60_000 },
  // A Google ID token is accepted once by mobile Google sign-in (lib/googleSignIn.ts):
  // keyed by a digest of the token's id, kept longer than a token lives (one hour).
  googleIdTokenUse: { max: 1, windowMs: 70 * 60_000 },
  // Authenticated mobile API requests per user, on top of the proxy IP limit.
  mobileApi: { max: 300, windowMs: 60_000 },
  // Browser crash reports forwarded to the operator alert webhook.
  clientError: { max: 10, windowMs: 60_000 },
  // Organisation webhook endpoint changes (create, edit, rotate, enable, delete).
  webhookManage: { max: 30, windowMs: 60_000 },
  // Integrations (docs/INTEGRATIONS.md): sync changes, Resync, disconnecting,
  // and loading an event's column choices in the "Add sync" dialog.
  integrationManage: { max: 30, windowMs: 60_000 },
  // Organisation email templates (docs/EMAIL_TEMPLATES.md): saves and resets,
  // the editor's live preview (debounced while typing), and test sends.
  emailTemplateManage: { max: 30, windowMs: 60_000 },
  emailTemplatePreview: { max: 120, windowMs: 60_000 },
  emailTemplateTest: { max: 10, windowMs: 60 * 60_000 },
  // Shared badge designs (docs/FEATURES.md, "Badge printing"): "Save for all desks".
  badgeDesign: { max: 30, windowMs: 60_000 },
  // Bulk badge printing (docs/FEATURES.md, "Bulk badge printing"): starting a
  // print run writes up to 5,000 rows, and each batch hands out up to 200
  // badges with their check-in QR values, so both stay well below a scrape.
  badgePrintRun: { max: 10, windowMs: 60_000 },
  badgePrintBatch: { max: 120, windowMs: 60_000 },
  // Webhook test sends and manual redeliveries each make an outbound request.
  webhookTest: { max: 20, windowMs: 60 * 60_000 },
  // Attendance confirmation (docs/FEATURES.md): organiser sends and reminders
  // queue one email per guest, so they share a tight hourly budget.
  attendanceCheckSend: { max: 10, windowMs: 60 * 60_000 },
  // The release-on-decline switch in the Emails tab.
  attendanceCheckSettings: { max: 30, windowMs: 60_000 },
  // Guests · People "Share attendance link": one guest per click, no email.
  attendanceCheckLink: { max: 60, windowMs: 10 * 60_000 },
  // Public replies on /attend/{token}, per link and per client address.
  attendanceCheckReply: { max: 10, windowMs: 60_000 },
  // Post-event PDF reports per signed-in admin: each one reads every registration and feedback answer.
  report: { max: 10, windowMs: 60 * 60_000 },
  // Rendered images (lib/imageWork.ts): certificate, ticket and share-card
  // renders per IP that miss the in-process cache. Cache hits are free, and
  // the limit leaves room for a whole venue behind one Wi-Fi address.
  certificateDownload: { max: 120, windowMs: 60_000 },
  ticketDownload: { max: 120, windowMs: 60_000 },
  // Wallet passes (docs/WALLET_PASSES.md): each one is signed on request, per
  // client address; the PNG renditions Google Wallet fetches miss the cache rarely.
  walletPass: { max: 60, windowMs: 60_000 },
  walletImage: { max: 120, windowMs: 60_000 },
  // Public session slides downloads (docs/SPEAKER_PORTAL.md), per client
  // address: each one reads a whole PDF (up to 25 MB) from storage.
  slidesDownload: { max: 30, windowMs: 60_000 },
  // Speaker portal link uploads (photo and slides chunks), per portal link.
  // A 25 MB slides file is 7 chunks, so this leaves room for several
  // replacements an hour.
  speakerPortalUpload: { max: 120, windowMs: 60 * 60_000 },
  // The same uploads per client address: speakers behind one venue or
  // company network share it, while each link keeps its own budget above.
  speakerPortalUploadIp: { max: 1200, windowMs: 60 * 60_000 },
  // The PassKit web service Apple devices call for live pass updates
  // (docs/WALLET_PASSES.md, "Live updates"): registrations, update checks and
  // pass downloads, per client address. Phones on one venue network share it.
  walletService: { max: 300, windowMs: 60_000 },
  ogImage: { max: 60, windowMs: 60_000 },
  // Certificate links e-mailed after feedback (lib/feedback.ts), per mailbox
  // and event per day (none at all while a link sent in the last day is unclaimed).
  certificateMail: { max: 3, windowMs: 24 * 60 * 60_000 },
  // Volunteer shifts (docs/VOLUNTEER_SHIFTS.md): "Send shift schedule" and a
  // shift edit with "Email the crew on this shift" each queue crew emails.
  crewShiftEmail: { max: 20, windowMs: 60 * 60_000 },
  // "Send shift schedule" per event, whoever presses it (each press emails
  // every crew member with an upcoming shift).
  crewShiftScheduleEvent: { max: 3, windowMs: 60 * 60_000 },
  // Calendar feeds and .ics downloads (lib/calendarPaths.ts), per client
  // address in the proxy instead of the page bucket. Calendar services fetch
  // many people's feeds from a few shared addresses, so this is wider.
  calendarFeed: { max: 600, windowMs: 60_000 },
  // Making a new personal feed link or turning it off, per signed-in person.
  calendarFeedManage: { max: 20, windowMs: 60 * 60_000 },
  // Personal agenda stars and the ticket holder's agenda read
  // (lib/core/agenda.ts): per signed-in person, or per ticket. Wide enough
  // to star a whole programme in a minute.
  agenda: { max: 120, windowMs: 60_000 },
  // Ticket holders' agenda stars and reads per client address. Hundreds of
  // guests star from one venue network (one NAT address) in the opening
  // hour, so this is venue-sized; the ticket key above bounds each link.
  agendaIp: { max: 3000, windowMs: 60_000 },
  // Sharing details with a sponsor and withdrawing them (lib/core/sponsorLeads.ts):
  // per signed-in person, or per ticket. A guest visits a few stands a minute.
  sponsorLead: { max: 30, windowMs: 60_000 },
  // Ticket holders sharing with sponsors per client address: guests at a venue
  // share one network address, so this is venue-sized like agendaIp.
  sponsorLeadIp: { max: 1500, windowMs: 60_000 },
  // A sponsor downloading its leads from the portal, per client address and per portal link.
  sponsorLeadExport: { max: 20, windowMs: 60 * 60_000 },
  // The sponsor report's website clicks and booth scans (lib/sponsorStats.ts),
  // per client address: venue-sized like sponsorLeadIp. Over it, the visitor
  // still goes where they asked; the click or scan just isn't counted.
  sponsorCountIp: { max: 1500, windowMs: 60_000 },
  // The same browser (address and user agent, hashed) clicking the same
  // sponsor's link, or opening its booth page, counts once in 30 minutes.
  sponsorCountRepeat: { max: 1, windowMs: 30 * 60_000 },
  // One-click unsubscribe (POST /api/email/unsubscribe) per client address.
  // Mail providers send these from shared servers, so the ceiling is wide;
  // the token itself is the authorisation.
  emailUnsubscribe: { max: 120, windowMs: 60_000 },
  // Changes on the preferences page (/email/preferences/:token) and Account →
  // Email preferences, per client address and per link or account. Counted
  // in memory when Redis is down, like one-click unsubscribe.
  emailPreferences: { max: 30, windowMs: 60_000 },
  // Follow an organisation (docs/FOLLOWERS.md). A guest's request sends a
  // confirmation email, so it is limited per client address and per mailbox
  // (and a repeat within ten minutes sends nothing new).
  followRequestIp: { max: 30, windowMs: 60 * 60_000 },
  followRequestEmail: { max: 5, windowMs: 60 * 60_000 },
  // Signed-in follow and unfollow (web and mobile), per user.
  follow: { max: 60, windowMs: 60 * 60_000 },
  // Confirmation links opened, per client address.
  followConfirm: { max: 30, windowMs: 60_000 },
  // "Email N followers": at most once per event anyway; per organiser.
  followerAnnouncement: { max: 10, windowMs: 60 * 60_000 },
  // Push notification devices (docs/PUSH_NOTIFICATIONS.md): turning
  // notifications on or off and choosing categories, per signed-in person or
  // per ticket link.
  pushDevice: { max: 30, windowMs: 60_000 },
  // Ticket holders per client address: a venue's guests share one network,
  // so this is venue-sized like `agendaIp`; the ticket key bounds each link.
  pushDeviceIp: { max: 3000, windowMs: 60_000 },
  // An organiser's "Send push", per organiser.
  eventPush: { max: 10, windowMs: 60 * 60_000 },
  // Guests' data requests (/my-data, docs/ACCOUNT_DELETION.md#guests-without-an-account).
  // A request may send a link, so it is limited per client address and per
  // mailbox (and a repeat within five minutes sends nothing new).
  guestDataRequestIp: { max: 20, windowMs: 60 * 60_000 },
  guestDataRequestEmail: { max: 5, windowMs: 60 * 60_000 },
  // Cancel and remove on the linked page: per link, and a wider cap per client address.
  guestDataAction: { max: 30, windowMs: 60_000 },
  guestDataActionIp: { max: 120, windowMs: 60_000 },
};

// Local fallback store
type Entry = { count: number; resetAt: number };
const memoryStore = new Map<string, Entry>();

/** Connection states in which Redis is known to be unavailable right now. */
const UNAVAILABLE_STATES = new Set(["reconnecting", "close", "end"]);

let redisClient: Redis | null = null;
let isRedisDisabled = false;

function allowTestMemoryFallback() {
  return insecureTestModeEnabled();
}

function getRedisClient(): Redis | null {
  if (isRedisDisabled) return null;
  if (redisClient) return redisClient;

  const redisUrl = process.env.REDIS_URL;
  if (redisUrl === "memory://" && allowTestMemoryFallback()) {
    isRedisDisabled = true;
    return null;
  }
  if (!redisUrl) {
    isRedisDisabled = true;
    return null;
  }

  try {
    redisClient = new Redis(redisUrl, REDIS_FAIL_FAST_OPTIONS);
    
    redisClient.on("error", () => {
      console.warn("[rateLimit] Redis client error");
    });
    
    return redisClient;
  } catch {
    console.error("[rateLimit] Redis client initialization failed");
    isRedisDisabled = true;
    return null;
  }
}

function keyFor(bucket: Bucket, id: string) {
  return `ratelimit:${bucket}:${id}`;
}

/**
 * The client address for per-address limits: what a trusted proxy wrote,
 * normalised, IPv6 grouped by /64, or a shared "unknown"/"invalid" identity
 * (lib/clientIp.ts). A client cannot choose it.
 */
/**
 * The per-client machine API limits, for the API access page (docs/API.md):
 * reads and writes a minute, and registration emails a day with `notify`.
 */
export const MACHINE_API_LIMITS = {
  readsPerMinute: limits.apiRead.max,
  writesPerMinute: limits.apiWrite.max,
  confirmationEmailsPerDay: limits.apiConfirmationEmail.max,
} as const;

export function getClientIp(request: NextRequest): string {
  return resolveClientIp(request.headers);
}

export function getClientIpFromHeaders(headers: Headers): string {
  return resolveClientIp(headers);
}

export { rateLimitAddress };

function incrementMemory(bucket: Bucket, id: string, amount = 1): number {
  const k = keyFor(bucket, id);
  const { windowMs } = limits[bucket];
  const now = Date.now();
  let entry = memoryStore.get(k);
  if (!entry || now >= entry.resetAt) {
    entry = { count: 0, resetAt: now + windowMs };
    memoryStore.set(k, entry);
  }
  entry.count += amount;
  return entry.count;
}

function peekMemory(bucket: Bucket, id: string): number {
  const entry = memoryStore.get(keyFor(bucket, id));
  return entry && Date.now() < entry.resetAt ? entry.count : 0;
}

function checkRateLimitMemory(bucket: Bucket, id: string): boolean {
  return incrementMemory(bucket, id) <= limits[bucket].max;
}

/**
 * `memoryWhenUnavailable`: when Redis is missing or failing, count in this
 * process instead of refusing. Only for limits whose refusal would take a
 * public read path down with Redis (proxy.ts page renders); security limits
 * such as sign-in keep failing closed.
 */
export type RateLimitOptions = { memoryWhenUnavailable?: boolean };

/** Returns true if the request is allowed; false if rate limited. */
export async function checkRateLimit(
  request: NextRequest,
  bucket: Bucket,
  options: RateLimitOptions = {},
): Promise<boolean> {
  return checkRateLimitById(bucket, getClientIp(request), options);
}

/** Check a bucket using a privacy-safe, caller-provided subject key. */
export async function checkRateLimitById(bucket: Bucket, id: string, options: RateLimitOptions = {}): Promise<boolean> {
  const redis = getRedisClient();
  const failClosed = process.env.NODE_ENV === "production" && !allowTestMemoryFallback() && !options.memoryWhenUnavailable;

  if (!redis) {
    if (failClosed) return false;
    return checkRateLimitMemory(bucket, id);
  }

  const k = keyFor(bucket, id);
  const { max, windowMs } = limits[bucket];

  // While ioredis is between reconnect attempts, answer at once instead of
  // queueing behind the backoff (production fails closed, as below).
  if (UNAVAILABLE_STATES.has(redis.status)) {
    if (failClosed) return false;
    return checkRateLimitMemory(bucket, id);
  }

  try {
    // Increment and expiry must be one Redis operation. A pipeline can leave
    // an unexpiring key behind if the process dies between INCR and PEXPIRE.
    const count = await redis.eval(
      "local c = redis.call('INCR', KEYS[1]); if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); end; return c",
      1,
      k,
      String(windowMs),
    );
    return Number(count) <= max;
  } catch {
    console.warn("[rateLimit] Redis check failed");
    if (failClosed) return false;
    return checkRateLimitMemory(bucket, id);
  }
}

const PAGE_REFUSAL_REPORT_MS = 5 * 60_000;
const pageRefusals = { count: 0, shared: 0, reportedAt: Number.NEGATIVE_INFINITY };

/**
 * Note that proxy.ts refused an anonymous page render. The first refusal
 * logs a warning (which reaches the operator alert channel when warnings are
 * enabled) and later ones are summed into at most one line per five minutes
 * per process, so a flood of refusals cannot flood the log. No address is
 * logged. Refusals from the shared `unknown`/`invalid` identity usually mean
 * a wrong TRUSTED_PROXY_IP_HEADER or TRUSTED_PROXY_HOPS (every visitor looks
 * the same), not one heavy client. Returns whether a line was written.
 */
export function notePageLimitRefusal(clientAddress: string, now = Date.now()): boolean {
  pageRefusals.count += 1;
  if (clientAddress === "unknown" || clientAddress === "invalid") pageRefusals.shared += 1;
  if (now - pageRefusals.reportedAt < PAGE_REFUSAL_REPORT_MS) return false;
  const shared = pageRefusals.shared > 0
    ? ` ${pageRefusals.shared} came from the shared "unknown"/"invalid" client identity: check TRUSTED_PROXY_IP_HEADER and TRUSTED_PROXY_HOPS (docs/CONFIGURATION.md, "Client address behind proxies").`
    : " If real visitors share one address (a large NAT or proxy), check TRUSTED_PROXY_HOPS.";
  console.warn(`[rateLimit] The anonymous page limit refused ${pageRefusals.count} request(s) in this process since the last report.${shared}`);
  pageRefusals.count = 0;
  pageRefusals.shared = 0;
  pageRefusals.reportedAt = now;
  return true;
}

/**
 * Count-only-failures limits (the station PIN cap per event): check whether a
 * bucket still has room without using any of it. Fails closed in production
 * when Redis is unavailable, like `checkRateLimitById`.
 */
export async function hasRateLimitRoom(bucket: Bucket, id: string): Promise<boolean> {
  const redis = getRedisClient();
  const fallback = () => (process.env.NODE_ENV === "production" && !allowTestMemoryFallback() ? false : peekMemory(bucket, id) < limits[bucket].max);
  if (!redis || UNAVAILABLE_STATES.has(redis.status)) return fallback();
  try {
    const count = await redis.get(keyFor(bucket, id));
    return Number(count ?? 0) < limits[bucket].max;
  } catch {
    console.warn("[rateLimit] Redis check failed");
    return fallback();
  }
}

/**
 * Record `weight` hits (default one) against a bucket, atomically, and return
 * the new count and the bucket's limit, or null when nothing could be
 * recorded (production without Redis; callers treat that as refused). Used
 * for count-only-failures limits checked with `hasRateLimitRoom`, for limits
 * that reserve an attempt before doing the work (the station PIN, released
 * with `releaseRateLimitHit` when it was right), and for limits weighted by
 * the work a request does (group bookings, offline sync items).
 */
export async function recordRateLimitHit(bucket: Bucket, id: string, weight = 1): Promise<{ count: number; max: number } | null> {
  const { max, windowMs } = limits[bucket];
  const amount = Math.max(1, Math.floor(weight));
  const redis = getRedisClient();
  const fallback = () => (process.env.NODE_ENV === "production" && !allowTestMemoryFallback() ? null : { count: incrementMemory(bucket, id, amount), max });
  if (!redis || UNAVAILABLE_STATES.has(redis.status)) return fallback();
  try {
    const count = await redis.eval(
      "local c = redis.call('INCRBY', KEYS[1], ARGV[2]); if c == tonumber(ARGV[2]) then redis.call('PEXPIRE', KEYS[1], ARGV[1]); end; return c",
      1,
      keyFor(bucket, id),
      String(windowMs),
      String(amount),
    );
    return { count: Number(count), max };
  } catch {
    console.warn("[rateLimit] Redis check failed");
    return fallback();
  }
}

/**
 * Give back one hit reserved with `recordRateLimitHit` (never below zero, and
 * never creating a key). Best effort: a failure only leaves the hit counted.
 */
export async function releaseRateLimitHit(bucket: Bucket, id: string): Promise<void> {
  const redis = getRedisClient();
  const releaseMemory = () => {
    const entry = memoryStore.get(keyFor(bucket, id));
    if (entry && entry.count > 0) entry.count -= 1;
  };
  if (!redis || UNAVAILABLE_STATES.has(redis.status)) return releaseMemory();
  try {
    await redis.eval("local c = tonumber(redis.call('GET', KEYS[1]) or '0'); if c > 0 then return redis.call('DECR', KEYS[1]); end; return 0", 1, keyFor(bucket, id));
  } catch {
    console.warn("[rateLimit] Redis release failed");
  }
}

/** A privacy-safe rate-limit subject for an email or account value (never stored raw in Redis). */
export function rateLimitSubject(value: string) {
  return `subject:${crypto.createHash("sha256").update(value.trim().toLowerCase()).digest("hex").slice(0, 32)}`;
}

/**
 * Public sign-up limits (docs/SECURITY.md): `rsvpIp` per client address and
 * `rsvpEmail` per mailbox, with the longer caps of `registrationRateLimit`. Every public registration path uses this,
 * so one network can register many different people while one email can't
 * flood an event. Returns true if allowed.
 */
export async function checkRegistrationRateLimit(ip: string, email: string | null | undefined): Promise<boolean> {
  return (await registrationRateLimit(ip, email)).ok;
}

/** What a refused sign-up tells the person: the per-minute limits pass quickly, the daily cap does not. */
export const REGISTRATION_MINUTE_LIMIT_MESSAGE = "Too many registration attempts. Please try again shortly.";
export const REGISTRATION_DAILY_LIMIT_MESSAGE = "Too many registrations from this network today. Please try again later, or ask the organiser to add you.";

/**
 * A mailbox over its per-minute, hourly or daily limit. One answer for all
 * three (wording and Retry-After), so it never says which window was hit;
 * signed-in sign-ups are not counted, so signing in is a way through.
 */
export const REGISTRATION_MAILBOX_LIMIT_MESSAGE = "Too many registration attempts for this email for now. Please try again later, or sign in to register.";
export const REGISTRATION_MAILBOX_RETRY_SECONDS = 15 * 60;
/** A door link over its hourly or daily cap, or an address over its door caps: said kindly, a real guest at the door reads it. */
export const DOOR_REGISTRATION_LIMIT_MESSAGE = "Lots of people are registering at the door right now. Please ask at the registration desk and the team will add you.";

/**
 * `firstOver`: this refusal is the first one in the window of an address's
 * door cap, so the caller can tell the operators once. Never sent to a client.
 */
export type RegistrationLimit = { ok: true } | { ok: false; window: "minute" | "hour" | "day" | "mailbox"; message: string; retryAfterSeconds: number; firstOver?: true };

/**
 * `doorKey`: set (a shape-checked door key, or null for a value that isn't
 * key-shaped) for POST /api/door-registration. Hashed here, never stored or logged.
 */
export type RegistrationLimitOptions = { doorKey?: string | null };

function doorKeySubject(doorKey: string) {
  return `door:${crypto.createHash("sha256").update(doorKey, "utf8").digest("hex").slice(0, 32)}`;
}

/**
 * As checkRegistrationRateLimit, saying which limit refused. In order, each
 * step reached only when the one before allowed the request:
 *
 * 1. the client address per minute (`rsvpIp`);
 * 2. the requester's own longer caps, counted for every request: for a door
 *    registration `doorRegistrationIpHourly` and `doorRegistrationIpDaily`,
 *    otherwise `rsvpIpDaily` for a guest sign-up;
 * 3. the mailbox per minute (`rsvpEmail`; `name+1@…`, `name+2@…` and Gmail
 *    dot variants share it), shared by everyone who types that address;
 * 4. the longer caps shared between people, only looked at here and never
 *    counted: the mailbox's hour and day, and the door link's hour and day.
 *    They are counted by `recordGuestConfirmation` and
 *    `recordDoorRegistration` once an email was queued or a registration made.
 *
 * So an address that is over its own caps, or that sends requests which
 * register nobody, never uses up a mailbox's or a door link's budget.
 */
export async function registrationRateLimit(ip: string, email: string | null | undefined, places = 1, options: RegistrationLimitOptions = {}): Promise<RegistrationLimit> {
  // A parent registering children takes several places in one request
  // (docs/FEATURES.md, "Registering children"): each place counts as a hit
  // on the per-network limits, so one network can't take many more places
  // than people a day. The per-email limit counts requests: one request
  // sends one email, whatever the family's size.
  const extra = Math.max(0, Math.floor(places) - 1);
  const weighted = async (bucket: Bucket, id: string) => {
    if (!(await checkRateLimitById(bucket, id))) return false;
    if (extra === 0) return true;
    const hit = await recordRateLimitHit(bucket, id, extra);
    return Boolean(hit && hit.count <= hit.max);
  };
  const address = `ip:${ip}`;
  const minuteRefusal: RegistrationLimit = { ok: false, window: "minute", message: REGISTRATION_MINUTE_LIMIT_MESSAGE, retryAfterSeconds: 60 };
  const mailboxRefusal: RegistrationLimit = { ok: false, window: "mailbox", message: REGISTRATION_MAILBOX_LIMIT_MESSAGE, retryAfterSeconds: REGISTRATION_MAILBOX_RETRY_SECONDS };
  const doorRefusal = async (window: "hour" | "day", bucket: Bucket, id: string): Promise<Extract<RegistrationLimit, { ok: false }>> => (
    { ok: false, window, message: DOOR_REGISTRATION_LIMIT_MESSAGE, retryAfterSeconds: await rateLimitResetSeconds(bucket, id) }
  );
  const subject = email?.trim() ? rateLimitSubject(mailboxKey(email)) : null;
  // A typed email address; a manage token or a signed-in sign-up is not one.
  const mailbox = subject && email && looksLikeEmailAddress(email) ? subject : null;
  const isDoor = options.doorKey !== undefined;

  // 1. The address per minute.
  if (!(await weighted("rsvpIp", address))) return minuteRefusal;

  // 2. The requester's own caps.
  if (isDoor) {
    for (const [window, bucket] of [["hour", "doorRegistrationIpHourly"], ["day", "doorRegistrationIpDaily"]] as const) {
      const hit = await recordRateLimitHit(bucket, address);
      if (hit && hit.count <= hit.max) continue;
      const refusal = await doorRefusal(window, bucket, address);
      return hit && hit.count === hit.max + 1 ? { ...refusal, firstOver: true } : refusal;
    }
  } else if (mailbox && !(await weighted("rsvpIpDaily", address))) {
    return { ok: false, window: "day", message: REGISTRATION_DAILY_LIMIT_MESSAGE, retryAfterSeconds: await rateLimitResetSeconds("rsvpIpDaily", address) };
  }

  // 3. The mailbox (or manage token) per minute.
  if (subject && !(await checkRateLimitById("rsvpEmail", subject))) return mailbox ? mailboxRefusal : minuteRefusal;

  // 4. Shared longer caps: room only.
  if (mailbox && !((await hasRateLimitRoom("rsvpEmailHourly", mailbox)) && (await hasRateLimitRoom("rsvpEmailDaily", mailbox)))) return mailboxRefusal;
  if (options.doorKey) {
    const door = doorKeySubject(options.doorKey);
    if (!(await hasRateLimitRoom("doorRegistrationKeyHourly", door))) return doorRefusal("hour", "doorRegistrationKeyHourly", door);
    if (!(await hasRateLimitRoom("doorRegistrationKeyDaily", door))) return doorRefusal("day", "doorRegistrationKeyDaily", door);
  }
  return { ok: true };
}

/**
 * Count one email queued for a guest's mailbox (`rsvpEmailHourly`,
 * `rsvpEmailDaily`). Call it only when the core queued an email to an
 * address typed on a form (its `emailReport`), not for a repeat that sent
 * nothing: the public form and its routes, the crew link, a
 * new event-group booking, door registration with an email, and a team
 * leader adding a member. Never throws; a value that is not an email address
 * is ignored.
 */
export async function recordGuestConfirmation(email: string | null | undefined): Promise<void> {
  if (!email || !looksLikeEmailAddress(email)) return;
  const mailbox = rateLimitSubject(mailboxKey(email));
  await recordRateLimitHit("rsvpEmailHourly", mailbox);
  await recordRateLimitHit("rsvpEmailDaily", mailbox);
}

/**
 * Count one registration created through a door link
 * (`doorRegistrationKeyHourly`, `doorRegistrationKeyDaily`). `reached` names
 * the window this registration filled, for exactly one call per window, so
 * the caller can tell the operators once; null otherwise. Never throws.
 */
export async function recordDoorRegistration(doorKey: string): Promise<{ reached: "hour" | "day" | null }> {
  const door = doorKeySubject(doorKey);
  const hour = await recordRateLimitHit("doorRegistrationKeyHourly", door);
  const day = await recordRateLimitHit("doorRegistrationKeyDaily", door);
  if (day && day.count === day.max) return { reached: "day" };
  if (hour && hour.count === hour.max) return { reached: "hour" };
  return { reached: null };
}

/** Seconds until a bucket's current window ends (at most the window; the window itself when unknown). */
export async function rateLimitResetSeconds(bucket: Bucket, id: string): Promise<number> {
  const windowSeconds = Math.ceil(limits[bucket].windowMs / 1000);
  const redis = getRedisClient();
  if (redis && !UNAVAILABLE_STATES.has(redis.status)) {
    try {
      const ttl = await redis.pttl(keyFor(bucket, id));
      if (ttl > 0) return Math.min(windowSeconds, Math.ceil(ttl / 1000));
    } catch {
      // Fall back to the window below.
    }
  }
  const entry = memoryStore.get(keyFor(bucket, id));
  return entry && entry.resetAt > Date.now() ? Math.min(windowSeconds, Math.ceil((entry.resetAt - Date.now()) / 1000)) : windowSeconds;
}

/**
 * Event-group manage-link emails (docs/SECURITY.md): `passManageLinkIp` per
 * client address and `passManageLinkEmail` per mailbox (lib/mailboxKey.ts). Returns true
 * if allowed. lib/core/groupPasses.ts also sends at most one link per booking
 * an hour.
 */
export async function checkPassManageLinkRateLimit(ip: string, email: string | null | undefined): Promise<boolean> {
  const checks = [checkRateLimitById("passManageLinkIp", `ip:${ip}`)];
  if (email?.trim()) checks.push(checkRateLimitById("passManageLinkEmail", rateLimitSubject(mailboxKey(email))));
  const results = await Promise.all(checks);
  return results.every(Boolean);
}
