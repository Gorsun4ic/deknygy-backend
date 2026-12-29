-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "SearchStatus" AS ENUM ('SUCCESS', 'NO_RESULTS', 'FAILED');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

-- AlterTable Book: add normalized catalog metadata columns
ALTER TABLE "Book"
  ADD COLUMN IF NOT EXISTS "normalizedTitle" TEXT,
  ADD COLUMN IF NOT EXISTS "author" TEXT,
  ADD COLUMN IF NOT EXISTS "isbn" TEXT,
  ADD COLUMN IF NOT EXISTS "publisher" TEXT,
  ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable SearchLog: add explicit search status and result telemetry columns
ALTER TABLE "SearchLog"
  ADD COLUMN IF NOT EXISTS "status" "SearchStatus" NOT NULL DEFAULT 'SUCCESS',
  ADD COLUMN IF NOT EXISTS "resultCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "errorMessage" TEXT;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Book_isbn_idx" ON "Book"("isbn");
CREATE INDEX IF NOT EXISTS "Book_normalizedTitle_idx" ON "Book"("normalizedTitle");
CREATE INDEX IF NOT EXISTS "Book_updatedAt_idx" ON "Book"("updatedAt");
CREATE INDEX IF NOT EXISTS "SearchLog_searchedAt_idx" ON "SearchLog"("searchedAt");
CREATE INDEX IF NOT EXISTS "SearchLog_status_searchedAt_idx" ON "SearchLog"("status", "searchedAt");
CREATE INDEX IF NOT EXISTS "UnsuccessfulSearch_searchedAt_idx" ON "UnsuccessfulSearch"("searchedAt");
CREATE INDEX IF NOT EXISTS "User_firstSeen_idx" ON "User"("firstSeen");
