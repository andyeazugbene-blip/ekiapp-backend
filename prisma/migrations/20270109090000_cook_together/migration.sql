-- Two kitchens cooking together (handbook GL11 and GL12). Only adds tables and columns.

-- CreateEnum
CREATE TYPE "CookTogetherStatus" AS ENUM ('INVITED', 'ACCEPTED', 'LIVE', 'DECLINED', 'ENDED');

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "togetherId" TEXT;

-- CreateTable
CREATE TABLE "CookTogether" (
    "id" TEXT NOT NULL,
    "hostId" TEXT NOT NULL,
    "guestId" TEXT NOT NULL,
    "hostDayId" TEXT NOT NULL,
    "guestDayId" TEXT,
    "date" DATE NOT NULL,
    "message" TEXT,
    "status" "CookTogetherStatus" NOT NULL DEFAULT 'INVITED',
    "hostAgreedAt" TIMESTAMP(3) NOT NULL,
    "guestAgreedAt" TIMESTAMP(3),
    "liveAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "endedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CookTogether_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CookTogether_hostId_date_idx" ON "CookTogether"("hostId", "date");

-- CreateIndex
CREATE INDEX "CookTogether_guestId_date_idx" ON "CookTogether"("guestId", "date");

-- CreateIndex
CREATE INDEX "CookTogether_hostDayId_idx" ON "CookTogether"("hostDayId");

-- CreateIndex
CREATE INDEX "CookTogether_guestDayId_idx" ON "CookTogether"("guestDayId");

-- CreateIndex
CREATE INDEX "Order_togetherId_idx" ON "Order"("togetherId");

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_togetherId_fkey" FOREIGN KEY ("togetherId") REFERENCES "CookTogether"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CookTogether" ADD CONSTRAINT "CookTogether_hostId_fkey" FOREIGN KEY ("hostId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CookTogether" ADD CONSTRAINT "CookTogether_guestId_fkey" FOREIGN KEY ("guestId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CookTogether" ADD CONSTRAINT "CookTogether_hostDayId_fkey" FOREIGN KEY ("hostDayId") REFERENCES "CookingDay"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CookTogether" ADD CONSTRAINT "CookTogether_guestDayId_fkey" FOREIGN KEY ("guestDayId") REFERENCES "CookingDay"("id") ON DELETE SET NULL ON UPDATE CASCADE;

