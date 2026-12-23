/*
 * Zod's schema API with two project rules applied to every schema that can
 * carry text (see lib/nulCharacter.ts):
 *
 * - `string()` refuses U+0000 before any other check runs;
 * - `unknown()` refuses U+0000 in any nested string or object key, so loose
 *   payloads (registration answers, records passed on to `lib/core`) cannot
 *   carry one either.
 *
 * Everything else is Zod unchanged. Import `z` from "@/lib/zod", never from
 * "zod" directly (enforced by ESLint).
 */
import { string as zodString, unknown as zodUnknown, type ZodString, type ZodUnknown } from "zod";
import { NUL_CHARACTER_MESSAGE, containsNulCharacter } from "@/lib/nulCharacter";

export * from "zod";

export function string(params?: Parameters<typeof zodString>[0]): ZodString {
  return zodString(params).refine((value) => !value.includes("\u0000"), { error: NUL_CHARACTER_MESSAGE, abort: true });
}

export function unknown(): ZodUnknown {
  return zodUnknown().refine((value) => !containsNulCharacter(value), { error: NUL_CHARACTER_MESSAGE, abort: true });
}
