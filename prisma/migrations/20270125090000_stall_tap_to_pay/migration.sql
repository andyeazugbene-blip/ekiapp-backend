-- Tap a card on the cook's phone at a stall. Only adds a value and an empty column.
ALTER TYPE "ManualPayment" ADD VALUE IF NOT EXISTS 'TAP';

-- The kitchen's location at Stripe, made the first time a card is tapped.
ALTER TABLE "HomeCookProfile" ADD COLUMN IF NOT EXISTS "tapLocationId" TEXT;
