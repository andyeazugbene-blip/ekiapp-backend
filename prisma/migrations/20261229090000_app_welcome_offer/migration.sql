-- App welcome offer, stage 8. Only adds columns and tables.


-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "sellerDiscountAmount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "sellerDiscountLabel" TEXT;

-- CreateTable
CREATE TABLE "AppWelcomeOffer" (
    "vendorId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "kind" TEXT NOT NULL DEFAULT 'PERCENT',
    "percent" INTEGER NOT NULL DEFAULT 10,
    "fixedMinor" INTEGER,
    "capMinor" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppWelcomeOffer_pkey" PRIMARY KEY ("vendorId")
);

-- CreateTable
CREATE TABLE "AppWelcomeGrant" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "contactKey" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sourceOrderId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "percent" INTEGER,
    "fixedMinor" INTEGER,
    "capMinor" INTEGER,
    "currency" TEXT NOT NULL,
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'GIVEN',
    "orderId" TEXT,
    "heldUntil" TIMESTAMP(3),
    "usedAt" TIMESTAMP(3),
    "discountMinor" INTEGER,

    CONSTRAINT "AppWelcomeGrant_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AppWelcomeGrant_userId_status_idx" ON "AppWelcomeGrant"("userId", "status");

-- CreateIndex
CREATE INDEX "AppWelcomeGrant_orderId_idx" ON "AppWelcomeGrant"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "AppWelcomeGrant_vendorId_contactKey_key" ON "AppWelcomeGrant"("vendorId", "contactKey");

-- AddForeignKey
ALTER TABLE "AppWelcomeOffer" ADD CONSTRAINT "AppWelcomeOffer_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppWelcomeGrant" ADD CONSTRAINT "AppWelcomeGrant_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Loyalty stamps (handbook M13, M15). Only adds tables.


-- CreateTable
CREATE TABLE "LoyaltyRule" (
    "vendorId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "stampsNeeded" INTEGER NOT NULL DEFAULT 5,
    "minOrderMinor" INTEGER,
    "kind" TEXT NOT NULL DEFAULT 'PERCENT',
    "percent" INTEGER DEFAULT 10,
    "fixedMinor" INTEGER,
    "capMinor" INTEGER,
    "rewardDays" INTEGER NOT NULL DEFAULT 60,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LoyaltyRule_pkey" PRIMARY KEY ("vendorId")
);

-- CreateTable
CREATE TABLE "LoyaltyStamp" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "earnedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reversedAt" TIMESTAMP(3),
    "rewardId" TEXT,

    CONSTRAINT "LoyaltyStamp_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LoyaltyReward" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "percent" INTEGER,
    "fixedMinor" INTEGER,
    "capMinor" INTEGER,
    "currency" TEXT NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'GIVEN',
    "orderId" TEXT,
    "heldUntil" TIMESTAMP(3),
    "usedAt" TIMESTAMP(3),
    "discountMinor" INTEGER,

    CONSTRAINT "LoyaltyReward_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LoyaltyStamp_orderId_key" ON "LoyaltyStamp"("orderId");

-- CreateIndex
CREATE INDEX "LoyaltyStamp_vendorId_userId_idx" ON "LoyaltyStamp"("vendorId", "userId");

-- CreateIndex
CREATE INDEX "LoyaltyStamp_rewardId_idx" ON "LoyaltyStamp"("rewardId");

-- CreateIndex
CREATE INDEX "LoyaltyReward_userId_vendorId_status_idx" ON "LoyaltyReward"("userId", "vendorId", "status");

-- CreateIndex
CREATE INDEX "LoyaltyReward_orderId_idx" ON "LoyaltyReward"("orderId");

-- AddForeignKey
ALTER TABLE "LoyaltyRule" ADD CONSTRAINT "LoyaltyRule_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LoyaltyStamp" ADD CONSTRAINT "LoyaltyStamp_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LoyaltyReward" ADD CONSTRAINT "LoyaltyReward_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Early access for app followers (handbook AD09). Only adds columns.


-- AlterTable
ALTER TABLE "CookingDay" ADD COLUMN     "publicFrom" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Vendor" ADD COLUMN     "earlyAccessHours" INTEGER NOT NULL DEFAULT 0;

