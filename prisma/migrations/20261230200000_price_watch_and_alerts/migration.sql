-- Create PriceWatch table for user price-drop and back-in-stock subscriptions
CREATE TABLE IF NOT EXISTS "PriceWatch" (
  "id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "book_id" INTEGER NOT NULL,
  "watch_type" TEXT NOT NULL DEFAULT 'price_drop',
  "initial_price" DOUBLE PRECISION,
  "last_seen_price" DOUBLE PRECISION,
  "target_price" DOUBLE PRECISION,
  "currency" TEXT NOT NULL DEFAULT 'UAH',
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "last_notified_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PriceWatch_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PriceWatch_book_id_fkey"
    FOREIGN KEY ("book_id") REFERENCES "Book"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "PriceWatch_user_id_book_id_watch_type_key"
  ON "PriceWatch"("user_id", "book_id", "watch_type");
CREATE INDEX IF NOT EXISTS "PriceWatch_user_id_idx" ON "PriceWatch"("user_id");
CREATE INDEX IF NOT EXISTS "PriceWatch_book_id_idx" ON "PriceWatch"("book_id");
CREATE INDEX IF NOT EXISTS "PriceWatch_watch_type_idx" ON "PriceWatch"("watch_type");
CREATE INDEX IF NOT EXISTS "PriceWatch_is_active_idx" ON "PriceWatch"("is_active");
CREATE INDEX IF NOT EXISTS "PriceWatch_user_id_is_active_idx" ON "PriceWatch"("user_id", "is_active");
CREATE INDEX IF NOT EXISTS "PriceWatch_book_id_is_active_idx" ON "PriceWatch"("book_id", "is_active");

-- Create PriceAlertLog table for decoupled pending alert delivery queue
CREATE TABLE IF NOT EXISTS "PriceAlertLog" (
  "id" TEXT NOT NULL,
  "watch_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "book_id" INTEGER NOT NULL,
  "alert_type" TEXT NOT NULL,
  "old_price" DOUBLE PRECISION,
  "new_price" DOUBLE PRECISION NOT NULL,
  "store_name" TEXT NOT NULL,
  "store_url" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "error_message" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PriceAlertLog_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PriceAlertLog_watch_id_fkey"
    FOREIGN KEY ("watch_id") REFERENCES "PriceWatch"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "PriceAlertLog_book_id_fkey"
    FOREIGN KEY ("book_id") REFERENCES "Book"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "PriceAlertLog_watch_id_idx" ON "PriceAlertLog"("watch_id");
CREATE INDEX IF NOT EXISTS "PriceAlertLog_user_id_idx" ON "PriceAlertLog"("user_id");
CREATE INDEX IF NOT EXISTS "PriceAlertLog_book_id_idx" ON "PriceAlertLog"("book_id");
CREATE INDEX IF NOT EXISTS "PriceAlertLog_status_idx" ON "PriceAlertLog"("status");
CREATE INDEX IF NOT EXISTS "PriceAlertLog_status_created_at_idx" ON "PriceAlertLog"("status", "created_at");
