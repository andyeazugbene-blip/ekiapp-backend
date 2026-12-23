-- Waitlists and polls, stage 8. Only adds tables.
-- CreateTable
CREATE TABLE "DemandAlert" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "productId" TEXT,
    "pollId" TEXT,
    "userId" TEXT,
    "email" TEXT NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'EMAIL',
    "status" TEXT NOT NULL,
    "wording" TEXT NOT NULL,
    "wordingVersion" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3),
    "withdrawnAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "DemandAlert_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "CookPoll" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "closesAt" TIMESTAMP(3) NOT NULL,
    "chosenOptionId" TEXT,
    "cookingDayId" TEXT,
    "announcedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CookPoll_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "CookPollOption" (
    "id" TEXT NOT NULL,
    "pollId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    CONSTRAINT "CookPollOption_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "CookPollVote" (
    "id" TEXT NOT NULL,
    "pollId" TEXT NOT NULL,
    "optionId" TEXT NOT NULL,
    "voterKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CookPollVote_pkey" PRIMARY KEY ("id")
);
-- CreateIndex
CREATE INDEX "DemandAlert_vendorId_kind_status_idx" ON "DemandAlert"("vendorId", "kind", "status");
-- CreateIndex
CREATE INDEX "DemandAlert_productId_status_idx" ON "DemandAlert"("productId", "status");
-- CreateIndex
CREATE UNIQUE INDEX "DemandAlert_scopeKey_email_key" ON "DemandAlert"("scopeKey", "email");
-- CreateIndex
CREATE INDEX "CookPoll_vendorId_status_idx" ON "CookPoll"("vendorId", "status");
-- CreateIndex
CREATE UNIQUE INDEX "CookPollOption_pollId_productId_key" ON "CookPollOption"("pollId", "productId");
-- CreateIndex
CREATE INDEX "CookPollVote_optionId_idx" ON "CookPollVote"("optionId");
-- CreateIndex
CREATE UNIQUE INDEX "CookPollVote_pollId_voterKey_key" ON "CookPollVote"("pollId", "voterKey");
-- AddForeignKey
ALTER TABLE "DemandAlert" ADD CONSTRAINT "DemandAlert_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "DemandAlert" ADD CONSTRAINT "DemandAlert_pollId_fkey" FOREIGN KEY ("pollId") REFERENCES "CookPoll"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "CookPoll" ADD CONSTRAINT "CookPoll_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "CookPollOption" ADD CONSTRAINT "CookPollOption_pollId_fkey" FOREIGN KEY ("pollId") REFERENCES "CookPoll"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "CookPollVote" ADD CONSTRAINT "CookPollVote_pollId_fkey" FOREIGN KEY ("pollId") REFERENCES "CookPoll"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "CookPollVote" ADD CONSTRAINT "CookPollVote_optionId_fkey" FOREIGN KEY ("optionId") REFERENCES "CookPollOption"("id") ON DELETE CASCADE ON UPDATE CASCADE;
