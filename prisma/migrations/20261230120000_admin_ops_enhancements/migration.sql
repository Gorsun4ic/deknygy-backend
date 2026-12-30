-- Create SearchSynonym table for admin query rewrite/alias overrides
CREATE TABLE IF NOT EXISTS "SearchSynonym" (
  "id" SERIAL NOT NULL,
  "sourceTerm" TEXT NOT NULL,
  "targetTerm" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "SearchSynonym_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "SearchSynonym_sourceTerm_key" ON "SearchSynonym"("sourceTerm");
CREATE INDEX IF NOT EXISTS "SearchSynonym_sourceTerm_idx" ON "SearchSynonym"("sourceTerm");

-- Track cache hits on SearchLog for 24h cache_hit_rate_24h telemetry
ALTER TABLE "SearchLog"
  ADD COLUMN IF NOT EXISTS "servedFromCache" BOOLEAN NOT NULL DEFAULT false;

-- Persist p95 latency on StoreHealthSnapshot for /api/admin/health
ALTER TABLE "StoreHealthSnapshot"
  ADD COLUMN IF NOT EXISTS "p95LatencyMs" INTEGER NOT NULL DEFAULT 0;
