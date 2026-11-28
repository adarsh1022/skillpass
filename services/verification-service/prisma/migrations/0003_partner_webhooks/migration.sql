-- Partner webhooks (assignment F7 / M7): portals are told when a certificate they checked is
-- cancelled or replaced, with a signature they can verify, even if they are offline for a while.

CREATE TYPE "WebhookStatus" AS ENUM ('PENDING', 'DELIVERED', 'FAILED');

ALTER TABLE "partner_api_keys" ADD COLUMN "webhookUrl" TEXT;
-- HMAC signing secret (shown to the partner once). Stored because signing needs it; production
-- would keep it in a KMS/secret store (see DEPLOYMENT.md).
ALTER TABLE "partner_api_keys" ADD COLUMN "webhookSecret" TEXT;

-- Which partner checked which certificate (only these get notified).
CREATE TABLE "partner_certificate_checks" (
    "partnerKeyId" UUID NOT NULL,
    "certificateNumber" TEXT NOT NULL,
    "firstCheckedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastCheckedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "partner_certificate_checks_pkey" PRIMARY KEY ("partnerKeyId", "certificateNumber"),
    CONSTRAINT "partner_certificate_checks_partnerKeyId_fkey" FOREIGN KEY ("partnerKeyId") REFERENCES "partner_api_keys"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "partner_certificate_checks_certificateNumber_idx" ON "partner_certificate_checks"("certificateNumber");

-- Webhook outbox: written in the same transaction as the projection; one row per (partner, event).
CREATE TABLE "webhook_deliveries" (
    "id" UUID NOT NULL,
    "partnerKeyId" UUID NOT NULL,
    "sourceEventId" UUID NOT NULL,
    "eventType" TEXT NOT NULL,
    "certificateNumber" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "WebhookStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedUntil" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "lastStatusCode" INTEGER,
    "deliveredAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "webhook_deliveries_partnerKeyId_fkey" FOREIGN KEY ("partnerKeyId") REFERENCES "partner_api_keys"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "webhook_deliveries_partnerKeyId_sourceEventId_key" ON "webhook_deliveries"("partnerKeyId", "sourceEventId");
CREATE INDEX "webhook_deliveries_status_nextAttemptAt_idx" ON "webhook_deliveries"("status", "nextAttemptAt");
