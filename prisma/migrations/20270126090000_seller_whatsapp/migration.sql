-- The phone number a buyer agreed to get one seller's WhatsApp messages on. Only adds an empty column.
ALTER TABLE "SellerPermission" ADD COLUMN IF NOT EXISTS "destination" TEXT;
CREATE INDEX IF NOT EXISTS "SellerPermission_destination_idx" ON "SellerPermission"("destination");
