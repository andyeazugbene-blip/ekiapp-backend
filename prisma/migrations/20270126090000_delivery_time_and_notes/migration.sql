-- Sellers already choose these in the app; until now they were not kept.
ALTER TABLE "DeliveryZone" ADD COLUMN "estimatedDays" TEXT, ADD COLUMN "notes" TEXT;
