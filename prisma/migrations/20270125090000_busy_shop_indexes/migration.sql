-- Only adds indexes, so lists stay quick when a store has thousands of orders.
CREATE INDEX "OrderItem_productId_idx" ON "OrderItem"("productId");
CREATE INDEX "Order_vendorId_createdAt_idx" ON "Order"("vendorId", "createdAt");
CREATE INDEX "Order_buyerId_createdAt_idx" ON "Order"("buyerId", "createdAt");
