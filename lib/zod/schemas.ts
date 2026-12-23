/*
 * Zod's schema API with one project rule applied to the schemas that can
 * carry text (see lib/nulCharacter.ts): U+0000 is refused with the shared
 * validation message, before any other check runs.
 *
 * - `string()` and `url()` refuse it in the value;
 * - `unknown()` and `any()` refuse it in any nested string or object key, so
 *   loose payloads (registration answers, records passed on to `lib/core`)
 *   cannot carry one either. Record keys go through `string()`.
 *
 * Not covered, because nothing parses stored text with them: `z.coerce.*`,
 * `z.json()`, other top-level string formats (`z.email()` and friends refuse
 * a NUL through their own patterns), and the extra keys kept by
 * `.passthrough()`, `z.looseObject()` and `.catchall()`. Use `z.string()` /
 * `z.unknown()` for text that reaches the database, or wrap the constructor
 * here first.
 *
 * Everything else is Zod unchanged. Import `z` from "@/lib/zod", never from
 * "zod" directly (enforced by ESLint).
 */
import {
  config as zodConfig,
  any as zodAny,
  string as zodString,
  unknown as zodUnknown,
  url as zodUrl,
  type ZodAny,
  type ZodString,
  type ZodUnknown,
  type ZodURL,
} from "zod";
import { NUL_CHARACTER_MESSAGE, containsNulCharacter } from "@/lib/nulCharacter";

// In the browser, turn off Zod's JIT: deciding whether to use it, Zod probes
// `new Function("")`, which the strict Content-Security-Policy (no
// 'unsafe-eval', proxy.ts) blocks and reports as a CSP violation even though
// Zod catches the error. Servers have no CSP and keep the faster JIT.
if (typeof window !== "undefined") zodConfig({ jitless: true });

export * from "zod";

const refusal = { error: NUL_CHARACTER_MESSAGE, abort: true } as const;
const noNul = (value: string) => !value.includes("\u0000");
const noNestedNul = (value: unknown) => !containsNulCharacter(value);

export function string(params?: Parameters<typeof zodString>[0]): ZodString {
  return zodString(params).refine(noNul, refusal);
}

export function url(params?: Parameters<typeof zodUrl>[0]): ZodURL {
  return zodUrl(params).refine(noNul, refusal);
}

export function unknown(): ZodUnknown {
  return zodUnknown().refine(noNestedNul, refusal);
}

export function any(): ZodAny {
  return zodAny().refine(noNestedNul, refusal);
}
