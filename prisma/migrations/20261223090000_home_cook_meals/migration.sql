-- CreateEnum
CREATE TYPE "OfferType" AS ENUM ('FOODSTUFF', 'MEAL');

-- CreateEnum
CREATE TYPE "MealStatus" AS ENUM ('DRAFT', 'LIVE', 'PAUSED');

-- CreateEnum
CREATE TYPE "OrderFulfilment" AS ENUM ('COLLECTION', 'LOCAL_DELIVERY');

-- CreateEnum
CREATE TYPE "CookingDayStatus" AS ENUM ('DRAFT', 'OPEN', 'CLOSED', 'CANCELLED');

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "offerType" "OfferType" NOT NULL DEFAULT 'FOODSTUFF';

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "cookingDayId" TEXT,
ADD COLUMN     "fulfilFrom" TEXT,
ADD COLUMN     "fulfilOn" DATE,
ADD COLUMN     "fulfilTo" TEXT,
ADD COLUMN     "fulfilment" "OrderFulfilment",
ADD COLUMN     "mealMethod" "HomeCookMethod";

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "buyerNote" TEXT,
ADD COLUMN     "mealSnapshot" JSONB,
ADD COLUMN     "portions" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "Meal" (
    "productId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "status" "MealStatus" NOT NULL DEFAULT 'DRAFT',
    "soldBy" "HomeCookMethod"[] DEFAULT ARRAY[]::"HomeCookMethod"[],
    "sizes" JSONB NOT NULL,
    "groups" JSONB NOT NULL DEFAULT '[]',
    "allergens" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "mayContain" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "allergensCheckedAt" TIMESTAMP(3),
    "ingredients" TEXT,
    "prepacked" BOOLEAN NOT NULL DEFAULT false,
    "storage" TEXT,
    "useBy" DATE,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Meal_pkey" PRIMARY KEY ("productId")
);

-- CreateTable
CREATE TABLE "KitchenSchedule" (
    "vendorId" TEXT NOT NULL,
    "weekdays" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "windows" JSONB NOT NULL DEFAULT '[]',
    "noticeHours" INTEGER NOT NULL DEFAULT 48,
    "horizonDays" INTEGER NOT NULL DEFAULT 30,
    "dailyPortions" INTEGER,
    "collectionOn" BOOLEAN NOT NULL DEFAULT false,
    "collectionArea" TEXT,
    "collectionAddress" TEXT,
    "collectionNote" TEXT,
    "deliveryOn" BOOLEAN NOT NULL DEFAULT false,
    "pausedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KitchenSchedule_pkey" PRIMARY KEY ("vendorId")
);

-- CreateTable
CREATE TABLE "KitchenDeliveryArea" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "postcodes" TEXT[],
    "feeInCents" INTEGER NOT NULL,
    "minOrderInCents" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "KitchenDeliveryArea_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KitchenDateRule" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "closed" BOOLEAN NOT NULL DEFAULT false,
    "dailyPortions" INTEGER,

    CONSTRAINT "KitchenDateRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CookingDay" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "name" TEXT,
    "orderBy" TIMESTAMP(3) NOT NULL,
    "status" "CookingDayStatus" NOT NULL DEFAULT 'DRAFT',
    "maxPortions" INTEGER,
    "windows" JSONB NOT NULL DEFAULT '[]',
    "collection" BOOLEAN NOT NULL DEFAULT true,
    "delivery" BOOLEAN NOT NULL DEFAULT false,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CookingDay_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CookingDayMeal" (
    "cookingDayId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "maxPortions" INTEGER,

    CONSTRAINT "CookingDayMeal_pkey" PRIMARY KEY ("cookingDayId","productId")
);

-- CreateIndex
CREATE INDEX "Meal_vendorId_status_idx" ON "Meal"("vendorId", "status");

-- CreateIndex
CREATE INDEX "KitchenDeliveryArea_vendorId_idx" ON "KitchenDeliveryArea"("vendorId");

-- CreateIndex
CREATE UNIQUE INDEX "KitchenDateRule_vendorId_date_key" ON "KitchenDateRule"("vendorId", "date");

-- CreateIndex
CREATE INDEX "CookingDay_vendorId_date_idx" ON "CookingDay"("vendorId", "date");

-- CreateIndex
CREATE INDEX "CookingDay_status_date_idx" ON "CookingDay"("status", "date");

-- CreateIndex
CREATE INDEX "CookingDayMeal_productId_idx" ON "CookingDayMeal"("productId");

-- CreateIndex
CREATE INDEX "Order_vendorId_fulfilOn_idx" ON "Order"("vendorId", "fulfilOn");

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_cookingDayId_fkey" FOREIGN KEY ("cookingDayId") REFERENCES "CookingDay"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Meal" ADD CONSTRAINT "Meal_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Meal" ADD CONSTRAINT "Meal_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KitchenSchedule" ADD CONSTRAINT "KitchenSchedule_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KitchenDeliveryArea" ADD CONSTRAINT "KitchenDeliveryArea_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KitchenDateRule" ADD CONSTRAINT "KitchenDateRule_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CookingDay" ADD CONSTRAINT "CookingDay_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CookingDayMeal" ADD CONSTRAINT "CookingDayMeal_cookingDayId_fkey" FOREIGN KEY ("cookingDayId") REFERENCES "CookingDay"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CookingDayMeal" ADD CONSTRAINT "CookingDayMeal_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Meal"("productId") ON DELETE CASCADE ON UPDATE CASCADE;


-- A meal is sold only through its Meal row. No foodstuff list, cart or admin action can switch it on.
ALTER TABLE "Product" ADD CONSTRAINT "Product_meal_never_active_as_foodstuff" CHECK ("offerType" <> 'MEAL' OR "isActive" = false);
