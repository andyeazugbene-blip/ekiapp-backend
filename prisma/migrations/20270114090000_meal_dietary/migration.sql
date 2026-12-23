-- AlterTable
ALTER TABLE "Meal" ADD COLUMN     "careNote" TEXT,
ADD COLUMN     "dietary" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "HomeCookProfile" ADD COLUMN     "hygieneRatingUrl" TEXT;

