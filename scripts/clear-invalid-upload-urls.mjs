// One-off clean-up after the December 2026 upload-URL fix (docs/SECURITY.md,
// "Uploads"). Image fields now accept only the plain delivery path of an
// upload: `/api/uploads/<key>`, or that path on NEXT_PUBLIC_BASE_URL. Rows
// saved before the fix may hold other values (dot segments, a query string,
// percent-encoding, a backslash, or an outside address); a browser could
// resolve such a value to another application route. This script lists them
// and, with --apply, clears them (the page then shows no image there).
//
//   node scripts/clear-invalid-upload-urls.mjs           # report only
//   node scripts/clear-invalid-upload-urls.mjs --apply   # clear the values
//
// Needs DATABASE_URL, and NEXT_PUBLIC_BASE_URL as the app uses it. Prints
// counts per column and the row ids, never the values.
import { PrismaClient } from "@prisma/client";

const UPLOAD_PATH = /^\/api\/uploads\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*(?:\.[A-Za-z0-9]+)?$/;
const baseUrl = process.env.NEXT_PUBLIC_BASE_URL?.replace(/\/$/, "") ?? "";
const apply = process.argv.includes("--apply");

/** Mirrors lib/uploadUrl.ts `isUploadedImageUrl`. */
function isPlainUploadUrl(value) {
  if (value.startsWith("/")) return UPLOAD_PATH.test(value);
  if (!baseUrl || !value.startsWith(`${baseUrl}/`)) return false;
  return UPLOAD_PATH.test(value.slice(baseUrl.length));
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

const prisma = new PrismaClient();
let total = 0;
try {
  if (!baseUrl) console.warn("NEXT_PUBLIC_BASE_URL is not set: every absolute image URL will be reported.");
  for (const [table, column] of COLUMNS) {
    const rows = await prisma.$queryRawUnsafe(`SELECT "id", "${column}" AS "value" FROM "${table}" WHERE "${column}" IS NOT NULL AND "${column}" <> ''`);
    const invalid = rows.filter((row) => !isPlainUploadUrl(String(row.value)));
    total += invalid.length;
    console.log(`${table}.${column}: ${invalid.length} of ${rows.length} not a plain upload URL${invalid.length ? ` (ids: ${invalid.map((row) => row.id).join(", ")})` : ""}`);
    if (apply && invalid.length > 0) {
      const ids = invalid.map((row) => row.id);
      const cleared = await prisma.$executeRawUnsafe(`UPDATE "${table}" SET "${column}" = NULL WHERE "id" = ANY($1::text[])`, ids);
      console.log(`  cleared ${cleared}`);
    }
  }
  console.log(apply ? `Done: ${total} value(s) cleared.` : `Report only: ${total} value(s) would be cleared. Run again with --apply to clear them.`);
} finally {
  await prisma.$disconnect();
}
