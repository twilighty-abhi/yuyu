-- Organisation email templates (docs/EMAIL_TEMPLATES.md).
-- One new table only: no rewrite of an existing table. The foreign keys take
-- a brief SHARE ROW EXCLUSIVE lock on "Organisation" and "User" for the
-- catalogue change, which does not block reads or writes of those rows.
-- The CHECK constraints are the last line behind the application's own
-- validation: kinds are short ids, the HTML stays within the editor's limit,
-- and the colour is a #rrggbb value.

-- CreateTable
CREATE TABLE "OrganisationEmailTemplate" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "subject" TEXT,
    "html" TEXT NOT NULL,
    "accentColor" TEXT,
    "updatedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrganisationEmailTemplate_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "OrganisationEmailTemplate_kind_shape" CHECK ("kind" ~ '^[a-z][a-z-]{0,62}$'),
    CONSTRAINT "OrganisationEmailTemplate_html_length" CHECK (char_length("html") BETWEEN 1 AND 100000),
    CONSTRAINT "OrganisationEmailTemplate_subject_length" CHECK ("subject" IS NULL OR char_length("subject") BETWEEN 1 AND 300),
    CONSTRAINT "OrganisationEmailTemplate_accent_shape" CHECK ("accentColor" IS NULL OR "accentColor" ~ '^#[0-9a-fA-F]{6}$')
);

-- CreateIndex
CREATE UNIQUE INDEX "OrganisationEmailTemplate_organisationId_kind_key" ON "OrganisationEmailTemplate"("organisationId", "kind");

-- AddForeignKey
ALTER TABLE "OrganisationEmailTemplate" ADD CONSTRAINT "OrganisationEmailTemplate_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganisationEmailTemplate" ADD CONSTRAINT "OrganisationEmailTemplate_updatedByUserId_fkey" FOREIGN KEY ("updatedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
