import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MIGRATION_NAME, migrationOrderProblems } from "../../scripts/check-migration-order.mjs";

const existing = ["20261229000000_privacy_settings", "20261230000000_walk_in_entry"];

describe("migration order guard", () => {
  it("accepts new migrations named after the newest existing one", () => {
    expect(migrationOrderProblems(existing, [...existing, "20270103000100_mfa_lockout"])).toEqual([]);
    expect(migrationOrderProblems(existing, existing)).toEqual([]);
  });

  it("refuses a new migration that sorts before an existing one, as prisma migrate dev would name it today", () => {
    const problems = migrationOrderProblems(existing, [...existing, "20261223101500_new_thing"]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/sorts before 20261230000000_walk_in_entry/);
  });

  it("refuses renamed or removed migrations, duplicate timestamps and odd names", () => {
    expect(migrationOrderProblems(existing, ["20261229000000_privacy_settings"])[0]).toMatch(/removed or renamed/);
    expect(migrationOrderProblems(existing, [...existing, "20270101000000_a", "20270101000000_b"]).join("\n")).toMatch(/same timestamp/);
    expect(migrationOrderProblems(existing, [...existing, "20270101_Short"]).join("\n")).toMatch(/14-digit/);
  });

  it("does not count migrations already on main as new in a pull request into another branch", () => {
    const integration = [...existing, "20270210000000_later_feature"];
    const fromMain = "20270116000000_released_on_main";
    expect(migrationOrderProblems(integration, [...integration, fromMain])[0]).toMatch(/sorts before 20270210000000_later_feature/);
    expect(migrationOrderProblems(integration, [...integration, fromMain], [...existing, fromMain])).toEqual([]);
    // A migration that is only on the branch, not on main, is still checked.
    expect(migrationOrderProblems(integration, [...integration, fromMain, "20270101000000_unreleased"], [...existing, fromMain])).toHaveLength(1);
  });

  it("every migration in the repository follows the naming rule", () => {
    const names = readdirSync("prisma/migrations", { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => !MIGRATION_NAME.test(name))).toEqual([]);
    expect(new Set(names.map((name) => name.slice(0, 14))).size).toBe(names.length);
  });

  it("runs on every pull request", async () => {
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(".github/workflows/ci.yml", "utf8")).toMatch(/node scripts\/check-migration-order\.mjs "origin\/\$\{BASE_REF\}"/);
  });
});
