import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

type Service = {
  image?: string;
  command?: unknown;
  entrypoint?: unknown;
  environment?: Record<string, string>;
  env_file?: unknown;
  build?: { secrets?: string[] };
  read_only?: boolean;
  tmpfs?: string[];
  cap_drop?: string[];
  security_opt?: string[];
  mem_limit?: string;
  pids_limit?: number;
  ports?: string[];
  depends_on?: Record<string, { condition: string }>;
  healthcheck?: { test: string[] };
};

const text = readFileSync("compose.staging.yml", "utf8");
const compose = load(text) as { services: Record<string, Service>; secrets?: Record<string, { environment?: string }> };
const { services } = compose;
const templateNames = (file: string) =>
  readFileSync(file, "utf8").split("\n").map((line) => /^([A-Z0-9_]+)=/.exec(line.trim())?.[1]).filter(Boolean);

describe("compose.staging.yml", () => {
  it("gives the app its settings file only, and builds its connections for the application database role", () => {
    expect(services.app.env_file).toBe(".env.staging");
    expect(services.app.environment?.DATABASE_URL).toMatch(/^postgresql:\/\/yuyu_app:\$\{POSTGRES_APP_PASSWORD:\?[^}]+\}@postgres:5432\/yuyu_staging$/);
    expect(services.app.environment?.REDIS_URL).toMatch(/^redis:\/\/:\$\{REDIS_PASSWORD:\?[^}]+\}@redis:6379$/);
    expect(services.app.depends_on?.["postgres-roles"]).toEqual({ condition: "service_completed_successfully" });
  });

  it("keeps the owner, MinIO root and Mailpit passwords out of the app's settings file", () => {
    const appSettings = templateNames(".env.staging.example");
    for (const name of ["POSTGRES_PASSWORD", "POSTGRES_APP_PASSWORD", "REDIS_PASSWORD", "MINIO_ROOT_USER", "MINIO_ROOT_PASSWORD", "MAILPIT_UI_PASSWORD", "DATABASE_URL", "REDIS_URL"]) {
      expect(appSettings, name).not.toContain(name);
    }
    expect(templateNames(".env.staging.services.example").sort()).toEqual(
      ["MAILPIT_UI_PASSWORD", "MAILPIT_UI_USER", "MINIO_ROOT_PASSWORD", "MINIO_ROOT_USER", "NEXT_BUILD_ACTION_SALT", "POSTGRES_APP_PASSWORD", "POSTGRES_PASSWORD", "REDIS_PASSWORD"],
    );
  });

  it("migrates as the owner with only the variables the migrator image needs", () => {
    expect(services.migrate.env_file).toBeUndefined();
    expect(Object.keys(services.migrate.environment ?? {}).sort()).toEqual(["DATABASE_URL", "MFA_ENCRYPTION_KEY", "NEXT_PUBLIC_BASE_URL", "SUPER_ADMIN_EMAIL"]);
    expect(services.migrate.environment?.DATABASE_URL).toMatch(/^postgresql:\/\/yuyu:\$\{POSTGRES_PASSWORD:\?/);
  });

  it("creates a non-superuser application role that can change rows but not the schema", () => {
    expect(services["postgres-roles"].depends_on?.migrate).toEqual({ condition: "service_completed_successfully" });
    const sql = readFileSync("scripts/staging/postgres-app-role.sql", "utf8");
    expect(sql).toMatch(/ALTER ROLE yuyu_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'app_password'/);
    expect(sql).toMatch(/\\getenv app_password POSTGRES_APP_PASSWORD/);
    expect(sql).toMatch(/REVOKE CREATE ON SCHEMA public FROM yuyu_app/);
    expect(sql).toMatch(/GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO yuyu_app/);
    expect(sql).toMatch(/ALTER DEFAULT PRIVILEGES FOR ROLE :"USER" IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO yuyu_app/);
    expect(sql).not.toMatch(/GRANT ALL/);
    expect(sql).not.toMatch(/(?<!NO)SUPERUSER/);
  });

  it("runs the app read-only, without capabilities and with memory and process limits", () => {
    const app = services.app;
    expect(app.read_only).toBe(true);
    expect(app.tmpfs?.map((entry) => entry.split(":")[0]).sort()).toEqual(["/app/.next/cache", "/tmp"]);
    expect(app.tmpfs?.find((entry) => entry.startsWith("/app/.next/cache"))).toMatch(/uid=1001,gid=1001/);
    expect(app.cap_drop).toEqual(["ALL"]);
    expect(app.security_opt).toContain("no-new-privileges:true");
    expect(app.mem_limit).toBeTruthy();
    expect(app.pids_limit).toBeGreaterThan(0);
    expect(app.ports).toEqual(["127.0.0.1:3001:3000"]);
  });

  it("builds the app with the build-only salt from the services file, never the runtime key", () => {
    expect(services.app.build?.secrets).toEqual(["next_build_action_salt"]);
    expect(compose.secrets).toEqual({ next_build_action_salt: { environment: "NEXT_BUILD_ACTION_SALT" } });
    expect(templateNames(".env.staging.example")).not.toContain("NEXT_BUILD_ACTION_SALT");
  });

  it("keeps the Redis password off every command line", () => {
    const redis = services.redis;
    const commandText = JSON.stringify([redis.command, redis.entrypoint]);
    expect(commandText).not.toMatch(/--requirepass/);
    expect(commandText).not.toMatch(/\$\{REDIS_PASSWORD/);
    expect(commandText).toMatch(/requirepass %s/);
    expect(redis.healthcheck?.test.join(" ")).not.toMatch(/-a /);
    expect(redis.healthcheck?.test.join(" ")).toMatch(/REDISCLI_AUTH=/);
  });

  it("requires every backing-service secret, the MinIO root user included", () => {
    for (const [service, name] of [["postgres", "POSTGRES_PASSWORD"], ["redis", "REDIS_PASSWORD"], ["minio", "MINIO_ROOT_USER"], ["minio", "MINIO_ROOT_PASSWORD"], ["minio-init", "MINIO_ROOT_USER"], ["minio-init", "MINIO_ROOT_PASSWORD"], ["postgres-roles", "POSTGRES_APP_PASSWORD"]]) {
      expect(JSON.stringify(services[service].environment), `${service} ${name}`).toMatch(new RegExp(`\\$\\{${name}:\\?`));
    }
  });

  it("asks for a password on the Mailpit UI and keeps it on loopback", () => {
    expect(services.mailpit.environment?.MP_UI_AUTH).toMatch(/^\$\{MAILPIT_UI_USER:\?[^}]+\}:\$\{MAILPIT_UI_PASSWORD:\?[^}]+\}$/);
    expect(services.mailpit.ports).toEqual(["127.0.0.1:8025:8025"]);
  });

  it("pins PostgreSQL, Redis and Mailpit by digest on plain image lines that Dependabot reads", () => {
    for (const name of ["postgres", "postgres-roles", "redis", "mailpit"]) {
      expect(services[name].image, name).toMatch(/^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/);
    }
  });
});
