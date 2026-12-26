/**
 * New migrations must sort after every migration that already exists.
 *
 * `prisma migrate deploy` applies pending migrations in name order and records
 * each one. Several migrations on main are dated in the future (for example
 * 20261230000000_walk_in_entry was added on 2026-12-22), and `prisma migrate dev`
 * names a new migration with the current time. Such a migration would sort
 * before ones that production has already applied: a fresh database and an
 * upgraded one would then apply the same migrations in different orders, and
 * `migrate dev` reports the history as out of order. Name new migrations by hand
 * with a timestamp after the newest existing one (docs/DEVELOPMENT.md).
 *
 * Usage: node scripts/check-migration-order.mjs [base-ref]   (default origin/main)
 * Compares prisma/migrations in the working tree with the base ref.
 *
 * A pull request into another long-lived branch (for example an integration
 * branch that takes main in) may bring migrations that are already on main.
 * Those are released history, never renamed, and main fixes their order, so
 * they are not new here: with a base other than origin/main, migrations that
 * also exist at origin/main are exempt from the "sorts after" rule.
 */
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MIGRATION_NAME = /^\d{14}_[a-z0-9_]+$/;

/**
 * @param {string[]} baseNames migration directories on the base branch
 * @param {string[]} headNames migration directories on this branch
 * @param {string[]} [releasedNames] migration directories already on main, never counted as new
 * @returns {string[]} problems, empty when the order is safe
 */
export function migrationOrderProblems(baseNames, headNames, releasedNames = []) {
  const problems = [];
  const base = new Set([...baseNames, ...releasedNames]);
  const newest = [...baseNames].sort().at(-1) ?? "";
  for (const name of headNames) {
    if (!MIGRATION_NAME.test(name)) problems.push(`${name}: migration directories are named <14-digit UTC timestamp>_<snake_case_name>.`);
  }
  for (const name of baseNames) {
    if (!headNames.includes(name)) problems.push(`${name}: a migration that exists on the base branch was removed or renamed; applied migrations must stay as they are.`);
  }
  const timestamps = new Map();
  for (const name of headNames) {
    const stamp = name.slice(0, 14);
    if (timestamps.has(stamp)) problems.push(`${name}: same timestamp as ${timestamps.get(stamp)}; give each migration its own.`);
    timestamps.set(stamp, name);
  }
  for (const name of headNames.filter((candidate) => !base.has(candidate)).sort()) {
    if (name <= newest) problems.push(`${name}: sorts before ${newest}, the newest migration on the base branch. Rename it with a later timestamp.`);
  }
  return problems;
}

function migrationDirectories(names) {
  return names.filter((name) => name !== "migration_lock.toml" && !name.startsWith("."));
}

function migrationsAt(root, ref) {
  let listing;
  try {
    listing = execFileSync("git", ["ls-tree", "--name-only", `${ref}:prisma/migrations`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    console.error(`Cannot read prisma/migrations at ${ref}; fetch it first (git fetch origin ${ref.replace(/^origin\//, "")}).`);
    process.exit(2);
  }
  return migrationDirectories(listing.split("\n").map((line) => line.trim()).filter(Boolean));
}

function main() {
  const baseRef = process.argv[2] ?? "origin/main";
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const directory = path.join(root, "prisma/migrations");
  const head = migrationDirectories(readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name));
  const base = migrationsAt(root, baseRef);
  // Into another branch, migrations already on main are released history, not new.
  const released = baseRef === "origin/main" ? [] : migrationsAt(root, "origin/main");
  const problems = migrationOrderProblems(base, head, released);
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  const known = new Set([...base, ...released]);
  console.log(`Migration order OK: ${head.filter((name) => !known.has(name)).length} new after ${[...base].sort().at(-1)}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
