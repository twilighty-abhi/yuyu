import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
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
 * - an inline "use server" closure: Next.js encrypts the values it captures
 *   (encryptActionBoundArgs), with the build's salt when the page is
 *   prerendered by `next build`.
 *
 * Yuyu has neither, so nothing is encrypted with the build's value, and the
 * runtime key can be rotated without affecting open pages. Keep it that way,
 * or revisit the build salt first (docs/DEPLOYMENT_DOCKER.md).
 *
 * `.bind()` on an imported action is a different matter: React's server
 * reference bind sends the bound values to the browser as plain text, where
 * they can be read and changed. It is ruled out for that reason; every action
 * takes its arguments from the client and checks them on the server.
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

/**
 * Source without comments, so prose that mentions "use server" or `.bind(`
 * does not count. TypeScript's scanner tells comments from strings, template
 * literals and regular expressions (a `"image/*"` string is not a comment).
 */
function withoutComments(source: string, jsx = true) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, jsx ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard, source);
  const valueEnds = new Set([ts.SyntaxKind.Identifier, ts.SyntaxKind.CloseParenToken, ts.SyntaxKind.CloseBracketToken, ts.SyntaxKind.NumericLiteral, ts.SyntaxKind.StringLiteral, ts.SyntaxKind.NoSubstitutionTemplateLiteral, ts.SyntaxKind.TemplateTail, ts.SyntaxKind.RegularExpressionLiteral, ts.SyntaxKind.ThisKeyword]);
  const templates: number[] = [];
  let previous = ts.SyntaxKind.Unknown;
  let output = "";
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
      output += " ";
      continue;
    }
    if ((token === ts.SyntaxKind.SlashToken || token === ts.SyntaxKind.SlashEqualsToken) && !valueEnds.has(previous)) token = scanner.reScanSlashToken();
    if (token === ts.SyntaxKind.TemplateHead) templates.push(0);
    else if (token === ts.SyntaxKind.OpenBraceToken && templates.length) templates[templates.length - 1] += 1;
    else if (token === ts.SyntaxKind.CloseBraceToken && templates.length) {
      if (templates[templates.length - 1] === 0) {
        token = scanner.reScanTemplateToken(false);
        if (token === ts.SyntaxKind.TemplateTail) templates.pop();
      } else templates[templates.length - 1] -= 1;
    }
    output += scanner.getTokenText();
    if (token !== ts.SyntaxKind.WhitespaceTrivia && token !== ts.SyntaxKind.NewLineTrivia) previous = token;
  }
  return output;
}

const files = sourceRoots.flatMap((directory) => sourceFiles(path.join(root, directory)));
const code = new Map(files.map((file) => [file, withoutComments(readFileSync(file, "utf8"), file.endsWith("x"))]));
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
    expect(offenders, "bound Server Action arguments reach the browser as plain text; see the comment at the top of this test").toEqual([]);
  });

  it("would catch each case", () => {
    expect(/["']use server["']/.test(withoutComments('async function save() { "use server"; }'))).toBe(true);
    expect(withoutComments('// a "use server" note\n/* "use server" */').match(directive)).toBeNull();
    // A comment opener inside a string, template or regular expression is not a comment.
    const tricky = 'const a = "image/*"; const b = `x/*${1}*/`; const c = /\\/*/; async function f() { "use server"; }';
    expect(withoutComments(tricky).match(directive)?.length).toBe(1);
    expect(/\bsaveEvent\s*\.\s*bind\s*\(/.test("<form action={saveEvent.bind(null, id)}>")).toBe(true);
  });
});
