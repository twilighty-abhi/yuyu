import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const lines = (file: string) =>
  readFileSync(file, "utf8").split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));

const dockerfile = readFileSync("Dockerfile", "utf8").split("\n");
const fromLines = dockerfile.filter((line) => /^FROM\s/i.test(line));
const stageNames = fromLines.map((line) => /\sAS\s+(\S+)/i.exec(line)?.[1]).filter(Boolean);

describe("Dockerfile", () => {
  // A tag such as node:22-alpine is moved to a new image with every upstream
  // release. A digest names one image; Dependabot proposes the next one.
  it("pins every base image by digest and keeps the tag readable", () => {
    const external = fromLines.filter((line) => !stageNames.includes(line.split(/\s+/)[1]));
    expect(external.length).toBeGreaterThan(0);
    for (const line of external) {
      expect(line).toMatch(/^FROM\s+[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}(\s+AS\s+\S+)?\s*$/i);
    }
    // One digest for all stages, so the build and the runtime use the same base.
    expect(new Set(external.map((line) => /@sha256:[0-9a-f]{64}/.exec(line)?.[0])).size).toBe(1);
  });

  it.each(["migrator", "runner"])("the %s image does not run as root", (stage) => {
    const start = dockerfile.findIndex((line) => new RegExp(`^FROM\\s.*\\sAS\\s+${stage}\\s*$`, "i").test(line));
    expect(start).toBeGreaterThanOrEqual(0);
    const next = dockerfile.findIndex((line, index) => index > start && /^FROM\s/i.test(line));
    const body = dockerfile.slice(start, next === -1 ? undefined : next);
    const users = body.filter((line) => /^USER\s/i.test(line)).map((line) => line.split(/\s+/)[1]);
    expect(users.length).toBeGreaterThan(0);
    expect(users.at(-1)).not.toMatch(/^(root|0)(:|$)/);
    // The last USER must come before the command, or it has no effect on it.
    expect(body.findLastIndex((line) => /^USER\s/i.test(line))).toBeLessThan(body.findIndex((line) => /^CMD\s/i.test(line)));
  });
});

describe(".dockerignore", () => {
  const ignored = new Set(lines(".dockerignore"));

  // `COPY . .` in the builder stage copies everything .dockerignore leaves in
  // the build context, so whatever git treats as local-only (env files,
  // backups, test reports, local databases, keys) must be excluded here too.
  // A .gitignore entry without a slash matches at any depth, which needs a
  // leading **/ in .dockerignore; an entry with a slash is relative to the root.
  it("excludes everything .gitignore does", () => {
    const missing = lines(".gitignore")
      .filter((entry) => !entry.startsWith("!"))
      .map((entry) => {
        const path = entry.replace(/\/$/, "");
        return path.includes("/") ? path.replace(/^\//, "") : `**/${path}`;
      })
      // Entries that .gitignore anchors to the root may also be written unanchored here.
      .filter((expected) => !ignored.has(expected) && !ignored.has(`**/${expected}`));
    expect(missing, "add these lines to .dockerignore").toEqual([]);
  });

  it("re-includes nothing except the env template", () => {
    expect([...ignored].filter((entry) => entry.startsWith("!"))).toEqual(["!.env.example"]);
  });

  it("does not exclude what the Dockerfile copies by name", () => {
    for (const path of ["package.json", "package-lock.json", ".npmrc", "prisma", "prisma/schema.prisma", "scripts", "public"]) {
      expect(ignored.has(path) || ignored.has(`**/${path}`), path).toBe(false);
    }
  });
});
