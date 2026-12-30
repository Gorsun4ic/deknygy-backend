-- Create BookAuthor join table linking local catalog books to canonical authors
CREATE TABLE IF NOT EXISTS "BookAuthor" (
  "bookId" INTEGER NOT NULL,
  "authorId" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "BookAuthor_pkey" PRIMARY KEY ("bookId", "authorId"),
  CONSTRAINT "BookAuthor_bookId_fkey"
    FOREIGN KEY ("bookId") REFERENCES "Book"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "BookAuthor_authorId_fkey"
    FOREIGN KEY ("authorId") REFERENCES "Author"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "BookAuthor_authorId_idx" ON "BookAuthor"("authorId");

-- Speed up Catalog Explorer latest-price, stale-offer, and price-outlier queries
CREATE INDEX IF NOT EXISTS "BookPrice_bookId_recordedAt_idx" ON "BookPrice"("bookId", "recordedAt" DESC);
CREATE INDEX IF NOT EXISTS "BookPrice_price_idx" ON "BookPrice"("price");

-- Trigram index on raw Book.title and Book.author for fast ILIKE/pg_trgm catalog search
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS "Book_title_trgm_idx" ON "Book" USING GIN ("title" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "Book_author_trgm_idx" ON "Book" USING GIN ("author" gin_trgm_ops);

-- Backfill BookAuthor links from existing Book.author values matching Author or AuthorAlias
INSERT INTO "BookAuthor" ("bookId", "authorId")
SELECT DISTINCT b."id", a."id"
FROM "Book" b
INNER JOIN "Author" a
  ON LOWER(BTRIM(b."author")) = LOWER(BTRIM(a."canonicalName"))
  OR (b."phoneticAuthor" IS NOT NULL AND b."phoneticAuthor" = a."phoneticKey")
WHERE b."author" IS NOT NULL AND BTRIM(b."author") <> ''
ON CONFLICT ("bookId", "authorId") DO NOTHING;

INSERT INTO "BookAuthor" ("bookId", "authorId")
SELECT DISTINCT b."id", aa."authorId"
FROM "Book" b
INNER JOIN "AuthorAlias" aa
  ON LOWER(BTRIM(b."author")) = LOWER(BTRIM(aa."alias"))
  OR LOWER(BTRIM(b."author")) = aa."normalizedName"
WHERE b."author" IS NOT NULL AND BTRIM(b."author") <> ''
ON CONFLICT ("bookId", "authorId") DO NOTHING;
