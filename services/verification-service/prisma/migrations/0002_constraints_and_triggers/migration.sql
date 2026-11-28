-- Integrity rules Prisma's schema language cannot express (ADR-011).
-- Projection ordering is enforced by the upsert itself
-- (INSERT ... ON CONFLICT DO UPDATE ... WHERE certificate_records.version < EXCLUDED.version),
-- not by a trigger, because a stale event is normal and must be skipped, not fail.

ALTER TABLE "certificate_records" ADD CONSTRAINT "ck_certificate_records_version" CHECK ("version" >= 1);
ALTER TABLE "partner_api_keys" ADD CONSTRAINT "ck_partner_api_keys_rate_limit"
  CHECK ("rateLimitPerMinute" BETWEEN 1 AND 10000);
ALTER TABLE "partner_api_keys" ADD CONSTRAINT "ck_partner_api_keys_revocation"
  CHECK (("status" = 'REVOKED') = ("revokedAt" IS NOT NULL));

CREATE FUNCTION "forbid_mutation"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP;
END $$;

CREATE TRIGGER "trg_verification_logs_append_only" BEFORE UPDATE OR DELETE ON "verification_logs"
  FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();
