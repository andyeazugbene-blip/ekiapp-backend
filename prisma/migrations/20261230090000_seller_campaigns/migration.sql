-- Seller campaigns, grouped search counts and a shared clock for timed jobs. Only adds tables.

-- CreateTable
CREATE TABLE "SellerCampaign" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "audience" TEXT NOT NULL,
    "productId" TEXT,
    "channel" TEXT NOT NULL DEFAULT 'BEST',
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "linkKind" TEXT NOT NULL DEFAULT 'STORE',
    "linkId" TEXT,
    "promoCodeId" TEXT,
    "sendAt" TIMESTAMP(3),
    "timeZone" TEXT NOT NULL,
    "heldReason" TEXT,
    "startedAt" TIMESTAMP(3),
    "listedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "matched" INTEGER NOT NULL DEFAULT 0,
    "leftOut" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SellerCampaign_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SellerCampaignRecipient" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'WAITING',
    "reason" TEXT,
    "logId" TEXT,
    "sentAt" TIMESTAMP(3),
    "openedAt" TIMESTAMP(3),

    CONSTRAINT "SellerCampaignRecipient_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DemandSearch" (
    "id" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "term" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "place" TEXT NOT NULL DEFAULT '',
    "visitorKey" TEXT NOT NULL,

    CONSTRAINT "DemandSearch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "JobTick" (
    "name" TEXT NOT NULL,
    "ranAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "JobTick_pkey" PRIMARY KEY ("name")
);

-- CreateIndex
CREATE INDEX "SellerCampaign_vendorId_createdAt_idx" ON "SellerCampaign"("vendorId", "createdAt");

-- CreateIndex
CREATE INDEX "SellerCampaign_status_sendAt_idx" ON "SellerCampaign"("status", "sendAt");

-- CreateIndex
CREATE INDEX "SellerCampaignRecipient_vendorId_userId_sentAt_idx" ON "SellerCampaignRecipient"("vendorId", "userId", "sentAt");

-- CreateIndex
CREATE INDEX "SellerCampaignRecipient_campaignId_status_idx" ON "SellerCampaignRecipient"("campaignId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "SellerCampaignRecipient_campaignId_userId_key" ON "SellerCampaignRecipient"("campaignId", "userId");

-- CreateIndex
CREATE INDEX "DemandSearch_country_day_idx" ON "DemandSearch"("country", "day");

-- CreateIndex
CREATE INDEX "DemandSearch_visitorKey_day_idx" ON "DemandSearch"("visitorKey", "day");

-- CreateIndex
CREATE UNIQUE INDEX "DemandSearch_day_term_visitorKey_key" ON "DemandSearch"("day", "term", "visitorKey");

-- AddForeignKey
ALTER TABLE "SellerCampaign" ADD CONSTRAINT "SellerCampaign_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SellerCampaignRecipient" ADD CONSTRAINT "SellerCampaignRecipient_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "SellerCampaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
