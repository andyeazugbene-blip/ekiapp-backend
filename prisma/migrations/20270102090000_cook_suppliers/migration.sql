-- Cooks and the suppliers they already know: links, trade prices and shopping-list orders. Only adds columns and tables.

-- AlterTable
ALTER TABLE "CartItem" ADD COLUMN     "shoppingListId" TEXT;

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "businessBuyerId" TEXT,
ADD COLUMN     "businessBuyerName" TEXT;

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "atTradePrice" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "CookSupplier" (
    "id" TEXT NOT NULL,
    "supplierId" TEXT NOT NULL,
    "cookId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "saved" BOOLEAN NOT NULL DEFAULT true,
    "requestedAt" TIMESTAMP(3),
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CookSupplier_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierLink" (
    "vendorId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierLink_pkey" PRIMARY KEY ("vendorId")
);

-- CreateTable
CREATE TABLE "TradePrice" (
    "productId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "priceMinor" INTEGER NOT NULL,
    "minQuantity" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TradePrice_pkey" PRIMARY KEY ("productId")
);

-- CreateTable
CREATE TABLE "ShoppingListOrder" (
    "listId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,

    CONSTRAINT "ShoppingListOrder_pkey" PRIMARY KEY ("listId","orderId")
);

-- CreateIndex
CREATE INDEX "CookSupplier_cookId_saved_idx" ON "CookSupplier"("cookId", "saved");

-- CreateIndex
CREATE INDEX "CookSupplier_supplierId_status_idx" ON "CookSupplier"("supplierId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "CookSupplier_supplierId_cookId_key" ON "CookSupplier"("supplierId", "cookId");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierLink_code_key" ON "SupplierLink"("code");

-- CreateIndex
CREATE INDEX "TradePrice_vendorId_idx" ON "TradePrice"("vendorId");

-- CreateIndex
CREATE INDEX "ShoppingListOrder_orderId_idx" ON "ShoppingListOrder"("orderId");

-- AddForeignKey
ALTER TABLE "CartItem" ADD CONSTRAINT "CartItem_shoppingListId_fkey" FOREIGN KEY ("shoppingListId") REFERENCES "ShoppingList"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CookSupplier" ADD CONSTRAINT "CookSupplier_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CookSupplier" ADD CONSTRAINT "CookSupplier_cookId_fkey" FOREIGN KEY ("cookId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierLink" ADD CONSTRAINT "SupplierLink_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TradePrice" ADD CONSTRAINT "TradePrice_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TradePrice" ADD CONSTRAINT "TradePrice_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShoppingListOrder" ADD CONSTRAINT "ShoppingListOrder_listId_fkey" FOREIGN KEY ("listId") REFERENCES "ShoppingList"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShoppingListOrder" ADD CONSTRAINT "ShoppingListOrder_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

