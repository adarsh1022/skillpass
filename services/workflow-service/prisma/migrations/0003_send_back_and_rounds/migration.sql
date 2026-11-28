-- M2: officers can SEND BACK a batch; the centre fixes it and resubmits (assignment F1/F2).
-- Each submission is a numbered round. Candidates, evaluations and approvals belong to one
-- round, so earlier rounds stay intact as history (append-only evaluations/approvals) and a
-- district quorum is counted per round.

ALTER TYPE "BatchStatus" ADD VALUE IF NOT EXISTS 'RETURNED';
ALTER TYPE "ApprovalDecision" ADD VALUE IF NOT EXISTS 'RETURNED';

ALTER TABLE "batches" ADD COLUMN "submissionRound" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "batches" ADD COLUMN "decisionReason" TEXT;

-- Candidates uploaded for round n (= batch.submissionRound + 1 while editing).
ALTER TABLE "candidates" ADD COLUMN "round" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "candidates" ALTER COLUMN "dateOfBirth" DROP NOT NULL;
DROP INDEX "candidates_batchId_enrollmentNo_key";
CREATE UNIQUE INDEX "candidates_batchId_round_enrollmentNo_key" ON "candidates"("batchId", "round", "enrollmentNo");

-- One decision per officer per stage per round (a resubmission needs fresh approvals).
ALTER TABLE "batch_approvals" ADD COLUMN "round" INTEGER NOT NULL DEFAULT 1;
DROP INDEX "batch_approvals_batchId_stage_officerId_key";
CREATE UNIQUE INDEX "batch_approvals_batchId_round_stage_officerId_key" ON "batch_approvals"("batchId", "round", "stage", "officerId");
