import "server-only";

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "@/lib/zod";
import { checkRateLimitById, rateLimitResetSeconds } from "@/lib/rateLimit";
import type { ApiErrorCode } from "@/lib/api/v1/errors";
import { apiClientRateLimitKey } from "@/lib/api/v1/clientKey";
import { performIdempotentWrite } from "@/lib/api/v1/idempotency";
import { writeRequestDigest, type WriteOutcome } from "@/lib/api/v1/idempotencyKey";
import { writeError } from "@/lib/api/v1/writeResults";
import {
  apiResourceIdSchema,
  checkInRequestSchema,
  checkInUndoRequestSchema,
  checkInUndoResponseSchema,
  checkInWriteResponseSchema,
  eventCreateRequestSchema,
  eventResponseSchema,
  eventUpdateRequestFields,
  registrationCancelRequestSchema,
  registrationCancelResponseSchema,
  registrationCreateRequestFields,
  registrationDecisionRequestSchema,
  registrationWriteResponseSchema,
} from "@/lib/api/v1/schemas";
import {
  cancelApiRegistration,
  checkInApiRegistration,
  createApiEvent,
  createApiRegistration,
  decideApiRegistration,
  publishApiEvent,
  undoApiCheckIn,
  updateApiEvent,
  writeRetryAfterSeconds,
  type ApiWriteContext,
  type RegistrationDecision,
} from "@/lib/api/v1/writes";
import { describeMcpError } from "@/lib/mcp/errors";
import { MCP_TOOLS, type McpToolName } from "@/lib/mcp/tools";
import type { McpRequestContext, McpToolRegistrar } from "@/lib/mcp/server";

/*
 * MCP tools that change data (roadmap 8.2 part B, docs/MCP.md "Tools, part
 * B"). Each tool is the matching machine API write (lib/api/v1/writes.ts,
 * docs/API.md#writes) called for the API client of the credential, so the
 * core's rules all hold: capacity, waitlist, approval, duplicates, event
 * groups (PASS_REQUIRED), drafts, audit with `actorApiClientId`, webhooks,
 * the optional guest email and its daily cap.
 *
 * For every call, in order:
 * 1. the client's per-minute `apiWrite` limit counts it (the request has
 *    already counted once against `apiRead` in lib/mcp/handler.ts);
 * 2. the `idempotencyKey` argument runs it at most once per client and key
 *    (lib/api/v1/idempotency.ts, 24 hours, digests only). The request is
 *    fingerprinted as the API's own method, path and body, so an MCP call
 *    and the same `/api/v1` write with one key are one request when their
 *    values match after validation: MCP hashes the validated (trimmed)
 *    arguments, /api/v1 the raw JSON body, so a value with surrounding
 *    spaces on one side gets IDEMPOTENCY_KEY_REUSED, never a second write;
 * 3. the API write validates the body again, resolves the client's own
 *    organisation and calls the core with an API-client actor.
 *
 * Answers are the API's: the success body as structured content, a refusal
 * as a tool error with the API's code and its UI-safe message, never an
 * exception's text. No answer holds a ticket, check-in, certificate or pass
 * link, or a person's name or email.
 */

/** Write tools change state, take an idempotency key and live in Yuyu; the catalogue says which are destructive. */
function writeAnnotations(name: McpToolName) {
  const tool = MCP_TOOLS[name];
  return {
    readOnlyHint: false,
    destructiveHint: tool.destructive === true,
    idempotentHint: true,
    openWorldHint: tool.sendsEmail === true,
  } as const;
}

export const idempotencyKeySchema = z.string().trim().min(1).max(255)
  .regex(/^[\x21-\x7E]+$/, "Use 1 to 255 visible ASCII characters, such as a UUID.")
  .describe("A new random value (such as a UUID) for each change. Repeating a call with the same key and arguments returns the first answer and changes nothing again; keys are kept for 24 hours.");

const eventId = apiResourceIdSchema.describe("The event's id, from list_events.");
const registrationId = apiResourceIdSchema.describe("The registration's id, from list_registrations.");

/** `_meta` keys on write results. */
export const MCP_REPLAYED_META = "yuyu/idempotentReplayed";
export const MCP_RETRY_AFTER_META = "yuyu/retryAfterSeconds";

/**
 * A tool result from a write outcome: the API's body, as structured content
 * on success or as a tool error. `keyed: false` marks a tool without an
 * `idempotencyKey` argument (the email template reads and check), whose
 * retry hint must not ask for one.
 */
export function writeOutcomeResult(outcome: WriteOutcome, extras: { replayed?: boolean; retryAfter?: number | null; keyed?: boolean } = {}): CallToolResult {
  const meta: Record<string, unknown> = {};
  if (extras.replayed) meta[MCP_REPLAYED_META] = true;
  if (extras.retryAfter) meta[MCP_RETRY_AFTER_META] = extras.retryAfter;
  const withMeta = Object.keys(meta).length > 0 ? { _meta: meta } : {};
  const text = JSON.stringify(outcome.body);
  if (outcome.status < 400) {
    return { content: [{ type: "text", text }], structuredContent: outcome.body as Record<string, unknown>, ...withMeta };
  }
  const retryText = extras.keyed === false
    ? `Retry after ${extras.retryAfter} seconds.`
    : `Nothing changed. Retry the same call, with the same idempotencyKey, after ${extras.retryAfter} seconds.`;
  const hint = extras.retryAfter ? [{ type: "text" as const, text: retryText }] : [];
  return { isError: true, content: [{ type: "text", text }, ...hint], ...withMeta };
}

/** A fixed refusal outside a write outcome (rate limit, internal error). */
export function writeToolError(code: ApiErrorCode, retryAfter?: number, options: { keyed?: boolean } = {}): CallToolResult {
  return writeOutcomeResult(writeError(code), { retryAfter, keyed: options.keyed });
}

/**
 * Runs a tool call that reads or checks without changing data (the email
 * template tools), with the same usage count and fixed failure answer as
 * the read tools in lib/mcp/server.ts. These tools take no idempotency
 * key; a 429 asks for a plain retry after `retryAfter()` seconds (the
 * limited bucket's remaining window).
 */
export async function runMcpTool(
  name: McpToolName,
  context: McpRequestContext,
  operation: () => Promise<WriteOutcome>,
  options: { retryAfter?: () => Promise<number> } = {},
): Promise<CallToolResult> {
  context.onUse?.(name);
  try {
    const outcome = await operation();
    const retryAfter = outcome.status === 429 ? Math.max(1, options.retryAfter ? await options.retryAfter() : 60) : null;
    return writeOutcomeResult(outcome, { retryAfter, keyed: false });
  } catch (error) {
    console.error(`[mcp] tool ${name} failed: ${describeMcpError(error)}`);
    context.onFailure?.(name);
    return writeToolError("INTERNAL_ERROR", undefined, { keyed: false });
  }
}

/** The API write a tool call stands for: its method, path and body (what the idempotency key fingerprints). */
export type McpWriteRequest = { method: string; path: string; body: Record<string, unknown> };

/**
 * Runs one write tool call: the client's write limit, then the write at
 * most once per idempotency key. Thrown errors become a fixed
 * INTERNAL_ERROR; the log line names the tool and the error's class only.
 */
export async function runMcpWrite(
  name: McpToolName,
  context: McpRequestContext,
  idempotencyKey: string,
  request: McpWriteRequest,
  write: (writeContext: ApiWriteContext, body: Record<string, unknown>) => Promise<WriteOutcome>,
): Promise<CallToolResult> {
  context.onUse?.(name);
  const apiClientId = context.apiClientId;
  // Never registered without a client (mcpToolsFor); refused the same way if it were.
  if (!apiClientId) return writeToolError("INSUFFICIENT_SCOPE");
  try {
    const limitKey = apiClientRateLimitKey(apiClientId);
    if (!(await checkRateLimitById("apiWrite", limitKey))) return writeToolError("RATE_LIMITED", Math.max(1, await rateLimitResetSeconds("apiWrite", limitKey)));
    const writeContext: ApiWriteContext = { apiClientId, organisationId: context.organisationId, scopes: context.scopes };
    const result = await performIdempotentWrite(
      { apiClientId, key: idempotencyKey, requestHash: writeRequestDigest(request.method, request.path, request.body) },
      () => write(writeContext, request.body),
    );
    if (result.outcome.status >= 500 && result.outcome.status !== 503) context.onFailure?.(name);
    const retryAfter = result.retryAfter ?? (result.replayed ? null : await writeRetryAfterSeconds(apiClientId, result.outcome));
    return writeOutcomeResult(result.outcome, { replayed: result.replayed, retryAfter });
  } catch (error) {
    console.error(`[mcp] tool ${name} failed: ${describeMcpError(error)}`);
    context.onFailure?.(name);
    return writeToolError("INTERNAL_ERROR");
  }
}

/** The arguments that form the API body: everything except the path ids and the key, without unset values. */
function bodyOf(args: Record<string, unknown>, omit: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([key, value]) => value !== undefined && key !== "idempotencyKey" && !omit.includes(key)));
}

const registrationPath = (event: string, registration: string, action: string) =>
  `/api/v1/events/${encodeURIComponent(event)}/registrations/${encodeURIComponent(registration)}/${action}`;

/** Approve, decline and promote: the same arguments and answer, a different core call. */
function decisionTool(name: "approve_registration" | "reject_registration" | "promote_from_waitlist", decision: RegistrationDecision, action: string): McpToolRegistrar {
  return (server, context) =>
    server.registerTool(name, {
      title: MCP_TOOLS[name].title,
      description: MCP_TOOLS[name].description,
      inputSchema: z.object({ eventId, registrationId, ...registrationDecisionRequestSchema.shape, idempotencyKey: idempotencyKeySchema }).strict(),
      outputSchema: registrationWriteResponseSchema,
      annotations: writeAnnotations(name),
    }, (args) => {
      const body = bodyOf(args, ["eventId", "registrationId"]);
      return runMcpWrite(name, context, args.idempotencyKey, { method: "POST", path: registrationPath(args.eventId, args.registrationId, action), body },
        (writeContext) => decideApiRegistration(writeContext, decision, args.eventId, args.registrationId, body));
    });
}

export const WRITE_TOOL_REGISTRARS = {
  create_draft_event: (server, context) =>
    server.registerTool("create_draft_event", {
      title: MCP_TOOLS.create_draft_event.title,
      description: MCP_TOOLS.create_draft_event.description,
      inputSchema: z.object({ ...eventCreateRequestSchema.shape, idempotencyKey: idempotencyKeySchema }).strict(),
      outputSchema: eventResponseSchema,
      annotations: writeAnnotations("create_draft_event"),
    }, (args) => {
      const body = bodyOf(args, []);
      return runMcpWrite("create_draft_event", context, args.idempotencyKey, { method: "POST", path: "/api/v1/events", body },
        (writeContext) => createApiEvent(writeContext, body));
    }),

  update_draft_event: (server, context) =>
    server.registerTool("update_draft_event", {
      title: MCP_TOOLS.update_draft_event.title,
      description: MCP_TOOLS.update_draft_event.description,
      inputSchema: z.object({ eventId, ...eventUpdateRequestFields, idempotencyKey: idempotencyKeySchema }).strict(),
      outputSchema: eventResponseSchema,
      annotations: writeAnnotations("update_draft_event"),
    }, (args) => {
      const body = bodyOf(args, ["eventId"]);
      return runMcpWrite("update_draft_event", context, args.idempotencyKey, { method: "PATCH", path: `/api/v1/events/${encodeURIComponent(args.eventId)}`, body },
        (writeContext) => updateApiEvent(writeContext, args.eventId, body));
    }),

  publish_event: (server, context) =>
    server.registerTool("publish_event", {
      title: MCP_TOOLS.publish_event.title,
      description: MCP_TOOLS.publish_event.description,
      inputSchema: z.object({ eventId, idempotencyKey: idempotencyKeySchema }).strict(),
      outputSchema: eventResponseSchema,
      annotations: writeAnnotations("publish_event"),
    }, (args) =>
      runMcpWrite("publish_event", context, args.idempotencyKey, { method: "POST", path: `/api/v1/events/${encodeURIComponent(args.eventId)}/publish`, body: {} },
        (writeContext) => publishApiEvent(writeContext, args.eventId, {}))),

  create_registration: (server, context) =>
    server.registerTool("create_registration", {
      title: MCP_TOOLS.create_registration.title,
      description: MCP_TOOLS.create_registration.description,
      inputSchema: z.object({ eventId, ...registrationCreateRequestFields, idempotencyKey: idempotencyKeySchema }).strict(),
      outputSchema: registrationWriteResponseSchema,
      annotations: writeAnnotations("create_registration"),
    }, (args) => {
      const body = bodyOf(args, ["eventId"]);
      return runMcpWrite("create_registration", context, args.idempotencyKey, { method: "POST", path: `/api/v1/events/${encodeURIComponent(args.eventId)}/registrations`, body },
        (writeContext) => createApiRegistration(writeContext, args.eventId, body));
    }),

  approve_registration: decisionTool("approve_registration", "approve", "approve"),
  reject_registration: decisionTool("reject_registration", "reject", "reject"),
  promote_from_waitlist: decisionTool("promote_from_waitlist", "promote", "promote"),

  cancel_registration: (server, context) =>
    server.registerTool("cancel_registration", {
      title: MCP_TOOLS.cancel_registration.title,
      description: MCP_TOOLS.cancel_registration.description,
      inputSchema: z.object({ eventId, registrationId, ...registrationCancelRequestSchema.shape, idempotencyKey: idempotencyKeySchema }).strict(),
      outputSchema: registrationCancelResponseSchema,
      annotations: writeAnnotations("cancel_registration"),
    }, (args) => {
      const body = bodyOf(args, ["eventId", "registrationId"]);
      return runMcpWrite("cancel_registration", context, args.idempotencyKey, { method: "POST", path: registrationPath(args.eventId, args.registrationId, "cancel"), body },
        (writeContext) => cancelApiRegistration(writeContext, args.eventId, args.registrationId, body));
    }),

  check_in: (server, context) =>
    server.registerTool("check_in", {
      title: MCP_TOOLS.check_in.title,
      description: MCP_TOOLS.check_in.description,
      inputSchema: z.object({ eventId, registrationId, ...checkInRequestSchema.shape, idempotencyKey: idempotencyKeySchema }).strict(),
      outputSchema: checkInWriteResponseSchema,
      annotations: writeAnnotations("check_in"),
    }, (args) => {
      const body = bodyOf(args, ["eventId", "registrationId"]);
      return runMcpWrite("check_in", context, args.idempotencyKey, { method: "POST", path: registrationPath(args.eventId, args.registrationId, "check-in"), body },
        (writeContext) => checkInApiRegistration(writeContext, args.eventId, args.registrationId, body));
    }),

  undo_check_in: (server, context) =>
    server.registerTool("undo_check_in", {
      title: MCP_TOOLS.undo_check_in.title,
      description: MCP_TOOLS.undo_check_in.description,
      inputSchema: z.object({ eventId, registrationId, ...checkInUndoRequestSchema.shape, idempotencyKey: idempotencyKeySchema }).strict(),
      outputSchema: checkInUndoResponseSchema,
      annotations: writeAnnotations("undo_check_in"),
    }, (args) => {
      const body = bodyOf(args, ["eventId", "registrationId"]);
      return runMcpWrite("undo_check_in", context, args.idempotencyKey, { method: "POST", path: registrationPath(args.eventId, args.registrationId, "undo-check-in"), body },
        (writeContext) => undoApiCheckIn(writeContext, args.eventId, args.registrationId, body));
    }),
} satisfies Partial<Record<McpToolName, McpToolRegistrar>>;

