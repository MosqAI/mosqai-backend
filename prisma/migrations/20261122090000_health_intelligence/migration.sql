-- CreateEnum
CREATE TYPE "DeviceEventKind" AS ENUM ('POWER', 'MODE', 'CONNECTIVITY', 'SCHEDULE');

-- CreateEnum
CREATE TYPE "DataSource" AS ENUM ('SELF_REPORTED', 'DEMO');

-- CreateEnum
CREATE TYPE "DiseaseStatus" AS ENUM ('DRAFT', 'ACTIVE', 'RETIRED');

-- CreateEnum
CREATE TYPE "DiseaseSupport" AS ENUM ('FULL', 'AWARENESS');

-- CreateEnum
CREATE TYPE "CaseClassification" AS ENUM ('SUSPECTED', 'TEST_CONFIRMED', 'UNVERIFIED', 'TESTED_NEGATIVE');

-- CreateEnum
CREATE TYPE "ReportBasis" AS ENUM ('SYMPTOMS', 'PROVIDER', 'TEST');

-- CreateEnum
CREATE TYPE "TestStatus" AS ENUM ('NOT_TESTED', 'AWAITING', 'POSITIVE', 'NEGATIVE', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "CaseProgress" AS ENUM ('OPEN', 'IMPROVING', 'RECOVERED', 'CLOSED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ReportType" ADD VALUE 'PUBLIC_HEALTH';
ALTER TYPE "ReportType" ADD VALUE 'DISEASE_REPORTING';

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "notificationsReadAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "devices" ADD COLUMN     "isDemo" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "reports" ADD COLUMN     "cadence" TEXT,
ADD COLUMN     "data" JSONB;

-- CreateTable
CREATE TABLE "device_events" (
    "id" BIGSERIAL NOT NULL,
    "deviceId" TEXT NOT NULL,
    "kind" "DeviceEventKind" NOT NULL,
    "value" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "device_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "diseases" (
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "status" "DiseaseStatus" NOT NULL DEFAULT 'DRAFT',
    "support" "DiseaseSupport" NOT NULL DEFAULT 'AWARENESS',
    "sortOrder" INTEGER NOT NULL DEFAULT 100,
    "vectors" "Species"[],
    "vectorNote" TEXT NOT NULL,
    "content" JSONB NOT NULL,
    "testTypes" TEXT[],
    "reportBases" TEXT[],
    "checkInQuestion" TEXT NOT NULL,
    "followUpDays" INTEGER[],
    "followUpSteps" TEXT[],
    "sourceTitle" TEXT NOT NULL,
    "sourceUrl" TEXT NOT NULL,
    "reviewedBy" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "diseases_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "households" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "userId" TEXT,
    "areaId" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "source" "DataSource" NOT NULL DEFAULT 'SELF_REPORTED',
    "storeConsentAt" TIMESTAMP(3) NOT NULL,
    "shareConsentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "households_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "consent_events" (
    "id" BIGSERIAL NOT NULL,
    "householdId" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "granted" BOOLEAN NOT NULL,
    "version" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consent_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "health_reports" (
    "id" TEXT NOT NULL,
    "householdId" TEXT NOT NULL,
    "diseaseCode" TEXT NOT NULL,
    "people" INTEGER NOT NULL,
    "basis" "ReportBasis" NOT NULL,
    "symptoms" TEXT[],
    "onsetDate" DATE,
    "visitedCare" BOOLEAN,
    "testStatus" "TestStatus" NOT NULL DEFAULT 'NOT_TESTED',
    "testType" TEXT,
    "testDate" DATE,
    "classification" "CaseClassification" NOT NULL,
    "progress" "CaseProgress" NOT NULL DEFAULT 'OPEN',
    "followUpDueAt" TIMESTAMP(3),
    "source" "DataSource" NOT NULL DEFAULT 'SELF_REPORTED',
    "reportedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "health_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "health_report_updates" (
    "id" BIGSERIAL NOT NULL,
    "reportId" TEXT NOT NULL,
    "via" TEXT NOT NULL,
    "changes" JSONB NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "health_report_updates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "health_check_ins" (
    "id" TEXT NOT NULL,
    "householdId" TEXT NOT NULL,
    "anyoneIll" BOOLEAN NOT NULL,
    "concerns" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "health_check_ins_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "facilities" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "district" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "phone" TEXT,
    "services" TEXT[],
    "active" BOOLEAN NOT NULL DEFAULT true,
    "verificationSource" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "verifiedById" TEXT,
    "partnerSystem" TEXT,
    "partnerRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "facilities_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "device_events_deviceId_at_idx" ON "device_events"("deviceId", "at");

-- CreateIndex
CREATE UNIQUE INDEX "households_code_key" ON "households"("code");

-- CreateIndex
CREATE UNIQUE INDEX "households_userId_key" ON "households"("userId");

-- CreateIndex
CREATE INDEX "households_areaId_idx" ON "households"("areaId");

-- CreateIndex
CREATE INDEX "consent_events_householdId_idx" ON "consent_events"("householdId");

-- CreateIndex
CREATE INDEX "health_reports_householdId_idx" ON "health_reports"("householdId");

-- CreateIndex
CREATE INDEX "health_reports_reportedAt_diseaseCode_idx" ON "health_reports"("reportedAt", "diseaseCode");

-- CreateIndex
CREATE INDEX "health_report_updates_reportId_idx" ON "health_report_updates"("reportId");

-- CreateIndex
CREATE INDEX "health_check_ins_householdId_createdAt_idx" ON "health_check_ins"("householdId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "facilities_partnerSystem_partnerRef_key" ON "facilities"("partnerSystem", "partnerRef");

-- AddForeignKey
ALTER TABLE "device_events" ADD CONSTRAINT "device_events_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "households" ADD CONSTRAINT "households_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "households" ADD CONSTRAINT "households_areaId_fkey" FOREIGN KEY ("areaId") REFERENCES "areas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "consent_events" ADD CONSTRAINT "consent_events_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "households"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "health_reports" ADD CONSTRAINT "health_reports_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "households"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "health_reports" ADD CONSTRAINT "health_reports_diseaseCode_fkey" FOREIGN KEY ("diseaseCode") REFERENCES "diseases"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "health_report_updates" ADD CONSTRAINT "health_report_updates_reportId_fkey" FOREIGN KEY ("reportId") REFERENCES "health_reports"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "health_check_ins" ADD CONSTRAINT "health_check_ins_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "households"("id") ON DELETE CASCADE ON UPDATE CASCADE;

