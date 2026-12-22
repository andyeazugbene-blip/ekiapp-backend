-- Remembers which expiry message a cook already got. Only adds columns.
ALTER TABLE "HomeCookCheck" ADD COLUMN "expiryNotice" INTEGER;
ALTER TABLE "DiningVenue" ADD COLUMN "expiryNotice" INTEGER;
