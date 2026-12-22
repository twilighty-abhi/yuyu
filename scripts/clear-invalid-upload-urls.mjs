// One-off clean-up after the December 2026 upload-URL fix (docs/SECURITY.md,
// "Uploads"). Image fields now accept only the plain delivery path of an
// upload, `/api/uploads/<key>` (also on the public address). Rows saved before
// the fix may hold a path with dot segments, a query string, percent-encoding
// or a backslash, which a browser could resolve to another application route.
// This script lists them and, with --apply, clears them (the page then shows
// no image there). See docs/PRODUCTION_RELEASE.md for the Docker/Helm command.
//
//   node scripts/clear-invalid-upload-urls.mjs                  # report only (default)
//   node scripts/clear-invalid-upload-urls.mjs --apply          # clear the values
//   node scripts/clear-invalid-upload-urls.mjs --apply --force  # even past the safety stop
//
// Absolute values are judged by their path only, whatever the host: the risk
// is in the path, and stored URLs carry whatever public address was set when
// they were saved. --apply refuses to run without NEXT_PUBLIC_BASE_URL (run it
// with the application's environment), and stops before clearing anything
// when more than 10% of a column (and more than 5 values) would be cleared,
// unless --force is given. Prints counts and row ids, never the values.
import { PrismaClient } from "@prisma/client";

const UPLOAD_PATH = /^\/api\/uploads\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*(?:\.[A-Za-z0-9]+)?$/;
const ORIGIN = /^https?:\/\/[^/?#\\]+(?=\/)/i;
const apply = process.argv.includes("--apply");
const force = process.argv.includes("--force");
const MAX_SHARE = 0.1;
const ALWAYS_ALLOWED = 5;

/** True when the value's path is a plain upload delivery path (as lib/uploadUrl.ts checks it). */
function isPlainUploadUrl(value) {
  if (value.startsWith("/")) return UPLOAD_PATH.test(value);
  const origin = ORIGIN.exec(value);
  return origin ? UPLOAD_PATH.test(value.slice(origin[0].length)) : false;
}

// Every column the application fills only with uploads. User.image is not
// here: it holds the Google account picture.
const COLUMNS = [
  ["User", "profileImageUrl"],
  ["Organisation", "logoUrl"],
  ["Event", "coverImageUrl"],
  ["EventGroup", "coverImageUrl"],
  ["EventPage", "logoUrl"],
  ["EventSpeaker", "photoUrl"],
  ["EventCrewMember", "photoUrl"],
  ["EventSponsor", "logoUrl"],
];

if (apply && !process.env.NEXT_PUBLIC_BASE_URL?.trim()) {
  console.error("Refusing --apply: NEXT_PUBLIC_BASE_URL is not set. Run this with the application's environment.");
  process.exit(2);
}

const prisma = new PrismaClient();
try {
  const findings = [];
  let total = 0;
  for (const [table, column] of COLUMNS) {
    const rows = await prisma.$queryRawUnsafe(`SELECT "id", "${column}" AS "value" FROM "${table}" WHERE "${column}" IS NOT NULL AND "${column}" <> ''`);
    const ids = rows.filter((row) => !isPlainUploadUrl(String(row.value))).map((row) => row.id);
    total += ids.length;
    findings.push({ table, column, rows: rows.length, ids });
    console.log(`${table}.${column}: ${ids.length} of ${rows.length} not a plain upload URL${ids.length ? ` (ids: ${ids.join(", ")})` : ""}`);
  }
  if (!apply) {
    console.log(`Report only: ${total} value(s) would be cleared. Run again with --apply to clear them.`);
  } else {
    const implausible = findings.filter((finding) => finding.ids.length > ALWAYS_ALLOWED && finding.ids.length > finding.rows * MAX_SHARE);
    if (implausible.length > 0 && !force) {
      console.error(`Stopped before clearing anything: ${implausible.map((finding) => `${finding.table}.${finding.column}`).join(", ")} would lose more than ${MAX_SHARE * 100}% of its images. Check the reported rows by hand; rerun with --force only if they really are invalid.`);
      process.exitCode = 3;
    } else {
      for (const { table, column, ids } of findings) {
        if (ids.length === 0) continue;
        const cleared = await prisma.$executeRawUnsafe(`UPDATE "${table}" SET "${column}" = NULL WHERE "id" = ANY($1::text[])`, ids);
        console.log(`${table}.${column}: cleared ${cleared}`);
      }
      console.log(`Done: ${total} value(s) cleared.`);
    }
  }
} finally {
  await prisma.$disconnect();
}
