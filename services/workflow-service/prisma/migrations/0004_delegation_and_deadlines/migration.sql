-- Moment M9 / never-rule N1: officers hand their queue to a colleague while away; nothing sits
-- past its deadline unnoticed; an ended hand-over grants nothing.

CREATE TABLE "delegations" (
    "id" UUID NOT NULL,
    "fromOfficerId" UUID NOT NULL,
    "toOfficerId" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "startsAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endsAt" TIMESTAMPTZ(3) NOT NULL,
    "revokedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "delegations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "delegations_fromOfficerId_fkey" FOREIGN KEY ("fromOfficerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "delegations_toOfficerId_fkey" FOREIGN KEY ("toOfficerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ck_delegations_not_self" CHECK ("fromOfficerId" <> "toOfficerId"),
    CONSTRAINT "ck_delegations_window" CHECK ("endsAt" > "startsAt")
);
CREATE INDEX "delegations_toOfficerId_idx" ON "delegations"("toOfficerId");
CREATE INDEX "delegations_fromOfficerId_idx" ON "delegations"("fromOfficerId");

-- Who physically acted (differs from officerId when acting on behalf of an absent officer).
ALTER TABLE "batch_approvals" ADD COLUMN "actedById" UUID;
UPDATE "batch_approvals" SET "actedById" = "officerId";
ALTER TABLE "batch_approvals" ALTER COLUMN "actedById" SET NOT NULL;
-- One human contributes at most one decision per stage and round, in person or as a delegate.
CREATE UNIQUE INDEX "batch_approvals_batchId_round_stage_actedById_key" ON "batch_approvals"("batchId", "round", "stage", "actedById");

-- Stage deadline and escalation marker.
ALTER TABLE "batches" ADD COLUMN "dueAt" TIMESTAMPTZ(3);
ALTER TABLE "batches" ADD COLUMN "escalatedAt" TIMESTAMPTZ(3);
CREATE INDEX "batches_status_dueAt_idx" ON "batches"("status", "dueAt");
