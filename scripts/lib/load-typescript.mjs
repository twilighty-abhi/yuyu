/*
 * Lets a plain Node script import the app's TypeScript modules under
 * lib/emailTemplates with Node's built-in type stripping (Node 22.18+):
 * extensionless relative imports resolve to the `.ts` file next to them,
 * and `server-only` (which Next.js resolves itself) becomes an empty
 * module, as in the unit tests (tests/helpers/server-only.ts). Only for
 * development scripts; the app is built by Next.js.
 */
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

let registered = false;

function register() {
  if (registered) return;
  registered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "server-only") return { url: "data:text/javascript,export {};", shortCircuit: true };
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[cm]?[jt]s$/.test(specifier) &&
        context.parentURL?.startsWith("file:") &&
        context.parentURL.endsWith(".ts")
      ) {
        const candidate = new URL(`${specifier}.ts`, context.parentURL);
        if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context);
      }
      return nextResolve(specifier, context);
    },
  });
}

/** Import a TypeScript module by its path from the repository root. */
export async function importTypeScript(relativePath) {
  register();
  return import(pathToFileURL(path.join(repositoryRoot, relativePath)).href);
}
