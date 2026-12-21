-- Home Cook, stage 4: handover, orders from outside Eki, food batches, changed dates, food safety.
-- Only adds columns and tables; nothing existing changes meaning.

-- CreateEnum
CREATE TYPE "ManualPayment" AS ENUM ('PAID_OUTSIDE', 'UNPAID', 'LINK');

-- CreateEnum
CREATE TYPE "KitchenChangeKind" AS ENUM ('CANCEL', 'MOVE');

-- CreateEnum
CREATE TYPE "KitchenChangeOutcome" AS ENUM ('WAITING', 'MOVED', 'REFUNDING', 'REFUNDED', 'RELEASED', 'FAILED');

-- CreateEnum
CREATE TYPE "FoodIncidentStatus" AS ENUM ('OPEN', 'CONTACTED', 'RESOLVED');

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "buyerArrivedAt" TIMESTAMP(3),
ADD COLUMN     "earningsDueAt" TIMESTAMP(3),
ADD COLUMN     "handoverLockedUntil" TIMESTAMP(3),
ADD COLUMN     "handoverNote" TEXT,
ADD COLUMN     "handoverTries" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "missedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "KitchenManualOrder" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "buyerName" TEXT NOT NULL,
    "buyerContact" TEXT,
    "method" "HomeCookMethod" NOT NULL,
    "cookingDayId" TEXT,
    "date" DATE NOT NULL,
    "fromTime" TEXT NOT NULL,
    "toTime" TEXT NOT NULL,
    "fulfilment" "OrderFulfilment" NOT NULL,
    "deliveryAddress" TEXT,
    "lines" JSONB NOT NULL,
    "portions" INTEGER NOT NULL,
    "subtotalInCents" INTEGER NOT NULL,
    "deliveryFeeInCents" INTEGER NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL,
    "payment" "ManualPayment" NOT NULL,
    "paidHow" TEXT,
    "notes" TEXT,
    "orderId" TEXT,
    "linkExpiresAt" TIMESTAMP(3),
    "doneAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KitchenManualOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MealBatch" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "code" TEXT NOT NULL,
    "madeOn" DATE NOT NULL,
    "useBy" DATE,
    "storage" TEXT,
    "heating" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MealBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KitchenChange" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "kind" "KitchenChangeKind" NOT NULL,
    "date" DATE NOT NULL,
    "reason" TEXT NOT NULL,
    "message" TEXT,
    "newDate" DATE,
    "newFrom" TEXT,
    "newTo" TEXT,
    "answerBy" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "KitchenChange_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KitchenChangeOrder" (
    "id" TEXT NOT NULL,
    "changeId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "outcome" "KitchenChangeOutcome" NOT NULL,
    "problem" TEXT,
    "answeredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KitchenChangeOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FoodIncident" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "reportedBy" TEXT NOT NULL,
    "reporterId" TEXT,
    "orderId" TEXT,
    "productId" TEXT,
    "date" DATE,
    "kind" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "status" "FoodIncidentStatus" NOT NULL DEFAULT 'OPEN',
    "buyersToldAt" TIMESTAMP(3),
    "adminNote" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "resolvedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FoodIncident_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "KitchenManualOrder_reference_key" ON "KitchenManualOrder"("reference");

-- CreateIndex
CREATE UNIQUE INDEX "KitchenManualOrder_orderId_key" ON "KitchenManualOrder"("orderId");

-- CreateIndex
CREATE INDEX "KitchenManualOrder_vendorId_date_idx" ON "KitchenManualOrder"("vendorId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "MealBatch_vendorId_productId_date_key" ON "MealBatch"("vendorId", "productId", "date");

-- CreateIndex
CREATE INDEX "KitchenChange_vendorId_createdAt_idx" ON "KitchenChange"("vendorId", "createdAt");

-- CreateIndex
CREATE INDEX "KitchenChangeOrder_orderId_idx" ON "KitchenChangeOrder"("orderId");

-- CreateIndex
CREATE INDEX "KitchenChangeOrder_outcome_updatedAt_idx" ON "KitchenChangeOrder"("outcome", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "KitchenChangeOrder_changeId_orderId_key" ON "KitchenChangeOrder"("changeId", "orderId");

-- CreateIndex
CREATE INDEX "FoodIncident_status_createdAt_idx" ON "FoodIncident"("status", "createdAt");

-- CreateIndex
CREATE INDEX "FoodIncident_vendorId_createdAt_idx" ON "FoodIncident"("vendorId", "createdAt");

-- AddForeignKey
ALTER TABLE "KitchenManualOrder" ADD CONSTRAINT "KitchenManualOrder_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MealBatch" ADD CONSTRAINT "MealBatch_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KitchenChange" ADD CONSTRAINT "KitchenChange_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KitchenChangeOrder" ADD CONSTRAINT "KitchenChangeOrder_changeId_fkey" FOREIGN KEY ("changeId") REFERENCES "KitchenChange"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KitchenChangeOrder" ADD CONSTRAINT "KitchenChangeOrder_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FoodIncident" ADD CONSTRAINT "FoodIncident_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

