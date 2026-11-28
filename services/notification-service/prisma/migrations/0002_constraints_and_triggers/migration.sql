-- Integrity rules Prisma's schema language cannot express (ADR-011).

ALTER TABLE "notifications" ADD CONSTRAINT "ck_notifications_attempts"
  CHECK ("whatsappAttempts" >= 0 AND "smsAttempts" >= 0);
ALTER TABLE "notifications" ADD CONSTRAINT "ck_notifications_delivered_fields"
  CHECK (("status" = 'DELIVERED') = ("deliveredAt" IS NOT NULL AND "deliveredVia" IS NOT NULL));
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "ck_delivery_attempts_attempt_no" CHECK ("attemptNo" >= 1);

CREATE FUNCTION "forbid_mutation"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP;
END $$;

CREATE TRIGGER "trg_delivery_attempts_append_only" BEFORE UPDATE OR DELETE ON "delivery_attempts"
  FOR EACH ROW EXECUTE FUNCTION "forbid_mutation"();
