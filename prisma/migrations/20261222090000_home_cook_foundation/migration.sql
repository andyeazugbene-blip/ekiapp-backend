-- Home Cook stage 2. Only adds types and tables; no existing table changes.
-- CreateEnum
CREATE TYPE "SellingCategory" AS ENUM ('FOODSTUFFS', 'HOME_COOK');

-- CreateEnum
CREATE TYPE "SellingCategoryStatus" AS ENUM ('SETTING_UP', 'IN_REVIEW', 'CHANGES_NEEDED', 'APPROVED', 'DECLINED', 'PAUSED');

-- CreateEnum
CREATE TYPE "HomeCookMethod" AS ENUM ('COOKING_DAY', 'MADE_TO_ORDER', 'PARTY_ORDER', 'READY_MADE', 'PRIVATE_CHEF', 'DINING_EXPERIENCE');

-- CreateEnum
CREATE TYPE "HomeCookCheckStatus" AS ENUM ('NOT_STARTED', 'SUBMITTED', 'CHANGES_NEEDED', 'APPROVED', 'DECLINED');

-- CreateEnum
CREATE TYPE "FoodRuleStatus" AS ENUM ('DRAFT', 'APPROVED', 'RETIRED');

-- CreateTable
CREATE TABLE "VendorSellingCategory" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "category" "SellingCategory" NOT NULL,
    "status" "SellingCategoryStatus" NOT NULL DEFAULT 'SETTING_UP',
    "submittedAt" TIMESTAMP(3),
    "decidedAt" TIMESTAMP(3),
    "decidedById" TEXT,
    "sellerNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VendorSellingCategory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HomeCookProfile" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "countryCode" TEXT NOT NULL,
    "regionCode" TEXT NOT NULL DEFAULT '',
    "city" TEXT NOT NULL,
    "postalCode" TEXT,
    "timeZone" TEXT NOT NULL,
    "premisesType" TEXT NOT NULL DEFAULT 'HOME',
    "privateAddress" TEXT,
    "buyerFacingAddress" TEXT,
    "businessForm" TEXT,
    "cuisines" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "cookingStyle" TEXT,
    "serviceArea" TEXT,
    "sellerLanguage" TEXT NOT NULL DEFAULT 'en',
    "registrationAnswer" TEXT,
    "methods" "HomeCookMethod"[] DEFAULT ARRAY[]::"HomeCookMethod"[],
    "buyerChannels" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "kitchenDeclaredAt" TIMESTAMP(3),
    "allergenDeclaredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HomeCookProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HomeCookCheck" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "status" "HomeCookCheckStatus" NOT NULL DEFAULT 'NOT_STARTED',
    "reference" TEXT,
    "authority" TEXT,
    "effectiveOn" TIMESTAMP(3),
    "expiresOn" TIMESTAMP(3),
    "evidenceKey" TEXT,
    "ruleId" TEXT,
    "submittedAt" TIMESTAMP(3),
    "reviewedAt" TIMESTAMP(3),
    "reviewedById" TEXT,
    "sellerNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HomeCookCheck_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MarketFoodRule" (
    "id" TEXT NOT NULL,
    "countryCode" TEXT NOT NULL,
    "regionCode" TEXT NOT NULL DEFAULT '',
    "version" INTEGER NOT NULL,
    "status" "FoodRuleStatus" NOT NULL DEFAULT 'DRAFT',
    "rules" JSONB NOT NULL,
    "ordersOpen" BOOLEAN NOT NULL DEFAULT false,
    "effectiveFrom" TIMESTAMP(3),
    "legalReviewRef" TEXT,
    "legalReviewer" TEXT,
    "approvedById" TEXT,
    "approvedAt" TIMESTAMP(3),
    "retiredAt" TIMESTAMP(3),
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MarketFoodRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HomeCookMarketWaitlist" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "countryCode" TEXT NOT NULL,
    "regionCode" TEXT NOT NULL DEFAULT '',
    "notifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HomeCookMarketWaitlist_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "VendorSellingCategory_category_status_submittedAt_idx" ON "VendorSellingCategory"("category", "status", "submittedAt");

-- CreateIndex
CREATE UNIQUE INDEX "VendorSellingCategory_vendorId_category_key" ON "VendorSellingCategory"("vendorId", "category");

-- CreateIndex
CREATE UNIQUE INDEX "HomeCookProfile_vendorId_key" ON "HomeCookProfile"("vendorId");

-- CreateIndex
CREATE INDEX "HomeCookProfile_countryCode_regionCode_idx" ON "HomeCookProfile"("countryCode", "regionCode");

-- CreateIndex
CREATE INDEX "HomeCookCheck_status_submittedAt_idx" ON "HomeCookCheck"("status", "submittedAt");

-- CreateIndex
CREATE INDEX "HomeCookCheck_expiresOn_idx" ON "HomeCookCheck"("expiresOn");

-- CreateIndex
CREATE UNIQUE INDEX "HomeCookCheck_vendorId_key_key" ON "HomeCookCheck"("vendorId", "key");

-- CreateIndex
CREATE INDEX "MarketFoodRule_countryCode_regionCode_status_idx" ON "MarketFoodRule"("countryCode", "regionCode", "status");

-- CreateIndex
CREATE UNIQUE INDEX "MarketFoodRule_countryCode_regionCode_version_key" ON "MarketFoodRule"("countryCode", "regionCode", "version");

-- CreateIndex
CREATE INDEX "HomeCookMarketWaitlist_countryCode_regionCode_notifiedAt_idx" ON "HomeCookMarketWaitlist"("countryCode", "regionCode", "notifiedAt");

-- CreateIndex
CREATE UNIQUE INDEX "HomeCookMarketWaitlist_vendorId_countryCode_regionCode_key" ON "HomeCookMarketWaitlist"("vendorId", "countryCode", "regionCode");

-- AddForeignKey
ALTER TABLE "VendorSellingCategory" ADD CONSTRAINT "VendorSellingCategory_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HomeCookProfile" ADD CONSTRAINT "HomeCookProfile_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HomeCookCheck" ADD CONSTRAINT "HomeCookCheck_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HomeCookMarketWaitlist" ADD CONSTRAINT "HomeCookMarketWaitlist_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

