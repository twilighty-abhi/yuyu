import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const manifest = JSON.parse(readFileSync("package.json", "utf8")) as {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};
const dockerfile = readFileSync("Dockerfile", "utf8").split("\n");

function stage(name: string) {
  const start = dockerfile.findIndex((line) => new RegExp(`^FROM\\s+\\S+\\s+AS\\s+${name}\\s*$`, "i").test(line));
  if (start === -1) throw new Error(`Dockerfile has no stage named ${name}`);
  const next = dockerfile.findIndex((line, index) => index > start && /^FROM\s/i.test(line));
  return { base: dockerfile[start].split(/\s+/)[1], body: dockerfile.slice(start + 1, next === -1 ? undefined : next) };
}

// The dependency audit in CI runs `npm audit --omit=dev`. It protects production
// only if everything a production image installs is a production dependency.
describe("dependency audit gate and the migration image", () => {
  it.each([".github/workflows/ci.yml", ".github/workflows/quality.yml"])("%s audits production dependencies", (file) => {
    expect(readFileSync(file, "utf8")).toMatch(/^\s*- run: npm audit --omit=dev(\s|$)/m);
  });

  it("lists the Prisma CLI as a production dependency, at the client's version", () => {
    expect(manifest.dependencies.prisma).toBe(manifest.dependencies["@prisma/client"]);
    expect(manifest.devDependencies.prisma).toBeUndefined();
  });

  it("builds the migration image from a production-only install", () => {
    const migrator = stage("migrator");
    const installs = [...stage(migrator.base).body, ...migrator.body].filter((line) => /^RUN\s.*\bnpm (ci|install)\b/.test(line));
    expect(installs.length).toBeGreaterThan(0);
    for (const line of installs) expect(line).toMatch(/\bnpm ci --omit=dev\b/);
  });

  it("runs only production dependencies in the migration image", () => {
    const copied = stage("migrator").body.join("\n").match(/scripts\/[\w-]+\.mjs/g) ?? [];
    expect(copied.length).toBeGreaterThan(0);
    for (const script of copied) {
      const imports = [...readFileSync(script, "utf8").matchAll(/^import\s.*?from\s+"([^"]+)"/gm)].map((match) => match[1]);
      for (const name of imports.filter((specifier) => !specifier.startsWith("node:") && !specifier.startsWith("."))) {
        expect(Object.keys(manifest.dependencies), `${script} imports ${name}`).toContain(name);
      }
    }
  });
});
