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

describe("Server Actions key", () => {
  // Next.js reads NEXT_SERVER_ACTIONS_ENCRYPTION_KEY at runtime before the
  // value its build wrote into the server reference manifest
  // (node_modules/next/dist/server/app-render/encryption-utils.js). The build
  // gets a separate, stable build-only salt instead (next_build_action_salt),
  // which keeps the Server Action ids the same across builds and platforms,
  // and the image never holds the runtime key.
  it("gives the build a build-only salt and never the runtime key", () => {
    const text = readFileSync("Dockerfile", "utf8");
    // The runner leaves the marker that switches on the startup check (lib/env.ts).
    expect(text).toMatch(/printf 'next_build_action_salt\\n' > \.next\/BUILD_ACTION_SALT/);
    const mounts = text.match(/--mount=type=secret,[^\s]+/g) ?? [];
    expect(mounts).toEqual(["--mount=type=secret,id=next_build_action_salt,env=NEXT_SERVER_ACTIONS_ENCRYPTION_KEY,required=true"]);
    expect(text).not.toMatch(/^\s*(ARG|ENV)\s+NEXT_SERVER_ACTIONS_ENCRYPTION_KEY/m);
    expect(text).not.toMatch(/id=NEXT_SERVER_ACTIONS_ENCRYPTION_KEY/);
    for (const file of [".github/workflows/quality.yml", ".github/workflows/publish-images.yml", "compose.staging.yml", "charts/yuyu/README.md", "docs/DEPLOYMENT_DOCKER.md", "docs/TESTING.md", "docs/DOCKERHUB_ACTIONS.md"]) {
      const content = readFileSync(file, "utf8");
      expect(content, file).not.toMatch(/docker build[^\n]*--secret id=NEXT_SERVER_ACTIONS_ENCRYPTION_KEY/);
      expect(content, file).not.toMatch(/^\s+--secret id=NEXT_SERVER_ACTIONS_ENCRYPTION_KEY/m);
      expect(content, file).not.toMatch(/secret-envs:\s*\|?\s*\n\s*NEXT_SERVER_ACTIONS_ENCRYPTION_KEY=/);
    }
    const publish = readFileSync(".github/workflows/publish-images.yml", "utf8");
    expect(publish).toMatch(/next_build_action_salt=NEXT_BUILD_ACTION_SALT/);
    expect(publish).not.toMatch(/secrets\.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY/);
    const staging = readFileSync("compose.staging.yml", "utf8");
    expect(staging).toMatch(/next_build_action_salt:\n\s+environment: NEXT_BUILD_ACTION_SALT/);
  });

  it("is checked in CI: the manifest holds the salt, and the runtime key appears nowhere in the image", () => {
    const quality = readFileSync(".github/workflows/quality.yml", "utf8");
    expect(quality).toMatch(/run: NEXT_SERVER_ACTIONS_ENCRYPTION_KEY="\$NEXT_BUILD_ACTION_SALT" npm run build/);
    expect(quality).toMatch(/--secret id=next_build_action_salt,env=NEXT_BUILD_ACTION_SALT/);
    // A canary runtime key sits in the env files that next build reads and its
    // standalone output copies (.env, .env.production) while the image is built...
    expect(quality).toMatch(/for file in \.env \.env\.production \.env\.production\.local; do/);
    // ...and every layer of the saved image is searched for it, not the flattened filesystem.
    expect(quality).toMatch(/docker save yuyu:ci/);
    expect(quality).toMatch(/gzip -dcf "\$1" \| grep -aqF/);
    expect(quality).not.toMatch(/docker export/);
    expect(quality).toMatch(/require\('\.\/\.next\/server\/server-reference-manifest\.json'\)/);
  });

  it("is read by Next.js from the runtime environment before the build's own value", () => {
    const source = readFileSync("node_modules/next/dist/server/app-render/encryption-utils.js", "utf8");
    expect(source).toMatch(/process\.env\.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY \|\| serverActionsManifest\.encryptionKey/);
  });
});

describe("runner image files", () => {
  const start = dockerfile.findIndex((line) => /^FROM\s.*\sAS\s+runner\s*$/i.test(line));
  const body = dockerfile.slice(start);

  it("belong to root, with only the Next.js cache owned by the runtime user", () => {
    expect(body.filter((line) => /^COPY\s/i.test(line)).filter((line) => /--chown/.test(line))).toEqual([]);
    expect(body.join("\n")).toMatch(/mkdir -p \.next\/cache && chown nextjs:nodejs \.next\/cache/);
    expect(body.filter((line) => /chown/.test(line) && !/\.next\/cache/.test(line))).toEqual([]);
  });

  it("are checked in CI to be read-only to the runtime user, under the hardened docker run", () => {
    const quality = readFileSync(".github/workflows/quality.yml", "utf8");
    expect(quality).toMatch(/writable by the runtime user/);
    for (const option of ["--read-only", "--cap-drop ALL", "--security-opt no-new-privileges:true", "--tmpfs /app/.next/cache"]) {
      expect(quality, option).toContain(option);
      expect(readFileSync("docs/DEPLOYMENT_DOCKER.md", "utf8"), option).toContain(option);
    }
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
