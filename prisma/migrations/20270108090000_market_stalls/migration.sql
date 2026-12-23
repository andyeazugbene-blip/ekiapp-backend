-- Market stalls: one count of food for pre-orders, orders at the stall and sales taken outside Eki. Adds only.

-- AlterTable
ALTER TABLE "KitchenManualOrder" ADD COLUMN     "clientKey" TEXT,
ADD COLUMN     "soldAt" TIMESTAMP(3),
ADD COLUMN     "stallId" TEXT;

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "stallId" TEXT;

-- CreateTable
CREATE TABLE "Stall" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "area" TEXT,
    "address" TEXT NOT NULL,
    "note" TEXT,
    "date" DATE NOT NULL,
    "fromTime" TEXT NOT NULL,
    "toTime" TEXT NOT NULL,
    "preorderBy" TIMESTAMP(3),
    "slots" JSONB NOT NULL DEFAULT '[]',
    "status" "CookingDayStatus" NOT NULL DEFAULT 'DRAFT',
    "permissionAt" TIMESTAMP(3) NOT NULL,
    "publishedAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Stall_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StallMeal" (
    "stallId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "stock" INTEGER NOT NULL,
    "prices" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "StallMeal_pkey" PRIMARY KEY ("stallId","productId")
);

-- CreateIndex
CREATE INDEX "Stall_vendorId_date_idx" ON "Stall"("vendorId", "date");

-- CreateIndex
CREATE INDEX "StallMeal_productId_idx" ON "StallMeal"("productId");

-- CreateIndex
CREATE INDEX "KitchenManualOrder_stallId_idx" ON "KitchenManualOrder"("stallId");

-- CreateIndex
CREATE UNIQUE INDEX "KitchenManualOrder_vendorId_clientKey_key" ON "KitchenManualOrder"("vendorId", "clientKey");

-- CreateIndex
CREATE INDEX "Order_stallId_idx" ON "Order"("stallId");

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_stallId_fkey" FOREIGN KEY ("stallId") REFERENCES "Stall"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KitchenManualOrder" ADD CONSTRAINT "KitchenManualOrder_stallId_fkey" FOREIGN KEY ("stallId") REFERENCES "Stall"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Stall" ADD CONSTRAINT "Stall_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StallMeal" ADD CONSTRAINT "StallMeal_stallId_fkey" FOREIGN KEY ("stallId") REFERENCES "Stall"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StallMeal" ADD CONSTRAINT "StallMeal_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Meal"("productId") ON DELETE CASCADE ON UPDATE CASCADE;

