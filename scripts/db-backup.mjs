import { backupFailureMessage, commandLineSecretWarning, createBackup, installInterruptCleanup, parseOptions } from "./db-backup-lib.mjs";

// Everything this command and pg_dump create is readable by the owner only,
// and nothing temporary survives Ctrl-C, `kill`, or a closed terminal.
process.umask(0o077);
installInterruptCleanup();

try {
  const options = parseOptions(process.argv.slice(2));
  const warning = commandLineSecretWarning(options);
  if (warning) console.warn(warning);
  // An unencrypted local archive is written (availability first) but never
  // silently: the warning goes to stderr as soon as the archive exists, before
  // any upload, where cron mail and journald keep it. The script cannot reach
  // the app's operational alerts webhook.
  const onWarning = (text) => console.warn(`\n${"=".repeat(72)}\n${text}\n${"=".repeat(72)}\n`);
  const result = await createBackup({ options: { ...options, upload: Boolean(options["s3-bucket"]) }, onWarning });
  console.log(`Backup created: ${result.archive}`);
  if (result.s3Key) console.log(`Backup uploaded: ${result.s3Key}`);
} catch (error) {
  console.error(`Backup failed: ${backupFailureMessage(error)}`);
  process.exitCode = 1;
}
