-- Integrity rules Prisma's schema language cannot express (ADR-011).
-- Triggers stop application bugs and accidental edits. They do not stop a database owner, who
-- can disable triggers. Production hardening: run migrations as an owner role and the app as a
-- role with INSERT-only grants on append-only tables.

-- Exactly one ACTIVE rule set per course.
CREATE UNIQUE INDEX "uq_partial_course_rule_sets_one_active"
  ON "course_rule_sets" ("courseCode") WHERE "status" = 'ACTIVE';

-- Scoped roles must carry their scope.
ALTER TABLE "users" ADD CONSTRAINT "ck_users_role_scope" CHECK (
  ("role" <> 'TRAINING_CENTER_ADMIN' OR "trainingCenterId" IS NOT NULL)
  AND ("role" <> 'DISTRICT_OFFICER' OR "districtCode" IS NOT NULL)
);

ALTER TABLE "batches" ADD CONSTRAINT "ck_batches_required_district_approvals"
  CHECK ("requiredDistrictApprovals" >= 1);
ALTER TABLE "batches" ADD CONSTRAINT "ck_batches_dates" CHECK ("endDate" >= "startDate");
ALTER TABLE "course_rule_sets" ADD CONSTRAINT "ck_course_rule_sets_version" CHECK ("version" >= 1);
ALTER TABLE "candidates" ADD CONSTRAINT "ck_candidates_ranges" CHECK (
  "attendancePct" BETWEEN 0 AND 100 AND "assessmentScore" BETWEEN 0 AND 100
);

-- Rule sets: rules frozen once a set leaves DRAFT; status only moves forward; only drafts deletable.
CREATE FUNCTION "course_rule_sets_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" <> 'DRAFT' THEN
      RAISE EXCEPTION 'course_rule_sets %: only DRAFT rule sets can be deleted', OLD."id";
    END IF;
    RETURN OLD;
  END IF;
  IF OLD."status" <> 'DRAFT' AND (
       NEW."rules" IS DISTINCT FROM OLD."rules"
    OR NEW."courseCode" <> OLD."courseCode"
    OR NEW."version" <> OLD."version") THEN
    RAISE EXCEPTION 'course_rule_sets %: rules are immutable once activated; create a new version', OLD."id";
  END IF;
  IF (OLD."status" = 'ACTIVE' AND NEW."status" = 'DRAFT')
  OR (OLD."status" = 'RETIRED' AND NEW."status" <> 'RETIRED') THEN
    RAISE EXCEPTION 'course_rule_sets %: illegal status change % -> %', OLD."id", OLD."status", NEW."status";
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "trg_course_rule_sets_immutable"
  BEFORE UPDATE OR DELETE ON "course_rule_sets"
  FOR EACH ROW EXECUTE FUNCTION "course_rule_sets_guard"();

-- Append-only tables: audit trail, approval decisions, eligibility evaluations.
CREATE FUNCTION "forbid_mutation"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP;
END $$;

CREATE TRIGGER "trg_audit_events_append_only" BEFORE UPDATE OR DELETE ON "audit_events"
  FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();
CREATE TRIGGER "trg_audit_events_no_truncate" BEFORE TRUNCATE ON "audit_events"
  FOR EACH STATEMENT EXECUTE FUNCTION "forbid_mutation"();
CREATE TRIGGER "trg_batch_approvals_append_only" BEFORE UPDATE OR DELETE ON "batch_approvals"
  FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();
CREATE TRIGGER "trg_eligibility_evaluations_append_only" BEFORE UPDATE OR DELETE ON "eligibility_evaluations"
  FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();
