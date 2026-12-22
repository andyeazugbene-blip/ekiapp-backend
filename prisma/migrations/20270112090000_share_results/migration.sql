-- AlterTable
ALTER TABLE "Checkout" ADD COLUMN     "shareSource" TEXT;

-- CreateTable
CREATE TABLE "ShareVisitCount" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "place" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "visits" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ShareVisitCount_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ShareVisitCount_vendorId_place_day_key" ON "ShareVisitCount"("vendorId", "place", "day");

-- AddForeignKey
ALTER TABLE "ShareVisitCount" ADD CONSTRAINT "ShareVisitCount_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

