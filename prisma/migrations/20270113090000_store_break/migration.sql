-- A seller's own break, and the section a shared store link opens on. Columns only.
ALTER TABLE "Vendor" ADD COLUMN "awaySince" TIMESTAMP(3),
ADD COLUMN "awayUntil" DATE,
ADD COLUMN "firstSection" TEXT;
