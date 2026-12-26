-- Email template drafts saved by AI assistants (roadmap 8.2 part B,
-- docs/EMAIL_TEMPLATES.md "Drafts from AI assistants").
-- One new table only: no existing table, type or index changes, no enum
-- values and no backfill, so the previous release ignores it and an
-- image-only rollback stays possible. The two foreign keys take a brief
-- SHARE ROW EXCLUSIVE lock on "Organisation" and "ApiClient" while the
-- catalogue changes (the new table is empty, so there is nothing to
-- validate); reads go on and writes to those tables wait only for that
-- moment.
-- Delivery never reads this table: a draft is used only after a member
-- saves it in the editor. The CHECK constraints match the saved templates'.

-- CreateTable
CREATE TABLE "OrganisationEmailTemplateDraft" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "subject" TEXT,
    "html" TEXT NOT NULL,
    "accentColor" TEXT,
    "savedByApiClientId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrganisationEmailTemplateDraft_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "OrganisationEmailTemplateDraft_kind_shape" CHECK ("kind" ~ '^[a-z][a-z-]{0,62}$'),
    CONSTRAINT "OrganisationEmailTemplateDraft_html_length" CHECK (char_length("html") BETWEEN 1 AND 100000),
    CONSTRAINT "OrganisationEmailTemplateDraft_subject_length" CHECK ("subject" IS NULL OR char_length("subject") BETWEEN 1 AND 300),
    CONSTRAINT "OrganisationEmailTemplateDraft_accent_shape" CHECK ("accentColor" IS NULL OR "accentColor" ~ '^#[0-9a-fA-F]{6}$')
);

-- CreateIndex
CREATE UNIQUE INDEX "OrganisationEmailTemplateDraft_organisationId_kind_key" ON "OrganisationEmailTemplateDraft"("organisationId", "kind");

-- CreateIndex
CREATE INDEX "OrganisationEmailTemplateDraft_savedByApiClientId_idx" ON "OrganisationEmailTemplateDraft"("savedByApiClientId");

-- AddForeignKey
ALTER TABLE "OrganisationEmailTemplateDraft" ADD CONSTRAINT "OrganisationEmailTemplateDraft_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganisationEmailTemplateDraft" ADD CONSTRAINT "OrganisationEmailTemplateDraft_savedByApiClientId_fkey" FOREIGN KEY ("savedByApiClientId") REFERENCES "ApiClient"("id") ON DELETE SET NULL ON UPDATE CASCADE;
