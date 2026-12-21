-- Membership, stage 7. Only adds a table and a column.

-- AlterTable
ALTER TABLE "CookingDay" ADD COLUMN     "freeDrop" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "membershipPausedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "MembershipTrial" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'SELF',
    "extendedDays" INTEGER NOT NULL DEFAULT 0,
    "keepIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "keepChosenAt" TIMESTAMP(3),
    "reminder7At" TIMESTAMP(3),
    "reminder1At" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "pausedCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MembershipTrial_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MembershipTrial_vendorId_key" ON "MembershipTrial"("vendorId");

-- CreateIndex
CREATE INDEX "MembershipTrial_endedAt_endsAt_idx" ON "MembershipTrial"("endedAt", "endsAt");

-- AddForeignKey
ALTER TABLE "MembershipTrial" ADD CONSTRAINT "MembershipTrial_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

