-- OAuth for hosted AI assistants on the MCP server (roadmap 8.2, part C,
-- docs/MCP.md). Four new tables only: no existing table, column, type, index
-- or enum changes and no backfill, so the previous release ignores them and
-- an image-only rollback stays possible. The foreign keys take a brief
-- SHARE ROW EXCLUSIVE lock on "User" and "Organisation" while the catalogue
-- changes (the new tables are empty, so there is nothing to validate); reads
-- go on and writes to those tables wait only for that moment.
--
-- Every token is stored only as a hex SHA-256 digest: client secrets,
-- authorization codes, access tokens and refresh tokens.

-- CreateTable
CREATE TABLE "McpOAuthClient" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "clientSecretHash" TEXT,
    "tokenEndpointAuthMethod" TEXT NOT NULL,
    "clientName" TEXT NOT NULL,
    "clientUri" TEXT,
    "redirectUris" TEXT[],
    "softwareId" TEXT,
    "softwareVersion" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),

    CONSTRAINT "McpOAuthClient_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpOAuthAuthorizationCode" (
    "id" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "scopes" TEXT[],
    "redirectUri" TEXT NOT NULL,
    "codeChallenge" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "sessionVersion" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "grantId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "McpOAuthAuthorizationCode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpOAuthGrant" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "scopes" TEXT[],
    "resource" TEXT NOT NULL,
    "sessionVersion" INTEGER NOT NULL,
    "accessTokenHash" TEXT NOT NULL,
    "accessExpiresAt" TIMESTAMP(3) NOT NULL,
    "refreshTokenHash" TEXT NOT NULL,
    "refreshExpiresAt" TIMESTAMP(3) NOT NULL,
    "previousRefreshTokenHash" TEXT,
    "rotatedAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "revokedReason" TEXT,

    CONSTRAINT "McpOAuthGrant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpOAuthRefreshTokenHistory" (
    "tokenHash" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "rotatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "McpOAuthRefreshTokenHistory_pkey" PRIMARY KEY ("tokenHash")
);

-- CreateIndex
CREATE UNIQUE INDEX "McpOAuthClient_clientId_key" ON "McpOAuthClient"("clientId");

-- CreateIndex
CREATE INDEX "McpOAuthClient_createdAt_idx" ON "McpOAuthClient"("createdAt");

-- CreateIndex
CREATE INDEX "McpOAuthClient_lastUsedAt_idx" ON "McpOAuthClient"("lastUsedAt");

-- CreateIndex
CREATE UNIQUE INDEX "McpOAuthAuthorizationCode_codeHash_key" ON "McpOAuthAuthorizationCode"("codeHash");

-- CreateIndex
CREATE INDEX "McpOAuthAuthorizationCode_expiresAt_idx" ON "McpOAuthAuthorizationCode"("expiresAt");

-- CreateIndex
CREATE INDEX "McpOAuthAuthorizationCode_clientId_idx" ON "McpOAuthAuthorizationCode"("clientId");

-- CreateIndex
CREATE INDEX "McpOAuthAuthorizationCode_userId_idx" ON "McpOAuthAuthorizationCode"("userId");

-- CreateIndex
CREATE INDEX "McpOAuthAuthorizationCode_organisationId_idx" ON "McpOAuthAuthorizationCode"("organisationId");

-- CreateIndex
CREATE INDEX "McpOAuthAuthorizationCode_grantId_idx" ON "McpOAuthAuthorizationCode"("grantId");

-- CreateIndex
CREATE UNIQUE INDEX "McpOAuthGrant_accessTokenHash_key" ON "McpOAuthGrant"("accessTokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "McpOAuthGrant_refreshTokenHash_key" ON "McpOAuthGrant"("refreshTokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "McpOAuthGrant_previousRefreshTokenHash_key" ON "McpOAuthGrant"("previousRefreshTokenHash");

-- CreateIndex
CREATE INDEX "McpOAuthGrant_userId_revokedAt_idx" ON "McpOAuthGrant"("userId", "revokedAt");

-- CreateIndex
CREATE INDEX "McpOAuthGrant_organisationId_revokedAt_idx" ON "McpOAuthGrant"("organisationId", "revokedAt");

-- CreateIndex
CREATE INDEX "McpOAuthGrant_clientId_idx" ON "McpOAuthGrant"("clientId");

-- CreateIndex
CREATE INDEX "McpOAuthGrant_refreshExpiresAt_idx" ON "McpOAuthGrant"("refreshExpiresAt");

-- CreateIndex
CREATE INDEX "McpOAuthGrant_endsAt_idx" ON "McpOAuthGrant"("endsAt");

-- CreateIndex
CREATE INDEX "McpOAuthRefreshTokenHistory_grantId_idx" ON "McpOAuthRefreshTokenHistory"("grantId");

-- AddForeignKey
ALTER TABLE "McpOAuthAuthorizationCode" ADD CONSTRAINT "McpOAuthAuthorizationCode_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "McpOAuthClient"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpOAuthAuthorizationCode" ADD CONSTRAINT "McpOAuthAuthorizationCode_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpOAuthAuthorizationCode" ADD CONSTRAINT "McpOAuthAuthorizationCode_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpOAuthAuthorizationCode" ADD CONSTRAINT "McpOAuthAuthorizationCode_grantId_fkey" FOREIGN KEY ("grantId") REFERENCES "McpOAuthGrant"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpOAuthGrant" ADD CONSTRAINT "McpOAuthGrant_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "McpOAuthClient"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpOAuthGrant" ADD CONSTRAINT "McpOAuthGrant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpOAuthGrant" ADD CONSTRAINT "McpOAuthGrant_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpOAuthRefreshTokenHistory" ADD CONSTRAINT "McpOAuthRefreshTokenHistory_grantId_fkey" FOREIGN KEY ("grantId") REFERENCES "McpOAuthGrant"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Guards Prisma cannot express (lib/core/mcpOAuth.ts already enforces them):
-- a known client authentication method, a secret digest exactly for the
-- confidential methods, between 1 and 10 redirect URIs, and bounded scope
-- lists. The tables are empty, so adding them scans nothing.
ALTER TABLE "McpOAuthClient" ADD CONSTRAINT "McpOAuthClient_auth_method" CHECK ("tokenEndpointAuthMethod" IN ('none', 'client_secret_post', 'client_secret_basic'));
ALTER TABLE "McpOAuthClient" ADD CONSTRAINT "McpOAuthClient_secret_matches_method" CHECK (("tokenEndpointAuthMethod" = 'none') = ("clientSecretHash" IS NULL));
ALTER TABLE "McpOAuthClient" ADD CONSTRAINT "McpOAuthClient_redirect_uris" CHECK (cardinality("redirectUris") BETWEEN 1 AND 10);
ALTER TABLE "McpOAuthAuthorizationCode" ADD CONSTRAINT "McpOAuthAuthorizationCode_scopes" CHECK (cardinality("scopes") BETWEEN 1 AND 32);
ALTER TABLE "McpOAuthGrant" ADD CONSTRAINT "McpOAuthGrant_scopes" CHECK (cardinality("scopes") BETWEEN 1 AND 32);
