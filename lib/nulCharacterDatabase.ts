import { Prisma } from "@prisma/client";

/*
 * PostgreSQL's refusal of a NUL character in query input (lib/nulCharacter.ts):
 * SQLSTATE 22021 (invalid byte sequence, text parameters) or 22P05
 * (unsupported Unicode escape, a `\u0000` in jsonb).
 */
const NUL_SQLSTATES = new Set(["22021", "22P05"]);

/**
 * Prisma 6 reports a model-query database error as a
 * PrismaClientUnknownRequestError whose only copy of the SQLSTATE is the
 * engine's structured `PostgresError { code: "…" }` field in the message.
 * Only that field is read, and only on that class: errors that echo query
 * arguments into their text (such as PrismaClientValidationError) never match.
 */
const ENGINE_SQLSTATE = /kind: QueryError\(PostgresError \{ code: "([0-9A-Z]{5})"/;

function sqlState(error: unknown): string | null {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    // Raw queries: P2010 with the SQLSTATE in `meta.code`.
    const code = (error.meta as { code?: unknown } | undefined)?.code;
    return error.code === "P2010" && typeof code === "string" ? code : null;
  }
  if (error instanceof Prisma.PrismaClientUnknownRequestError) {
    return ENGINE_SQLSTATE.exec(error.message)?.[1] ?? null;
  }
  return null;
}

/**
 * Whether a thrown error is PostgreSQL refusing a NUL character in query
 * input, judged by its SQLSTATE only, following `cause` a few levels.
 */
export function isNulCharacterDatabaseError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const state = sqlState(current);
    if (state !== null) return NUL_SQLSTATES.has(state);
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
