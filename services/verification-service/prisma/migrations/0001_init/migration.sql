-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "CertificateRecordStatus" AS ENUM ('ISSUED', 'REVOKED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "PartnerKeyStatus" AS ENUM ('ACTIVE', 'REVOKED');

-- CreateEnum
CREATE TYPE "VerificationChannel" AS ENUM ('PUBLIC', 'QR', 'PARTNER', 'PARTNER_BULK');

-- CreateEnum
CREATE TYPE "VerificationOutcome" AS ENUM ('VALID', 'REVOKED', 'SUPERSEDED', 'NOT_FOUND', 'CODE_MISMATCH');

-- CreateTable
CREATE TABLE "certificate_records" (
    "certificateNumber" TEXT NOT NULL,
    "certificateId" UUID NOT NULL,
    "verificationCode" TEXT NOT NULL,
    "status" "CertificateRecordStatus" NOT NULL,
    "holderName" TEXT NOT NULL,
    "courseCode" TEXT NOT NULL,
    "courseName" TEXT NOT NULL,
    "trainingCenterName" TEXT NOT NULL,
    "issuedAt" TIMESTAMPTZ(3) NOT NULL,
    "revokedAt" TIMESTAMPTZ(3),
    "revocationReason" TEXT,
    "replacesCertificateNumber" TEXT,
    "supersededByNumber" TEXT,
    "version" INTEGER NOT NULL,
    "lastEventId" UUID NOT NULL,
    "projectedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "certificate_records_pkey" PRIMARY KEY ("certificateNumber")
);

-- CreateTable
CREATE TABLE "partner_api_keys" (
    "id" UUID NOT NULL,
    "partnerName" TEXT NOT NULL,
    "keyPrefix" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "status" "PartnerKeyStatus" NOT NULL DEFAULT 'ACTIVE',
    "rateLimitPerMinute" INTEGER NOT NULL DEFAULT 60,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMPTZ(3),
    "lastUsedAt" TIMESTAMPTZ(3),

    CONSTRAINT "partner_api_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "verification_logs" (
    "id" BIGSERIAL NOT NULL,
    "channel" "VerificationChannel" NOT NULL,
    "certificateNumber" TEXT NOT NULL,
    "outcome" "VerificationOutcome" NOT NULL,
    "partnerKeyId" UUID,
    "clientIpHash" TEXT,
    "requestId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "verification_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "processed_events" (
    "consumer" TEXT NOT NULL,
    "eventId" UUID NOT NULL,
    "eventType" TEXT NOT NULL,
    "processedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("consumer","eventId")
);

-- CreateIndex
CREATE UNIQUE INDEX "certificate_records_certificateId_key" ON "certificate_records"("certificateId");

-- CreateIndex
CREATE UNIQUE INDEX "partner_api_keys_keyPrefix_key" ON "partner_api_keys"("keyPrefix");

-- CreateIndex
CREATE INDEX "verification_logs_certificateNumber_idx" ON "verification_logs"("certificateNumber");

-- CreateIndex
CREATE INDEX "verification_logs_partnerKeyId_createdAt_idx" ON "verification_logs"("partnerKeyId", "createdAt");

-- AddForeignKey
ALTER TABLE "verification_logs" ADD CONSTRAINT "verification_logs_partnerKeyId_fkey" FOREIGN KEY ("partnerKeyId") REFERENCES "partner_api_keys"("id") ON DELETE SET NULL ON UPDATE CASCADE;

