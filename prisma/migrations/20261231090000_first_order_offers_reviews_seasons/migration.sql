-- First-order offers, permission to share a review, and seasonal pages. Only adds columns and tables.

-- AlterTable
ALTER TABLE "Review" ADD COLUMN     "shareOk" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "shareOkAt" TIMESTAMP(3),
ADD COLUMN     "shareWording" TEXT;

-- CreateTable
CREATE TABLE "NewBuyerOffer" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'LIVE',
    "kind" TEXT NOT NULL,
    "percent" INTEGER,
    "fixedMinor" INTEGER,
    "capMinor" INTEGER,
    "minOrderMinor" INTEGER,
    "currency" TEXT NOT NULL,
    "productIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "cookingDayId" TEXT,
    "budgetMinor" INTEGER NOT NULL,
    "committedMinor" INTEGER NOT NULL DEFAULT 0,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NewBuyerOffer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NewBuyerClaim" (
    "id" TEXT NOT NULL,
    "offerId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "contactKey" TEXT NOT NULL,
    "phoneKey" TEXT,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'HELD',
    "orderId" TEXT NOT NULL,
    "discountMinor" INTEGER NOT NULL,
    "heldUntil" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NewBuyerClaim_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SeasonalEvent" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "occasion" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "intro" TEXT NOT NULL,
    "eventOn" DATE NOT NULL,
    "orderBy" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "cookingDayIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "productIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "partyOrders" BOOLEAN NOT NULL DEFAULT false,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SeasonalEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "NewBuyerOffer_vendorId_status_idx" ON "NewBuyerOffer"("vendorId", "status");

-- CreateIndex
CREATE INDEX "NewBuyerClaim_offerId_status_idx" ON "NewBuyerClaim"("offerId", "status");

-- CreateIndex
CREATE INDEX "NewBuyerClaim_orderId_idx" ON "NewBuyerClaim"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "NewBuyerClaim_vendorId_contactKey_key" ON "NewBuyerClaim"("vendorId", "contactKey");

-- CreateIndex
CREATE INDEX "SeasonalEvent_vendorId_status_idx" ON "SeasonalEvent"("vendorId", "status");

-- AddForeignKey
ALTER TABLE "NewBuyerOffer" ADD CONSTRAINT "NewBuyerOffer_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NewBuyerClaim" ADD CONSTRAINT "NewBuyerClaim_offerId_fkey" FOREIGN KEY ("offerId") REFERENCES "NewBuyerOffer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NewBuyerClaim" ADD CONSTRAINT "NewBuyerClaim_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SeasonalEvent" ADD CONSTRAINT "SeasonalEvent_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One live first-order offer per seller, and a budget that can never go negative or be passed.
CREATE UNIQUE INDEX "NewBuyerOffer_one_live" ON "NewBuyerOffer"("vendorId") WHERE "status" = 'LIVE';
ALTER TABLE "NewBuyerOffer" ADD CONSTRAINT "NewBuyerOffer_budget_kept" CHECK ("committedMinor" >= 0 AND "committedMinor" <= "budgetMinor");
