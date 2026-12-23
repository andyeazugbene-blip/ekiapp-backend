-- CreateTable
CREATE TABLE "CookInviteReward" (
    "id" TEXT NOT NULL,
    "referralId" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "days" INTEGER NOT NULL DEFAULT 0,
    "reason" TEXT,
    "amountMinor" INTEGER,
    "currency" TEXT,
    "stripeBalanceTransactionId" TEXT,
    "decidedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),

    CONSTRAINT "CookInviteReward_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CookInviteReward_vendorId_side_createdAt_idx" ON "CookInviteReward"("vendorId", "side", "createdAt");

-- CreateIndex
CREATE INDEX "CookInviteReward_status_createdAt_idx" ON "CookInviteReward"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "CookInviteReward_referralId_side_key" ON "CookInviteReward"("referralId", "side");

