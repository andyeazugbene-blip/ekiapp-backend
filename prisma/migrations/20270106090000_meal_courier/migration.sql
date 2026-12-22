-- Chilled and frozen meals sent by courier. Only adds: nothing existing changes meaning.
ALTER TYPE "OrderFulfilment" ADD VALUE 'COURIER';

ALTER TABLE "Meal" ADD COLUMN "courierGrams" INTEGER;
ALTER TABLE "Order" ADD COLUMN "arriveOn" DATE;
ALTER TABLE "KitchenDeliveryArea" ADD COLUMN "weekdays" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
ADD COLUMN "orderByTime" TEXT;

CREATE TABLE "KitchenCourier" (
    "vendorId" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT false,
    "carrier" TEXT NOT NULL,
    "packaging" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "safeCheckedAt" TIMESTAMP(3) NOT NULL,
    "sendDays" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "cutoffDays" INTEGER NOT NULL DEFAULT 1,
    "cutoffTime" TEXT NOT NULL,
    "transitDays" INTEGER NOT NULL DEFAULT 1,
    "postcodes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "notPostcodes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "feeInCents" INTEGER NOT NULL,
    "perKgInCents" INTEGER NOT NULL DEFAULT 0,
    "packagingFeeInCents" INTEGER NOT NULL DEFAULT 0,
    "minOrderInCents" INTEGER NOT NULL DEFAULT 0,
    "maxGrams" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KitchenCourier_pkey" PRIMARY KEY ("vendorId")
);
ALTER TABLE "KitchenCourier" ADD CONSTRAINT "KitchenCourier_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "MealParcel" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "carrier" TEXT NOT NULL,
    "tracking" TEXT,
    "packedCold" BOOLEAN NOT NULL DEFAULT false,
    "packedTemp" DOUBLE PRECISION,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "arriveOn" DATE NOT NULL,
    "problem" TEXT,
    "problemNote" TEXT,
    "problemAt" TIMESTAMP(3),
    "outcome" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MealParcel_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "MealParcel_orderId_sentAt_idx" ON "MealParcel"("orderId", "sentAt");
CREATE INDEX "MealParcel_vendorId_sentAt_idx" ON "MealParcel"("vendorId", "sentAt");
ALTER TABLE "MealParcel" ADD CONSTRAINT "MealParcel_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MealParcel" ADD CONSTRAINT "MealParcel_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
