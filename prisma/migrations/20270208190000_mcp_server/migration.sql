-- AI assistants (MCP) for organisations, part A (roadmap 8.2, docs/MCP.md).
-- Two new tables only: no existing table, type or index changes, no enum
-- values and no backfill, so the previous release ignores them and an
-- image-only rollback stays possible. The two foreign keys take a brief
-- SHARE ROW EXCLUSIVE lock on "Organisation" while the catalogue changes
-- (the new tables are empty, so there is nothing to validate); reads go on
-- and writes to "Organisation" wait only for that moment.

-- One row per organisation that has opened its MCP settings. No row, or
-- "enabled" false (the default), refuses every MCP call. "toolGroups" holds
-- the tool groups the owner allows (lib/mcp/tools.ts); an unknown value
-- allows nothing. At most a handful of short names.
-- CreateTable
CREATE TABLE "OrganisationMcpSettings" (
    "organisationId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "toolGroups" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrganisationMcpSettings_pkey" PRIMARY KEY ("organisationId"),
    CONSTRAINT "OrganisationMcpSettings_tool_groups_bounded" CHECK (cardinality("toolGroups") <= 16)
);

-- MCP calls per organisation, UTC day and tool: counts only, nothing about
-- the caller or what was read. Rows older than 90 days are deleted by the
-- hourly clean-up (lib/retention.ts), using the "day" index.
-- CreateTable
CREATE TABLE "McpUsageDay" (
    "organisationId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "tool" TEXT NOT NULL,
    "calls" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "McpUsageDay_pkey" PRIMARY KEY ("organisationId","day","tool"),
    CONSTRAINT "McpUsageDay_tool_shape" CHECK ("tool" ~ '^[a-z][a-z_/]{0,63}$'),
    CONSTRAINT "McpUsageDay_calls_not_negative" CHECK ("calls" >= 0)
);

-- CreateIndex
CREATE INDEX "McpUsageDay_day_idx" ON "McpUsageDay"("day");

-- AddForeignKey
ALTER TABLE "OrganisationMcpSettings" ADD CONSTRAINT "OrganisationMcpSettings_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpUsageDay" ADD CONSTRAINT "McpUsageDay_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
