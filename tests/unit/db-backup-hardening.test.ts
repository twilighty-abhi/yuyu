import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { afterEach, describe, expect, it, vi } from "vitest";

const backup = await import("../../scripts/db-backup-lib.mjs");

const s3 = { "s3-bucket": "backups", "s3-region": "region", "s3-endpoint": "https://s3.example.test" };
const databaseUrl = `postgresql://backup-user:${"pw-for-the-passfile"}@db.example.test:5432/yuyu?sslmode=require`;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  backup.removeTemporaryFilesSync();
});

describe("backup S3 credentials stay off the command line", () => {
  it("reads them from the environment and prefers that over arguments", () => {
    const environment = { BACKUP_S3_ACCESS_KEY_ID: "env-id", BACKUP_S3_SECRET_ACCESS_KEY: "env-secret" };
    expect(backup.s3Credentials({}, environment)).toEqual({ source: "environment", credentials: { accessKeyId: "env-id", secretAccessKey: "env-secret" } });
    expect(backup.s3Credentials({ "s3-access-key-id": "arg-id", "s3-secret-access-key": "arg-secret" }, environment).credentials).toEqual({ accessKeyId: "env-id", secretAccessKey: "env-secret" });
  });

  it("still accepts the old arguments, and uses the SDK default chain when nothing is given", () => {
    expect(backup.s3Credentials({ "s3-access-key-id": "arg-id", "s3-secret-access-key": "arg-secret" }, {})).toEqual({ source: "arguments", credentials: { accessKeyId: "arg-id", secretAccessKey: "arg-secret" } });
    expect(backup.s3Credentials({}, {})).toEqual({ source: "default-chain", credentials: undefined });
    // Blank values, as left in an environment file, count as unset.
    expect(backup.s3Credentials({}, { BACKUP_S3_ACCESS_KEY_ID: " ", BACKUP_S3_SECRET_ACCESS_KEY: "" }).source).toBe("default-chain");
  });

  it("refuses half a credential", () => {
    expect(() => backup.s3Credentials({}, { BACKUP_S3_ACCESS_KEY_ID: "env-id" })).toThrow("Set both BACKUP_S3_ACCESS_KEY_ID and BACKUP_S3_SECRET_ACCESS_KEY");
    expect(() => backup.s3Credentials({ "s3-secret-access-key": "arg-secret" }, {})).toThrow("Pass both --s3-access-key-id and --s3-secret-access-key");
  });

  it("builds the client from environment credentials without any credential argument", async () => {
    vi.stubEnv("BACKUP_S3_ACCESS_KEY_ID", "env-id");
    vi.stubEnv("BACKUP_S3_SECRET_ACCESS_KEY", "env-secret");
    const { client } = backup.s3Options(s3);
    await expect(client.config.credentials()).resolves.toMatchObject({ accessKeyId: "env-id", secretAccessKey: "env-secret" });
  });

  it("warns when a secret is passed as an argument, without repeating it", () => {
    expect(backup.commandLineSecretWarning(s3, {})).toBeNull();
    const options = { ...s3, "s3-access-key-id": "arg-id", "s3-secret-access-key": "arg-secret-value" };
    const warning = backup.commandLineSecretWarning(options, {});
    expect(warning).toMatch(/process list and the shell history/);
    expect(warning).toMatch(/BACKUP_S3_SECRET_ACCESS_KEY/);
    expect(warning).not.toContain("arg-secret-value");
    expect(backup.commandLineSecretWarning(options, { BACKUP_S3_SECRET_ACCESS_KEY: "env-secret" })).toMatch(/was ignored/);
  });
});

describe("provider-side encryption of uploaded backups", () => {
  it("is AES256 by default, can be switched off with none, and validates the mode", () => {
    expect(backup.s3EncryptionParameters({})).toEqual({ ServerSideEncryption: "AES256" });
    expect(backup.s3EncryptionParameters({ "s3-server-side-encryption": "AES256" })).toEqual({ ServerSideEncryption: "AES256" });
    expect(backup.s3EncryptionParameters({ "s3-server-side-encryption": "aws:kms", "s3-kms-key-id": "key-1" })).toEqual({ ServerSideEncryption: "aws:kms", SSEKMSKeyId: "key-1" });
    expect(backup.s3EncryptionParameters({ "s3-server-side-encryption": "none" })).toEqual({});
    expect(() => backup.s3EncryptionParameters({ "s3-server-side-encryption": "off" })).toThrow("must be AES256, aws:kms or none");
    expect(() => backup.s3EncryptionParameters({ "s3-server-side-encryption": "none", "s3-kms-key-id": "key-1" })).toThrow("--s3-kms-key-id needs");
    expect(() => backup.s3EncryptionParameters({ "s3-kms-key-id": "key-1" })).toThrow("--s3-kms-key-id needs");
    expect(() => backup.s3EncryptionParameters({ "s3-server-side-encryption": "AES256", "s3-kms-key-id": "key-1" })).toThrow("--s3-kms-key-id needs");
  });

  it("sends the setting with the archive and with its metadata", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "yuyu-backup-test-"));
    const archive = path.join(directory, "yuyu-backup-test.dump");
    await writeFile(archive, "archive");
    await writeFile(`${archive}.json`, "{}");
    const sent: Array<Record<string, unknown>> = [];
    vi.spyOn(S3Client.prototype, "send").mockImplementation((async (command: unknown) => {
      const input = (command as PutObjectCommand).input;
      (input.Body as { destroy(): void }).destroy();
      sent.push({ ...input, Body: undefined });
      return {};
    }) as never);
    try {
      const options = { ...s3, "s3-access-key-id": "arg-id", "s3-secret-access-key": "arg-secret", "s3-prefix": "yuyu" };
      await backup.uploadBackup(archive, `${archive}.json`, { ...options, "s3-server-side-encryption": "aws:kms", "s3-kms-key-id": "key-1" });
      expect(sent.map((input) => input.Key)).toEqual(["yuyu/yuyu-backup-test.dump", "yuyu/yuyu-backup-test.dump.json"]);
      for (const input of sent) expect(input).toMatchObject({ Bucket: "backups", ServerSideEncryption: "aws:kms", SSEKMSKeyId: "key-1" });
      sent.length = 0;
      await backup.uploadBackup(archive, `${archive}.json`, options);
      expect(sent).toHaveLength(2);
      for (const input of sent) expect(input).toMatchObject({ ServerSideEncryption: "AES256" });
      sent.length = 0;
      await backup.uploadBackup(archive, `${archive}.json`, { ...options, "s3-server-side-encryption": "none" });
      expect(sent).toHaveLength(2);
      for (const input of sent) expect(input).not.toHaveProperty("ServerSideEncryption");

      // A store that rejects the default AES256 header: the error names its code and the opt-out.
      const failWith = (name: string) => vi.mocked(S3Client.prototype.send).mockImplementation((async (command: unknown) => {
        ((command as PutObjectCommand).input.Body as { destroy(): void }).destroy();
        throw Object.assign(new Error("provider detail https://s3.example.test/req-123"), { name });
      }) as never);
      failWith("NotImplemented");
      const rejected = backup.uploadBackup(archive, `${archive}.json`, options);
      await expect(rejected).rejects.toThrow(backup.BackupOperationError);
      await expect(backup.uploadBackup(archive, `${archive}.json`, options)).rejects.toThrow(/\(NotImplemented\).*was kept.*--s3-server-side-encryption none/);
      // Any other failure names its code without the SSE hint, and never the provider's message.
      failWith("AccessDenied");
      const denied = backup.uploadBackup(archive, `${archive}.json`, options).catch((error: Error) => error.message);
      expect(await denied).toMatch(/^S3 upload failed \(AccessDenied\); the local archive yuyu-backup-test\.dump was kept\. Check the bucket/);
      expect(await denied).not.toMatch(/server-side|provider detail|req-123/);
      // An explicitly chosen mode never gets the SSE hint.
      failWith("NotImplemented");
      const explicit = await backup.uploadBackup(archive, `${archive}.json`, { ...options, "s3-server-side-encryption": "AES256" }).catch((error: Error) => error.message);
      expect(explicit).toMatch(/\(NotImplemented\)/);
      expect(explicit).not.toMatch(/--s3-server-side-encryption none|provider detail/);
      // A code that is not a plain identifier is left out.
      expect(backup.s3ErrorCode(Object.assign(new Error("x"), { name: "bad code with spaces https://x" }))).toBeNull();
      expect(backup.s3ErrorCode(new Error("x"))).toBeNull();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("temporary backup files", () => {
  it("creates the PostgreSQL password file owner-only and removes it when the command is interrupted", async () => {
    await mkdir(backup.backupDirectory, { recursive: true });
    for (const [signal, exitCode] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
      const target = Object.assign(new EventEmitter(), { exit: vi.fn() });
      backup.installInterruptCleanup(target);
      const connection = await backup.createDatabaseEnvironment(backup.databaseDetails(databaseUrl));
      const passfile = connection.environment.PGPASSFILE as string;
      expect((await stat(passfile)).mode & 0o777).toBe(0o600);
      // No `finally` runs when a signal ends the process: the handler has to remove the file.
      target.emit(signal);
      expect(existsSync(passfile), signal).toBe(false);
      expect(target.exit).toHaveBeenCalledWith(exitCode);
    }
  });

  it("removes them when the process exits for any other reason, and on the normal path", async () => {
    await mkdir(backup.backupDirectory, { recursive: true });
    const target = Object.assign(new EventEmitter(), { exit: vi.fn() });
    backup.installInterruptCleanup(target);
    const first = await backup.createDatabaseEnvironment(backup.databaseDetails(databaseUrl));
    target.emit("exit");
    expect(existsSync(first.environment.PGPASSFILE as string)).toBe(false);
    const second = await backup.createDatabaseEnvironment(backup.databaseDetails(databaseUrl));
    await second.dispose();
    expect(existsSync(second.environment.PGPASSFILE as string)).toBe(false);
  });

  it("recognises leftovers of a killed run only once they are older than any run can be", () => {
    const hour = 60 * 60 * 1000;
    const uuid = "123e4567-e89b-42d3-a456-426614174000";
    for (const name of [`.pgpass-${uuid}`, `yuyu-backup-2026-12-09T00-00-00-000Z.dump.${uuid}.partial`, "yuyu-backup-2026-12-09T00-00-00-000Z.dump.json.partial", `.restore-${uuid}.dump`, `.restore-${uuid}.dump.json`, `.restore-${uuid}.dump.partial`]) {
      expect(backup.isStaleTemporaryFile(name, 3 * hour), name).toBe(true);
      // A run in progress (commands time out after one hour) is never touched.
      expect(backup.isStaleTemporaryFile(name, 1.5 * hour), name).toBe(false);
    }
    for (const name of ["yuyu-backup-2026-12-09T00-00-00-000Z.dump", "yuyu-backup-2026-12-09T00-00-00-000Z.dump.json", ".pgpass", ".gitkeep", "notes.txt"]) {
      expect(backup.isStaleTemporaryFile(name, 1000 * hour), name).toBe(false);
    }
  });
});

describe("backup checksum", () => {
  it("hashes a file in a stream and matches a digest of the whole content", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "yuyu-backup-test-"));
    try {
      // Larger than one stream chunk (64 KiB), so several chunks are hashed.
      const content = randomBytes(300 * 1024);
      const file = path.join(directory, "archive.dump");
      await writeFile(file, content);
      await expect(backup.sha256(file)).resolves.toBe(createHash("sha256").update(content).digest("hex"));
      const empty = path.join(directory, "empty");
      await writeFile(empty, "");
      await expect(backup.sha256(empty)).resolves.toBe(createHash("sha256").digest("hex"));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

/**
 * Stand-ins for pg_dump, pg_restore, psql and age, so the archive handling can
 * run without PostgreSQL or age installed. The fake "age" marks what it
 * encrypts, and pg_restore --list accepts only a plaintext custom dump.
 */
async function fakeTools() {
  const directory = await mkdtemp(path.join(tmpdir(), "yuyu-backup-tools-"));
  const scripts: Record<string, string> = {
    pg_dump: `#!/bin/sh
case "$1" in --version) echo "pg_dump (PostgreSQL) 16.0"; exit 0;; esac
for argument in "$@"; do case "$argument" in --file=*) printf 'PGDMP plaintext rows' > "\${argument#--file=}";; esac; done`,
    psql: "#!/bin/sh\necho 1000",
    pg_restore: `#!/bin/sh
for last in "$@"; do :; done
head -c 5 "$last" | grep -q PGDMP`,
    age: `#!/bin/sh
mode="$1"; output=""; input=""
while [ $# -gt 0 ]; do case "$1" in --output) output="$2"; shift 2;; --recipient|--identity) [ "$1" = --identity ] && [ ! -f "$2" ] && exit 1; shift 2;; --encrypt|--decrypt) shift;; *) input="$1"; shift;; esac; done
if [ "$mode" = --encrypt ]; then { printf 'AGE:'; cat "$input"; } > "$output"; else tail -c +5 "$input" > "$output"; fi`,
  };
  for (const [name, body] of Object.entries(scripts)) {
    await writeFile(path.join(directory, name), `${body}\n`);
    await chmod(path.join(directory, name), 0o755);
  }
  return directory;
}

const recipient = `age1${"q".repeat(58)}`;

describe("age encryption of backup archives", () => {
  it("accepts age and SSH public keys only", () => {
    expect(backup.ageRecipients({})).toEqual([]);
    expect(backup.ageRecipients({ BACKUP_AGE_RECIPIENT: ` ${recipient} , ssh-ed25519 AAAAC3NzaC1lZDI1NTE5 ops ` })).toEqual([recipient, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5 ops"]);
    expect(() => backup.ageRecipients({ BACKUP_AGE_RECIPIENT: "AGE-SECRET-KEY-1QQQQ" })).toThrow("never the private key");
    expect(() => backup.ageRecipients({ BACKUP_AGE_RECIPIENT: "age1short" })).toThrow("age public key");
  });

  it("stores only the encrypted archive and decrypts it for a restore with the identity file", async () => {
    const tools = await fakeTools();
    const created: string[] = [];
    try {
      vi.stubEnv("PATH", `${tools}:${process.env.PATH ?? ""}`);
      vi.stubEnv("DATABASE_URL", databaseUrl);
      vi.stubEnv("BACKUP_AGE_RECIPIENT", recipient);
      const before = new Set(existsSync(backup.backupDirectory) ? await readdir(backup.backupDirectory) : []);
      const result = await backup.createBackup({ purpose: "test" });
      created.push(result.archive, result.metadata);
      expect(result.archive).toMatch(/yuyu-backup-.*\.dump\.age$/);
      expect(await readFile(result.archive, "utf8")).toBe("AGE:PGDMP plaintext rows");
      const metadata = JSON.parse(await readFile(result.metadata, "utf8"));
      expect(metadata).toMatchObject({ encryption: "age", byteSize: (await stat(result.archive)).size });
      // Nothing else was left behind: no plaintext dump, no partial file.
      const added = (await readdir(backup.backupDirectory)).filter((name) => !before.has(name));
      expect(added.sort()).toEqual([path.basename(result.archive), path.basename(result.metadata)].sort());

      // Restoring needs the private key.
      await expect(backup.readVerifiedBackup(result.archive)).rejects.toThrow("BACKUP_AGE_IDENTITY_FILE");
      const identity = path.join(tools, "identity.key");
      await writeFile(identity, "AGE-SECRET-KEY-TEST");
      vi.stubEnv("BACKUP_AGE_IDENTITY_FILE", identity);
      const verified = await backup.readVerifiedBackup(result.archive);
      created.push(verified.archive);
      expect(verified.decryptedCopy).toBe(true);
      expect(verified.encryptedArchive).toBe(await import("node:fs/promises").then(({ realpath }) => realpath(result.archive)));
      expect(await readFile(verified.archive, "utf8")).toBe("PGDMP plaintext rows");
      // The decrypted copy is a temporary file: removed when the command ends.
      backup.removeTemporaryFilesSync();
      expect(existsSync(verified.archive)).toBe(false);
    } finally {
      for (const file of created) await rm(file, { force: true });
      await rm(tools, { recursive: true, force: true });
    }
  });

  it("writes a plaintext backup with a warning, keeps it but refuses to upload it, and never touches the restore's safety backup", async () => {
    const tools = await fakeTools();
    const created: string[] = [];
    try {
      vi.stubEnv("PATH", `${tools}:${process.env.PATH ?? ""}`);
      vi.stubEnv("DATABASE_URL", databaseUrl);
      vi.stubEnv("BACKUP_AGE_RECIPIENT", "");
      vi.stubEnv("BACKUP_ALLOW_UNENCRYPTED", "");
      // Availability first: the local archive is written, with a loud warning.
      const warnings: string[] = [];
      const local = await backup.createBackup({ onWarning: (text: string) => warnings.push(text) });
      created.push(local.archive, local.metadata);
      expect(local.archive).toMatch(/\.dump$/);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/^WARNING: this backup is NOT encrypted[\s\S]*BACKUP_AGE_RECIPIENT[\s\S]*--allow-unencrypted/);
      expect(local.warning).toBe(warnings[0]);

      // With --s3-bucket the archive is still written and the warning shown,
      // then only the upload is refused, naming the kept archive.
      const before = new Set(await readdir(backup.backupDirectory));
      const send = vi.spyOn(S3Client.prototype, "send");
      warnings.length = 0;
      const refused = await backup.createBackup({ options: { ...s3, upload: true }, onWarning: (text: string) => warnings.push(text) }).catch((error: Error) => error);
      expect(refused).toBeInstanceOf(backup.BackupOperationError);
      expect((refused as Error).message).toMatch(/Refusing to upload an unencrypted backup to S3.*BACKUP_AGE_RECIPIENT.*--allow-unencrypted.*The local archive yuyu-backup-.*\.dump was kept\./);
      expect(warnings[0]).toMatch(/until then it is not uploaded/);
      const added = (await readdir(backup.backupDirectory)).filter((name) => !before.has(name));
      created.push(...added.map((name) => path.join(backup.backupDirectory, name)));
      expect(added.filter((name) => /\.dump$/.test(name))).toHaveLength(1);
      expect(added.filter((name) => /\.dump\.json$/.test(name))).toHaveLength(1);
      expect(send).not.toHaveBeenCalled();

      // Asking for plaintext silences the warning (and allows the upload).
      expect(backup.parseOptions(["--allow-unencrypted"])).toEqual({ "allow-unencrypted": true });
      warnings.length = 0;
      const flagged = await backup.createBackup({ options: { "allow-unencrypted": true }, onWarning: (text: string) => warnings.push(text) });
      created.push(flagged.archive, flagged.metadata);
      expect(flagged.warning).toBeNull();
      expect(warnings).toEqual([]);
      expect(backup.unencryptedBackupCheck({ recipients: [], options: { ...s3, upload: true } }, { BACKUP_ALLOW_UNENCRYPTED: "1" })).toEqual({ uploadRefusal: null, warning: null });
      const safety = await backup.createBackup({ purpose: "pre-restore-safety" });
      created.push(safety.archive, safety.metadata);
      expect(safety.warning).toBeNull();
      expect(backup.unencryptedBackupCheck({ recipients: ["age1example"], options: { ...s3, upload: true } }, {})).toEqual({ uploadRefusal: null, warning: null });
    } finally {
      for (const file of created) await rm(file, { force: true });
      await rm(tools, { recursive: true, force: true });
    }
  });

  it("keeps plaintext archives without a recipient when asked to, and rejects a renamed archive", async () => {
    const tools = await fakeTools();
    const created: string[] = [];
    try {
      vi.stubEnv("PATH", `${tools}:${process.env.PATH ?? ""}`);
      vi.stubEnv("DATABASE_URL", databaseUrl);
      vi.stubEnv("BACKUP_AGE_RECIPIENT", "");
      const result = await backup.createBackup({ options: { "allow-unencrypted": true }, purpose: "test" });
      created.push(result.archive, result.metadata);
      expect(result.archive).toMatch(/\.dump$/);
      expect(JSON.parse(await readFile(result.metadata, "utf8")).encryption).toBeUndefined();
      expect((await backup.readVerifiedBackup(result.archive)).archive).toBe(await import("node:fs/promises").then(({ realpath }) => realpath(result.archive)));
      // Metadata that claims encryption must match an .age archive name.
      await writeFile(result.metadata, JSON.stringify({ ...JSON.parse(await readFile(result.metadata, "utf8")), encryption: "age" }));
      await expect(backup.readVerifiedBackup(result.archive)).rejects.toThrow("does not match the archive name");
    } finally {
      for (const file of created) await rm(file, { force: true });
      await rm(tools, { recursive: true, force: true });
    }
  });
});
