import { createHash, randomUUID } from "node:crypto";
import { access, chmod, lstat, mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream, rmSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { libpqTlsEnvironment, repeatedTlsParameters } from "./database-tls-rules.mjs";

const rootDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const backupDirectory = path.join(rootDirectory, "backups");
const minimumFreeBytes = 256 * 1024 * 1024;
const metadataMaximumBytes = 64 * 1024;
const commandTimeoutMs = 60 * 60 * 1000;
// No command runs longer than commandTimeoutMs, so a temporary file twice that old belongs to a run that died.
const staleTemporaryFileMs = 2 * commandTimeoutMs;

export class BackupOperationError extends Error {
  name = "BackupOperationError";
}

function fail(message) {
  throw new BackupOperationError(message);
}

/**
 * Files that must not outlive the command: the PostgreSQL password file,
 * unfinished dumps and downloaded restore archives. `finally` blocks remove
 * them on normal paths; `removeTemporaryFilesSync` removes them when the
 * process is interrupted or exits early, where `finally` does not run.
 */
const temporaryFiles = new Set();
const activeChildren = new Set();

function trackTemporaryFile(file) {
  temporaryFiles.add(file);
  return file;
}

async function removeTemporaryFile(file) {
  await rm(file, { force: true }).catch(() => undefined);
  temporaryFiles.delete(file);
}

/** Synchronous on purpose: it runs inside signal and exit handlers. */
export function removeTemporaryFilesSync() {
  for (const file of temporaryFiles) {
    try { rmSync(file, { force: true }); } catch { /* best effort */ }
  }
  temporaryFiles.clear();
}

/**
 * Stop child commands and remove temporary files when the command is
 * interrupted (Ctrl-C, `kill`, a closed terminal) or exits for any other
 * reason. Call once from a command-line entry point. SIGKILL cannot be
 * handled; `removeStaleTemporaryFiles` cleans up after it on the next run.
 *
 * @param {{ once(event: string, listener: () => void): unknown, exit(code?: number): unknown }} [target]
 */
export function installInterruptCleanup(target = process) {
  target.once("exit", removeTemporaryFilesSync);
  for (const [signal, exitCode] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
    target.once(signal, () => {
      for (const child of activeChildren) child.kill("SIGTERM");
      removeTemporaryFilesSync();
      target.exit(exitCode);
    });
  }
}

/** Temporary names this tool creates in `backups/`, once they are older than any run can be. */
export function isStaleTemporaryFile(name, ageMs) {
  if (ageMs <= staleTemporaryFileMs) return false;
  return /^\.pgpass-[0-9a-f-]{36}$/.test(name) || /\.partial$/.test(name) || /^\.restore-[0-9a-f-]{36}\.dump(\.age)?(\.json)?$/.test(name);
}

async function removeStaleTemporaryFiles() {
  for (const entry of await readdir(backupDirectory)) {
    const file = path.join(backupDirectory, entry);
    try {
      const info = await lstat(file);
      if (info.isFile() && isStaleTemporaryFile(entry, Date.now() - info.mtimeMs)) await rm(file, { force: true });
    } catch { /* another run may have removed it */ }
  }
}

/**
 * Backup failures may originate in PostgreSQL, filesystem, or S3 libraries.
 * Only surface deliberate, reviewed validation errors to a CLI user: provider
 * errors can include connection details or request metadata.
 */
export function backupFailureMessage(error) {
  if (error instanceof BackupOperationError) return error.message;
  return "An unexpected backup operation failed. Check restricted operational logs and verify PostgreSQL client availability, storage permissions, and the configured database connection.";
}

export function parseOptions(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) fail("Invalid command option.");
    const key = argument.slice(2);
    if (!key || key in options) fail("Invalid command option.");
    if (key === "production" || key === "s3-force-path-style" || key === "via-local-tunnel" || key === "allow-unencrypted") {
      options[key] = true;
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) fail(`Missing value for --${key}.`);
    options[key] = value;
    index += 1;
  }
  return options;
}

export function databaseDetails(databaseUrl = process.env.DATABASE_URL) {
  if (!databaseUrl) fail("DATABASE_URL is required.");
  let url;
  try { url = new URL(databaseUrl); } catch { fail("DATABASE_URL must be a valid PostgreSQL URL."); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.pathname || url.pathname === '/') fail("DATABASE_URL must name a PostgreSQL database.");
  const sslMode = url.searchParams.get("sslmode");
  if (!['require', 'verify-ca', 'verify-full'].includes(sslMode || '')) fail("DATABASE_URL must require TLS.");
  return { url: url.toString(), databaseName: decodeURIComponent(url.pathname.slice(1)) };
}

function decodeUrlPart(value) {
  try { return decodeURIComponent(value); } catch { fail("DATABASE_URL contains invalid encoding."); }
}

function pgpassEscape(value) {
  return value.replace(/\\/g, "\\\\").replace(/:/g, "\\:");
}

export async function createDatabaseEnvironment(database) {
  const url = new URL(database.url);
  const host = decodeUrlPart(url.hostname);
  const port = url.port || "5432";
  const user = decodeUrlPart(url.username);
  const password = decodeUrlPart(url.password);
  if (!host || !user || !password) fail("DATABASE_URL must include host, user, and password for backup operations.");
  const repeated = repeatedTlsParameters(url);
  if (repeated.length > 0) fail(`DATABASE_URL repeats ${repeated.join(", ")}; give each connection parameter once.`);
  const passfile = trackTemporaryFile(path.join(backupDirectory, `.pgpass-${randomUUID()}`));
  // "wx": create the file, never write through something that already has this name.
  await writeFile(passfile, `${pgpassEscape(host)}:${pgpassEscape(port)}:${pgpassEscape(database.databaseName)}:${pgpassEscape(user)}:${pgpassEscape(password)}\n`, { mode: 0o600, flag: "wx" });
  await chmod(passfile, 0o600).catch(() => undefined);
  const environment = { ...process.env };
  delete environment.DATABASE_URL;
  for (const key of Object.keys(environment)) {
    if (key.startsWith("PG")) delete environment[key];
  }
  // DATABASE_URL is written for Prisma, whose TLS parameters differ from
  // libpq's; translate them so pg_dump/psql verify the server when the
  // application does (scripts/database-tls-rules.mjs).
  const tlsEnvironment = libpqTlsEnvironment(url);
  Object.assign(environment, { PGHOST: host, PGPORT: port, PGUSER: user, PGDATABASE: database.databaseName, PGPASSFILE: passfile }, tlsEnvironment);
  const queryEnvironment = {
    sslrootcert: "PGSSLROOTCERT", sslcert: "PGSSLCERT", sslkey: "PGSSLKEY", sslcrl: "PGSSLCRL",
    connect_timeout: "PGCONNECT_TIMEOUT", application_name: "PGAPPNAME", target_session_attrs: "PGTARGETSESSIONATTRS",
  };
  // In strict mode `sslcert` is Prisma's CA file and already became PGSSLROOTCERT; it is not a libpq client certificate.
  if (tlsEnvironment.PGSSLROOTCERT) { delete queryEnvironment.sslrootcert; delete queryEnvironment.sslcert; }
  for (const [queryKey, environmentKey] of Object.entries(queryEnvironment)) {
    const value = url.searchParams.get(queryKey);
    if (value) environment[environmentKey] = value;
  }
  return { environment, dispose: async () => { await removeTemporaryFile(passfile); } };
}

/** A loopback host, including `[::1]` (how URL spells IPv6) and a trailing-dot `localhost.`. */
export function isLoopbackDatabaseHost(databaseUrl) {
  const host = new URL(databaseUrl).hostname.toLowerCase().replace(/\.$/, "");
  return host === "localhost" || host === "[::1]" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
}

/**
 * Restore refuses development and test databases, and loopback hosts unless
 * the operator says the loopback address is a tunnel to the real server
 * (`--via-local-tunnel`: cloud-sql-proxy, an SSH port-forward to managed
 * PostgreSQL). The database-name check applies either way.
 */
export function isUnsafeRestoreDatabase(databaseUrl, options = {}) {
  const url = new URL(databaseUrl);
  if (isLoopbackDatabaseHost(databaseUrl) && options.viaLocalTunnel !== true) return true;
  return /(^|[_-])(dev|test)([_-]|$)/i.test(decodeURIComponent(url.pathname.slice(1)));
}

function toolName(command) {
  return command === "age" ? "age" : "PostgreSQL";
}

async function run(command, argumentsList, environment = process.env) {
  await new Promise((resolve, reject) => {
    const child = spawn(command, argumentsList, { stdio: ["ignore", "ignore", "ignore"], env: environment });
    activeChildren.add(child);
    const timeout = setTimeout(() => child.kill("SIGTERM"), commandTimeoutMs);
    child.once("error", () => { clearTimeout(timeout); activeChildren.delete(child); reject(new BackupOperationError(`Required ${toolName(command)} command is unavailable.`)); });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      activeChildren.delete(child);
      if (code === 0) resolve(); else reject(new BackupOperationError(`${toolName(command)} command failed.`));
    });
  });
}

async function commandOutput(command, argumentsList, environment = process.env) {
  return await new Promise((resolve, reject) => {
    let output = "";
    const child = spawn(command, argumentsList, { stdio: ["ignore", "pipe", "ignore"], env: environment });
    activeChildren.add(child);
    const timeout = setTimeout(() => child.kill("SIGTERM"), commandTimeoutMs);
    child.stdout.on("data", (chunk) => { output += chunk.toString(); });
    child.once("error", () => { clearTimeout(timeout); activeChildren.delete(child); reject(new BackupOperationError("Required PostgreSQL command is unavailable.")); });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      activeChildren.delete(child);
      if (code === 0) resolve(output.trim()); else reject(new BackupOperationError("PostgreSQL command failed."));
    });
  });
}

async function ensureBackupDirectory(requiredBytes = minimumFreeBytes) {
  await mkdir(backupDirectory, { recursive: true, mode: 0o700 });
  await chmod(backupDirectory, 0o700).catch(() => undefined);
  await access(backupDirectory);
  const space = await statfs(backupDirectory);
  if (Number(space.bavail) * Number(space.bsize) < requiredBytes) fail("Backup directory has insufficient free space.");
}

/** Streamed, so the archive size is not limited by process memory or by the 2 GiB `readFile` ceiling. */
export async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Client-side archive encryption with age (https://age-encryption.org).
 *
 * With `BACKUP_AGE_RECIPIENT` set (an `age1...` public key, or several separated
 * by commas), every new archive is encrypted to those recipients before it is
 * stored or uploaded, and the plaintext dump never stays on disk: the local copy
 * and the S3 object are `*.dump.age`. Only the public key is needed on the
 * backup host. Restoring an encrypted archive needs the matching private key in
 * the file named by `BACKUP_AGE_IDENTITY_FILE`. Without `BACKUP_AGE_RECIPIENT`
 * archives are plaintext `*.dump`: `npm run db:backup` refuses to upload one
 * and warns about a local one, unless the operator asks for plaintext on
 * purpose (`unencryptedBackupCheck`).
 *
 * @param {Record<string, string | undefined>} [environment]
 * @returns {string[]}
 */
export function ageRecipients(environment = process.env) {
  const recipients = (environment.BACKUP_AGE_RECIPIENT ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  for (const recipient of recipients) {
    if (!/^age1[02-9ac-hj-np-z]{58}$/.test(recipient) && !/^ssh-(ed25519|rsa) [A-Za-z0-9+/=]+( .*)?$/.test(recipient)) {
      fail("BACKUP_AGE_RECIPIENT must be an age public key (age1...) or an SSH public key; never the private key.");
    }
  }
  return recipients;
}

/**
 * What to do about a backup without an age recipient. Availability comes
 * first: the local archive is always written (under a 077 umask, on host
 * storage that must be encrypted), with a loud warning, because a refused
 * backup job that nobody watches means no backup at all. Only the upload of an
 * unencrypted archive (`--s3-bucket`) is refused, after the local archive is
 * kept, so the job still fails visibly. `--allow-unencrypted` or
 * `BACKUP_ALLOW_UNENCRYPTED=1` says plaintext is intended: no warning, and the
 * upload goes ahead. The safety backup that `npm run db:restore` takes first is
 * never refused or warned about, so a restore works as before.
 *
 * @param {{ recipients: string[], options?: Record<string, unknown>, purpose?: string }} details
 * @param {Record<string, string | undefined>} [environment]
 * @returns {{ uploadRefusal: string | null, warning: string | null }}
 */
export function unencryptedBackupCheck({ recipients, options = {}, purpose = "manual" }, environment = process.env) {
  if (recipients.length > 0 || purpose === "pre-restore-safety") return { uploadRefusal: null, warning: null };
  if (options["allow-unencrypted"] === true || environment.BACKUP_ALLOW_UNENCRYPTED === "1") return { uploadRefusal: null, warning: null };
  const uploading = options.upload === true;
  return {
    uploadRefusal: uploading
      ? "Refusing to upload an unencrypted backup to S3. Set BACKUP_AGE_RECIPIENT to an age public key (docs/production-operations.md, \"Encrypt archives with age\"), or pass --allow-unencrypted (or set BACKUP_ALLOW_UNENCRYPTED=1) to upload a plaintext archive on purpose."
      : null,
    warning: [
      "WARNING: this backup is NOT encrypted. The archive is a complete, readable copy of the database, protected only by file permissions and the disk.",
      `Set BACKUP_AGE_RECIPIENT to an age public key (docs/production-operations.md, "Encrypt archives with age")${uploading ? "; until then it is not uploaded" : ""}; a later release may refuse unencrypted backups.`,
      "Pass --allow-unencrypted (or set BACKUP_ALLOW_UNENCRYPTED=1) to keep plaintext archives on purpose and silence this warning.",
    ].join("\n"),
  };
}

/** @param {Record<string, string | undefined>} [environment] */
export function ageIdentityFile(environment = process.env) {
  const file = environment.BACKUP_AGE_IDENTITY_FILE?.trim();
  if (!file) fail("This backup is encrypted: set BACKUP_AGE_IDENTITY_FILE to the file that holds the age private key.");
  return file;
}

async function encryptArchive(plaintext, encrypted, recipients) {
  await run("age", ["--encrypt", ...recipients.flatMap((recipient) => ["--recipient", recipient]), "--output", encrypted, plaintext]);
}

async function decryptArchive(encrypted, plaintext) {
  await run("age", ["--decrypt", "--identity", ageIdentityFile(), "--output", plaintext, encrypted]);
}

function archivePaths(timestamp = new Date(), { encrypted = false } = {}) {
  const stamp = timestamp.toISOString().replace(/[:.]/g, "-");
  const name = `yuyu-backup-${stamp}.dump${encrypted ? ".age" : ""}`;
  return { archive: path.join(backupDirectory, name), metadata: path.join(backupDirectory, `${name}.json`) };
}

async function verifyArchive(archive) {
  await run("pg_restore", ["--list", archive]);
}

async function requiredBackupSpace(environment) {
  const sizeText = await commandOutput("psql", ["--tuples-only", "--no-align", "--command", "SELECT pg_database_size(current_database())"], environment);
  if (!/^\d+$/.test(sizeText) || !Number.isSafeInteger(Number(sizeText))) fail("Could not determine database size.");
  return Math.max(minimumFreeBytes, Math.ceil(Number(sizeText) * 1.2) + minimumFreeBytes);
}

function validS3Prefix(prefix = "yuyu-backups") {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/.test(prefix) || prefix.includes("..") || prefix.startsWith("/")) fail("Invalid S3 prefix.");
  return prefix.replace(/\/$/, "");
}

/**
 * S3 credentials for backup upload and download, in this order:
 * 1. `BACKUP_S3_ACCESS_KEY_ID` and `BACKUP_S3_SECRET_ACCESS_KEY` in the environment;
 * 2. the old `--s3-access-key-id`/`--s3-secret-access-key` arguments, kept so
 *    existing scripts work, but visible in the process list and shell history;
 * 3. neither: the AWS SDK default chain (instance or workload role, AWS_* variables, shared profile).
 * The application's own `S3_ACCESS_KEY_ID` is deliberately not used: the backup
 * bucket needs a separate credential.
 *
 * @param {Record<string, unknown>} options
 * @param {Record<string, string | undefined>} [environment]
 */
export function s3Credentials(options, environment = process.env) {
  const fromEnvironment = { accessKeyId: environment.BACKUP_S3_ACCESS_KEY_ID?.trim(), secretAccessKey: environment.BACKUP_S3_SECRET_ACCESS_KEY?.trim() };
  if (Boolean(fromEnvironment.accessKeyId) !== Boolean(fromEnvironment.secretAccessKey)) fail("Set both BACKUP_S3_ACCESS_KEY_ID and BACKUP_S3_SECRET_ACCESS_KEY, or neither.");
  if (fromEnvironment.accessKeyId) return { source: "environment", credentials: fromEnvironment };
  const fromArguments = { accessKeyId: options["s3-access-key-id"], secretAccessKey: options["s3-secret-access-key"] };
  if (Boolean(fromArguments.accessKeyId) !== Boolean(fromArguments.secretAccessKey)) fail("Pass both --s3-access-key-id and --s3-secret-access-key, or neither.");
  if (fromArguments.accessKeyId) return { source: "arguments", credentials: fromArguments };
  return { source: "default-chain", credentials: undefined };
}

/**
 * Warning text when a secret was passed as a command-line argument, otherwise null.
 *
 * @param {Record<string, unknown>} options
 * @param {Record<string, string | undefined>} [environment]
 */
export function commandLineSecretWarning(options, environment = process.env) {
  if (!options["s3-secret-access-key"]) return null;
  return environment.BACKUP_S3_SECRET_ACCESS_KEY?.trim()
    ? "Warning: --s3-secret-access-key was ignored because BACKUP_S3_SECRET_ACCESS_KEY is set. Remove the argument: other users of this host can read command lines, and the shell history keeps them."
    : "Warning: --s3-secret-access-key puts the secret in the process list and the shell history. Set BACKUP_S3_ACCESS_KEY_ID and BACKUP_S3_SECRET_ACCESS_KEY in the environment instead.";
}

/**
 * Provider-side encryption for uploaded objects. `AES256` (SSE-S3) unless
 * `--s3-server-side-encryption` says otherwise: `aws:kms` (with an optional
 * `--s3-kms-key-id`), or `none` for an S3-compatible store that rejects the
 * header (enable default encryption on that bucket instead).
 */
export function s3EncryptionParameters(options) {
  const mode = options["s3-server-side-encryption"] ?? "AES256";
  const keyId = options["s3-kms-key-id"];
  if (mode !== "AES256" && mode !== "aws:kms" && mode !== "none") fail("--s3-server-side-encryption must be AES256, aws:kms or none.");
  if (mode === "none") {
    if (keyId !== undefined) fail("--s3-kms-key-id needs --s3-server-side-encryption aws:kms.");
    return {};
  }
  if (keyId !== undefined && mode !== "aws:kms") fail("--s3-kms-key-id needs --s3-server-side-encryption aws:kms.");
  return { ServerSideEncryption: mode, ...(keyId ? { SSEKMSKeyId: keyId } : {}) };
}

export function s3Options(options) {
  const keys = ["s3-bucket", "s3-region", "s3-endpoint"];
  if (!keys.every((key) => typeof options[key] === "string" && options[key])) fail("All S3 options are required for S3 operations.");
  let endpoint;
  try { endpoint = new URL(options["s3-endpoint"]); } catch { fail("S3 endpoint must be a valid HTTPS URL."); }
  if (endpoint.protocol !== "https:") fail("S3 endpoint must use HTTPS.");
  const { credentials } = s3Credentials(options);
  return {
    bucket: options["s3-bucket"], prefix: validS3Prefix(options["s3-prefix"]), encryption: s3EncryptionParameters(options),
    client: new S3Client({ region: options["s3-region"], endpoint: endpoint.toString(), forcePathStyle: options["s3-force-path-style"] === true,
      ...(credentials ? { credentials } : {}) }),
  };
}

/** Error codes with which S3 and S3-compatible stores reject a server-side encryption header. */
const SSE_REJECTION_CODES = new Set(["NotImplemented", "InvalidArgument", "InvalidRequest", "InvalidEncryptionAlgorithmError", "KMSNotConfigured", "XMinioKMSNotConfigured", "ServerSideEncryptionConfigurationNotFoundError"]);

/** The SDK's error code (`AccessDenied`, `NoSuchBucket`, ...) when it is a plain code, else null. */
export function s3ErrorCode(error) {
  const code = error && typeof error === "object" ? (error.Code ?? error.name) : undefined;
  return typeof code === "string" && /^[A-Za-z][A-Za-z0-9.]{0,63}$/.test(code) && code !== "Error" ? code : null;
}

export async function uploadBackup(archive, metadata, options) {
  const s3 = s3Options(options);
  const key = `${s3.prefix}/${path.basename(archive)}`;
  try {
    await s3.client.send(new PutObjectCommand({ Bucket: s3.bucket, Key: key, Body: createReadStream(archive), ContentType: "application/octet-stream", ...s3.encryption }));
    await s3.client.send(new PutObjectCommand({ Bucket: s3.bucket, Key: `${key}.json`, Body: createReadStream(metadata), ContentType: "application/json", ...s3.encryption }));
  } catch (error) {
    // The provider's message can carry request details, so only the SDK's
    // error code is shown, and only when it looks like a plain code. The
    // local archive is kept either way.
    const code = s3ErrorCode(error);
    const kept = `the local archive ${path.basename(archive)} was kept`;
    // AES256 is requested by default; some S3-compatible stores reject the header.
    if (options["s3-server-side-encryption"] === undefined && code && SSE_REJECTION_CODES.has(code)) {
      fail(`S3 upload failed (${code}); ${kept}. Uploads ask for AES256 server-side encryption by default and this store appears to reject it: pass --s3-server-side-encryption none (and enable default encryption on the bucket).`);
    }
    fail(`S3 upload failed${code ? ` (${code})` : ""}; ${kept}. Check the bucket, the endpoint and the credential.`);
  }
  return key;
}

async function pruneBackups() {
  const entries = await readdir(backupDirectory);
  const complete = [];
  for (const entry of entries.filter((name) => /^yuyu-backup-.*\.dump(\.age)?$/.test(name))) {
    const archive = path.join(backupDirectory, entry);
    const metadata = `${archive}.json`;
    try {
      const [archiveInfo, metadataInfo] = await Promise.all([lstat(archive), lstat(metadata)]);
      if (archiveInfo.isFile() && !archiveInfo.isSymbolicLink() && metadataInfo.isFile() && !metadataInfo.isSymbolicLink()) complete.push({ archive, metadata, modified: (await stat(metadata)).mtimeMs });
    } catch { /* incomplete archive pairs are deliberately retained for investigation */ }
  }
  complete.sort((left, right) => right.modified - left.modified);
  await Promise.all(complete.slice(7).flatMap(({ archive, metadata }) => [rm(archive), rm(metadata)]));
}

/**
 * @param {{ options?: Record<string, unknown>, purpose?: string, onWarning?: (text: string) => void }} [details]
 *   `onWarning` receives the unencrypted-backup warning as soon as the local
 *   archive exists, before any upload, so it is shown also when the upload fails.
 */
export async function createBackup({ options = {}, purpose = "manual", onWarning } = {}) {
  const database = databaseDetails();
  const recipients = ageRecipients();
  const { uploadRefusal, warning } = unencryptedBackupCheck({ recipients, options, purpose });
  await ensureBackupDirectory();
  await removeStaleTemporaryFiles();
  const connection = await createDatabaseEnvironment(database);
  try {
    const clientVersion = await commandOutput("pg_dump", ["--version"]);
    await ensureBackupDirectory(await requiredBackupSpace(connection.environment) * (recipients.length > 0 ? 2 : 1));
    const { archive, metadata } = archivePaths(new Date(), { encrypted: recipients.length > 0 });
    const plaintextPartial = trackTemporaryFile(`${archive}.${randomUUID()}.partial`);
    const encryptedPartial = trackTemporaryFile(`${archive}.${randomUUID()}.partial`);
    const metadataPartial = trackTemporaryFile(`${metadata}.partial`);
    try {
      await run("pg_dump", ["--format=custom", "--compress=9", `--file=${plaintextPartial}`], connection.environment);
      await verifyArchive(plaintextPartial);
      // Encrypt before anything is kept or uploaded; the plaintext partial is removed below.
      let partial = plaintextPartial;
      if (recipients.length > 0) {
        await encryptArchive(plaintextPartial, encryptedPartial, recipients);
        await removeTemporaryFile(plaintextPartial);
        partial = encryptedPartial;
      }
      const digest = await sha256(partial);
      const size = (await stat(partial)).size;
      const details = { version: 1, createdAt: new Date().toISOString(), databaseName: database.databaseName, byteSize: size, sha256: digest, pgDumpVersion: clientVersion, purpose, ...(recipients.length > 0 ? { encryption: "age" } : {}) };
      await rename(partial, archive);
      await chmod(archive, 0o600).catch(() => undefined);
      await writeFile(metadataPartial, `${JSON.stringify(details, null, 2)}\n`, { mode: 0o600 });
      await rename(metadataPartial, metadata);
      await chmod(metadata, 0o600).catch(() => undefined);
      if (warning) onWarning?.(warning);
      if (options.upload && uploadRefusal) {
        await pruneBackups();
        fail(`${uploadRefusal} The local archive ${path.basename(archive)} was kept.`);
      }
      if (options.upload) await uploadBackup(archive, metadata, options);
      await pruneBackups();
      return { archive, metadata, s3Key: options.upload ? `${validS3Prefix(options["s3-prefix"])}/${path.basename(archive)}` : null, warning };
    } finally {
      await removeTemporaryFile(plaintextPartial);
      await removeTemporaryFile(encryptedPartial);
      await removeTemporaryFile(metadataPartial);
    }
  } finally {
    await connection.dispose();
  }
}

export async function readVerifiedBackup(archive) {
  const root = await import("node:fs/promises").then(({ realpath }) => realpath(backupDirectory));
  const info = await lstat(archive).catch(() => fail("Backup archive does not exist."));
  if (!info.isFile() || info.isSymbolicLink()) fail("Backup archive must be a regular file.");
  const resolved = await import("node:fs/promises").then(({ realpath }) => realpath(archive));
  if (!resolved.startsWith(`${root}${path.sep}`)) fail("Backup archive must be inside backups/.");
  const metadataPath = `${resolved}.json`;
  const metadataInfo = await lstat(metadataPath).catch(() => fail("Backup metadata is missing or invalid."));
  if (!metadataInfo.isFile() || metadataInfo.isSymbolicLink()) fail("Backup metadata must be a regular file.");
  let metadata;
  try { metadata = JSON.parse(await readFile(metadataPath, "utf8")); } catch { fail("Backup metadata is missing or invalid."); }
  if (!metadata || metadata.version !== 1 || (metadata.encryption !== undefined && metadata.encryption !== "age") || typeof metadata.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(metadata.sha256) || typeof metadata.databaseName !== "string" || !Number.isSafeInteger(metadata.byteSize) || metadata.byteSize < 1 || typeof metadata.createdAt !== "string" || Number.isNaN(Date.parse(metadata.createdAt)) || typeof metadata.pgDumpVersion !== "string") fail("Backup metadata is invalid.");
  if ((await stat(resolved)).size !== metadata.byteSize) fail("Backup size does not match metadata.");
  if (metadata.sha256 !== await sha256(resolved)) fail("Backup checksum does not match metadata.");
  if ((metadata.encryption === "age") !== resolved.endsWith(".age")) fail("Backup metadata does not match the archive name.");
  if (metadata.encryption === "age") {
    // pg_restore needs the plaintext. It goes to an owner-only temporary file
    // that is removed when the command ends, also when it is interrupted.
    const plaintext = trackTemporaryFile(path.join(path.dirname(resolved), `.restore-${randomUUID()}.dump`));
    try {
      await decryptArchive(resolved, plaintext);
      await verifyArchive(plaintext);
    } catch (error) {
      await removeTemporaryFile(plaintext);
      throw error;
    }
    return { archive: plaintext, metadata, encryptedArchive: resolved, decryptedCopy: true };
  }
  await verifyArchive(resolved);
  return { archive: resolved, metadata };
}

export async function downloadBackup(key, options) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,511}\.dump(\.age)?$/.test(key) || key.includes("..") || key.startsWith("/")) fail("Invalid S3 backup key.");
  await ensureBackupDirectory();
  const s3 = s3Options(options);
  if (!key.startsWith(`${s3.prefix}/`)) fail("S3 backup key is outside the configured prefix.");
  // Tracked for the whole restore: the downloaded copy is removed even when the command is interrupted.
  const archive = trackTemporaryFile(path.join(backupDirectory, `.restore-${randomUUID()}.dump${key.endsWith(".age") ? ".age" : ""}`));
  const partial = trackTemporaryFile(`${archive}.partial`);
  const metadataPartial = trackTemporaryFile(`${archive}.json.partial`);
  trackTemporaryFile(`${archive}.json`);
  try {
    const [archiveObject, metadataObject] = await Promise.all([s3.client.send(new GetObjectCommand({ Bucket: s3.bucket, Key: key })), s3.client.send(new GetObjectCommand({ Bucket: s3.bucket, Key: `${key}.json` }))]);
    if (!archiveObject.Body || !metadataObject.Body) fail("S3 backup is incomplete.");
    const availableBytes = Number((await statfs(backupDirectory)).bavail) * Number((await statfs(backupDirectory)).bsize);
    if (archiveObject.ContentLength && archiveObject.ContentLength > availableBytes) fail("Backup directory has insufficient free space.");
    if (metadataObject.ContentLength && metadataObject.ContentLength > metadataMaximumBytes) fail("S3 backup metadata is too large.");
    const archiveStream = typeof archiveObject.Body.pipe === "function" ? archiveObject.Body : Readable.fromWeb(archiveObject.Body.transformToWebStream());
    const metadataStream = typeof metadataObject.Body.pipe === "function" ? metadataObject.Body : Readable.fromWeb(metadataObject.Body.transformToWebStream());
    await pipeline(archiveStream, createWriteStream(partial, { mode: 0o600 }));
    await pipeline(metadataStream, createWriteStream(metadataPartial, { mode: 0o600 }));
    if ((await stat(metadataPartial)).size > metadataMaximumBytes) fail("S3 backup metadata is too large.");
    await rename(partial, archive);
    await rename(metadataPartial, `${archive}.json`);
    return await readVerifiedBackup(archive);
  } catch (error) {
    await removeTemporaryFile(archive);
    await removeTemporaryFile(`${archive}.json`);
    await removeTemporaryFile(partial);
    await removeTemporaryFile(metadataPartial);
    throw error;
  }
}

export async function restoreArchive(archive) {
  const database = databaseDetails();
  const connection = await createDatabaseEnvironment(database);
  try {
    await run("pg_restore", ["--clean", "--if-exists", "--no-owner", "--no-privileges", "--exit-on-error", "--single-transaction", `--dbname=${database.databaseName}`, archive], connection.environment);
  } finally {
    await connection.dispose();
  }
}

export async function runNpmScript(script) {
  await run("npm", ["run", script]);
}
