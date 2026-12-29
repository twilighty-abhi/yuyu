-- Application database role for the single-host staging stack
-- (compose.staging.yml, service `postgres-roles`). Runs as the database owner
-- after every `migrate`, so it is idempotent and also brings an existing
-- staging database over.
--
-- The owner (POSTGRES_USER, `yuyu`) is the container's superuser. Only the
-- `migrate` service signs in with it. The application signs in as `yuyu_app`:
-- no superuser, no CREATE on the schema, only reads and writes of rows. It
-- cannot change the schema, read files on the server, or run programs.
--
-- The password comes from the environment (POSTGRES_APP_PASSWORD) through
-- \getenv, so it never appears on a command line.

\set ON_ERROR_STOP on
\getenv app_password POSTGRES_APP_PASSWORD

SELECT 'CREATE ROLE yuyu_app LOGIN'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'yuyu_app') \gexec

ALTER ROLE yuyu_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'app_password';

GRANT CONNECT, TEMPORARY ON DATABASE :"DBNAME" TO yuyu_app;
GRANT USAGE ON SCHEMA public TO yuyu_app;
REVOKE CREATE ON SCHEMA public FROM yuyu_app;

-- Tables and sequences that exist now, and the ones later migrations create.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO yuyu_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO yuyu_app;
ALTER DEFAULT PRIVILEGES FOR ROLE :"USER" IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO yuyu_app;
ALTER DEFAULT PRIVILEGES FOR ROLE :"USER" IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO yuyu_app;

-- The migration history is the owner's alone.
SELECT 'REVOKE INSERT, UPDATE, DELETE ON TABLE public._prisma_migrations FROM yuyu_app'
WHERE to_regclass('public._prisma_migrations') IS NOT NULL \gexec
