-- Ingredient kits: one foodstuff listing made of the seller's other foodstuffs. Only adds columns, tables and one rule.

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "kitParts" JSONB;

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "isKit" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "Kit" (
    "productId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "mealId" TEXT,
    "serves" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Kit_pkey" PRIMARY KEY ("productId")
);

-- CreateTable
CREATE TABLE "KitPart" (
    "kitId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,

    CONSTRAINT "KitPart_pkey" PRIMARY KEY ("kitId","productId")
);

-- CreateIndex
CREATE UNIQUE INDEX "Kit_mealId_key" ON "Kit"("mealId");

-- CreateIndex
CREATE INDEX "Kit_vendorId_idx" ON "Kit"("vendorId");

-- CreateIndex
CREATE INDEX "KitPart_productId_idx" ON "KitPart"("productId");

-- AddForeignKey
ALTER TABLE "Kit" ADD CONSTRAINT "Kit_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Kit" ADD CONSTRAINT "Kit_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Kit" ADD CONSTRAINT "Kit_mealId_fkey" FOREIGN KEY ("mealId") REFERENCES "Meal"("productId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KitPart" ADD CONSTRAINT "KitPart_kitId_fkey" FOREIGN KEY ("kitId") REFERENCES "Kit"("productId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KitPart" ADD CONSTRAINT "KitPart_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "Kit" ADD CONSTRAINT "Kit_serves_check" CHECK ("serves" > 0);
ALTER TABLE "KitPart" ADD CONSTRAINT "KitPart_quantity_check" CHECK ("quantity" > 0), ADD CONSTRAINT "KitPart_not_itself_check" CHECK ("kitId" <> "productId");

-- A kit has as many in stock as its scarcest part allows, and none while a part is off sale.
-- The database works it out, so every way of changing a listing keeps kits right.
CREATE FUNCTION "refresh_kits"("changed" TEXT) RETURNS void AS $$
BEGIN
  UPDATE "Product" p SET
    "stockVersion" = p."stockVersion" + CASE WHEN p."stock" = d."stock" THEN 0 ELSE 1 END,
    "stock" = d."stock",
    "weightGrams" = d."weight",
    "costAmount" = d."cost",
    "costCurrency" = CASE WHEN d."cost" IS NULL THEN NULL ELSE p."currency" END,
    "updatedAt" = now() AT TIME ZONE 'UTC'
  FROM (
    SELECT kp."kitId",
      MIN(CASE WHEN part."isActive" AND part."status" = 'PUBLISHED' THEN GREATEST(part."stock", 0) / kp."quantity" ELSE 0 END)::int AS "stock",
      SUM(COALESCE(part."weightGrams", 0) * kp."quantity")::int AS "weight",
      CASE WHEN BOOL_AND(part."costAmount" IS NOT NULL AND LOWER(COALESCE(part."costCurrency", part."currency")) = LOWER(part."currency"))
        THEN SUM(part."costAmount" * kp."quantity")::int END AS "cost"
    FROM "KitPart" kp JOIN "Product" part ON part."id" = kp."productId"
    WHERE kp."kitId" = "changed" OR kp."kitId" IN (SELECT "kitId" FROM "KitPart" WHERE "productId" = "changed")
    GROUP BY kp."kitId"
  ) d
  WHERE p."id" = d."kitId" AND (p."stock", p."weightGrams", p."costAmount") IS DISTINCT FROM (d."stock", d."weight", d."cost");
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION "refresh_kits_after_product"() RETURNS trigger AS $$
BEGIN PERFORM "refresh_kits"(NEW."id"); RETURN NULL; END;
$$ LANGUAGE plpgsql;
CREATE FUNCTION "refresh_kits_after_part"() RETURNS trigger AS $$
BEGIN PERFORM "refresh_kits"(COALESCE(NEW."kitId", OLD."kitId")); RETURN NULL; END;
$$ LANGUAGE plpgsql;

-- They run when the transaction ends, so a checkout never holds a kit while it waits for a part.
CREATE CONSTRAINT TRIGGER "Product_refresh_kits" AFTER UPDATE OF "stock", "isActive", "status", "weightGrams", "costAmount", "costCurrency" ON "Product"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN ((OLD."stock", OLD."isActive", OLD."status", OLD."weightGrams", OLD."costAmount", OLD."costCurrency") IS DISTINCT FROM (NEW."stock", NEW."isActive", NEW."status", NEW."weightGrams", NEW."costAmount", NEW."costCurrency"))
  EXECUTE FUNCTION "refresh_kits_after_product"();
CREATE CONSTRAINT TRIGGER "KitPart_refresh_kits" AFTER INSERT OR UPDATE OR DELETE ON "KitPart"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "refresh_kits_after_part"();
