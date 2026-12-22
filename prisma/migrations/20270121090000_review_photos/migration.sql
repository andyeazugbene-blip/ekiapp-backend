-- Photos a buyer adds to a review, as upload ids, so a photo removed in Content review stops showing here too.
ALTER TABLE "Review" ADD COLUMN "photoIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
