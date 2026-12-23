import { backupFailureMessage, commandLineSecretWarning, createBackup, installInterruptCleanup, parseOptions } from "./db-backup-lib.mjs";

// Everything this command and pg_dump create is readable by the owner only,
// and nothing temporary survives Ctrl-C, `kill`, or a closed terminal.
process.umask(0o077);
installInterruptCleanup();

try {
  const options = parseOptions(process.argv.slice(2));
  const warning = commandLineSecretWarning(options);
  if (warning) console.warn(warning);
  const result = await createBackup({ options: { ...options, upload: Boolean(options["s3-bucket"]) } });
  console.log(`Backup created: ${result.archive}`);
  if (result.s3Key) console.log(`Backup uploaded: ${result.s3Key}`);
} catch (error) {
  console.error(`Backup failed: ${backupFailureMessage(error)}`);
  process.exitCode = 1;
}
