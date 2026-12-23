/*
 * PostgreSQL cannot store U+0000 (NUL) in text or jsonb and refuses it even as
 * a query parameter (SQLSTATE 22021, or 22P05 for a `\u0000` escape in jsonb).
 * A request that carries one is a client input problem, never a server fault:
 *
 * - every `z.string()` and `z.unknown()` from `@/lib/zod` refuses it with a
 *   normal validation error, before any query runs;
 * - `isNulCharacterDatabaseError` recognises the database refusal for a value
 *   that reached a query without schema validation, so route handlers answer
 *   400 instead of 500 and no operational alert is raised for it.
 *
 * Other control characters are unaffected here: newlines and tabs are valid in
 * multi-line text, and fields that refuse them do so in their own schemas.
 * Values are refused, never stripped, so stored text is what the client sent.
 */

export const NUL_CHARACTER_MESSAGE = "Contains a character that is not allowed. Remove it and try again.";

const NUL = "\u0000";

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Whether a string, or any string or object key inside plain arrays and
 * objects (parsed JSON, Server Action arguments), contains U+0000.
 */
export function containsNulCharacter(value: unknown): boolean {
  const stack: unknown[] = [value];
  const seen = new Set<object>();
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item === "string") {
      if (item.includes(NUL)) return true;
      continue;
    }
    if (item === null || typeof item !== "object" || seen.has(item)) continue;
    seen.add(item);
    if (Array.isArray(item)) {
      for (const entry of item) stack.push(entry);
    } else if (isPlainObject(item)) {
      for (const [key, entry] of Object.entries(item)) {
        if (key.includes(NUL)) return true;
        stack.push(entry);
      }
    }
  }
  return false;
}

/** SQLSTATEs PostgreSQL raises for a NUL in a text parameter or a jsonb value. */
const NUL_SQLSTATES = new Set(["22021", "22P05"]);
/** Prisma's engine message for a non-raw query: `PostgresError { code: "22021", ... }`. */
const ENGINE_SQLSTATE = /PostgresError \{ code: "(22021|22P05)"/;

/**
 * Whether a thrown error is PostgreSQL refusing a NUL character (or another
 * byte sequence it cannot store) in query input. Matches Prisma's raw-query
 * error (`P2010` with `meta.code`) and its engine error for model queries,
 * following `cause` a few levels.
 */
export function isNulCharacterDatabaseError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const candidate = current as { code?: unknown; meta?: { code?: unknown }; message?: unknown; cause?: unknown };
    if (candidate.code === "P2010" && typeof candidate.meta?.code === "string" && NUL_SQLSTATES.has(candidate.meta.code)) return true;
    if (typeof candidate.message === "string" && ENGINE_SQLSTATE.test(candidate.message)) return true;
    current = candidate.cause;
  }
  return false;
}
