import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "js-yaml";

type Job = { "timeout-minutes"?: unknown; permissions?: unknown };
type Workflow = { permissions?: unknown; concurrency?: unknown; jobs: Record<string, Job> };

const directory = ".github/workflows";
const files = readdirSync(directory).filter((name) => /\.ya?ml$/.test(name)).map((name) => join(directory, name));

describe("GitHub Actions workflows", () => {
  it("finds the workflows", () => {
    expect(files.length).toBeGreaterThanOrEqual(3);
  });

  // A tag such as @v4 can be moved to different code by whoever controls the
  // action's repository. A full commit SHA cannot. The trailing comment keeps
  // the release readable for people and for Dependabot.
  it.each(files)("%s pins every action to a full commit SHA with the release in a comment", (file) => {
    const uses = readFileSync(file, "utf8").split("\n").filter((line) => /^\s*(-\s+)?uses:/.test(line));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) {
      if (/uses:\s+\.\//.test(line)) continue; // an action inside this repository
      expect(line).toMatch(/uses:\s+[\w.-]+\/[\w./-]+@[0-9a-f]{40}\s+#\s+v\d+\.\d+\.\d+\s*$/);
    }
  });

  it.each(files)("%s limits run time, concurrency and token permissions", (file) => {
    const workflow = load(readFileSync(file, "utf8")) as Workflow;
    // No permissions at workflow level: a job added later starts with none.
    expect(workflow.permissions).toEqual({});
    expect(workflow.concurrency).toBeTruthy();
    for (const [name, job] of Object.entries(workflow.jobs)) {
      expect(typeof job["timeout-minutes"], `${name}: timeout-minutes`).toBe("number");
      // Each job lists its own permissions (an object, never "write-all").
      expect(job.permissions !== null && typeof job.permissions, `${name}: permissions`).toBe("object");
    }
  });

  // A persisted token stays in .git/config for every later step, including
  // npm install scripts and the build; none of the jobs pushes.
  it.each(files)("%s checks out without leaving the token in .git/config", (file) => {
    const workflow = load(readFileSync(file, "utf8")) as { jobs: Record<string, { steps?: Array<{ uses?: string; with?: Record<string, unknown> }> }> };
    const checkouts = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []).filter((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkouts.length).toBeGreaterThan(0);
    for (const step of checkouts) expect(step.with?.["persist-credentials"]).toBe(false);
  });

  it("runs CodeQL on pushes to main, pull requests and a weekly schedule", () => {
    const text = readFileSync(join(directory, "codeql.yml"), "utf8");
    const workflow = load(text) as { on: Record<string, unknown>; jobs: Record<string, { permissions: Record<string, string> }> };
    expect(Object.keys(workflow.on).sort()).toEqual(["pull_request", "push", "schedule"]);
    expect(workflow.on.push).toEqual({ branches: ["main"] });
    expect(workflow.jobs.analyze.permissions).toEqual({ contents: "read", "security-events": "write" });
    expect(text).toMatch(/languages: javascript-typescript/);
    expect(text).toMatch(/github\/codeql-action\/analyze@/);
  });

  it("scans each pull request's commits for secrets with a pinned gitleaks and fails on findings", () => {
    const text = readFileSync(join(directory, "secret-scan.yml"), "utf8");
    const workflow = load(text) as { on: Record<string, unknown>; jobs: Record<string, { permissions: Record<string, string> }> };
    expect(Object.keys(workflow.on)).toEqual(["pull_request"]);
    expect(workflow.jobs.gitleaks.permissions).toEqual({ contents: "read" });
    expect(text).toMatch(/gitleaks\/gitleaks:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}/);
    expect(text).toMatch(/--exit-code 1/);
    expect(text).toMatch(/--redact/);
    expect(text).toMatch(/\$\{BASE_SHA\}\.\.\$\{HEAD_SHA\}/);
    // The allowlist is taken from the base branch, never from the pull request itself.
    expect(text).toMatch(/git show "\$\{BASE_SHA\}:\.gitleaks\.toml"/);
    expect(readFileSync(".gitleaks.toml", "utf8")).toMatch(/useDefault = true/);
  });
});

describe("Dependabot", () => {
  type Update = { "package-ecosystem": string; groups?: Record<string, { "applies-to"?: string }> };

  it("proposes version updates for npm, GitHub Actions, the Docker base image and the Compose images", () => {
    expect(existsSync(".github/dependabot.yml")).toBe(true);
    const config = load(readFileSync(".github/dependabot.yml", "utf8")) as { version: number; updates: Update[] };
    expect(config.version).toBe(2);
    expect(config.updates.map((update) => update["package-ecosystem"]).sort()).toEqual(["docker", "docker-compose", "github-actions", "npm"]);
    // Groups bundle routine version updates only; a security update is never held back by a group.
    for (const update of config.updates) {
      for (const [name, group] of Object.entries(update.groups ?? {})) expect(group["applies-to"], name).toBe("version-updates");
    }
  });
});
