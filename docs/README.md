# Yuyu documentation

This directory is the source of truth for the current product, its operation, and future plans. The code and Prisma migrations take precedence if a document becomes stale.

For a guided tour of the code, read the **developer docs** at [https://yuyu-wiki.hi-480.workers.dev/](https://yuyu-wiki.hi-480.workers.dev/) (built from the public `Kunj-Company/yuyu-dev-wiki` repository): architecture, one page per feature module, the machine and mobile APIs and webhooks, the design system, deployment and testing. They summarise these documents and link back here; where they disagree, this directory wins.

## Product and engineering

| Document | Purpose |
| --- | --- |
| [Design system](DESIGN.md) | V1 visual design brief: tokens, the dot-sign brand (§2.3), typography, components, motion, page patterns, dark mode, and voice |
| [Contributing](../CONTRIBUTING.md) | How to report bugs, suggest ideas, report a security issue privately, and prepare a pull request |
| [Code of Conduct](../CODE_OF_CONDUCT.md) | Expected behaviour in Yuyu's issues, discussions, pull requests and wiki, how to report a problem privately, and how it is enforced (Contributor Covenant 2.1) |
| [Features](FEATURES.md) | Current user-facing and administrative capabilities |
| [Team registration](TEAMS.md) | Design contract for team events: settings, capacity units, team status, join links, the team page, looking for a team, and organiser team actions |
| [Event crew](CREW.md) ([test conditions](CREW_TEST_CONDITIONS.md)) | Design contract for an event's organising team: crew tickets outside capacity, the crew join link, the public Crew section, and what the guest flows refuse |
| [Volunteer shifts](VOLUNTEER_SHIFTS.md) | Design contract for crew shifts: the shift board, the `MANAGE_VOLUNTEERS` grant, My shifts and sign-up on the crew ticket, the desk's Crew shifts mode, hours and shift emails |
| [Event groups](EVENT_GROUPS.md) | Design contract for event groups: main entry and activities, group settings and questions, which events can join, what is locked once grouped, passes and registering children, scanning and publishing, walk-in entry, fast scan, and removing personal details |
| [Separate check-in for each day](DAILY_CHECK_IN.md) | Design contract for per-day entry check-in on multi-day events: operating days and the day start, the day check-in rows, undo per day, the setting and its rules |
| [Session check-in](SESSION_CHECK_IN.md) | Design contract for checking guests in to programme sessions: one list per published session, keeping lists in step, room mode, the door station's allowed lists, analytics against stars |
| [Call for speakers](SPEAKER_CALL.md) | Design contract for the call for speakers: who runs it, the call, formats and questions, when it takes proposals, the public form and its locking, the receipt, the private manage link, personal data and the reserved `REVIEW_PROPOSALS` grant |
| [Speaker portal](SPEAKER_PORTAL.md) | Design contract for the speaker portal: speakers' private addresses and links, Account → Speaking, profile changes (live or after approval), session confirmation, slides as session resources, private questions, speaker tickets outside capacity and share kit emails (roadmap 4.5). |
| [Sponsor portal](SPONSOR_PORTAL.md) | Design contract for the sponsor portal: sponsor contacts and their private links, profile changes that wait for approval, the deliverables checklist and private files, share kit emails, and the `MANAGE_SPONSORS` grant |
| [Wallet passes](WALLET_PASSES.md) | Design contract for Apple and Google Wallet passes: who gets one, the wallet routes, the write-only instance settings, how passes are signed, privacy, venue coordinates, and live updates (PassKit web service, APNs, Google patches) |
| [Hackathon submissions, judging, and results](HACKATHON.md) | Design contract for hackathon events: project submissions and links, judges and conflicts of interest, the rubric and result score, awards, and published results |
| [Bounce and complaint handling](EMAIL_BOUNCES.md) | Design contract for the optional VERP bounce mailbox (IMAP polling, DSN and ARF parsing), classifying SMTP refusals, hard/soft/complaint suppressions keyed by the email HMAC, enforcement at delivery, the broadcast's bounced count, daily rates and alerts, the super-admin lookup and the organiser's "Email bouncing" marker |
| [Unsubscribe and email preferences](EMAIL_PREFERENCES.md) | Design contract for email categories, opt-outs keyed by an HMAC of the address, the never-expiring unsubscribe token, RFC 8058 one-click headers and endpoint, and enforcement at delivery |
| [Account deletion and email change](ACCOUNT_DELETION.md) | Design contract for self-service account deletion (blockers, 7-day grace, Keep my account link, the scheduled deletion through the registry, super-admin support) and confirming a new account email |
| [Push notifications](PUSH_NOTIFICATIONS.md) | Design contract for push: per-device choices by email category, the `PushMessage` queue, what is pushed, web push encryption and VAPID, the push-service allow-list and the personal data contract |
| [Follow an organisation](FOLLOWERS.md) | Design contract for followers: double opt-in, the same answer for every address, the organiser's once-per-event announcement, unsubscribing ends the follow, counts only for organisers |
| [Agent references](agents/README.md) | References written for AI agents, starting with [email templates](agents/email-templates.md): the exact template rules, every kind and value (generated from the catalogue), worked examples that pass the check, and how to validate a draft |
| [Personal data registry](PERSONAL_DATA.md) | Design contract for where personal data lives: every model classified, what the export, account deletion, anonymising and retention do, and the schema check |
| [Retention policies](RETENTION.md) | Design contract for removing guests' personal details after events: the organisation, event and instance settings, the 14-day notice, what each part removes, the daily job and its audit |
| [Architecture](ARCHITECTURE.md) | System boundaries, request flows, data model, and background work |
| [Local development](DEVELOPMENT.md) | Installation, database setup, and everyday commands |
| [Configuration](CONFIGURATION.md) | Environment-variable reference for development and production |
| [Routes](ROUTES.md) | Public pages, dashboards, APIs, and protected endpoints |
| [Security](SECURITY.md) | Authentication, authorization, privacy, abuse protection, and known boundaries |
| [Permissions](PERMISSIONS.md) | Event and series dashboard matrix: every control, its server check, and what owners, admins, members and each co-organiser grant see |
| [MCP server](MCP.md) | AI assistants (Claude, ChatGPT, IDE agents) reading one organisation's data over the Model Context Protocol: the endpoint, owner settings and tool groups, the read tools over the machine API, resources and security |
| [Machine API v1](API.md) | Server-to-server authentication, scopes, contracts, and credential lifecycle, with an [OpenAPI 3.1 spec](api-v1.openapi.yaml) and [fixtures](api-v1-fixtures/) |
| [Organisation webhooks](WEBHOOKS.md) | Outgoing signed webhooks: event types, payloads, signature verification, retries, auto-disable, and SSRF rules |
| [Integrations](INTEGRATIONS.md) | Design contract for Google Sheets and Notion sync: connections and encrypted credentials, columns, what triggers a sync, the worker, quotas and failures, Resync and disconnect, and writing a provider adapter; the Notion provider (connecting, the instance's Notion app, what is written) |
| [Mobile API v1](MOBILE_API.md) | User-authenticated API for the Yuyu mobile apps (Android and iOS), with an [OpenAPI 3.1 spec](mobile-api.openapi.yaml) and [fixtures](mobile-api-fixtures/) |
| [Testing](TESTING.md) | Test suites, CI checks, coverage, and release verification |
| [Performance](PERFORMANCE.md) | Large-event load test: data set, query measurements, indexes, and the before/after results |

## Deployment and operations

| Document | Purpose |
| --- | --- |
| [Production release](PRODUCTION_RELEASE.md) | Mandatory pre-deployment checklist, and the runbook for [upgrading from production `bf7a04d`](PRODUCTION_RELEASE.md#upgrading-from-production-bf7a04d) (migrations, timings, deploy steps, rollback) |
| [Production operations](production-operations.md) | Deployments, probes, schedulers, backups, incidents, and privacy operations |
| [Docker Hub publishing](DOCKERHUB_ACTIONS.md) | GitHub Actions setup, build secrets, image publication, and release handoff |
| [Production Docker deployment](DEPLOYMENT_DOCKER.md) | Current single-host/container deployment, migrations, upgrades, and image limitations |
| [Isolated staging deployment](DEPLOYMENT_STAGING.md) | Single-VM Docker Compose staging/test setup behind host Nginx |
| [Helm chart](../charts/yuyu/README.md) | Kubernetes installation, migration hook, secrets, probes, ingress (including the unbuffered live ticket stream), and replicas |
| [Future phases](FUTURE_PHASES.md) | Work that is not currently implemented |
| [Roadmap 2027](ROADMAP_2027.md) | Phased action plan for the next 22 chosen features, with data, rules, branches and open questions |

## Releases, reviews, and records

| Document | Purpose |
| --- | --- |
| [Changelog](../CHANGELOG.md) | Notable changes per release, with upgrade notes |
| [Decisions](DECISIONS.md) | Dated records of deliberate choices and reverts (for example the outbox send rate), with the reason and when to revisit |
| Help centre (`/help`) | The user guide for guests, organisers, door staff, developers and the instance administrator, served by the app at `/help` from the MDX articles in [`content/help/`](../content/help/README.md) (writing guide, manifest, screenshots). It replaces the PDF user manual |
| [Authentication review](AUTH_REVIEW.md) | Point-in-time record (2026-09-14); not maintained |
| [Production readiness audit](PRODUCTION_READINESS_AUDIT.md) | Point-in-time audit against commit `8403b84` on `main`, before the V1 redesign, short links, the mobile API, and the live ticket stream; not maintained |

## Recommended reading order

New contributors should read Development, Architecture, Features, and Security. Operators should additionally read Configuration, Production release, and Production operations before deploying.

## Documentation maintenance

Update the relevant page whenever a feature, route, environment variable, security control, migration requirement, or operational dependency changes. Do not describe planned behavior as an existing feature; planned work belongs in `FUTURE_PHASES.md`.
