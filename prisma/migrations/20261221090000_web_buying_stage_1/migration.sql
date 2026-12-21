-- Web buying, stage 1. Only adds columns and tables; nothing existing changes meaning.

-- A repeated "Pay" for the same attempt finds the order it already created.
ALTER TABLE "Checkout" ADD COLUMN "attemptKey" TEXT,
ADD COLUMN "stripeSessionId" TEXT;
CREATE UNIQUE INDEX "Checkout_attemptKey_key" ON "Checkout"("attemptKey");

-- True while a web order waits for the account owner to prove the email is theirs.
ALTER TABLE "Order" ADD COLUMN "guestLinkPending" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "VendorFollow" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VendorFollow_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "VendorFollow_vendorId_userId_key" ON "VendorFollow"("vendorId", "userId");
CREATE INDEX "VendorFollow_userId_createdAt_idx" ON "VendorFollow"("userId", "createdAt");
ALTER TABLE "VendorFollow" ADD CONSTRAINT "VendorFollow_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "VendorFollow" ADD CONSTRAINT "VendorFollow_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "SellerPermission" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'EMAIL',
    "status" TEXT NOT NULL,
    "wording" TEXT NOT NULL,
    "wordingVersion" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "orderId" TEXT,
    "grantedAt" TIMESTAMP(3) NOT NULL,
    "withdrawnAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SellerPermission_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SellerPermission_vendorId_userId_channel_key" ON "SellerPermission"("vendorId", "userId", "channel");
CREATE INDEX "SellerPermission_userId_idx" ON "SellerPermission"("userId");
ALTER TABLE "SellerPermission" ADD CONSTRAINT "SellerPermission_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SellerPermission" ADD CONSTRAINT "SellerPermission_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
