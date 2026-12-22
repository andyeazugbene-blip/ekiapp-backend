-- Group collection points and shared orders. Only adds tables and columns; nothing existing changes meaning.

-- CreateEnum
CREATE TYPE "GroupStatus" AS ENUM ('OPEN', 'CLOSED', 'CANCELLED');

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "collectionPointId" TEXT,
ADD COLUMN     "groupOrderId" TEXT,
ADD COLUMN     "packedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "CollectionPoint" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "cookingDayId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "area" TEXT,
    "address" TEXT NOT NULL,
    "note" TEXT,
    "hostName" TEXT NOT NULL,
    "hostContact" TEXT,
    "fromTime" TEXT NOT NULL,
    "toTime" TEXT NOT NULL,
    "orderBy" TIMESTAMP(3) NOT NULL,
    "maxOrders" INTEGER,
    "minOrders" INTEGER,
    "feeInCents" INTEGER NOT NULL DEFAULT 0,
    "status" "GroupStatus" NOT NULL DEFAULT 'OPEN',
    "decidedAt" TIMESTAMP(3),
    "goAhead" BOOLEAN,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CollectionPoint_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GroupOrder" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "cookingDayId" TEXT,
    "collectionPointId" TEXT,
    "organiserName" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "fromTime" TEXT NOT NULL,
    "toTime" TEXT NOT NULL,
    "fulfilment" "OrderFulfilment" NOT NULL,
    "deliveryAddress" TEXT,
    "postcode" TEXT,
    "joinBy" TIMESTAMP(3) NOT NULL,
    "status" "GroupStatus" NOT NULL DEFAULT 'OPEN',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GroupOrder_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CollectionPoint_cookingDayId_idx" ON "CollectionPoint"("cookingDayId");

-- CreateIndex
CREATE INDEX "CollectionPoint_vendorId_createdAt_idx" ON "CollectionPoint"("vendorId", "createdAt");

-- CreateIndex
CREATE INDEX "CollectionPoint_status_orderBy_idx" ON "CollectionPoint"("status", "orderBy");

-- CreateIndex
CREATE INDEX "GroupOrder_vendorId_date_idx" ON "GroupOrder"("vendorId", "date");

-- CreateIndex
CREATE INDEX "GroupOrder_date_idx" ON "GroupOrder"("date");

-- CreateIndex
CREATE INDEX "Order_collectionPointId_idx" ON "Order"("collectionPointId");

-- CreateIndex
CREATE INDEX "Order_groupOrderId_idx" ON "Order"("groupOrderId");

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_collectionPointId_fkey" FOREIGN KEY ("collectionPointId") REFERENCES "CollectionPoint"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_groupOrderId_fkey" FOREIGN KEY ("groupOrderId") REFERENCES "GroupOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CollectionPoint" ADD CONSTRAINT "CollectionPoint_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CollectionPoint" ADD CONSTRAINT "CollectionPoint_cookingDayId_fkey" FOREIGN KEY ("cookingDayId") REFERENCES "CookingDay"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupOrder" ADD CONSTRAINT "GroupOrder_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupOrder" ADD CONSTRAINT "GroupOrder_cookingDayId_fkey" FOREIGN KEY ("cookingDayId") REFERENCES "CookingDay"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupOrder" ADD CONSTRAINT "GroupOrder_collectionPointId_fkey" FOREIGN KEY ("collectionPointId") REFERENCES "CollectionPoint"("id") ON DELETE SET NULL ON UPDATE CASCADE;

