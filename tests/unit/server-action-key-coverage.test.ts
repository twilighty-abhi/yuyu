import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/*
 * Why this guard exists. The image is built with a build-only salt as
 * NEXT_SERVER_ACTIONS_ENCRYPTION_KEY (Dockerfile, next_build_action_salt); the
 * running server encrypts with its own runtime key, which Next.js reads from
 * process.env before the value stored in the build. That precedence holds on
 * the Node.js runtime only, and only for values encrypted at request time.
 * Two things would quietly use the build's salt instead of the runtime key:
 *
 * - an Edge route: the edge sandbox puts the build's value over process.env;
 * - bound Server Action arguments (an inline "use server" closure, or
 *   `.bind()` on an imported action) on a page prerendered by `next build`,
 *   which encrypts them with the build's salt at build time.
 *
 * Yuyu has neither, so the runtime key covers every encrypted value. Keep it
 * that way, or revisit the build salt first (docs/DEPLOYMENT_DOCKER.md).
 */

const root = process.cwd();
const sourceRoots = ["app", "components", "lib"];

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) files.push(...sourceFiles(full));
    else if (/\.(ts|tsx|js|jsx|mjs)$/.test(entry) && !/\.d\.ts$/.test(entry)) files.push(full);
  }
  return files;
}

/** Source without comments, so prose that mentions "use server" or `.bind(` does not count. */
function withoutComments(source: string) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

const files = sourceRoots.flatMap((directory) => sourceFiles(path.join(root, directory)));
const code = new Map(files.map((file) => [file, withoutComments(readFileSync(file, "utf8"))]));
const directive = /["']use server["']/g;
const isActionModule = (file: string) => /^\s*["']use server["']/.test(code.get(file) ?? "");
const actionModules = new Set(files.filter(isActionModule));

function resolveImport(from: string, specifier: string) {
  let base: string;
  if (specifier.startsWith("@/")) base = path.join(root, specifier.slice(2));
  else if (specifier.startsWith(".")) base = path.resolve(path.dirname(from), specifier);
  else return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

describe("the runtime Server Actions key covers every encrypted value", () => {
  it("finds the action modules", () => {
    expect(actionModules.size).toBeGreaterThan(10);
  });

  it("has no Edge runtime route or proxy", () => {
    const edge = /\bruntime\s*[=:]\s*["'](?:experimental-)?edge["']/;
    const offenders = [...files.filter((file) => file.startsWith(path.join(root, "app"))), path.join(root, "proxy.ts")]
      .filter((file) => edge.test(withoutComments(readFileSync(file, "utf8"))))
      .map((file) => path.relative(root, file));
    expect(offenders, "Edge code would encrypt with the build's salt; see the comment at the top of this test").toEqual([]);
  });

  it("has no inline \"use server\" closures: the directive appears only at the top of an action module", () => {
    const offenders: string[] = [];
    for (const [file, source] of code) {
      const count = source.match(directive)?.length ?? 0;
      const allowed = isActionModule(file) ? 1 : 0;
      if (count > allowed) offenders.push(path.relative(root, file));
    }
    expect(offenders, "inline Server Actions encrypt their closed-over values; see the comment at the top of this test").toEqual([]);
  });

  it("never binds arguments to an imported Server Action", () => {
    const offenders: string[] = [];
    const importPattern = /import\s+(type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']/g;
    for (const [file, source] of code) {
      for (const match of source.matchAll(importPattern)) {
        if (match[1]) continue;
        const target = resolveImport(file, match[3]);
        if (!target || !actionModules.has(target)) continue;
        const clause = match[2];
        const names: string[] = [];
        const named = /\{([\s\S]*)\}/.exec(clause)?.[1];
        if (named) {
          for (const part of named.split(",")) {
            const local = part.replace(/^\s*type\s+/, "").split(/\s+as\s+/).pop()?.trim();
            if (local) names.push(local);
          }
        }
        const namespace = /\*\s+as\s+(\w+)/.exec(clause)?.[1];
        const fallback = /^\s*(\w+)/.exec(clause.replace(/\{[\s\S]*\}/, ""))?.[1];
        for (const name of names) if (new RegExp(`\\b${name}\\s*\\.\\s*bind\\s*\\(`).test(source)) offenders.push(`${path.relative(root, file)}: ${name}.bind`);
        if (namespace && new RegExp(`\\b${namespace}\\.\\w+\\s*\\.\\s*bind\\s*\\(`).test(source)) offenders.push(`${path.relative(root, file)}: ${namespace}.*.bind`);
        if (fallback && fallback !== "type" && new RegExp(`\\b${fallback}\\s*\\.\\s*bind\\s*\\(`).test(source)) offenders.push(`${path.relative(root, file)}: ${fallback}.bind`);
      }
    }
    expect(offenders, "bound Server Action arguments are encrypted; see the comment at the top of this test").toEqual([]);
  });

  it("would catch each case", () => {
    expect(/["']use server["']/.test(withoutComments('async function save() { "use server"; }'))).toBe(true);
    expect(withoutComments('// a "use server" note\n/* "use server" */').match(directive)).toBeNull();
    expect(/\bsaveEvent\s*\.\s*bind\s*\(/.test("<form action={saveEvent.bind(null, id)}>")).toBe(true);
  });
});
