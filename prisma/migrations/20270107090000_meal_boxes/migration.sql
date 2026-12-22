-- Regular meal boxes. Only adds types and tables.

-- CreateEnum
CREATE TYPE "MealBoxStatus" AS ENUM ('DRAFT', 'LIVE', 'CLOSED', 'ENDED');

-- CreateEnum
CREATE TYPE "MealBoxFrequency" AS ENUM ('WEEKLY', 'TWO_WEEKLY', 'MONTHLY');

-- CreateEnum
CREATE TYPE "MealPlanStatus" AS ENUM ('PENDING', 'ACTIVE', 'PAUSED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "MealPlanBoxStatus" AS ENUM ('READY', 'SKIPPED', 'CHARGING', 'PAID', 'FAILED', 'MISSED');

-- CreateTable
CREATE TABLE "MealBox" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "fixedMenu" BOOLEAN NOT NULL DEFAULT true,
    "picks" JSONB NOT NULL DEFAULT '[]',
    "portions" INTEGER NOT NULL,
    "frequency" "MealBoxFrequency" NOT NULL,
    "priceInCents" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "weekdays" INTEGER[],
    "fromTime" TEXT NOT NULL,
    "toTime" TEXT NOT NULL,
    "collectionOn" BOOLEAN NOT NULL DEFAULT true,
    "deliveryOn" BOOLEAN NOT NULL DEFAULT false,
    "maxSubscribers" INTEGER NOT NULL,
    "status" "MealBoxStatus" NOT NULL DEFAULT 'DRAFT',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MealBox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MealBoxMenu" (
    "id" TEXT NOT NULL,
    "boxId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "picks" JSONB NOT NULL DEFAULT '[]',
    "off" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MealBoxMenu_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MealPlan" (
    "id" TEXT NOT NULL,
    "boxId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "buyerId" TEXT NOT NULL,
    "guestLinkPending" BOOLEAN NOT NULL DEFAULT false,
    "status" "MealPlanStatus" NOT NULL DEFAULT 'PENDING',
    "title" TEXT NOT NULL,
    "frequency" "MealBoxFrequency" NOT NULL,
    "portions" INTEGER NOT NULL,
    "priceInCents" INTEGER NOT NULL,
    "deliveryFeeInCents" INTEGER NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL,
    "weekday" INTEGER NOT NULL,
    "fromTime" TEXT NOT NULL,
    "toTime" TEXT NOT NULL,
    "fulfilment" "OrderFulfilment" NOT NULL,
    "deliveryAddress" TEXT,
    "postcode" TEXT,
    "phone" TEXT,
    "firstOn" DATE NOT NULL,
    "nextOn" DATE,
    "nextAt" TIMESTAMP(3),
    "attemptKey" TEXT NOT NULL,
    "stripeSessionId" TEXT,
    "stripeCustomerId" TEXT,
    "stripePaymentMethodId" TEXT,
    "cardBrand" TEXT,
    "cardLast4" TEXT,
    "consentText" TEXT NOT NULL,
    "consentAt" TIMESTAMP(3) NOT NULL,
    "failedInARow" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3),
    "pausedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "cancelledBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MealPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MealPlanBox" (
    "id" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "status" "MealPlanBoxStatus" NOT NULL,
    "reason" TEXT,
    "lines" JSONB,
    "orderId" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MealPlanBox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MealBox_vendorId_status_idx" ON "MealBox"("vendorId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "MealBoxMenu_boxId_date_key" ON "MealBoxMenu"("boxId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "MealPlan_attemptKey_key" ON "MealPlan"("attemptKey");

-- CreateIndex
CREATE UNIQUE INDEX "MealPlan_stripeSessionId_key" ON "MealPlan"("stripeSessionId");

-- CreateIndex
CREATE INDEX "MealPlan_status_nextAt_idx" ON "MealPlan"("status", "nextAt");

-- CreateIndex
CREATE INDEX "MealPlan_boxId_status_idx" ON "MealPlan"("boxId", "status");

-- CreateIndex
CREATE INDEX "MealPlan_vendorId_status_idx" ON "MealPlan"("vendorId", "status");

-- CreateIndex
CREATE INDEX "MealPlan_buyerId_idx" ON "MealPlan"("buyerId");

-- CreateIndex
CREATE UNIQUE INDEX "MealPlanBox_orderId_key" ON "MealPlanBox"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "MealPlanBox_planId_date_key" ON "MealPlanBox"("planId", "date");

-- AddForeignKey
ALTER TABLE "MealBox" ADD CONSTRAINT "MealBox_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MealBoxMenu" ADD CONSTRAINT "MealBoxMenu_boxId_fkey" FOREIGN KEY ("boxId") REFERENCES "MealBox"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MealPlan" ADD CONSTRAINT "MealPlan_boxId_fkey" FOREIGN KEY ("boxId") REFERENCES "MealBox"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MealPlanBox" ADD CONSTRAINT "MealPlanBox_planId_fkey" FOREIGN KEY ("planId") REFERENCES "MealPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;
