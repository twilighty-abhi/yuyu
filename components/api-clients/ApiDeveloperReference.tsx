"use client";

import { Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Callout, Chip } from "@/components/ui/display";
import { Accordion, AccordionItem } from "@/components/ui/tabs";
import { useToast } from "@/components/feedback/ToastProvider";

type Endpoint = {
  title: string;
  scope: string;
  description: string;
  request: string;
  response: string;
};

type ScopeReference = {
  scope: string;
  capability: string;
  includes: string;
  excludes: string;
};

async function copyToClipboard(value: string) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  document.execCommand("copy");
  document.body.removeChild(textarea);
}

function CodeBlock(props: { label: string; value: string }) {
  const { showToast } = useToast();
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <p className="text-label text-ink">{props.label}</p>
        <Button
          size="sm"
          variant="quiet"
          startIcon={<Copy />}
          onClick={() => void copyToClipboard(props.value).then(() => showToast(`${props.label} copied`, "success"))}
        >
          Copy
        </Button>
      </div>
      <pre className="m-0 overflow-x-auto whitespace-pre rounded-md bg-inverse px-4 py-3 font-mono text-xs leading-relaxed text-on-inverse">
        {props.value}
      </pre>
    </div>
  );
}

function EndpointReference({ endpoint }: { endpoint: Endpoint }) {
  return (
    <div className="flex flex-col gap-3">
      <p className="text-body-ui text-ink-secondary">{endpoint.description}</p>
      <CodeBlock label="Request" value={endpoint.request} />
      <CodeBlock label="Success response" value={endpoint.response} />
    </div>
  );
}

export function ApiDeveloperReference({ apiBaseUrl }: { apiBaseUrl: string }) {
  const token = "<credential-shown-once>";
  const eventId = "<event-id>";
  const seriesId = "<series-id>";
  const endpoints: Endpoint[] = [
    {
      title: "List events",
      scope: "events:read",
      description: "Lists this organisation’s one-off events. Use the returned cursor unchanged to fetch the next page. An event with a non-null eventGroup takes registrations only through its group’s pass.",
      request: `curl --request GET --url "${apiBaseUrl}/events?limit=50" --header "Authorization: Bearer ${token}"`,
      response: `{
  "data": [
    {
      "id": "event-id",
      "title": "Product launch",
      "slug": "product-launch",
      "description": "An introduction to the new product.",
      "tags": ["product", "launch"],
      "coverImageUrl": null,
      "startDateTime": "2030-01-01T10:00:00.000Z",
      "endDateTime": "2030-01-01T11:00:00.000Z",
      "timezone": "UTC",
      "location": "Online",
      "mapLinkUrl": null,
      "isOnline": true,
      "capacity": 100,
      "status": "PUBLISHED",
      "privacyType": "PUBLIC",
      "registrationMode": "INDIVIDUAL",
      "eventGroup": null,
      "createdAt": "2029-12-01T09:00:00.000Z"
    }
  ],
  "pagination": { "nextCursor": "opaque-cursor-or-null" }
}`,
    },
    {
      title: "Read an event",
      scope: "events:read",
      description: "Returns one event belonging to this organisation. Keep the event ID from the event-list response.",
      request: `curl --request GET --url "${apiBaseUrl}/events/${eventId}" --header "Authorization: Bearer ${token}"`,
      response: `{
  "data": {
    "id": "event-id",
    "title": "Product launch",
    "slug": "product-launch",
    "description": "An introduction to the new product.",
    "tags": ["product", "launch"],
    "coverImageUrl": null,
    "startDateTime": "2030-01-01T10:00:00.000Z",
    "endDateTime": "2030-01-01T11:00:00.000Z",
    "timezone": "UTC",
    "location": "Online",
    "mapLinkUrl": null,
    "isOnline": true,
    "capacity": 100,
    "status": "PUBLISHED",
    "privacyType": "PUBLIC",
    "registrationMode": "INDIVIDUAL",
    "eventGroup": null,
    "createdAt": "2029-12-01T09:00:00.000Z"
  }
}`,
    },
    {
      title: "List confirmed participants",
      scope: "participants:read",
      description: "Lists minimal, confirmed-participant records only. Attendance filters and check-in timestamps require the attendance scope.",
      request: `curl --request GET --url "${apiBaseUrl}/events/${eventId}/participants?attendance=checked_in&include=attendance" --header "Authorization: Bearer ${token}"`,
      response: `{
  "data": [
    {
      "id": "rsvp-id",
      "displayName": "Participant name",
      "registeredAt": "2030-01-01T10:00:00.000Z",
      "checkedInAt": "2030-01-01T10:15:00.000Z"
    }
  ],
  "pagination": { "nextCursor": "opaque-cursor-or-null" }
}`,
    },
    {
      title: "List series",
      scope: "series:read",
      description: "Lists this organisation’s recurring series in every status, newest first.",
      request: `curl --request GET --url "${apiBaseUrl}/series?limit=50" --header "Authorization: Bearer ${token}"`,
      response: `{
  "data": [
    {
      "id": "series-id",
      "title": "Weekly repair café",
      "slug": "repair-cafe",
      "description": "Bring something broken.",
      "recurrenceRule": "RRULE:FREQ=WEEKLY;BYDAY=SA;COUNT=10",
      "durationMinutes": 120,
      "timezone": "Europe/Berlin",
      "capacity": 30,
      "status": "PUBLISHED",
      "privacyType": "PUBLIC",
      "createdAt": "2029-12-01T09:00:00.000Z"
    }
  ],
  "pagination": { "nextCursor": "opaque-cursor-or-null" }
}`,
    },
    {
      title: "List a series’ dates",
      scope: "series:read",
      description: "Lists the dates of one series, earliest first. Optional from and to filter on the start time. GET /series/{seriesId} reads the series itself.",
      request: `curl --request GET --url "${apiBaseUrl}/series/${seriesId}/dates?from=2030-01-01T00:00:00.000Z" --header "Authorization: Bearer ${token}"`,
      response: `{
  "data": [
    { "id": "date-id", "startDateTime": "2030-01-05T10:00:00.000Z", "endDateTime": "2030-01-05T12:00:00.000Z" }
  ],
  "pagination": { "nextCursor": "opaque-cursor-or-null" }
}`,
    },
    {
      title: "List published sessions",
      scope: "programme:read",
      description: "Lists the sessions set to Published, earliest first, with the times the public programme shows. Drafts and hidden sessions are never returned.",
      request: `curl --request GET --url "${apiBaseUrl}/events/${eventId}/sessions" --header "Authorization: Bearer ${token}"`,
      response: `{
  "data": [
    {
      "id": "session-id",
      "title": "Opening talk",
      "slug": "opening-talk",
      "descriptionHtml": "<p>Welcome.</p>",
      "type": "Talk",
      "track": { "id": "track-id", "name": "Main hall" },
      "startDateTime": "2030-01-01T10:00:00.000Z",
      "endDateTime": "2030-01-01T10:30:00.000Z",
      "delayMinutes": 0,
      "effectiveStartDateTime": "2030-01-01T10:00:00.000Z",
      "effectiveEndDateTime": "2030-01-01T10:30:00.000Z",
      "speakerIds": ["speaker-id"]
    }
  ],
  "pagination": { "nextCursor": "opaque-cursor-or-null" }
}`,
    },
    {
      title: "List published speakers",
      scope: "programme:read",
      description: "Lists the speakers set to Published, in your order, with the fields their public page shows.",
      request: `curl --request GET --url "${apiBaseUrl}/events/${eventId}/speakers" --header "Authorization: Bearer ${token}"`,
      response: `{
  "data": [
    {
      "id": "speaker-id",
      "name": "Speaker name",
      "slug": "speaker-name",
      "headline": "Maker and teacher",
      "organisation": "Example Makerspace",
      "photoUrl": null,
      "bioHtml": "<p>A short biography.</p>",
      "websiteUrl": null,
      "linkedinUrl": null,
      "xUrl": null,
      "sessionIds": ["session-id"]
    }
  ],
  "pagination": { "nextCursor": "opaque-cursor-or-null" }
}`,
    },
    {
      title: "List teams",
      scope: "teams:read",
      description: "Lists the teams of a team-registration event, newest first. Optional status filter. No member names, emails or join links.",
      request: `curl --request GET --url "${apiBaseUrl}/events/${eventId}/teams?status=CONFIRMED" --header "Authorization: Bearer ${token}"`,
      response: `{
  "data": [
    {
      "id": "team-id",
      "name": "Team Lantern",
      "status": "CONFIRMED",
      "memberCount": 4,
      "lookingForMembers": false,
      "createdAt": "2030-01-01T10:00:00.000Z"
    }
  ],
  "pagination": { "nextCursor": "opaque-cursor-or-null" }
}`,
    },
    {
      title: "Feedback totals",
      scope: "feedback:read",
      description: "Counts and numbers per question of the event’s feedback form. Written answers, and who answered, are never returned.",
      request: `curl --request GET --url "${apiBaseUrl}/events/${eventId}/feedback" --header "Authorization: Bearer ${token}"`,
      response: `{
  "data": {
    "hasForm": true,
    "isOpen": false,
    "responseCount": 12,
    "lastResponseAt": "2030-01-02T08:00:00.000Z",
    "questions": [
      {
        "key": "overall",
        "label": "How was the event?",
        "type": "RADIO",
        "answered": 12,
        "choices": [{ "label": "5", "count": 7 }, { "label": "4", "count": 5 }],
        "numeric": { "average": 4.58, "min": 4, "max": 5 }
      },
      { "key": "comments", "label": "Anything else?", "type": "TEXTAREA", "answered": 5, "choices": null, "numeric": null }
    ]
  }
}`,
    },
    {
      title: "List registrations",
      scope: "registrations:read",
      description: "Lists registrations in every status (or one status), newest first. Add include=contact, include=answers or include=attendance, comma-separated, for email addresses, answers by question key or check-in times; each needs its own scope. GET /events/{eventId}/registrations/{registrationId} reads one.",
      request: `curl --request GET --url "${apiBaseUrl}/events/${eventId}/registrations?status=CONFIRMED&include=contact,answers" --header "Authorization: Bearer ${token}"`,
      response: `{
  "data": [
    {
      "id": "registration-id",
      "status": "CONFIRMED",
      "displayName": "Alex Example",
      "registeredAt": "2030-01-01T10:00:00.000Z",
      "teamId": null,
      "isCrew": false,
      "isWalkIn": false,
      "isChild": false,
      "guardianRegistrationId": null,
      "contact": { "email": "alex@example.test", "guardianName": null, "guardianEmail": null },
      "answers": { "tshirt_size": "L", "dietary_needs": ["Vegan"] }
    }
  ],
  "pagination": { "nextCursor": "opaque-cursor-or-null" }
}`,
    },
    {
      title: "List registration questions",
      scope: "participants:answers:read",
      description: "Lists the event’s registration questions in form order, with the key each answer is filed under.",
      request: `curl --request GET --url "${apiBaseUrl}/events/${eventId}/registration-fields" --header "Authorization: Bearer ${token}"`,
      response: `{
  "data": [
    { "key": "tshirt_size", "label": "T-shirt size", "type": "SELECT", "required": true, "options": ["S", "M", "L"], "allowOther": false, "helpText": "" }
  ]
}`,
    },
    {
      title: "Check-in changes",
      scope: "checkins:read",
      description: "Check-ins, undos and removed registrations in the order they were recorded, about a minute after they happen. Store pagination.nextCursor and send it back as cursor on the next call, even after an empty page; without a cursor the feed starts at the beginning, or at since.",
      request: `curl --request GET --url "${apiBaseUrl}/events/${eventId}/check-ins?cursor=<stored-cursor>" --header "Authorization: Bearer ${token}"`,
      response: `{
  "data": [
    {
      "id": "change-id",
      "type": "CHECKED_IN",
      "registrationId": "registration-id",
      "occurredAt": "2030-01-01T10:15:00.000Z",
      "recordedAt": "2030-01-01T10:15:00.120Z",
      "day": null,
      "source": "mobile-scan"
    }
  ],
  "pagination": { "nextCursor": "opaque-cursor", "hasMore": false }
}`,
    },
  ];
  const scopes: ScopeReference[] = [
    {
      scope: "events:read",
      capability: "Read one-off event metadata owned by this organisation.",
      includes: "List events and read a specific event, including draft, published, and hidden events, with the registration mode and any event group.",
      excludes: "Participants, RSVP workflow data, contact information, registration answers, and all write operations.",
    },
    {
      scope: "participants:read",
      capability: "Read the minimal confirmed-participant roster for an event owned by this organisation.",
      includes: "RSVP ID, display name, and registration timestamp for confirmed attendees only.",
      excludes: "Email addresses, user IDs, answers, invitations, feedback linkage, attendance state/timestamps, and ticket, check-in, or certificate tokens. Use registrations:read for other statuses.",
    },
    {
      scope: "participants:attendance:read",
      capability: "Filter by attendance state and opt in to check-in timestamps for the participant roster or the registrations list.",
      includes: "checked_in/not_checked_in filtering and the nullable checkedInAt timestamp when include=attendance is sent. It also requires participants:read or registrations:read.",
      excludes: "Email addresses, user IDs, answers, invitations, check-in tokens, and all write operations.",
    },
    {
      scope: "series:read",
      capability: "Read recurring series owned by this organisation and their dates.",
      includes: "Series title, description, recurrence rule, length, time zone, capacity, status and privacy, and each date’s start and end.",
      excludes: "Series invitations, registrations, schedule items, and all write operations.",
    },
    {
      scope: "programme:read",
      capability: "Read an event’s published programme.",
      includes: "Sessions and speakers set to Published, with the fields the event website shows and the live programme times.",
      excludes: "Draft and hidden sessions or speakers, registrations, and all write operations.",
    },
    {
      scope: "teams:read",
      capability: "Read the teams of a team-registration event.",
      includes: "Team name, status, number of members, looking-for-members flag and creation time.",
      excludes: "Member names, emails, leaders, join and management links, answers, and all write operations.",
    },
    {
      scope: "feedback:read",
      capability: "Read feedback totals for an event.",
      includes: "Response count, open state, and per question the number of answers, counts per option and number averages.",
      excludes: "Written answers, email or phone answers, who responded, certificates, and all write operations.",
    },
    {
      scope: "registrations:read",
      capability: "Read an event’s registrations in every status.",
      includes: "Registration ID, status, display name, registration time, team ID, crew, walk-in and child flags, and a child’s parent registration ID.",
      excludes: "Email addresses, answers and check-in times unless asked for with their scopes; user IDs, ticket, check-in or certificate links, guardian consent, and all write operations.",
    },
    {
      scope: "participants:contact:read",
      capability: "With registrations:read, add contact details with include=contact.",
      includes: "The email address each registration was made with, and for a child the parent’s name and email.",
      excludes: "User IDs, addresses of deleted people, guardian consent, and all write operations.",
    },
    {
      scope: "participants:answers:read",
      capability: "Read the registration questions, and with registrations:read add answers with include=answers.",
      includes: "Each question’s key, label, type and options, and every answer by question key, including email and phone questions.",
      excludes: "Event group question answers, and all write operations.",
    },
    {
      scope: "checkins:read",
      capability: "Follow check-in changes for an event since a cursor.",
      includes: "Each check-in, undo and removed registration, with its registration ID, the day for per-day check-in, the source and times.",
      excludes: "Who scanned, names, contact details, ticket links, and all write operations.",
    },
  ];

  return (
    <section aria-labelledby="api-reference-title" className="flex flex-col gap-4">
      <div>
        <h2 id="api-reference-title" className="text-title text-ink">Developer reference</h2>
        <p className="mt-1 text-body-ui text-ink-muted">Use this tenant-bound REST API from your backend service or automation.</p>
      </div>
      <Callout tone="warning">Credentials are shown only when created. Keep them in a secret manager; never expose them in browser code, URLs, source control, or logs.</Callout>
      <div className="rounded-lg border border-line bg-canvas px-5">
        <Accordion type="multiple" defaultValue={["getting-started"]}>
          <AccordionItem
            value="getting-started"
            title={
              <span className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                <span>Getting started</span>
                <span className="break-all font-mono text-xs font-normal text-ink-muted">{apiBaseUrl}</span>
              </span>
            }
          >
            <div className="flex flex-col gap-3">
              <CodeBlock label="API base URL" value={apiBaseUrl} />
              <div className="flex flex-wrap gap-1.5">
                <Chip size="sm">Bearer authentication</Chip>
                <Chip size="sm">JSON responses</Chip>
                <Chip size="sm">No-store caching</Chip>
                <Chip size="sm">Maximum page size: 100</Chip>
              </div>
            </div>
          </AccordionItem>
          <AccordionItem value="scopes" title={`Scopes (${scopes.length})`}>
            <ul className="flex flex-col divide-y divide-line">
              {scopes.map((scope) => (
                <li key={scope.scope} className="flex flex-col gap-1.5 py-3 first:pt-0 last:pb-0">
                  <Chip size="sm" tone="outline" className="self-start font-mono">{scope.scope}</Chip>
                  <p className="text-body-ui text-ink">{scope.capability}</p>
                  <p className="text-body-ui text-ink-secondary"><strong className="text-ink">Includes:</strong> {scope.includes}</p>
                  <p className="text-body-ui text-ink-secondary"><strong className="text-ink">Does not include:</strong> {scope.excludes}</p>
                </li>
              ))}
            </ul>
          </AccordionItem>
          {endpoints.map((endpoint) => (
            <AccordionItem
              key={endpoint.title}
              value={endpoint.title}
              title={
                <span className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                  <span>{endpoint.title}</span>
                  <Chip size="sm" tone="outline" className="self-start font-mono sm:self-center">{endpoint.scope}</Chip>
                </span>
              }
            >
              <EndpointReference endpoint={endpoint} />
            </AccordionItem>
          ))}
          <AccordionItem value="pagination" title="Pagination and errors" className="border-b-0">
            <div className="flex flex-col gap-3">
              <p className="text-body-ui text-ink-secondary">Collection endpoints default to 50 items and accept `limit` from 1 through 100. When `pagination.nextCursor` is non-null, pass it back as the `cursor` query parameter of the same list. Do not inspect or construct cursors.</p>
              <CodeBlock label="Error response" value={`{
  "error": {
    "code": "INSUFFICIENT_SCOPE",
    "message": "The API client does not have the required scope."
  }
}`} />
              <p className="text-body-ui text-ink-secondary">Error codes: `INVALID_REQUEST`, `INVALID_CREDENTIAL`, `INSUFFICIENT_SCOPE`, `RESOURCE_NOT_FOUND`, `RATE_LIMITED`, and `INTERNAL_ERROR`. A rate-limited response includes `Retry-After`. Reads count against a limit of 600 requests a minute per client. The check-in feed is the exception to null cursors: its nextCursor is always set.</p>
            </div>
          </AccordionItem>
        </Accordion>
      </div>
    </section>
  );
}
