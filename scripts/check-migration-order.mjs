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
 */
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MIGRATION_NAME = /^\d{14}_[a-z0-9_]+$/;

/**
 * @param {string[]} baseNames migration directories on the base branch
 * @param {string[]} headNames migration directories on this branch
 * @returns {string[]} problems, empty when the order is safe
 */
export function migrationOrderProblems(baseNames, headNames) {
  const problems = [];
  const base = new Set(baseNames);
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

function main() {
  const baseRef = process.argv[2] ?? "origin/main";
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const directory = path.join(root, "prisma/migrations");
  const head = migrationDirectories(readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name));
  let listing;
  try {
    listing = execFileSync("git", ["ls-tree", "--name-only", `${baseRef}:prisma/migrations`], { cwd: root, encoding: "utf8" });
  } catch {
    console.error(`Cannot read prisma/migrations at ${baseRef}; fetch it first (git fetch origin main).`);
    process.exit(2);
  }
  const base = migrationDirectories(listing.split("\n").map((line) => line.trim()).filter(Boolean));
  const problems = migrationOrderProblems(base, head);
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  console.log(`Migration order OK: ${head.length - base.length} new after ${[...base].sort().at(-1)}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
