-- Food sent to someone else, and the words buyers were sent about unsafe food. Only adds.

-- AlterTable
ALTER TABLE "FoodIncident" ADD COLUMN     "buyersMessage" TEXT;

-- CreateTable
CREATE TABLE "OrderGift" (
    "id" TEXT NOT NULL,
    "checkoutId" TEXT NOT NULL,
    "recipientName" TEXT NOT NULL,
    "recipientPhone" TEXT,
    "fromName" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderGift_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OrderGift_checkoutId_key" ON "OrderGift"("checkoutId");

-- AddForeignKey
ALTER TABLE "OrderGift" ADD CONSTRAINT "OrderGift_checkoutId_fkey" FOREIGN KEY ("checkoutId") REFERENCES "Checkout"("id") ON DELETE CASCADE ON UPDATE CASCADE;
