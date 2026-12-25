-- Payments in Nigeria through a second provider. Only adds columns, a table and warning types, and the new
-- provider starts switched off. Existing rows keep meaning what they did.
ALTER TABLE "PaystackTransaction"
  ADD COLUMN "provider" TEXT NOT NULL DEFAULT 'paystack',
  ADD COLUMN "providerOrderId" TEXT,
  ADD COLUMN "providerTransactionId" TEXT,
  ADD COLUMN "checkoutUrl" TEXT;
-- One payment at the provider can pay for one order only.
CREATE UNIQUE INDEX "PaystackTransaction_providerTransactionId_key" ON "PaystackTransaction"("providerTransactionId");

ALTER TABLE "VendorBankAccount"
  ADD COLUMN "provider" TEXT NOT NULL DEFAULT 'paystack',
  ADD COLUMN "nameCheckedAt" TIMESTAMP(3);

-- The provider allows one signed-in session at a time, so every copy of the server shares it. Stored encrypted.
CREATE TABLE "ProviderSession" (
    "provider" TEXT NOT NULL,
    "sealed" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderSession_pkey" PRIMARY KEY ("provider")
);

ALTER TYPE "PaymentAnomalyKind" ADD VALUE 'PAYMENT_AMOUNT_MISMATCH';
ALTER TYPE "PaymentAnomalyKind" ADD VALUE 'REFUND_FAILED';
ALTER TYPE "PaymentAnomalyKind" ADD VALUE 'REFUND_NOT_CONFIRMED';
ALTER TYPE "PaymentAnomalyKind" ADD VALUE 'PAYMENT_REVERSED';

INSERT INTO "EscrowProviderConfig" ("id", "country", "countryCode", "currency", "provider", "enabled", "payoutSupported", "otpChannel", "protectionWindowHours", "updatedAt")
VALUES ('escrow_provider_nigeria_nomba_ngn', 'Nigeria', 'NG', 'NGN', 'nomba', false, false, 'SMS', 24, CURRENT_TIMESTAMP)
ON CONFLICT ("countryCode", "currency", "provider") DO NOTHING;
