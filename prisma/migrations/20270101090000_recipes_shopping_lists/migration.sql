-- Private recipes, shopping lists and what a cook has on the shelf. Only adds tables.

-- CreateTable
CREATE TABLE "Recipe" (
    "mealId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "portions" INTEGER NOT NULL,
    "lines" JSONB NOT NULL,
    "note" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Recipe_pkey" PRIMARY KEY ("mealId")
);

-- CreateTable
CREATE TABLE "ShoppingList" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "dates" DATE[],
    "currency" TEXT NOT NULL,
    "recipes" JSONB NOT NULL,
    "extra" JSONB NOT NULL DEFAULT '{}',
    "lines" JSONB NOT NULL,
    "checkedAt" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3),
    "labourMinor" INTEGER,
    "transportMinor" INTEGER,
    "feesMinor" INTEGER,
    "otherMinor" INTEGER,
    "costedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShoppingList_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KitchenStock" (
    "vendorId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "unit" TEXT NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KitchenStock_pkey" PRIMARY KEY ("vendorId","key")
);

-- CreateIndex
CREATE INDEX "Recipe_vendorId_idx" ON "Recipe"("vendorId");

-- CreateIndex
CREATE INDEX "ShoppingList_vendorId_createdAt_idx" ON "ShoppingList"("vendorId", "createdAt");

-- AddForeignKey
ALTER TABLE "Recipe" ADD CONSTRAINT "Recipe_mealId_fkey" FOREIGN KEY ("mealId") REFERENCES "Meal"("productId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Recipe" ADD CONSTRAINT "Recipe_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShoppingList" ADD CONSTRAINT "ShoppingList_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KitchenStock" ADD CONSTRAINT "KitchenStock_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
