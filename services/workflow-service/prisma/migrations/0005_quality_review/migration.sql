-- Assignment F3: "a quality team takes a closer look at large batches". After the district
-- quorum, a batch at or above the course's size threshold goes to QUALITY_REVIEW before the
-- state office. The threshold lives in the versioned course rules (qualityReviewMinCandidates).
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'QUALITY_OFFICER';
ALTER TYPE "BatchStatus" ADD VALUE IF NOT EXISTS 'QUALITY_REVIEW';
ALTER TYPE "ApprovalStage" ADD VALUE IF NOT EXISTS 'QUALITY';
