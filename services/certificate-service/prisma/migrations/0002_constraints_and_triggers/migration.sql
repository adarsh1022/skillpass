-- Integrity rules Prisma's schema language cannot express (ADR-011). See the workflow-service
-- equivalent for the note on triggers vs. database owners.

-- Duplicate prevention: at most one ISSUED certificate per candidate per course. A replacement
-- must mark the old certificate SUPERSEDED before inserting the new one, in the same transaction.
CREATE UNIQUE INDEX "uq_partial_certificates_one_issued_per_candidate_course"
  ON "certificates" ("candidateId", "courseCode") WHERE "status" = 'ISSUED';

-- At most one open change request per certificate.
CREATE UNIQUE INDEX "uq_partial_change_requests_one_pending_per_certificate"
  ON "certificate_change_requests" ("certificateId") WHERE "status" = 'PENDING';

-- Maker-checker, and "reviewed" means exactly "not pending".
ALTER TABLE "certificate_change_requests" ADD CONSTRAINT "ck_change_requests_maker_checker"
  CHECK ("reviewedById" IS NULL OR "reviewedById" <> "requestedById");
ALTER TABLE "certificate_change_requests" ADD CONSTRAINT "ck_change_requests_review_state"
  CHECK (("status" = 'PENDING') = ("reviewedById" IS NULL AND "reviewedAt" IS NULL));

-- Status fields agree with status; initial issuances have a source event, replacements a predecessor.
ALTER TABLE "certificates" ADD CONSTRAINT "ck_certificates_status_fields" CHECK (
  (("status" = 'REVOKED') = ("revokedAt" IS NOT NULL))
  AND (("status" = 'SUPERSEDED') = ("supersededAt" IS NOT NULL))
);
ALTER TABLE "certificates" ADD CONSTRAINT "ck_certificates_lineage" CHECK (
  (("issuanceReason" = 'INITIAL') = ("sourceEventId" IS NOT NULL))
  AND (("issuanceReason" = 'INITIAL') = ("replacesCertificateId" IS NULL))
);
ALTER TABLE "certificates" ADD CONSTRAINT "ck_certificates_version" CHECK ("version" >= 1);

-- Issued data is immutable (corrections issue a NEW certificate), terminal states are terminal,
-- and every update must bump version (the projection ordering key).
CREATE FUNCTION "certificates_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'certificates %: certificates are never deleted; revoke instead', OLD."id";
  END IF;
  IF NEW."certificateNumber" <> OLD."certificateNumber"
  OR NEW."verificationCode" <> OLD."verificationCode"
  OR NEW."candidateId" <> OLD."candidateId"
  OR NEW."holderName" <> OLD."holderName"
  OR NEW."courseCode" <> OLD."courseCode"
  OR NEW."courseName" <> OLD."courseName"
  OR NEW."issuedAt" <> OLD."issuedAt"
  OR NEW."issuanceReason" <> OLD."issuanceReason" THEN
    RAISE EXCEPTION 'certificates %: issued data is immutable; approve a CORRECTION to issue a replacement', OLD."id";
  END IF;
  IF OLD."status" <> 'ISSUED' AND NEW."status" <> OLD."status" THEN
    RAISE EXCEPTION 'certificates %: % is terminal', OLD."id", OLD."status";
  END IF;
  IF NEW."version" <= OLD."version" THEN
    RAISE EXCEPTION 'certificates %: version must increase on every update (% -> %)', OLD."id", OLD."version", NEW."version";
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "trg_certificates_guard"
  BEFORE UPDATE OR DELETE ON "certificates"
  FOR EACH ROW EXECUTE FUNCTION "certificates_guard"();

CREATE FUNCTION "forbid_mutation"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP;
END $$;

CREATE TRIGGER "trg_audit_events_append_only" BEFORE UPDATE OR DELETE ON "audit_events"
  FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();
CREATE TRIGGER "trg_audit_events_no_truncate" BEFORE TRUNCATE ON "audit_events"
  FOR EACH STATEMENT EXECUTE FUNCTION "forbid_mutation"();
