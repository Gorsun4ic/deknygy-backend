-- AlterTable Feedback: store admin reply text and reply timestamp
ALTER TABLE "Feedback"
  ADD COLUMN IF NOT EXISTS "adminReplyText" TEXT,
  ADD COLUMN IF NOT EXISTS "repliedAt" TIMESTAMP(3);
