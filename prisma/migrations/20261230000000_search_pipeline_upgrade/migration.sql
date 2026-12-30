-- Enable pg_trgm extension for fuzzy/phonetic trigram search
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Add phonetic folding columns to Book
ALTER TABLE "Book"
  ADD COLUMN IF NOT EXISTS "phoneticTitle" TEXT,
  ADD COLUMN IF NOT EXISTS "phoneticAuthor" TEXT;

-- Ensure ISBN and phonetic B-tree indexes exist on Book
CREATE INDEX IF NOT EXISTS "Book_isbn_idx" ON "Book"("isbn");
CREATE INDEX IF NOT EXISTS "Book_phoneticTitle_idx" ON "Book"("phoneticTitle");
CREATE INDEX IF NOT EXISTS "Book_phoneticAuthor_idx" ON "Book"("phoneticAuthor");

-- Add GIN trigram indexes on Book for fast fuzzy & phonetic matching
CREATE INDEX IF NOT EXISTS "Book_normalizedTitle_trgm_idx"
  ON "Book" USING GIN ("normalizedTitle" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "Book_phoneticTitle_trgm_idx"
  ON "Book" USING GIN ("phoneticTitle" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "Book_phoneticAuthor_trgm_idx"
  ON "Book" USING GIN ("phoneticAuthor" gin_trgm_ops);

-- Create local Author catalog table
CREATE TABLE IF NOT EXISTS "Author" (
  "id" SERIAL NOT NULL,
  "canonicalName" TEXT NOT NULL,
  "normalizedName" TEXT NOT NULL,
  "phoneticKey" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "Author_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "Author_canonicalName_key" ON "Author"("canonicalName");
CREATE INDEX IF NOT EXISTS "Author_normalizedName_idx" ON "Author"("normalizedName");
CREATE INDEX IF NOT EXISTS "Author_phoneticKey_idx" ON "Author"("phoneticKey");
CREATE INDEX IF NOT EXISTS "Author_normalizedName_trgm_idx"
  ON "Author" USING GIN ("normalizedName" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "Author_phoneticKey_trgm_idx"
  ON "Author" USING GIN ("phoneticKey" gin_trgm_ops);

-- Create AuthorAlias table for surname/reversed/transliterated author lookup
CREATE TABLE IF NOT EXISTS "AuthorAlias" (
  "id" SERIAL NOT NULL,
  "authorId" INTEGER NOT NULL,
  "alias" TEXT NOT NULL,
  "normalizedName" TEXT NOT NULL,
  "phoneticKey" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "AuthorAlias_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AuthorAlias_authorId_fkey"
    FOREIGN KEY ("authorId") REFERENCES "Author"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "AuthorAlias_authorId_normalizedName_key"
  ON "AuthorAlias"("authorId", "normalizedName");
CREATE INDEX IF NOT EXISTS "AuthorAlias_authorId_idx" ON "AuthorAlias"("authorId");
CREATE INDEX IF NOT EXISTS "AuthorAlias_normalizedName_idx" ON "AuthorAlias"("normalizedName");
CREATE INDEX IF NOT EXISTS "AuthorAlias_phoneticKey_idx" ON "AuthorAlias"("phoneticKey");
CREATE INDEX IF NOT EXISTS "AuthorAlias_normalizedName_trgm_idx"
  ON "AuthorAlias" USING GIN ("normalizedName" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "AuthorAlias_phoneticKey_trgm_idx"
  ON "AuthorAlias" USING GIN ("phoneticKey" gin_trgm_ops);
