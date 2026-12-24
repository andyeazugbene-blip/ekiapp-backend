-- Offers on meals (handbook M11). A code with no mealKind stays a foodstuff code, as today.
ALTER TABLE "PromoCode" ADD COLUMN "mealKind" TEXT, ADD COLUMN "minMeals" INTEGER;
