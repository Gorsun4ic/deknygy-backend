-- AlterTable Feedback: add reviewed flag for Ops Admin inbox
ALTER TABLE "Feedback"
  ADD COLUMN IF NOT EXISTS "reviewed" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS "Feedback_reviewed_createdAt_idx" ON "Feedback"("reviewed", "createdAt");
CREATE INDEX IF NOT EXISTS "Feedback_createdAt_idx" ON "Feedback"("createdAt");

-- CreateTable StoreHealthSnapshot: persist per-store health check results across restarts
CREATE TABLE IF NOT EXISTS "StoreHealthSnapshot" (
  "id" SERIAL NOT NULL,
  "storeName" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "lastCheckedAt" TIMESTAMP(3) NOT NULL,
  "errorRate" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "avgLatencyMs" INTEGER NOT NULL DEFAULT 0,
  "lastErrorSnippet" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "StoreHealthSnapshot_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "StoreHealthSnapshot_storeName_key" ON "StoreHealthSnapshot"("storeName");

-- CreateTable BroadcastJob: persist rate-limited broadcast job progress and history
CREATE TABLE IF NOT EXISTS "BroadcastJob" (
  "id" TEXT NOT NULL,
  "segment" TEXT NOT NULL,
  "messageText" TEXT NOT NULL,
  "parseMode" TEXT NOT NULL DEFAULT 'HTML',
  "status" TEXT NOT NULL DEFAULT 'queued',
  "total" INTEGER NOT NULL DEFAULT 0,
  "sent" INTEGER NOT NULL DEFAULT 0,
  "failed" INTEGER NOT NULL DEFAULT 0,
  "blockedByUser" INTEGER NOT NULL DEFAULT 0,
  "errorMessage" TEXT,
  "dryRun" BOOLEAN NOT NULL DEFAULT false,
  "startedAt" TIMESTAMP(3),
  "finishedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "BroadcastJob_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "BroadcastJob_createdAt_idx" ON "BroadcastJob"("createdAt");
