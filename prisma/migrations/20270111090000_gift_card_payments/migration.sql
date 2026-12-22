-- CreateEnum
CREATE TYPE "GiftCardPaymentStatus" AS ENUM ('HELD', 'SPENT', 'RELEASED');

-- CreateTable
CREATE TABLE "GiftCardPayment" (
    "id" TEXT NOT NULL,
    "purchasedGiftCardId" TEXT NOT NULL,
    "checkoutId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "refundedMinor" INTEGER NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL,
    "status" "GiftCardPaymentStatus" NOT NULL DEFAULT 'HELD',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GiftCardPayment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "GiftCardPayment_orderId_key" ON "GiftCardPayment"("orderId");

-- CreateIndex
CREATE INDEX "GiftCardPayment_purchasedGiftCardId_idx" ON "GiftCardPayment"("purchasedGiftCardId");

-- CreateIndex
CREATE INDEX "GiftCardPayment_checkoutId_idx" ON "GiftCardPayment"("checkoutId");

-- AddForeignKey
ALTER TABLE "GiftCardPayment" ADD CONSTRAINT "GiftCardPayment_purchasedGiftCardId_fkey" FOREIGN KEY ("purchasedGiftCardId") REFERENCES "PurchasedGiftCard"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GiftCardPayment" ADD CONSTRAINT "GiftCardPayment_checkoutId_fkey" FOREIGN KEY ("checkoutId") REFERENCES "Checkout"("id") ON DELETE CASCADE ON UPDATE CASCADE;

