/*
 * PostgreSQL cannot store U+0000 (NUL) in text or jsonb and refuses it even as
 * a query parameter (SQLSTATE 22021, or 22P05 for a `\u0000` escape in jsonb).
 * A request that carries one is a client input problem, never a server fault:
 *
 * - every `z.string()` and `z.unknown()` from `@/lib/zod` refuses it with a
 *   normal validation error, before any query runs;
 * - `isNulCharacterDatabaseError` (lib/nulCharacterDatabase.ts, server only)
 *   recognises the database refusal of a value that reached a query without
 *   schema validation, so the route wrappers answer 400 instead of 500 and an
 *   uncaught refusal raises no operational alert.
 *
 * Other control characters are unaffected here: newlines and tabs are valid in
 * multi-line text, and fields that refuse them do so in their own schemas.
 * Values are refused, never stripped, so stored text is what the client sent.
 *
 * This module has no server dependencies: client components import schemas
 * built on `@/lib/zod`.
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
