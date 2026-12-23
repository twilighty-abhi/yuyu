import { commandLineSecretWarning, createBackup, databaseDetails, downloadBackup, installInterruptCleanup, isUnsafeRestoreDatabase, parseOptions, readVerifiedBackup, restoreArchive, runNpmScript } from "./db-backup-lib.mjs";
import { rm } from "node:fs/promises";

// Everything this command and the PostgreSQL tools create is readable by the
// owner only, and the password file and the downloaded archive do not survive
// Ctrl-C, `kill`, or a closed terminal.
process.umask(0o077);
installInterruptCleanup();

/** Our own refusal text: safe to print, and says what to change. */
class RestoreRefused extends Error {}

let temporaryArchive;
let decryptedArchive;
try {
  const options = parseOptions(process.argv.slice(2));
  const warning = commandLineSecretWarning(options);
  if (warning) console.warn(warning);
  const database = databaseDetails();
  const hasFile = typeof options.file === "string";
  const hasS3 = typeof options["s3-key"] === "string";
  if (hasFile === hasS3) throw new Error("Choose exactly one restore source.");
  if (options.production !== true || options["confirm-database"] !== database.databaseName) throw new RestoreRefused("Restore confirmation was refused: pass --production and --confirm-database with the target database name.");
  if (isUnsafeRestoreDatabase(database.url, { viaLocalTunnel: options["via-local-tunnel"] === true })) {
    throw new RestoreRefused("Restore refused: the target looks like a development, test, or local database. Through a local proxy or SSH tunnel to the production server, add --via-local-tunnel.");
  }
  const source = hasFile ? await readVerifiedBackup(options.file) : await downloadBackup(options["s3-key"], options);
  // A downloaded archive, and the decrypted copy of an encrypted one, are
  // temporary; an archive named with --file stays where it is.
  temporaryArchive = hasS3 ? (source.encryptedArchive ?? source.archive) : undefined;
  if (source.decryptedCopy) decryptedArchive = source.archive;
  const safety = await createBackup({ purpose: "pre-restore-safety" });
  await restoreArchive(source.archive);
  await runNpmScript("db:status");
  await runNpmScript("db:verify");
  console.log(`Restore completed from: ${source.archive}`);
  console.log(`Pre-restore safety backup: ${safety.archive}`);
} catch (error) {
  // Other errors can carry connection details, so only our own refusals are printed.
  console.error(error instanceof RestoreRefused ? error.message : "Restore failed.");
  process.exitCode = 1;
} finally {
  if (temporaryArchive) {
    await rm(temporaryArchive, { force: true }).catch(() => undefined);
    await rm(`${temporaryArchive}.json`, { force: true }).catch(() => undefined);
  }
  if (decryptedArchive) await rm(decryptedArchive, { force: true }).catch(() => undefined);
}
