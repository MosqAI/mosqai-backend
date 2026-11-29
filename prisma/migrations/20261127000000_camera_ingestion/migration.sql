-- AlterTable
ALTER TABLE "ai_results" ADD COLUMN     "needsReview" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "devices" ADD COLUMN     "lastFrameAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "trap_frames" (
    "id" BIGSERIAL NOT NULL,
    "deviceId" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reset" BOOLEAN NOT NULL DEFAULT false,
    "detected" INTEGER NOT NULL,
    "newCount" INTEGER NOT NULL DEFAULT 0,
    "total" INTEGER NOT NULL,
    "counted" JSONB NOT NULL DEFAULT '{}',
    "imageId" TEXT,

    CONSTRAINT "trap_frames_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "trap_frames_deviceId_id_idx" ON "trap_frames"("deviceId", "id");

-- AddForeignKey
ALTER TABLE "trap_frames" ADD CONSTRAINT "trap_frames_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;
